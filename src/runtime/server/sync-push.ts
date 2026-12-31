import { fingerprint } from './fingerprint';
import { createHash } from 'node:crypto';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import { hasWorkspaceItemSemantics } from '~~/shared/posts/workspace-item-capability';
import { explorerIdentityMatches, explorerMutationIdentity, hasExplorerSemantics } from '~~/shared/explorer/sync-contract';
import { requireWorkspaceItemCapability } from '~~/server/utils/sync/workspace-item-capability';
import { requireExplorerCapability } from '~~/server/utils/sync/explorer-capability';
import { historyChanged } from '~~/server/utils/sync/history-incarnation';
import { prepareSyncWrite, SyncWriteError, type SyncWriteInput } from '~~/shared/sync/prepare-sync-write';
import { incomingRevisionWins } from '~~/shared/sync/revision';
import { isLosslessSyncIdentifier, MAX_SYNC_RESPONSE_BYTES } from '~~/shared/sync/schemas';
import type { PendingOp, PushBatch, PushResult, PushWinner, SnapshotRevision, SyncChange } from '~~/shared/sync/types';
import { checkFileWrite } from './file-sync';
import { checkedVersion, type WorkspaceContext } from './sync-workspace';

type Result = PushResult['results'][number];
interface RecordState {
    pk: string;
    revision: SnapshotRevision;
    payload: Record<string, unknown> | null;
    deleted: boolean;
    updated_at: string;
    owner_id: string | null;
}

function winner(current: RecordState): PushWinner {
    if (current.deleted) {
        return { kind: 'delete', revision: current.revision, serverDeletedAt: Number(current.updated_at) };
    }
    if (!current.payload) throw createError({ statusCode: 503, statusMessage: 'Missing canonical payload' });
    return { kind: 'put', revision: current.revision, payload: current.payload };
}

function validateCapabilities(batch: PushBatch, op: SyncWriteInput, stored: unknown) {
    const { tableName, pk, operation, payload } = op;
    if (hasWorkspaceItemSemantics(tableName, payload) || hasWorkspaceItemSemantics(tableName, stored)) {
        requireWorkspaceItemCapability(batch.workspaceItemCapability);
    }
    if (hasExplorerSemantics(tableName, pk, payload) || hasExplorerSemantics(tableName, pk, stored)) {
        requireExplorerCapability(batch.explorerCapability);
        const identity = explorerMutationIdentity(tableName, pk, operation, payload, stored);
        const incoming = identity.incoming;
        if (!identity.valid || (incoming && !explorerIdentityMatches(pk, incoming,
            incoming.hashInput && createHash('sha256').update(incoming.hashInput).digest('hex')))) {
            throw new SyncWriteError('Invalid workspace folder record');
        }
    }
}

