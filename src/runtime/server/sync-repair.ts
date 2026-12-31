import { createError, type H3Event } from 'h3';
import type { Database } from './database';
import { historyChanged } from '~~/server/utils/sync/history-incarnation';
import { SnapshotRevisionSchema } from '~~/shared/sync/schemas';
import type { PushBatch } from '~~/shared/sync/types';
import { withWorkspace } from './sync-workspace';
import { push } from './sync-push';
import { notifyWorkspace } from './sync-watch';

function changed(): never {
    throw createError({ statusCode: 409, statusMessage: 'Review sync evidence again' });
}

/** Trusted operator entry point only. Never synthesize an edit from a damaged
 * payload, bump an unknown clock, or replay old evidence over a new winner. */
export async function repairUnavailableRecord(
    db: Database, event: H3Event, evidenceRef: string, reviewed: PushBatch,
) {
    const { workspaceId } = reviewed.scope;
    const result = await withWorkspace(db, event, workspaceId, 'maintenance', async (tx, ctx) => {
        if (reviewed.historyIncarnation !== ctx.history) historyChanged(ctx.history);
        const op = reviewed.ops[0];
        if (!op || reviewed.ops.length !== 1) changed();
        const [e] = await tx`SELECT e.version,e.op_id,e.operation,r.version AS current_version,r.revision,
            r.deleted, e.digest=sha256(convert_to(c.body,'UTF8')) AS unchanged
            FROM or3.sync_evidence e
            JOIN or3.changes c ON c.workspace_id=e.workspace_id AND c.version=e.version
                AND c.op_id=e.op_id AND c.table_name=e.table_name AND c.pk=e.pk
                AND c.owner_id IS NOT DISTINCT FROM e.owner_id
            JOIN or3.records r ON r.workspace_id=e.workspace_id AND r.table_name=e.table_name AND r.pk=e.pk
                AND r.owner_id IS NOT DISTINCT FROM e.owner_id
            WHERE e.id=${evidenceRef} AND e.workspace_id=${workspaceId} AND e.history=${ctx.history}
                AND e.table_name=${op.tableName} AND e.pk=${op.pk} AND e.resolved_at IS NULL
                AND (e.owner_id IS NULL OR e.owner_id=${ctx.userId}) FOR UPDATE OF e`;
        if (!e) changed();
        const revision = SnapshotRevisionSchema.safeParse(e.revision);
        if (!revision.success) changed();
        const superseded = e.current_version !== e.version;
        if (!superseded) {
            if (!e.unchanged || revision.data.opId !== e.op_id || e.operation !== (e.deleted ? 'delete' : 'put')
                || op.stamp.clock <= revision.data.clock || op.stamp.opId === e.op_id) changed();
            const outcome = await push(tx, ctx, reviewed, e.version);
            const write = outcome.results[0];
            if (!write?.success || !write.applied || write.replayed) changed();
        }
        await tx`UPDATE or3.sync_evidence SET resolved_at=now() WHERE id=${evidenceRef}`;
        return { superseded, serverVersion: ctx.head };
    });
    if (!result.superseded) void notifyWorkspace(db, workspaceId);
    return result;
}
