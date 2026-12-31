import { createError } from 'h3';
import { registerWebhookStore } from '~~/server/utils/webhooks/store/registry';
import type { WebhookRegistration, WebhookStore } from '~~/server/utils/webhooks/store/types';
import { query, transaction, type Database } from './database';
import { deliveries } from './webhook-deliveries';

export const webhookSchema = `
CREATE TABLE or3.webhooks (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    scope text NOT NULL CHECK (scope IN ('user', 'admin')),
    user_id text REFERENCES or3.users(id),
    workspace_id text,
    url text NOT NULL,
    label text NOT NULL,
    events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array'),
    custom_hooks jsonb NOT NULL CHECK (jsonb_typeof(custom_hooks) = 'array'),
    signing_secret_enc text NOT NULL,
    enabled boolean NOT NULL,
    health text NOT NULL DEFAULT 'unknown' CHECK (health IN ('unknown', 'healthy', 'failing')),
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CHECK ((scope = 'admin' AND user_id IS NULL) OR
        (scope = 'user' AND user_id IS NOT NULL AND workspace_id IS NOT NULL AND custom_hooks = '[]'))
);
CREATE INDEX webhook_owner ON or3.webhooks (scope, user_id, workspace_id);
CREATE INDEX webhook_routing ON or3.webhooks (scope, workspace_id) WHERE enabled;

CREATE TABLE or3.webhook_deliveries (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    webhook_id text NOT NULL REFERENCES or3.webhooks(id) ON DELETE CASCADE,
    event_id text NOT NULL,
    event_type text NOT NULL,
    attempt integer NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'in_flight', 'success', 'failed', 'cancelled')),
    claimed_by text,
    claimed_at bigint,
    http_status integer,
    error_message text,
    request_payload text NOT NULL,
    response_body bytea,
    duration_ms integer,
    next_retry_at bigint,
    created_at bigint NOT NULL
);
CREATE INDEX webhook_history ON or3.webhook_deliveries (webhook_id, created_at DESC, id);
CREATE INDEX webhook_due ON or3.webhook_deliveries (coalesce(next_retry_at, created_at), created_at, id)
    WHERE status = 'pending';
CREATE INDEX webhook_claims ON or3.webhook_deliveries (claimed_at) WHERE status = 'in_flight';
CREATE INDEX webhook_retention ON or3.webhook_deliveries (created_at);
`;

type Row = Omit<WebhookRegistration, 'created_at' | 'updated_at'> & { created_at: string; updated_at: string };
function registration(row: Row): WebhookRegistration {
    return { ...row, created_at: Number(row.created_at), updated_at: Number(row.updated_at) };
}

