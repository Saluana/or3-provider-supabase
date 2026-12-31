import type { WebhookDeliveryLog, WebhookStore } from '~~/server/utils/webhooks/store/types';
import { query, type Database } from './database';

type Row = Omit<WebhookDeliveryLog, 'created_at' | 'claimed_at' | 'next_retry_at' | 'response_body'> & {
    created_at: string; claimed_at: string | null; next_retry_at: string | null; response_body: Buffer | null;
};

function delivery(row: Row): WebhookDeliveryLog {
    return {
        ...row,
        created_at: Number(row.created_at),
        claimed_at: row.claimed_at === null ? null : Number(row.claimed_at),
        next_retry_at: row.next_retry_at === null ? null : Number(row.next_retry_at),
        response_body: row.response_body?.toString('utf8') ?? null,
    };
}

// A receiver may include NUL in its response. PostgreSQL text would reject
// the settlement, leaving a successful delivery eligible for another attempt.
const response = (body: string | null) => body === null ? null : Buffer.from(body);

export function deliveries(db: Database) {
    return {
        createDeliveryLog: log => query(db, async sql => {
            const [row] = await sql<Row[]>`INSERT INTO or3.webhook_deliveries
                (webhook_id, event_id, event_type, attempt, status, claimed_by, claimed_at,
                 http_status, error_message, request_payload, response_body, duration_ms, next_retry_at, created_at)
                VALUES (${log.webhook_id}, ${log.event_id}, ${log.event_type}, ${log.attempt}, ${log.status},
                    ${log.claimed_by}, ${log.claimed_at}, ${log.http_status}, ${log.error_message},
                    ${log.request_payload}, ${response(log.response_body)}, ${log.duration_ms},
                    ${log.next_retry_at}, ${log.created_at}) RETURNING *`;
            return delivery(row!);
        }),
        updateDeliveryLog: (id, patch) => query(db, async sql => {
            // Preserve omitted fields and allow explicit NULL. A late worker
            // cannot requeue a cancelled or already settled delivery.
            const changes = {
                ...(patch.status !== undefined && { status: patch.status }),
                ...(patch.status && patch.status !== 'in_flight' && { claimed_at: null, claimed_by: null }),
                ...(patch.attempt !== undefined && { attempt: patch.attempt }),
                ...(patch.http_status !== undefined && { http_status: patch.http_status }),
                ...(patch.error_message !== undefined && { error_message: patch.error_message }),
                ...(patch.response_body !== undefined && { response_body: response(patch.response_body) }),
                ...(patch.duration_ms !== undefined && { duration_ms: patch.duration_ms }),
                ...(patch.next_retry_at !== undefined && { next_retry_at: patch.next_retry_at }),
            };
            if (!Object.keys(changes).length) return;
            await sql`UPDATE or3.webhook_deliveries SET ${sql(changes)} WHERE id = ${id}
                AND (status IN ('pending', 'in_flight') OR status = ${patch.status ?? sql`status`})`;
        }),
        getDeliveryLogs: (webhookId, since) => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhook_deliveries
                WHERE webhook_id = ${webhookId} AND created_at >= ${since} ORDER BY created_at DESC, id`;
            return rows.map(delivery);
        }),
        getRecentTerminalDeliveries: (webhookId, limit) => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhook_deliveries
                WHERE webhook_id = ${webhookId} AND status IN ('success', 'failed')
                ORDER BY created_at DESC, id LIMIT ${Math.max(1, Math.floor(limit))}`;
            return rows.map(delivery);
        }),
        claimPendingDeliveries: (workerId, limit) => query(db, async sql => {
            const now = Date.now();
            const rows = await sql<Row[]>`WITH due AS (
                SELECT id FROM or3.webhook_deliveries
                WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ${now})
                ORDER BY coalesce(next_retry_at, created_at), created_at, id
                LIMIT ${Math.max(0, Math.floor(limit))} FOR UPDATE SKIP LOCKED
            ), claimed AS (
                UPDATE or3.webhook_deliveries d SET status = 'in_flight', claimed_by = ${workerId}, claimed_at = ${now}
                FROM due WHERE d.id = due.id RETURNING d.*
            ) SELECT * FROM claimed ORDER BY coalesce(next_retry_at, created_at), created_at, id`;
            return rows.map(delivery);
        }),
        resetStaleInFlightDeliveries: olderThanMs => query(db, async sql => {
            const cutoff = Date.now() - Math.max(0, Math.floor(olderThanMs));
            const result = await sql`UPDATE or3.webhook_deliveries
                SET status = 'pending', claimed_by = NULL, claimed_at = NULL
                WHERE status = 'in_flight' AND claimed_at < ${cutoff}`;
            return result.count;
        }),
        cancelDeliveriesByWebhook: webhookId => query(db, async sql => {
            const result = await sql`UPDATE or3.webhook_deliveries
                SET status = 'cancelled', claimed_by = NULL, claimed_at = NULL, next_retry_at = NULL
                WHERE webhook_id = ${webhookId} AND status IN ('pending', 'in_flight')`;
            return result.count;
        }),
        deleteDeliveryLogsByWebhook: webhookId => query(db, async sql => {
            const result = await sql`DELETE FROM or3.webhook_deliveries WHERE webhook_id = ${webhookId}`;
            return result.count;
        }),
        purgeExpiredLogs: beforeTimestamp => query(db, async sql => {
            const result = await sql`DELETE FROM or3.webhook_deliveries WHERE created_at < ${beforeTimestamp}`;
            return result.count;
        }),
    } satisfies Partial<WebhookStore>;
}
