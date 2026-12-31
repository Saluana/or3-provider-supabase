import type { ISql, TransactionSql } from 'postgres';
import { registerConnectStore } from '~~/server/connect/store/registry';
import {
    ConnectStoreError, type ConnectStore,
    type ApproveConnectAuthorizationInput, type ReserveConnectAuthorizationInput,
} from '~~/server/connect/store/types';
import type { ConnectAuthorizationRecord, ConnectEnvironmentRecord } from '~~/server/connect/types';
import { query, transaction, type Database } from './database';
import { createLifecycle, environmentRecord, liveMembership, lockMember, type EnvironmentRow } from './connect-lifecycle';

export { connectSchema } from './connect-schema';

export function registerConnect(db: Database) {
    registerConnectStore({ id: 'postgresql', create: () => createConnectStore(db) });
}

type AuthorizationRow = { authorization: ConnectAuthorizationRecord; until: number | null };

function authorizationRecord(sql: ISql) {
    return sql`jsonb_strip_nulls(jsonb_build_object(
        '_id', id, 'status', status, 'host', host, 'expires_at', expires_at,
        'approved_user_id', approved_user_id, 'approved_workspace_id', approved_workspace_id,
        'environment_id', environment_id, 'credential_ciphertext', credential_ciphertext
    )) AS authorization, redeliver_until::float8 AS until`;
}

// Keep the host's typed, safe errors across rollback. The database wrapper
// sanitizes any other error (including driver detail and query parameters).
async function admission<T>(db: Database, run: (tx: TransactionSql) => Promise<T>): Promise<T> {
    const result = await query(db, async sql => {
        try { return await sql.begin('isolation level read committed', run) as T; }
        catch (error) {
            if (error instanceof ConnectStoreError) return error;
            throw error;
        }
    });
    if (result instanceof ConnectStoreError) throw result;
    return result;
}

function unavailable() {
    return new ConnectStoreError('authorization_unavailable', 'This connection request is no longer available.');
}

async function approve(
    db: Database, input: ApproveConnectAuthorizationInput | ReserveConnectAuthorizationInput,
): Promise<ConnectEnvironmentRecord> {
    const { userId, workspaceId, authorizationId, now, limitPolicy, environment: e } = input;
    const reservation = 'claimToken' in input ? input : undefined;
    const direct = 'credentialCiphertext' in input ? input : undefined;
    return admission(db, async tx => {
        // Both entry points and both limit scopes serialize on the same account.
        // Count in a subsequent statement so READ COMMITTED sees the last winner.
        await tx`SELECT pg_advisory_xact_lock(hashtext('or3:connect'), hashtext(${userId}))`;
        if (!await lockMember(tx, userId, workspaceId)) throw unavailable();
        const [pending] = await tx`SELECT 1 FROM or3.connect_authorizations
            WHERE id = ${authorizationId} AND status = 'pending' AND expires_at > ${now} FOR UPDATE`;
        if (!pending) throw unavailable();
        const [usage] = await tx<{ total: number }[]>`SELECT count(*)::int AS total
            FROM or3.connect_environments WHERE user_id = ${userId} AND status <> 'revoked'
            ${limitPolicy.scope === 'workspace' ? tx`AND workspace_id = ${workspaceId}` : tx``}`;
        if (usage!.total >= limitPolicy.maxActiveEnvironments) {
            throw new ConnectStoreError('environment_limit_reached',
                `This ${limitPolicy.scope} already has ${limitPolicy.maxActiveEnvironments} connected computers.`);
        }
        const [row] = await tx<EnvironmentRow[]>`INSERT INTO or3.connect_environments AS e (
                id, authorization_id, user_id, workspace_id, name, platform, architecture, driver, runtime,
                base_path, host_id, signing_public_key, noise_public_key, control_token_hash,
                access_credential_ciphertext, tunnel_secret_ciphertext, hostname, tunnel_id, dns_record_id,
                status, lifecycle_next_attempt_at, lifecycle_claim_token, lifecycle_claimed_until,
                provisioning_deadline_at, activation_deadline_at, created_at, updated_at
            ) VALUES (
                ${e.id}, ${authorizationId}, ${userId}, ${workspaceId}, ${e.name}, ${e.platform}, ${e.architecture},
                ${e.driver ?? null}, ${e.runtime ?? null}, ${e.base_path ?? null}, ${e.host_id ?? null},
                ${e.signing_public_key ?? null}, ${e.noise_public_key ?? null}, ${e.control_token_hash},
                ${e.access_credential_ciphertext}, ${reservation?.environment.tunnel_secret_ciphertext ?? null},
                ${direct?.environment.hostname ?? ''}, ${direct?.environment.tunnel_id ?? ''},
                ${direct?.environment.dns_record_id ?? ''}, ${reservation ? 'provisioning' : 'active'},
                ${reservation ? now : 0}, ${reservation?.claimToken ?? null}, ${reservation?.claimUntil ?? null},
                ${reservation?.provisioningDeadlineAt ?? null}, ${reservation?.activationDeadlineAt ?? null},
                ${now}, ${now}
            ) ON CONFLICT DO NOTHING RETURNING ${environmentRecord(tx)}`;
        if (!row) throw new ConnectStoreError('conflict', 'This computer was already registered.');
        await tx`UPDATE or3.connect_authorizations SET status = ${reservation ? 'provisioning' : 'approved'},
            approved_user_id = ${userId}, approved_workspace_id = ${workspaceId}, environment_id = ${e.id},
            expires_at = greatest(expires_at, ${reservation?.authorizationExpiresAt ?? now}),
            credential_ciphertext = ${direct?.credentialCiphertext ?? null}, updated_at = ${now}
            WHERE id = ${authorizationId}`;
        return row.environment;
    });
}