async function applyOperation(
    tx: TransactionSql, context: WorkspaceContext, batch: PushBatch, raw: PendingOp,
): Promise<Result> {
    const { workspaceId } = batch.scope;
    const { userId } = context;
    const prepared = prepareSyncWrite(raw);
    const { stamp, tableName, pk, operation } = prepared;
    const { opId, clock, hlc } = stamp;
    const revision = { clock, hlc, opId };
    const payload = prepared.payload as Record<string, unknown> | undefined;
    const key = tableName === 'file_meta' ? 'hash' : 'id';
    if (payload && ('_id' in payload || ('workspace_id' in payload && payload.workspace_id !== workspaceId)
        || (key in payload && payload[key] !== pk))) {
        throw new SyncWriteError('Invalid workspace or record identity');
    }
    if (pk.includes('\0') || !isLosslessSyncIdentifier(hlc) || hlc.includes('\0')) {
        throw new SyncWriteError('Invalid PostgreSQL record key or revision');
    }
    // PostgreSQL B-tree entries cannot hold every admitted 1024-character
    // UTF-8 key. Index the digest but always verify the full key too.
    const digest = createHash('sha256').update(pk).digest();
    const [current] = await tx<RecordState[]>`
        SELECT pk, revision, payload, deleted, updated_at, owner_id FROM or3.records
        WHERE workspace_id = ${workspaceId} AND table_name = ${tableName} AND key_digest = ${digest}`;
    if (current && current.pk !== pk) throw createError({ statusCode: 409, statusMessage: 'Record identity conflict' });
    const owner = tableName === 'notifications' ? userId : null;
    if (owner && ((payload?.user_id !== undefined && payload.user_id !== userId)
        || (current && current.owner_id !== userId) || (!current && operation === 'delete'))) {
        return { opId, success: false, errorCode: 'UNAUTHORIZED', error: 'Notification owner mismatch' };
    }
    validateCapabilities(batch, prepared, current?.payload);
    const op = prepareSyncWrite({
        ...prepared,
        payload: operation === 'put' ? { ...payload, clock, hlc, op_id: opId }
            : owner ? { ...payload, user_id: owner } : payload,
    });
    const intent = fingerprint(op);
    const [receipt] = await tx<{ version: string; fingerprint: string }[]>`
        SELECT version, fingerprint FROM or3.changes WHERE workspace_id = ${workspaceId} AND op_id = ${opId}`;
    if (receipt) {
        if (receipt.fingerprint !== intent) {
            return { opId, success: false, errorCode: 'CONFLICT', error: 'Conflicting operation ID' };
        }
        if (!current) throw createError({ statusCode: 503, statusMessage: 'Missing canonical record' });
        const applied = current.revision.opId === opId;
        return { opId, success: true, serverVersion: checkedVersion(receipt.version), replayed: true,
            applied, ...(!applied && { winner: winner(current) }) };
    }
    const applied = !current || incomingRevisionWins(revision, current.revision);
    // Even losing revisions are replicated, so verify file pointers before
    // admitting them to the log. A receipt replay never consumes another intent.
    if (tableName === 'file_meta') await checkFileWrite(tx, workspaceId, op);
    const serverVersion = checkedVersion(context.head + 1);
    const change: SyncChange = { serverVersion, tableName, pk, op: operation, payload: op.payload, stamp };
    const now = Math.floor(Date.now() / 1000);
    // The log retains the exact JSON encoding and every admitted operation,
    // including losing revisions. Only winners replace the materialized state.
    await tx`INSERT INTO or3.changes (workspace_id, version, op_id, fingerprint, body, owner_id, created_at)
        VALUES (${workspaceId}, ${serverVersion}, ${opId}, ${intent}, ${JSON.stringify(change)}, ${owner}, ${now})`;
    context.head = serverVersion;
    if (!applied && current) {
        return { opId, success: true, serverVersion, applied: false, winner: winner(current) };
    }
    const deleted = operation === 'delete';
    await tx`INSERT INTO or3.records AS r (workspace_id, table_name, pk, key_digest,
            version, payload_version, revision, payload, deleted, updated_at, owner_id)
        VALUES (${workspaceId}, ${tableName}, ${pk}, ${digest}, ${serverVersion},
            ${deleted ? null : serverVersion}, ${tx.json(revision)},
            ${deleted ? null : JSON.stringify(op.payload)}::text::json, ${deleted}, ${now}, ${owner})
        ON CONFLICT (workspace_id, table_name, key_digest) DO UPDATE
        SET version = excluded.version, revision = excluded.revision,
            payload_version = CASE WHEN excluded.deleted THEN r.payload_version ELSE excluded.payload_version END,
            payload = CASE WHEN excluded.deleted THEN r.payload ELSE excluded.payload END,
            deleted = excluded.deleted, updated_at = excluded.updated_at`;
    return { opId, success: true, serverVersion, applied: true };
}

export async function push(
    tx: TransactionSql, context: WorkspaceContext, batch: PushBatch,
): Promise<PushResult> {
    if (batch.historyIncarnation !== context.history) historyChanged(context.history);
    const ids = new Set(batch.ops.map(op => op.stamp.opId));
    if (ids.size !== batch.ops.length) throw createError({ statusCode: 400, statusMessage: 'Duplicate operation ID' });
    const initial = context.head;
    const results: Result[] = [];
    let bytes = 1024;
    for (const op of batch.ops) {
        let result: Result;
        try {
            result = await applyOperation(tx, context, batch, op);
        } catch (error) {
            if (!(error instanceof SyncWriteError)) throw error;
            result = { opId: op.stamp.opId, success: false, errorCode: error.code, error: error.message };
        }
        bytes += Buffer.byteLength(JSON.stringify(result)) + 1;
        if (bytes > MAX_SYNC_RESPONSE_BYTES) throw createError({ statusCode: 413, statusMessage: 'Split sync push batch' });
        results.push(result);
    }
    if (initial !== context.head) {
        await tx`UPDATE or3.workspaces SET head = ${context.head} WHERE id = ${batch.scope.workspaceId}`;
    }
    return { historyIncarnation: context.history, results, serverVersion: context.head };
}
