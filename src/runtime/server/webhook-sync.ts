import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import { emitWebhookSystemHook, getActiveWebhookRuntime } from '~~/server/utils/webhooks/runtime';
import { resolveHookEmission, type HookEmission } from '~~/server/utils/webhooks/sync-hook';
import { prepareSyncWrite } from '~~/shared/sync/prepare-sync-write';
import type { PushBatch } from '~~/shared/sync/types';
import type { Database } from './database';
import { push } from './sync-push';
import { withWorkspace } from './sync-workspace';

export async function pushWithWebhooks(db: Database, event: H3Event, batch: PushBatch) {
    const { workspaceId } = batch.scope;
    const runtime = getActiveWebhookRuntime();
    const hooks: HookEmission[] = [];
    const result = await withWorkspace(db, event, workspaceId, 'write', async (tx, ctx) => {
        if (!runtime) return push(tx, ctx, batch);
        // Snapshot existence under the workspace lock in one indexed lookup.
        // Use digests here too so malformed keys still get per-op validation.
        const keys = batch.ops
            .filter(op => ['threads', 'messages', 'posts'].includes(op.tableName) && typeof op.pk === 'string')
            .map(op => [op.tableName, createHash('sha256').update(op.pk).digest('hex')]);
        const existing = new Set<string>();
        if (keys.length) {
            const rows = await tx<{ table_name: string; pk: string }[]>`SELECT table_name, pk FROM or3.records
                WHERE workspace_id = ${workspaceId} AND (table_name, key_digest) IN (
                    SELECT name, decode(digest, 'hex') FROM (VALUES ${tx(keys)}) AS touched(name, digest)
                )`;
            for (const row of rows) existing.add(row.table_name + ':' + row.pk);
        }

        const outcome = await push(tx, ctx, batch);
        for (const [index, write] of outcome.results.entries()) {
            if (!write.success || !write.applied || write.replayed) continue;
            const raw = batch.ops[index]!;
            if (!['threads', 'messages', 'posts', 'notifications'].includes(raw.tableName)) continue;
            const op = prepareSyncWrite(raw);
            const key = op.tableName + ':' + op.pk;
            const hook = resolveHookEmission({
                op, workspaceId, userId: ctx.userId, now: Math.floor(Date.now() / 1000),
                wasExisting: existing.has(key), applied: true,
            });
            existing.add(key);
            if (hook) hooks.push(hook);
        }
        return outcome;
    });
    // Never enqueue before COMMIT or hand off to a replacement runtime.
    for (const hook of hooks) {
        if (getActiveWebhookRuntime() !== runtime) break;
        await emitWebhookSystemHook(hook.hookName, hook.payload);
    }
    return result;
}