async function poll(tx: TransactionSql, hash: string, now: number, window: number) {
    // Find the immutable binding before taking locks. Pending reads need no
    // environment lock, and never issue a credential even if approval races.
    const [initial] = await tx<AuthorizationRow[]>`SELECT ${authorizationRecord(tx)}
        FROM or3.connect_authorizations WHERE device_code_hash = ${hash}`;
    if (!initial) return null;
    const auth = initial.authorization;
    if (auth.status === 'pending' && auth.expires_at <= now) {
        await tx`UPDATE or3.connect_authorizations SET status = 'expired', updated_at = ${now}
            WHERE id = ${auth._id} AND status = 'pending'`;
        return { ...auth, status: 'expired' as const };
    }
    if (auth.status !== 'approved' && auth.status !== 'delivering') return auth;

    const [e] = await tx<{ user_id: string; workspace_id: string }[]>`SELECT user_id, workspace_id
        FROM or3.connect_environments WHERE id = ${auth.environment_id!} AND authorization_id = ${auth._id}
        AND status = 'active' AND (activation_deadline_at IS NULL OR activation_deadline_at > ${now}) FOR UPDATE`;
    const [current] = await tx<AuthorizationRow[]>`SELECT ${authorizationRecord(tx)}
        FROM or3.connect_authorizations WHERE id = ${auth._id} FOR UPDATE`;
    if (!current) return null;
    const record = current.authorization;
    if (record.status !== 'approved' && record.status !== 'delivering') return record;
    const first = record.status === 'approved';
    const expired = first ? record.expires_at <= now : (current.until ?? 0) < now;
    if (expired || !e || record.approved_user_id !== e.user_id || record.approved_workspace_id !== e.workspace_id
        || !await lockMember(tx, e.user_id, e.workspace_id)) {
        const status = !first && expired ? 'consumed' : 'expired';
        await tx`UPDATE or3.connect_authorizations SET status = ${status}, credential_ciphertext = NULL,
            updated_at = ${now} WHERE id = ${record._id}`;
        delete record.credential_ciphertext;
        record.status = status;
        return record;
    }
    if (first) {
        await tx`UPDATE or3.connect_authorizations SET status = 'delivering', redeliver_until = ${now + window},
            updated_at = ${now} WHERE id = ${record._id}`;
        await tx`UPDATE or3.connect_environments SET activation_claimed_at = ${now}, activation_deadline_at = NULL,
            updated_at = ${now} WHERE id = ${record.environment_id!}`;
    }
    record.status = 'approved';
    return record;
}

function bounded(value: number, max: number) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid Connect limit');
    return Math.min(value, max);
}

