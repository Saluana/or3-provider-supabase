import type { Fragment, ISql, TransactionSql } from 'postgres';
import type { ConnectStore } from '~~/server/connect/store/types';
import type { ConnectEnvironmentRecord } from '~~/server/connect/types';
import { query, transaction, type Database } from './database';

export type EnvironmentRow = { environment: ConnectEnvironmentRecord };

// A JSON projection decodes epoch milliseconds as numbers and omits null
// optional fields. Never include either of the device lookup hashes.
export function environmentRecord(sql: ISql) {
    return sql`jsonb_strip_nulls(to_jsonb(e) - 'created_at' - 'updated_at') AS environment`;
}

export function liveMembership(sql: ISql) {
    return sql`EXISTS (SELECT 1 FROM or3.workspaces w JOIN or3.members m ON m.workspace_id = w.id
        WHERE w.id = e.workspace_id AND m.user_id = e.user_id AND w.deleted_at IS NULL)`;
}

// Chat's Connect routes require workspace.read. All three membership roles
// qualify. Keep the workspace and membership stable through credential release.
export async function lockMember(tx: TransactionSql, userId: string, workspaceId: string) {
    const [workspace] = await tx`SELECT 1 FROM or3.workspaces
        WHERE id = ${workspaceId} AND deleted_at IS NULL FOR SHARE`;
    if (!workspace) return false;
    const [member] = await tx`SELECT 1 FROM or3.members
        WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR SHARE`;
    return Boolean(member);
}

// Always lock the computer before its linked authorization, including during
// polling. A failed scope/claim check must never invalidate another user's code.
async function expireDelivery(tx: TransactionSql, id: string, now: number) {
    await tx`UPDATE or3.connect_authorizations SET status = 'expired',
        credential_ciphertext = NULL, updated_at = ${now}
        WHERE environment_id = ${id} AND status IN ('provisioning','approved','delivering')`;
}

async function startCleanup(
    tx: TransactionSql, id: string, token: string, until: number, now: number, reason: string | null,
) {
    const [row] = await tx<EnvironmentRow[]>`UPDATE or3.connect_environments e
        SET status = 'revoking', access_credential_ciphertext = '', tunnel_secret_ciphertext = NULL,
            lifecycle_claim_token = ${token}, lifecycle_claimed_until = ${until},
            lifecycle_next_attempt_at = ${now}, lifecycle_error = ${reason}, updated_at = ${now}
        WHERE id = ${id} RETURNING ${environmentRecord(tx)}`;
    await expireDelivery(tx, id, now);
    return row!.environment;
}

async function finishCleanup(tx: TransactionSql, id: string, now: number, guard: Fragment) {
    const result = await tx`UPDATE or3.connect_environments e
        SET status = 'revoked', access_credential_ciphertext = '', tunnel_secret_ciphertext = NULL,
            hostname = '', tunnel_id = '', dns_record_id = '', relay_authenticator = NULL,
            lifecycle_claim_token = NULL, lifecycle_claimed_until = NULL, lifecycle_next_attempt_at = 0,
            lifecycle_error = NULL, updated_at = ${now}
        WHERE id = ${id} AND ${guard}`;
    if (!result.count) return false;
    await expireDelivery(tx, id, now);
    return true;
}

type Lifecycle = Pick<ConnectStore,
    'claimNextEnvironmentLifecycle' | 'saveEnvironmentRelayProgress' | 'completeEnvironmentProvisioning'
    | 'beginEnvironmentRevocation' | 'abandonEnvironmentProvisioning' | 'completeEnvironmentRevocation'
    | 'recordEnvironmentLifecycleFailure' | 'revokeEnvironment'>;

