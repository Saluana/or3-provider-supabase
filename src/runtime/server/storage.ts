import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createError, getHeader, type H3Event } from 'h3';
import { requireCan } from '~~/server/auth/can';
import type { StorageGatewayAdapter } from '~~/server/storage/gateway/types';
import { getActiveSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { requireStorageControl, requireStorageSession, requireStorageAdapter } from '~~/server/utils/storage/control-request';
import { requireStorageWorkspaceAccess } from '~~/server/utils/storage/workspace-access';
import { resolveLiveStorageId } from '~~/server/utils/storage/live-storage';
import type { Publication } from './file-sync';
import { storageConfig } from './config';
import { committedSize, maxBytes, objectIdentity, publish, readOriginal, verifyPrivateBucket } from './storage-objects';

type FileIdentity = ReturnType<typeof objectIdentity>;
type Grant = FileIdentity & { userId: string; expiresAt: number; syncId: string } & (
    | { op: 'upload'; intentId?: string; mimeType: string; sizeBytes: number }
    | { op: 'download'; disposition?: string }
);
const forbidden = () => createError({ statusCode: 403, statusMessage: 'Invalid or expired storage grant' });
const invalid = () => createError({ statusCode: 400, statusMessage: 'Invalid upload details' });
const unavailable = () => createError({ statusCode: 503, statusMessage: 'Storage requires compatible sync provider' });
const grantHeader = 'x-or3-storage-grant';

function signature(payload: string) {
    const { serviceKey, bucket, url } = storageConfig();
    return createHmac('sha256', serviceKey).update(JSON.stringify(['or3-storage-v1', url, bucket, payload])).digest();
}

function sign(grant: Grant) {
    const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
    return payload + '.' + signature(payload).toString('base64url');
}

function verify(token: string, op: Grant['op']): Grant {
    const [payload, mac, extra] = token.split('.');
    if (!payload || !mac || extra !== undefined) throw forbidden();
    const actual = Buffer.from(mac);
    const expected = Buffer.from(signature(payload).toString('base64url'));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw forbidden();
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Grant;
    if (grant.op !== op || grant.expiresAt <= Date.now() || grant.syncId !== syncGateway().id) throw forbidden();
    return grant;
}

function expires(ms = 300_000) {
    return Date.now() + Math.min(900_000, Math.max(1000, ms));
}

export function uploadDetails(mime: string, sizeBytes: number) {
    const mimeType = mime.split(';', 1)[0]?.trim().toLowerCase();
    if (!mimeType || !/^[\x21-\x7e]{1,255}$/.test(mimeType) ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw invalid();
    if (sizeBytes > maxBytes) throw createError({ statusCode: 413, statusMessage: 'Supabase uploads are limited to 50 MiB' });
    return { mimeType, sizeBytes };
}

function syncGateway() {
    const sync = getActiveSyncGatewayAdapter();
    if (!sync?.queryCanonicalStorage || Boolean(sync.reserveUploadIntent) !== Boolean(sync.consumeUploadIntent)) {
        throw unavailable();
    }
    return sync;
}

type Permission = 'workspace.read' | 'workspace.write' | 'workspace.settings.manage';
async function authorize(event: H3Event, workspaceId: string, permission: Permission = 'workspace.read', subject?: string) {
    const { session, userId } = await requireStorageSession(event);
    if (subject !== undefined && subject !== userId) throw forbidden();
    requireCan(session, permission, { kind: 'workspace', id: workspaceId });
    const recheck = () => requireStorageWorkspaceAccess(event, session, workspaceId, permission);
    await recheck();
    return { userId, recheck };
}

export async function openGrant<Op extends Grant['op']>(event: H3Event, op: Op) {
    requireStorageControl(event);
    if (requireStorageAdapter().id !== 'supabase') throw createError({ statusCode: 404 });
    const grant = verify(getHeader(event, grantHeader) ?? '', op) as Extract<Grant, { op: Op }>;
    const permission = op === 'upload' ? 'workspace.write' : 'workspace.read';
    const { recheck } = await authorize(event, grant.workspaceId, permission, grant.userId);
    return { grant, recheck };
}

export async function consume(event: H3Event, file: FileIdentity, mimeType: string, sizeBytes: number, intentId?: string) {
    const sync = syncGateway();
    if (Boolean(sync.consumeUploadIntent) !== Boolean(intentId)) throw unavailable();
    if (intentId) await sync.consumeUploadIntent!(event, {
        workspaceId: file.workspaceId, hash: file.hash, storageId: file.storageId, mimeType, sizeBytes, intentId,
    });
}

export async function readLive(event: H3Event, file: FileIdentity, recheck: () => Promise<void>) {
    await verifyPrivateBucket();
    const size = await committedSize(file);
    const bytes = await readOriginal(file, size);
    const live = await resolveLiveStorageId(event, file.workspaceId, file.hash);
    if (live.storageId !== file.storageId || live.sizeBytes !== size) throw createError({ statusCode: 404 });
    await recheck();
    return { bytes, live };
}

export function createStorage(): StorageGatewayAdapter {
    return {
        id: 'supabase',
        get atomicUploadQuota() { return syncGateway().capabilities?.atomicUploadQuota; },

        async presignUpload(event, input) {
            const file = objectIdentity(input.workspaceId, input.hash);
            const details = uploadDetails(input.mimeType, input.sizeBytes);
            const { userId, recheck } = await authorize(event, file.workspaceId, 'workspace.write');
            const sync = syncGateway();
            if (input.workspaceQuotaBytes !== undefined && !sync.reserveUploadIntent) throw unavailable();
            await verifyPrivateBucket();
            const expiresAt = expires(input.expiresInMs);
            const intentId = sync.reserveUploadIntent ? randomUUID() : undefined;
            if (intentId) await sync.reserveUploadIntent!(event, {
                intentId, workspaceId: file.workspaceId, hash: file.hash, ...details,
                expiresAt: Math.floor(expiresAt / 1000), workspaceQuotaBytes: input.workspaceQuotaBytes,
            });
            try {
                await recheck();
                const token = sign({ op: 'upload', userId, ...file, ...details, intentId, syncId: sync.id, expiresAt });
                return {
                    url: '/api/storage/supabase/upload', method: 'PUT', expiresAt,
                    headers: { [grantHeader]: token, 'content-type': details.mimeType },
                    // Providers without reservation support still need a signed
                    // authorization at commit. No quota is promised in this case.
                    storageId: file.storageId, intentId: intentId ?? token,
                };
            } catch (error) {
                if (intentId) await sync.cancelUploadIntent?.(event, { workspaceId: file.workspaceId, intentId }).catch(() => {});
                throw error;
            }
        },

        async commit(event, input) {
            const body = input as Record<string, unknown> | null;
            if (!body || typeof body.workspace_id !== 'string' || typeof body.hash !== 'string' ||
                typeof body.mime_type !== 'string' || typeof body.size_bytes !== 'number' ||
                typeof body.storage_id !== 'string' || body.storage_provider_id !== 'supabase' ||
                typeof body.intent_id !== 'string' || !body.intent_id) throw invalid();
            const file = objectIdentity(body.workspace_id, body.hash, body.storage_id);
            const { mimeType, sizeBytes } = uploadDetails(body.mime_type, body.size_bytes);
            const { userId, recheck } = await authorize(event, file.workspaceId, 'workspace.write');
            const paired = Boolean(syncGateway().consumeUploadIntent);
            if (!paired) {
                const grant = verify(body.intent_id, 'upload');
                if (grant.op !== 'upload' || grant.userId !== userId || grant.storageId !== file.storageId ||
                    grant.mimeType !== mimeType || grant.sizeBytes !== sizeBytes) throw forbidden();
            }
            await verifyPrivateBucket();
            await readOriginal(file, sizeBytes);
            await recheck();
            await consume(event, file, mimeType, sizeBytes, paired ? body.intent_id : undefined);
            await publish(file, sizeBytes);
            const sync = syncGateway() as ReturnType<typeof syncGateway> & Partial<Publication>;
            if (sync.id === 'postgresql') {
                if (!sync.confirmUploadPublication) throw unavailable();
                await sync.confirmUploadPublication(event, {
                    ...file, intentId: body.intent_id, sizeBytes, mimeType,
                });
            }
        },

        async presignDownload(event, input) {
            const file = objectIdentity(input.workspaceId, input.hash, input.storageId);
            const { userId, recheck } = await authorize(event, file.workspaceId);
            await verifyPrivateBucket();
            const sizeBytes = await committedSize(file);
            if (input.verifyContent) await readOriginal(file, sizeBytes);
            await recheck();
            const expiresAt = expires(input.expiresInMs);
            const token = sign({ op: 'download', ...file, userId, syncId: syncGateway().id, expiresAt, disposition: input.disposition });
            return {
                url: '/api/storage/supabase/download', method: 'GET', expiresAt,
                headers: { [grantHeader]: token }, storageId: file.storageId,
                ...(input.verifyContent ? { verifiedContent: { hash: file.hash, sizeBytes } } : {}),
            };
        },

        async readChatAttachment(event, input) {
            const file = objectIdentity(input.workspaceId, input.hash, input.storageId);
            const { recheck } = await authorize(event, file.workspaceId);
            const { bytes } = await readLive(event, file, recheck);
            return new Response(bytes);
        },

        async readBackupFile(event, input) {
            // The authorized backup snapshot also includes retained Trash.
            const file = objectIdentity(input.workspaceId, input.hash, input.storageId);
            const { recheck } = await authorize(event, file.workspaceId, 'workspace.settings.manage');
            await verifyPrivateBucket(input.signal);
            const size = await committedSize(file, input.signal);
            const bytes = await readOriginal(file, size, input.signal);
            await recheck();
            return new Response(bytes);
        },
    };
}
