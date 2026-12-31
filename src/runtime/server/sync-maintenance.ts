import { createHash } from 'node:crypto';
import { createError } from 'h3';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { MAX_SYNC_GC_BATCH_SIZE, MAX_SYNC_RETENTION_SECONDS, MIN_SYNC_RETENTION_SECONDS } from '~~/shared/sync/history-gc-policy';
import { MAX_SYNC_PAYLOAD_BYTES } from '~~/shared/sync/sanitize';
import { isVisibleWorkspaceItem } from '~~/shared/posts/workspace-item';
import type { Database } from './database';
import { withWorkspace } from './sync-workspace';

type Extensions = Required<Pick<SyncGatewayAdapter, 'readDocumentPreview' | 'gcChangeLog'>>;

function preview(post: Record<string, unknown> | null, workspaceId: string, documentId: string) {
    if (!post || post.id !== documentId || post.deleted !== false || (post.post_type ?? post.postType) !== 'doc' ||
        !isVisibleWorkspaceItem({ meta: post.meta }) || typeof post.content !== 'string') return null;
    try {
        const doc = JSON.parse(post.content);
        if (doc?.type !== 'doc' || !Array.isArray(doc.content)) return null;
        let excerpt = '';
        for (const block of doc.content) {
            if (!['paragraph', 'heading'].includes(block?.type) || !Array.isArray(block.content)) continue;
            let line = '';
            for (const node of block.content) {
                if (node?.type === 'text' && typeof node.text === 'string') line += node.text.slice(0, 900 - line.length);
                if (line.length >= 900) break;
            }
            if (line.trim()) excerpt = (excerpt ? excerpt + '\n' + line : line).slice(0, 900);
            if (excerpt.length >= 900) break;
        }
        return excerpt.trim() ? { workspaceId, documentId, excerpt,
            title: typeof post.title === 'string' ? post.title.slice(0, 200) : '' } : null;
    } catch { return null; }
}

export function syncMaintenance(db: Database): Extensions {
    return {
        async readDocumentPreview(event, { workspaceId, principalId, documentId, signal }) {
            signal.throwIfAborted();
            return withWorkspace(db, event, workspaceId, 'read', async (tx, ctx) => {
                signal.throwIfAborted();
                if (principalId !== ctx.userId || documentId.includes('\0')) return null;
                const digest = createHash('sha256').update(documentId).digest();
                const [row] = await tx<{ payload: Record<string, unknown> | null }[]>`
                    SELECT CASE WHEN octet_length(payload::text) <= ${MAX_SYNC_PAYLOAD_BYTES} THEN payload END AS payload
                    FROM or3.records WHERE workspace_id=${workspaceId} AND table_name='posts' AND key_digest=${digest}
                        AND pk=${documentId} AND NOT deleted AND owner_id IS NULL`;
                signal.throwIfAborted();
                return preview(row?.payload ?? null, workspaceId, documentId);
            });
        },
        gcChangeLog(event, { scope: { workspaceId }, retentionSeconds }) {
            if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < MIN_SYNC_RETENTION_SECONDS ||
                retentionSeconds > MAX_SYNC_RETENTION_SECONDS) throw createError({ statusCode: 400 });
            return withWorkspace(db, event, workspaceId, 'maintenance', async (tx, { history, head }) => {
                // No ACKs means bootstrap by snapshot. Preserve every receipt,
                // current row, retained file and active frozen snapshot pointer.
                // Never compact a changed or unverifiable source body.
                await tx`WITH batch AS MATERIALIZED (
                    SELECT c.version FROM or3.changes c WHERE c.workspace_id=${workspaceId}
                    AND c.body IS NOT NULL AND c.body_digest IS NOT NULL
                    AND c.created_at < floor(extract(epoch FROM now())) - ${retentionSeconds}::bigint
                    AND c.version < coalesce((SELECT min(version) FROM or3.device_cursors
                        WHERE workspace_id=${workspaceId} AND history=${history}), ${head}::bigint)
                    AND NOT EXISTS (SELECT 1 FROM or3.records r WHERE r.workspace_id=c.workspace_id
                        AND (r.version=c.version OR r.payload_version=c.version))
                    AND NOT EXISTS (SELECT 1 FROM or3.snapshots s JOIN or3.snapshot_items i ON i.snapshot_id=s.id
                        WHERE s.workspace_id=c.workspace_id AND s.expires_at>now()
                        AND (i.version=c.version OR i.retained_version=c.version))
                    ORDER BY c.version LIMIT ${MAX_SYNC_GC_BATCH_SIZE}
                ) UPDATE or3.changes c SET body=NULL FROM batch b
                    WHERE c.workspace_id=${workspaceId} AND c.version=b.version
                    AND c.body_digest=sha256(convert_to(c.body,'UTF8'))`;
            });
        },
    };
}
