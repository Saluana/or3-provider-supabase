import { createHash } from 'node:crypto';
import type { PluginConnectionStore } from '~~/server/utils/plugins/connections/store/registry';
import type { StoredPluginConnection, ConnectionTestEvidence } from '~~/shared/plugins/connections/contracts';
import type { RateLimitConfig, RateLimitProvider } from '~~/server/utils/rate-limit/types';
import { query, transaction, type Database } from './database';

type ConnectionRow = { document: StoredPluginConnection };

export function pluginConnections(db: Database): PluginConnectionStore {
    return {
        list({ workspaceId, ownerUserId, pluginId }) {
            return query(db, async sql => (await sql<ConnectionRow[]>`
                SELECT document FROM or3.plugin_connections WHERE owner_id = ${ownerUserId}
                    AND workspace_id = ${workspaceId} ${pluginId === undefined ? sql`` : sql`AND plugin_id = ${pluginId}`}
                ORDER BY id`).map(row => row.document));
        },
        get(id) {
            return query(db, async sql => (await sql<ConnectionRow[]>`
                SELECT document FROM or3.plugin_connections WHERE id = ${id}`)[0]?.document ?? null);
        },
        insert(connection) {
            const { id, ownerUserId, workspaceId, pluginId, revision } = connection;
            return query(db, async sql => !!(await sql`INSERT INTO or3.plugin_connections
                (id, owner_id, workspace_id, plugin_id, revision, document)
                VALUES (${id}, ${ownerUserId}, ${workspaceId}, ${pluginId}, ${revision}, ${JSON.stringify(connection)}::text::json)
                ON CONFLICT (id) DO NOTHING`).count);
        },
        update({ id, expectedRevision, revision, secretCiphertext, scopes, label, updatedAt }) {
            return transaction(db, async tx => {
                const [row] = await tx<ConnectionRow[]>`SELECT document FROM or3.plugin_connections
                    WHERE id = ${id} AND revision = ${expectedRevision} FOR UPDATE`;
                if (!row || revision <= expectedRevision) return false;
                const document = { ...row.document, revision, updatedAt, secretCiphertext,
                    scopes: scopes ?? row.document.scopes, label: label ?? row.document.label };
                await tx`UPDATE or3.plugin_connections SET document = ${JSON.stringify(document)}::text::json,
                    revision = ${revision}, checked_at = NULL, evidence = NULL WHERE id = ${id}`;
                return true;
            });
        },
        async delete(id) {
            await query(db, async sql => sql`DELETE FROM or3.plugin_connections WHERE id = ${id}`);
        },
        getTestEvidence(id) {
            return query(db, async sql => (await sql<{ evidence: ConnectionTestEvidence | null }[]>`
                SELECT evidence FROM or3.plugin_connections WHERE id = ${id}`)[0]?.evidence ?? null);
        },
        setTestEvidence(evidence) {
            return query(db, async sql => !!(await sql`UPDATE or3.plugin_connections
                SET evidence = ${JSON.stringify(evidence)}::text::json, checked_at = ${evidence.checkedAt}
                WHERE id = ${evidence.connectionId} AND revision = ${evidence.revision}
                    AND (checked_at IS NULL OR checked_at <= ${evidence.checkedAt})`).count);
        },
    };
}

const digest = (key: string) => createHash('sha256').update(key).digest();
function valid({ windowMs, maxRequests }: RateLimitConfig) {
    return Number.isSafeInteger(windowMs) && windowMs > 0 && Number.isSafeInteger(maxRequests) && maxRequests > 0;
}
type Window = { hits: string; remaining_ms: string };

export function rateLimits(db: Database): RateLimitProvider {
    return {
        name: 'postgresql',
        async checkAndRecord(key, config) {
            if (!valid(config)) return { allowed: false, remaining: 0, retryAfterMs: 0 };
            const { maxRequests, windowMs } = config;
            // Count the first denial as a sentinel, never extend a blocked window.
            return query(db, async sql => {
                const [row] = await sql<Window[]>`WITH clock AS (
                    SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS ms
                ) INSERT INTO or3.rate_limits AS r (digest, hits, expires)
                    SELECT ${digest(key)}, 1, ms + ${windowMs}::bigint FROM clock
                    ON CONFLICT (digest) DO UPDATE SET
                        hits = CASE WHEN r.expires <= (SELECT ms FROM clock) THEN 1
                            ELSE least(r.hits + 1, ${maxRequests}::bigint + 1) END,
                        expires = CASE WHEN r.expires <= (SELECT ms FROM clock) THEN excluded.expires ELSE r.expires END
                    RETURNING hits, expires - (SELECT ms FROM clock) AS remaining_ms`;
                const remaining = maxRequests - Number(row!.hits);
                return remaining < 0 ? { allowed: false, remaining: 0, retryAfterMs: Number(row!.remaining_ms) }
                    : { allowed: true, remaining };
            });
        },
        async getStats(key, config) {
            if (!valid(config)) return { limit: 0, remaining: 0, resetMs: 0 };
            return query(db, async sql => {
                const [row] = await sql<Window[]>`SELECT hits,
                    expires - floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS remaining_ms
                    FROM or3.rate_limits WHERE digest = ${digest(key)}`;
                const limit = config.maxRequests;
                return row && Number(row.remaining_ms) > 0
                    ? { limit, remaining: Math.max(0, limit - Number(row.hits)), resetMs: Number(row.remaining_ms) }
                    : { limit, remaining: limit, resetMs: config.windowMs };
            });
        },
    };
}