export function createLifecycle(db: Database): Lifecycle {
    return {
        claimNextEnvironmentLifecycle: (token, now, until) => transaction(db, async tx => {
            // The worker can clean up an orphan even after the user loses access.
            const [row] = await tx<EnvironmentRow[]>`SELECT ${environmentRecord(tx)}
                FROM or3.connect_environments e
                WHERE (status = 'active' AND (
                    (activation_claimed_at IS NULL AND activation_deadline_at <= ${now})
                    OR NOT ${liveMembership(tx)}))
                OR (status IN ('provisioning','revoking') AND lifecycle_next_attempt_at <= ${now}
                    AND (lifecycle_claimed_until IS NULL OR lifecycle_claimed_until <= ${now}))
                ORDER BY (status = 'active') DESC, CASE WHEN status = 'active' THEN activation_deadline_at END,
                    lifecycle_next_attempt_at, created_at, id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`;
            if (!row) return null;
            const e = row.environment;
            if (e.status === 'active' || (e.status === 'provisioning'
                && !await lockMember(tx, e.user_id!, e.workspace_id!))) {
                const reason = e.activation_deadline_at !== undefined && e.activation_deadline_at <= now
                    ? 'Activation deadline expired.' : 'Workspace membership unavailable.';
                return startCleanup(tx, e.id, token, until, now, reason);
            }
            const [claimed] = await tx<EnvironmentRow[]>`UPDATE or3.connect_environments e
                SET lifecycle_claim_token = ${token}, lifecycle_claimed_until = ${until}, updated_at = ${now}
                WHERE id = ${e.id} RETURNING ${environmentRecord(tx)}`;
            return claimed!.environment;
        }),

        saveEnvironmentRelayProgress: (id, status, token, progress, now) => query(db, async sql => {
            const result = await sql`UPDATE or3.connect_environments SET updated_at = ${now},
                hostname = coalesce(${progress.hostname ?? null}, hostname),
                tunnel_id = coalesce(${progress.tunnelId ?? null}, tunnel_id),
                dns_record_id = coalesce(${progress.dnsRecordId ?? null}, dns_record_id),
                relay_authenticator = coalesce(${progress.relayAuthenticator ?? null}, relay_authenticator)
                WHERE id = ${id} AND status = ${status} AND lifecycle_claim_token = ${token}
                    AND lifecycle_claimed_until > ${now}`;
            return result.count === 1;
        }),

        completeEnvironmentProvisioning: (id, token, ciphertext, now) => transaction(db, async tx => {
            const [e] = await tx<{ user_id: string; workspace_id: string; authorization_id: string }[]>`
                SELECT user_id, workspace_id, authorization_id FROM or3.connect_environments
                WHERE id = ${id} AND status = 'provisioning' AND lifecycle_claim_token = ${token}
                    AND lifecycle_claimed_until > ${now} AND provisioning_deadline_at > ${now}
                    AND hostname <> '' AND tunnel_id <> '' AND dns_record_id <> '' FOR UPDATE`;
            if (!e || !await lockMember(tx, e.user_id, e.workspace_id)) return false;
            const approved = await tx`UPDATE or3.connect_authorizations
                SET status = 'approved', credential_ciphertext = ${ciphertext}, updated_at = ${now}
                WHERE id = ${e.authorization_id} AND environment_id = ${id} AND status = 'provisioning'
                    AND approved_user_id = ${e.user_id} AND approved_workspace_id = ${e.workspace_id}
                    AND expires_at > ${now}`;
            if (!approved.count) return false;
            await tx`UPDATE or3.connect_environments SET status = 'active', tunnel_secret_ciphertext = NULL,
                lifecycle_claim_token = NULL, lifecycle_claimed_until = NULL, lifecycle_next_attempt_at = 0,
                lifecycle_error = NULL, updated_at = ${now} WHERE id = ${id}`;
            return true;
        }),

        beginEnvironmentRevocation: ({ environmentId: id, scope, claimToken, claimUntil, now }) =>
            transaction(db, async tx => {
                const [row] = await tx<EnvironmentRow[]>`SELECT ${environmentRecord(tx)}
                    FROM or3.connect_environments e WHERE id = ${id} AND user_id = ${scope.userId}
                    AND workspace_id = ${scope.workspaceId} AND status <> 'provisioning' FOR UPDATE`;
                if (!row || !await lockMember(tx, scope.userId, scope.workspaceId)) return null;
                if (row.environment.status === 'revoked' || (row.environment.lifecycle_claimed_until ?? 0) > now) {
                    return { claimed: false, environment: row.environment };
                }
                const environment = await startCleanup(tx, id, claimToken, claimUntil, now, null);
                return { claimed: true, environment };
            }),

        abandonEnvironmentProvisioning: (id, token, now) => transaction(db, async tx => {
            const [row] = await tx<{ until: number }[]>`SELECT lifecycle_claimed_until::float8 AS until
                FROM or3.connect_environments WHERE id = ${id} AND status = 'provisioning'
                AND lifecycle_claim_token = ${token} AND lifecycle_claimed_until > ${now} FOR UPDATE`;
            return row ? startCleanup(tx, id, token, row.until, now, 'Provisioning deadline expired.') : null;
        }),

        completeEnvironmentRevocation: (id, token, now) => transaction(db, tx => finishCleanup(tx, id, now,
            tx`status = 'revoking' AND lifecycle_claim_token = ${token} AND lifecycle_claimed_until > ${now}`)),

        revokeEnvironment: (id, scope, now) => transaction(db, tx => finishCleanup(tx, id, now,
            tx`user_id = ${scope.userId} AND workspace_id = ${scope.workspaceId}
                AND status <> 'revoked' AND ${liveMembership(tx)}`)),

        recordEnvironmentLifecycleFailure: (id, status, token, error, next, now) => query(db, async sql => {
            const result = await sql`UPDATE or3.connect_environments
                SET lifecycle_attempts = lifecycle_attempts + 1, lifecycle_next_attempt_at = ${next},
                    lifecycle_claim_token = NULL, lifecycle_claimed_until = NULL,
                    lifecycle_error = ${error.slice(0, 500)}, updated_at = ${now}
                WHERE id = ${id} AND status = ${status} AND lifecycle_claim_token = ${token}
                    AND lifecycle_claimed_until > ${now}`;
            return result.count === 1;
        }),
    };
}
