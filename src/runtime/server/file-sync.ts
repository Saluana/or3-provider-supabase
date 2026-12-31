import { useRuntimeConfig } from '#imports';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import type {
    CanonicalStorageQueryRequest, CanonicalStorageQueryResponse, CanonicalStorageRecord,
    SyncGatewayAdapter,
} from '~~/server/sync/gateway/types';
import { SyncWriteError } from '~~/shared/sync/prepare-sync-write';
import type { PendingOp } from '~~/shared/sync/types';
import type { Database } from './database';
import { withWorkspace } from './sync-workspace';

export const fileSchema = `
CREATE TABLE or3.upload_intents (
    id text PRIMARY KEY,
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    user_id text NOT NULL,
    provider text NOT NULL,
    hash text NOT NULL,
    mime_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 0 AND 9007199254740991),
    expires_at bigint NOT NULL,
    storage_id text
);
CREATE INDEX upload_by_hash ON or3.upload_intents(workspace_id, hash);
CREATE INDEX pending_uploads ON or3.upload_intents(workspace_id, expires_at) WHERE storage_id IS NULL;
CREATE INDEX file_metadata ON or3.records(workspace_id, deleted, pk) WHERE table_name = 'file_meta';

-- Attachments can arrive as either a JSON array or a JSON-encoded string.
CREATE FUNCTION or3.attachment_hashes(value text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
DECLARE parsed jsonb;
BEGIN
    parsed := value::jsonb;
    RETURN CASE WHEN jsonb_typeof(parsed) = 'array' THEN parsed ELSE '[]'::jsonb END;
EXCEPTION WHEN data_exception THEN RETURN '[]'::jsonb;
END;
$$;
REVOKE ALL ON FUNCTION or3.attachment_hashes(text) FROM PUBLIC;
`;

function fail(statusCode: number, statusMessage: string): never {
    throw createError({ statusCode, statusMessage });
}

function digest(value: string): string | undefined {
    if (/^(?:(?:sha256:)?[a-f0-9]{64}|(?:md5:)?[a-f0-9]{32})$/i.test(value)) {
        return value.toLowerCase().replace(/^(sha256|md5):/, '');
    }
}

function requireDigest(value: string): string {
    return digest(value) ?? fail(400, 'Invalid storage hash');
}

