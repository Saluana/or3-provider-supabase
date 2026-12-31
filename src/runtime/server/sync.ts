import { createError } from 'h3';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { historyChanged } from '~~/server/utils/sync/history-incarnation';
import { isLosslessSyncIdentifier } from '~~/shared/sync/schemas';
import type { Database } from './database';
import { syncMaintenance } from './sync-maintenance';
import { jobsHistory } from './jobs-history';
import { storageSync } from './file-sync';
import { pull, snapshot, retainReaderDefect } from './sync-read';
import { withWorkspace } from './sync-workspace';
import { notifyWorkspace, workspaceWatcher } from './sync-watch';
import { pushWithWebhooks } from './webhook-sync';

export { syncSchema } from './sync-schema';

export function createSync(db: Database, url?: string): SyncGatewayAdapter {
    return {
        id: 'postgresql',
        ...storageSync(db),
        ...jobsHistory(db),
        ...syncMaintenance(db),
        capabilities: {
            backgroundGenerationHistory: 'v1',
            canonicalChatHistory: 'v1',
            projectOwnership: 'v1',
            historyIncarnation: 'v1',
            snapshotBootstrap: 'snapshot-v1',
            historyRetention: 'snapshot-v1',
            unavailableRecords: 'v1',
            workspaceItems: 'v1',
            explorer: 'v1',
            atomicUploadQuota: 'retained-v1',
            retainedStorageMetadata: 'v1',
        },
        getHistoryIncarnation(event, scope) {
            return withWorkspace(db, event, scope.workspaceId, 'read', async (_, ctx) => ctx.history);
        },
        async push(event, batch) {
            const result = await pushWithWebhooks(db, event, batch);
            if (result.results.some(r => r.success && !r.replayed)) void notifyWorkspace(db, batch.scope.workspaceId);
            return result;
        },
        retainUnavailableRecord(event, input) {
            return withWorkspace(db, event, input.scope.workspaceId, 'read', (tx, ctx) => retainReaderDefect(tx, ctx, input));
        },
        pull(event, input) {
            return withWorkspace(db, event, input.scope.workspaceId, 'read', (tx, ctx) => pull(tx, ctx, input));
        },
        snapshot(event, input) {
            return withWorkspace(db, event, input.scope.workspaceId, 'read', (tx, ctx) => snapshot(tx, ctx, input, false));
        },
        backupSnapshot(event, input) {
            return withWorkspace(db, event, input.scope.workspaceId, 'backup', (tx, ctx) => snapshot(tx, ctx, input, true));
        },
        updateCursor(event, { scope: { workspaceId }, historyIncarnation, version, deviceId }) {
            return withWorkspace(db, event, workspaceId, 'cursor', async (tx, { head, history, userId }) => {
                if (historyIncarnation !== history) historyChanged(history);
                if (!Number.isSafeInteger(version) || version < 0 || !deviceId.trim() || deviceId.length > 256 ||
                    deviceId.includes('\0') || !isLosslessSyncIdentifier(deviceId)) {
                    throw createError({ statusCode: 400, statusMessage: 'Invalid device cursor' });
                }
                if (version > head) throw createError({ statusCode: 409, statusMessage: 'Cursor exceeds workspace head' });
                const updated = await tx`INSERT INTO or3.device_cursors AS c
                    (workspace_id, user_id, device_id, history, version)
                    VALUES (${workspaceId}, ${userId}, ${deviceId}, ${history}, ${version})
                    ON CONFLICT (workspace_id, user_id, device_id) DO UPDATE
                    SET version = excluded.version, history = excluded.history
                    WHERE c.history <> excluded.history OR c.version <= excluded.version`;
                if (!updated.count) throw createError({ statusCode: 409, statusMessage: 'Device cursor cannot regress' });
            });
        },
        watchVersion: workspaceWatcher(db, url),
    };
}
