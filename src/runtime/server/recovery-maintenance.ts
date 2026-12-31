import type { Database } from './database';

/** Expire only short-lived state that already fails the provider's read/admission checks.
 * The snapshot FK cascades to page tokens. Changes, tombstones, consumed receipts,
 * workspace rows, cursors and objects have no safe expiry contract here. */
export async function expireRecoveryState(db: Database) {
    const sql = await db.ready();
    return sql.begin(async tx => {
        await tx`SET LOCAL statement_timeout = '10s'`;
        const snapshots = await tx`
            WITH expired AS MATERIALIZED (
                SELECT id FROM or3.snapshots WHERE expires_at <= now()
                ORDER BY expires_at, id LIMIT 32 FOR UPDATE SKIP LOCKED
            ) DELETE FROM or3.snapshots s USING expired e WHERE s.id = e.id AND s.expires_at <= now()`;
        const intents = await tx`
            WITH expired AS MATERIALIZED (
                SELECT id FROM or3.upload_intents
                WHERE storage_id IS NULL AND expires_at <= floor(extract(epoch FROM now()))
                ORDER BY expires_at, id LIMIT 256 FOR UPDATE SKIP LOCKED
            ) DELETE FROM or3.upload_intents i USING expired e WHERE i.id = e.id
              AND i.storage_id IS NULL AND i.expires_at <= floor(extract(epoch FROM now()))`;
        await tx`
            WITH expired AS MATERIALIZED (
                SELECT digest FROM or3.rate_limits
                WHERE expires <= floor(extract(epoch FROM now()) * 1000)
                ORDER BY expires LIMIT 4096 FOR UPDATE SKIP LOCKED
            ) DELETE FROM or3.rate_limits r USING expired e WHERE r.digest = e.digest`;
        return { snapshots: snapshots.count, intents: intents.count };
    });
}

/** Start only for enabled sync or PostgreSQL rate limits. Keep startup lazy and drain before pool close. */
export function startRecoveryMaintenance(db: Database) {
    if (process.env.OR3_CLOUD_UPDATE_VALIDATION === 'true') return async () => {};
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        running ??= expireRecoveryState(db)
            .then(() => {}, () => { console.warn('[or3-postgresql] Expiry pass failed'); })
            .finally(() => { running = undefined; });
    }, 60 * 60 * 1000);
    timer.unref();
    return async () => {
        clearInterval(timer);
        await running;
    };
}