function validSize(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Ordinary uploads can sync provisional metadata before sending any bytes.
// Only a verified, consumed upload can give that row a downloadable identity.
export async function checkFileWrite(
    tx: TransactionSql, workspaceId: string,
    op: Pick<PendingOp, 'tableName' | 'operation' | 'pk' | 'payload'>,
) {
    if (op.tableName !== 'file_meta') return;
    const hash = digest(op.pk);
    if (!hash) throw new SyncWriteError('Invalid file digest');
    if (op.operation !== 'put') return;
    const row = op.payload as Record<string, unknown>;
    if (row.hash !== op.pk || row.deleted !== false || !validSize(row.size_bytes)) {
        throw new SyncWriteError('Invalid file metadata');
    }
    if (row.storage_id == null || row.storage_id === '') return;
    if (typeof row.storage_id !== 'string' || typeof row.storage_provider_id !== 'string' ||
        typeof row.mime_type !== 'string' || [row.storage_id, row.storage_provider_id, row.mime_type]
            .some(value => value.includes('\0'))) throw new SyncWriteError('Invalid file storage identity');
    const mime = row.mime_type.split(';', 1)[0]!.trim().toLowerCase();
    const [receipt] = await tx`
        SELECT 1 FROM or3.upload_intents
        WHERE workspace_id = ${workspaceId} AND hash = ${hash} AND provider = ${row.storage_provider_id}
          AND published AND storage_id = ${row.storage_id} AND mime_type = ${mime} AND size_bytes = ${row.size_bytes}
        LIMIT 1`;
    if (!receipt) throw new SyncWriteError('File upload has not been verified for this workspace');
}

type StorageMethods = Required<Pick<SyncGatewayAdapter,
    'reserveUploadIntent' | 'consumeUploadIntent' | 'cancelUploadIntent' | 'queryCanonicalStorage'>>;

// Only the paired Supabase gateway splits reservation, verified PUT and
// publication. Ordinary gateways consume their intent at publication.
export type Publication = { confirmUploadPublication: StorageMethods['consumeUploadIntent'] };

export function storageSync(db: Database): StorageMethods & Publication {
    return {
        reserveUploadIntent(event, input) {
            const { workspaceId, intentId, mimeType, sizeBytes, expiresAt, workspaceQuotaBytes: quota } = input;
            const hash = requireDigest(input.hash);
            const provider = useRuntimeConfig(event).storage.provider;
            return withWorkspace(db, event, workspaceId, 'write', async (tx, { userId }) => {
                const now = Math.floor(Date.now() / 1000);
                if (!intentId || !mimeType || !validSize(sizeBytes) || !Number.isSafeInteger(expiresAt) ||
                    expiresAt <= now || (quota !== undefined && (!validSize(quota) || !quota))) {
                    fail(400, 'Invalid upload intent or quota');
                }
                await tx`DELETE FROM or3.upload_intents
                    WHERE workspace_id = ${workspaceId} AND storage_id IS NULL AND expires_at <= ${now}`;
                const inserted = await tx`INSERT INTO or3.upload_intents
                    (id, workspace_id, user_id, provider, hash, mime_type, size_bytes, expires_at)
                    VALUES (${intentId}, ${workspaceId}, ${userId}, ${provider}, ${hash}, ${mimeType}, ${sizeBytes}, ${expiresAt})
                    ON CONFLICT DO NOTHING`;
                if (!inserted.count) fail(409, 'Duplicate upload intent');
                if (quota === undefined) return;
                // The workspace lock serializes admission. A quota failure rolls back the insert.
                // Consumed receipts remain chargeable after expiry and after file deletion.
                const [usage] = await tx<{ exceeded: boolean }[]>`
                    SELECT SUM(bytes) > ${quota} AS exceeded FROM (
                        SELECT MAX(size_bytes) AS bytes FROM or3.upload_intents
                        WHERE workspace_id = ${workspaceId} GROUP BY hash
                    ) AS retained`;
                if (usage?.exceeded) fail(413, 'Workspace storage quota exceeded');
            });
        },
        consumeUploadIntent(event, input) {
            const { workspaceId, intentId, storageId, sizeBytes, mimeType } = input;
            const hash = requireDigest(input.hash);
            const provider = useRuntimeConfig(event).storage.provider;
            if (!storageId || !validSize(sizeBytes)) fail(400, 'Invalid upload receipt');
            return withWorkspace(db, event, workspaceId, 'write', async (tx, { userId }) => {
                // Replaying exactly the same receipt must not extend its original expiry.
                const updated = await tx`UPDATE or3.upload_intents SET storage_id = ${storageId},
                    published = published OR provider <> 'supabase'
                    WHERE id = ${intentId} AND workspace_id = ${workspaceId} AND user_id = ${userId}
                      AND provider = ${provider} AND hash = ${hash} AND mime_type = ${mimeType}
                      AND size_bytes = ${sizeBytes} AND expires_at > ${Math.floor(Date.now() / 1000)}
                      AND (storage_id IS NULL OR storage_id = ${storageId})`;
                if (!updated.count) fail(409, 'Upload intent expired or mismatched');
            });
        },
        confirmUploadPublication(event, input) {
            const { workspaceId, intentId, storageId, sizeBytes, mimeType } = input;
            return withWorkspace(db, event, workspaceId, 'write', async (tx, { userId }) => {
                const rows = await tx`UPDATE or3.upload_intents SET published = true
                    WHERE id = ${intentId} AND workspace_id = ${workspaceId} AND user_id = ${userId}
                      AND provider = 'supabase' AND hash = ${requireDigest(input.hash)}
                      AND expires_at > ${Math.floor(Date.now() / 1000)}
                      AND storage_id = ${storageId} AND size_bytes = ${sizeBytes} AND mime_type = ${mimeType}`;
                if (!rows.count) fail(409, 'Upload publication mismatch');
            });
        },
        cancelUploadIntent(event, { workspaceId, intentId }) {
            return withWorkspace(db, event, workspaceId, 'write', async (tx, { userId }) => {
                const removed = await tx`DELETE FROM or3.upload_intents
                    WHERE id = ${intentId} AND workspace_id = ${workspaceId} AND user_id = ${userId}
                      AND storage_id IS NULL`;
                if (!removed.count) fail(409, 'Upload intent is not active');
            });
        },
        queryCanonicalStorage(event, input) {
            return withWorkspace(db, event, input.scope.workspaceId, 'read', tx => query(tx, input));
        },
    };
}

function cursorKey(cursor: string | undefined, scope: string, size: number): string[] {
    if (cursor === undefined) return Array(size).fill('');
    try {
        if (cursor.length <= 16_384) {
            const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
            if (Array.isArray(parsed) && parsed.length === size + 1 && parsed[0] === scope &&
                parsed.every(key => typeof key === 'string' && !key.includes('\0'))) return parsed.slice(1);
        }
    } catch { /* Invalid cursor. */ }
    fail(400, 'Invalid canonical storage cursor');
}

async function query(tx: TransactionSql, input: CanonicalStorageQueryRequest): Promise<CanonicalStorageQueryResponse> {
    const { kind, scope: { workspaceId } } = input;
    const hash = input.hash === undefined ? null : requireDigest(input.hash);
    const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(500, Math.floor(input.limit!))) : 100;
    const scope = JSON.stringify([workspaceId, kind, hash]);
    const after = cursorKey(input.cursor, scope, kind === 'reference_edges' ? 3 : 1);
    function page<T>(rows: T[], key: (row: T) => string[], item: (row: T) => CanonicalStorageRecord) {
        const items = rows.slice(0, limit).map(item);
        if (rows.length <= limit) return { items, hasMore: false };
        return { items, hasMore: true,
            nextCursor: Buffer.from(JSON.stringify([scope, ...key(rows[limit - 1]!)])).toString('base64url') };
    }
    if (kind === 'active_reservations') {
        const now = input.now ?? Math.floor(Date.now() / 1000);
        const rows = await tx<{ id: string; hash: string; bytes: string; expiry: string }[]>`
            SELECT MIN(id) AS id, hash, MAX(size_bytes) AS bytes, MAX(expires_at) AS expiry
            FROM or3.upload_intents i
            WHERE workspace_id = ${workspaceId} AND expires_at > ${now} AND size_bytes > 0
              AND hash > ${after[0]!} AND (${hash}::text IS NULL OR hash = ${hash})
              AND NOT EXISTS (SELECT 1 FROM or3.records r WHERE r.workspace_id = i.workspace_id
                  AND r.table_name = 'file_meta' AND NOT r.deleted
                  AND regexp_replace(lower(r.pk), '^(sha256|md5):', '') = i.hash)
            GROUP BY hash ORDER BY hash LIMIT ${limit + 1}`;
        return page(rows, r => [r.hash], r => ({ kind: 'reservation', reservationId: r.id, hash: r.hash,
            sizeBytes: Number(r.bytes), expiresAt: Number(r.expiry) }));
    }
    if (kind === 'reference_edges') {
        const rows = await tx<{ source: 'messages' | 'posts'; pk: string; hash: string }[]>`
            WITH edges AS (
                SELECT DISTINCT table_name COLLATE "C" AS source, pk COLLATE "C" AS pk,
                    regexp_replace(lower(trim(edge)), '^(sha256|md5):', '') COLLATE "C" AS hash
                FROM or3.records CROSS JOIN LATERAL
                    jsonb_array_elements_text(or3.attachment_hashes(payload->>'file_hashes')) AS attachment(edge)
                WHERE workspace_id = ${workspaceId} AND NOT deleted AND table_name IN ('messages', 'posts')
            ) SELECT * FROM edges WHERE hash ~ '^([0-9a-f]{32}|[0-9a-f]{64})$'
              AND (${hash}::text IS NULL OR hash = ${hash})
              AND (source, pk, hash) > (${after[0]!}, ${after[1]!}, ${after[2]!})
            ORDER BY source, pk, hash LIMIT ${limit + 1}`;
        return page(rows, r => [r.source, r.pk, r.hash], r => ({
            kind: 'reference', sourceTable: r.source, sourceId: r.pk, hash: r.hash,
        }));
    }
    const retained = kind === 'retained_metadata';
    if (!retained && kind !== 'live_metadata') fail(400, 'Invalid storage query');
    const rows = await tx<{ pk: string; payload: Record<string, unknown> | null; updated_at: string }[]>`
        SELECT pk, payload, updated_at FROM or3.records
        WHERE workspace_id = ${workspaceId} AND table_name = 'file_meta' AND deleted = ${retained}
          AND pk > ${after[0]!} AND (${hash}::text IS NULL OR regexp_replace(lower(pk), '^(sha256|md5):', '') = ${hash})
        ORDER BY pk LIMIT ${limit + 1}`;
    return page(rows, r => [r.pk], ({ pk, payload, updated_at }) => {
        const fileKind = payload?.kind;
        const size = payload?.size_bytes;
        const metadata = {
            hash: requireDigest(pk),
            updatedAt: Number(updated_at),
            storageId: typeof payload?.storage_id === 'string' && payload.storage_id ? payload.storage_id : undefined,
            mimeType: typeof payload?.mime_type === 'string' ? payload.mime_type : undefined,
            name: typeof payload?.name === 'string' ? payload.name : undefined,
            fileKind: fileKind === 'image' || fileKind === 'pdf' || fileKind === 'file' ? fileKind : undefined,
        } as const;
        if (retained && size === undefined) return { ...metadata, kind: 'retained_metadata' };
        if (!validSize(size)) fail(503, 'Invalid file metadata size');
        return { ...metadata, kind: retained ? 'retained_metadata' : 'metadata', sizeBytes: size };
    });
}