export function createConnectStore(db: Database): ConnectStore {
    return {
        ...createLifecycle(db),
        createAuthorization: input => admission(db, async tx => {
            // A unique lookup key arbitrates concurrent starts. Release only
            // obsolete phrases, retaining device hashes for terminal polls.
            await tx`UPDATE or3.connect_authorizations SET user_code_hash = NULL
                WHERE user_code_hash = ${input.userCodeHash}
                AND (expires_at <= ${input.now} OR status IN ('denied','expired'))`;
            const result = await tx`INSERT INTO or3.connect_authorizations
                (device_code_hash, user_code_hash, host, expires_at, updated_at)
                VALUES (${input.deviceCodeHash}, ${input.userCodeHash}, ${tx.json({ ...input.host })},
                    ${input.expiresAt}, ${input.now}) ON CONFLICT DO NOTHING`;
            if (!result.count) throw new ConnectStoreError('conflict', 'Pairing code collision. Generate another code.');
        }),

        async getAuthorizationByDeviceHash(hash, now, redeliveryWindowMs) {
            const window = bounded(redeliveryWindowMs, 300_000);
            return transaction(db, tx => poll(tx, hash, now, window));
        },

        getAuthorizationByUserHash: (hash, now) => query(db, async sql => {
            const [row] = await sql<AuthorizationRow[]>`SELECT ${authorizationRecord(sql)}
                FROM or3.connect_authorizations a WHERE user_code_hash = ${hash}
                AND expires_at > ${now} AND status NOT IN ('denied','expired')
                AND (status = 'pending' OR EXISTS (SELECT 1 FROM or3.connect_environments e
                    WHERE e.id = a.environment_id AND e.authorization_id = a.id
                    AND e.user_id = a.approved_user_id AND e.workspace_id = a.approved_workspace_id
                    AND e.status IN ('active','provisioning') AND ${liveMembership(sql)}))`;
            if (!row) return null;
            const record = row.authorization;
            if (record.status === 'delivering' && (row.until ?? 0) < now) {
                record.status = 'consumed';
                delete record.credential_ciphertext;
            }
            return record;
        }),

        reserveAuthorization: input => approve(db, input),
        async approveAuthorization(input) {
            return { environment_id: (await approve(db, input)).id };
        },
        denyAuthorization: (id, now) => query(db, async sql => {
            const result = await sql`UPDATE or3.connect_authorizations SET status = 'denied', updated_at = ${now}
                WHERE id = ${id} AND status = 'pending' AND expires_at > ${now}`;
            return result.count === 1;
        }),

        getEnvironmentByControlTokenHash: (hash, scope) => query(db, async sql => {
            const [row] = await sql<EnvironmentRow[]>`SELECT ${environmentRecord(sql)}
                FROM or3.connect_environments e WHERE control_token_hash = ${hash} AND user_id = ${scope.userId}
                AND workspace_id = ${scope.workspaceId} AND ${liveMembership(sql)}`;
            return row?.environment ?? null;
        }),
        listEnvironments: scope => query(db, async sql => {
            const rows = await sql<EnvironmentRow[]>`SELECT ${environmentRecord(sql)}
                FROM or3.connect_environments e WHERE user_id = ${scope.userId} AND workspace_id = ${scope.workspaceId}
                AND status = 'active' AND ${liveMembership(sql)} ORDER BY updated_at DESC, id`;
            return rows.map(row => row.environment);
        }),

        rotateAuthorizationCredential: (id, expected, replacement, now) => query(db, async sql => {
            const result = await sql`UPDATE or3.connect_authorizations
                SET credential_ciphertext = ${replacement}, updated_at = ${now}
                WHERE id = ${id} AND credential_ciphertext = ${expected}
                AND ((status = 'approved' AND expires_at > ${now}) OR (status = 'delivering' AND redeliver_until >= ${now}))`;
            return result.count === 1;
        }),
        rotateEnvironmentCredential: (id, purpose, expected, replacement, now) => query(db, async sql => {
            const field = sql(purpose === 'access' ? 'access_credential_ciphertext' : 'tunnel_secret_ciphertext');
            const result = await sql`UPDATE or3.connect_environments SET ${field} = ${replacement}, updated_at = ${now}
                WHERE id = ${id} AND status IN ('active','provisioning') AND ${field} = ${expected}`;
            return result.count === 1;
        }),

        async purgeConnectRecords(input) {
            const size = bounded(input.batchSize, 500);
            const cutoff = input.authorizationUpdatedBefore;
            return transaction(db, async tx => {
                // Unpolled requests also age out. Never delete a provisioning
                // authorization the worker still needs to finish or abandon.
                const auth = await tx`DELETE FROM or3.connect_authorizations WHERE id IN (
                    SELECT id FROM or3.connect_authorizations WHERE updated_at <= ${cutoff} AND (
                        status IN ('denied','expired','consumed')
                        OR (status IN ('pending','approved') AND expires_at <= ${cutoff})
                        OR (status = 'delivering' AND redeliver_until < ${cutoff})
                    ) ORDER BY updated_at, id LIMIT ${size} FOR UPDATE SKIP LOCKED)`;
                const env = await tx`DELETE FROM or3.connect_environments WHERE id IN (
                    SELECT id FROM or3.connect_environments WHERE status = 'revoked'
                        AND updated_at <= ${input.revokedEnvironmentUpdatedBefore}
                    ORDER BY updated_at, id LIMIT ${size} FOR UPDATE SKIP LOCKED)`;
                return { authorizations: auth.count, environments: env.count };
            });
        },
    };
}