export function createWebhookStore(db: Database): WebhookStore {
    return {
        ...deliveries(db),
        registrationLimit: 'atomic-v1',
        async createWebhook(input, limit) {
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
                throw createError({ statusCode: 400, statusMessage: 'Invalid webhook registration limit' });
            }
            const { scope, user_id, workspace_id } = input;
            const row = await transaction(db, async tx => {
                // Lock even an empty scope. A separate statement after the lock
                // sees the previous creator's commit under READ COMMITTED.
                const key = scope === 'admin' ? 'admin' : JSON.stringify([user_id, workspace_id]);
                await tx`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`;
                await tx`SELECT pg_advisory_xact_lock(hashtext('or3:webhooks'), hashtext(${key}))`;
                if (limit !== undefined) {
                    const [total] = await tx<{ count: string }[]>`SELECT count(*) AS count FROM or3.webhooks
                        WHERE scope = ${scope} ${scope === 'admin' ? tx`` : tx`
                            AND user_id = ${user_id} AND workspace_id = ${workspace_id}`}`;
                    if (Number(total!.count) >= limit) return null;
                }
                const now = Date.now();
                const [created] = await tx<Row[]>`INSERT INTO or3.webhooks
                    (scope, user_id, workspace_id, url, label, events, custom_hooks,
                     signing_secret_enc, enabled, created_at, updated_at)
                    VALUES (${scope}, ${user_id}, ${workspace_id}, ${input.url}, ${input.label},
                        ${tx.json(input.events)}, ${tx.json(input.custom_hooks)}, ${input.signing_secret_enc},
                        ${input.enabled}, ${now}, ${now}) RETURNING *`;
                return registration(created!);
            });
            // Keep this API code outside the driver's sanitized error boundary.
            if (!row) throw Object.assign(new Error('Webhook limit exceeded'), { code: 'WEBHOOK_LIMIT_EXCEEDED' });
            return row;
        },
        updateWebhook: (id, patch) => query(db, async sql => {
            // Only admin filters can move. A user's quota and ownership are fixed.
            const [row] = await sql<Row[]>`UPDATE or3.webhooks SET
                health = CASE WHEN url <> ${patch.url ?? null} THEN 'unknown' ELSE health END,
                url = coalesce(${patch.url ?? null}, url), label = coalesce(${patch.label ?? null}, label),
                enabled = coalesce(${patch.enabled ?? null}, enabled),
                events = ${patch.events ? sql.json(patch.events) : sql`events`},
                custom_hooks = ${patch.custom_hooks ? sql.json(patch.custom_hooks) : sql`custom_hooks`},
                workspace_id = CASE WHEN scope = 'admin' THEN
                    ${patch.workspace_id === undefined ? sql`workspace_id` : patch.workspace_id} ELSE workspace_id END,
                updated_at = ${Date.now()} WHERE id = ${id} RETURNING *`;
            if (!row) throw createError({ statusCode: 404, statusMessage: 'Webhook not found' });
            return registration(row);
        }),
        deleteWebhook: id => query(db, async sql => {
            await sql`DELETE FROM or3.webhooks WHERE id = ${id}`;
        }),
        getWebhook: id => query(db, async sql => {
            const [row] = await sql<Row[]>`SELECT * FROM or3.webhooks WHERE id = ${id}`;
            return row ? registration(row) : null;
        }),
        listWebhooks: (userId, workspaceId) => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhooks WHERE scope = 'user'
                AND user_id = ${userId} AND workspace_id = ${workspaceId} ORDER BY created_at DESC, id`;
            return rows.map(registration);
        }),
        listAdminWebhooks: () => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhooks WHERE scope = 'admin' ORDER BY created_at DESC, id`;
            return rows.map(registration);
        }),
        listWebhooksByEvent: (event, scope, workspaceId) => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhooks WHERE enabled AND scope = ${scope}
                AND (workspace_id = ${workspaceId ?? null} OR (scope = 'admin' AND workspace_id IS NULL))
                AND events ? ${event}`;
            return rows.map(registration);
        }),
        listWebhooksByCustomHook: name => query(db, async sql => {
            const rows = await sql<Row[]>`SELECT * FROM or3.webhooks
                WHERE enabled AND scope = 'admin' AND custom_hooks ? ${name}`;
            return rows.map(registration);
        }),
        listActiveCustomHookNames: () => query(db, async sql => {
            const rows = await sql<{ name: string }[]>`SELECT DISTINCT jsonb_array_elements_text(custom_hooks) AS name
                FROM or3.webhooks WHERE enabled AND scope = 'admin' ORDER BY name`;
            return rows.map(row => row.name);
        }),
        updateWebhookHealth: (id, health) => query(db, async sql => {
            await sql`UPDATE or3.webhooks SET health = ${health}, updated_at = ${Date.now()} WHERE id = ${id}`;
        }),
        disableAllWebhooks: (userId, workspaceId) => query(db, async sql => {
            const result = await sql`UPDATE or3.webhooks SET enabled = false, updated_at = ${Date.now()}
                WHERE scope = 'user' AND user_id = ${userId} AND workspace_id = ${workspaceId} AND enabled`;
            return result.count;
        }),
    };
}

export function registerWebhooks(db: Database) {
    registerWebhookStore({ id: 'postgresql', create: () => createWebhookStore(db) });
}
