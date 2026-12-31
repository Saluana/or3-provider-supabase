// The host tests stop at the adapter boundary. Run the actual Supabase byte
// handlers to catch account changes, premature publication and corrupt replays.
import { createHash } from 'node:crypto';
import { createApp, toWebHandler, type H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStorage } from '../src/runtime/server/storage';
import { withTransferSlot } from '../src/runtime/server/storage-objects';
import upload from '../src/runtime/server/storage-upload.put';
import download from '../src/runtime/server/storage-download.get';

const host = vi.hoisted(() => ({
    who: 'a',
    paired: true,
    access: vi.fn(),
    sync: {
        id: 'postgresql', confirmUploadPublication: vi.fn(), reserveUploadIntent: vi.fn(), consumeUploadIntent: vi.fn(),
        cancelUploadIntent: vi.fn(), queryCanonicalStorage: vi.fn(),
    },
}));
vi.mock('../src/runtime/server/config', () => ({
    storageConfig: () => ({ url: 'http://127.0.0.1:9999', bucket: 'private', serviceKey: 'synthetic-service-key' }),
}));
vi.mock('~~/server/auth/can', () => ({ requireCan: vi.fn() }));
vi.mock('~~/server/utils/security/mutation-guard', () => ({ requireMutationOrigin: vi.fn() }));
vi.mock('~~/server/utils/storage/control-request', () => ({
    requireStorageControl: vi.fn(), requireStorageAdapter: () => ({ id: 'supabase' }),
    requireStorageSession: () => ({ session: {}, userId: host.who }),
}));
vi.mock('~~/server/utils/storage/workspace-access', () => ({ requireStorageWorkspaceAccess: host.access }));
vi.mock('~~/server/sync/gateway/registry', () => ({
    getActiveSyncGatewayAdapter: () => host.paired ? host.sync : {
        id: 'convex', queryCanonicalStorage: host.sync.queryCanonicalStorage,
    },
}));

const handler = toWebHandler(createApp().use('/api/storage/supabase/upload', upload)
    .use('/api/storage/supabase/download', download));
const event = {} as H3Event;
const input = {
    workspaceId: 'workspace-1', hash: 'sha256:' + createHash('sha256').update('abc').digest('hex'),
    mimeType: 'text/plain', sizeBytes: 3,
};
const storage = createStorage();
const objects = new Map<string, Uint8Array<ArrayBuffer>>();
let isPublic = false;
function transfer(grant: { url: string; method?: string; headers?: Record<string, string> }, body?: string) {
    return handler(new Request('http://localhost' + grant.url, { headers: grant.headers, method: grant.method, body }));
}

beforeEach(() => {
    vi.clearAllMocks();
    objects.clear();
    isPublic = false;
    host.who = 'a';
    host.paired = true;
    host.access.mockResolvedValue(undefined);
    host.sync.cancelUploadIntent.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === '/storage/v1/bucket/private') return Response.json({ id: 'private', public: isPublic });
        const key = path.replace(/^\/storage\/v1\/object\/(authenticated\/)?private\//, '');
        if (init.method === 'POST') {
            if (objects.has(key)) return Response.json({ statusCode: '409' }, { status: 400 });
            objects.set(key, init.body as Uint8Array<ArrayBuffer>);
            return Response.json({});
        }
        return objects.has(key) ? new Response(objects.get(key)) : Response.json({}, { status: 404 });
    });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('private storage gateway', () => {
    it('binds both transfers to the original account and exposes only committed, verified bytes', async () => {
        const grant = await storage.presignUpload(event, input);
        expect(JSON.stringify(grant)).not.toContain('synthetic-service-key');
        const file = { ...input, storageId: grant.storageId! };
        host.who = 'other';
        expect((await transfer(grant, 'abc')).status).toBe(403);
        host.who = 'a';
        expect((await transfer({ ...grant, headers: {
            ...grant.headers, 'x-or3-storage-grant': grant.headers!['x-or3-storage-grant'] + '!',
        } }, 'abc')).status).toBe(403);
        expect((await transfer(grant, 'abd')).status).toBe(400);
        expect((await transfer(grant, 'abcd')).status).toBe(413);
        expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
        expect((await transfer(grant, 'abc')).status).toBe(200);
        expect((await transfer(grant, 'abc')).status).toBe(200);
        await expect(storage.presignDownload(event, file)).rejects.toMatchObject({ statusCode: 404 });
        const body = {
            workspace_id: file.workspaceId, hash: file.hash, intent_id: grant.intentId,
            storage_id: file.storageId, storage_provider_id: 'supabase', mime_type: file.mimeType, size_bytes: 3,
        };
        await storage.commit!(event, body);
        await storage.commit!(event, body);
        await expect(storage.readBackupFile!(event, { ...file, workspaceId: 'workspace-2' }))
            .rejects.toMatchObject({ statusCode: 404 });
        host.sync.queryCanonicalStorage.mockResolvedValue({ items: [{ kind: 'metadata', ...file }], hasMore: false });
        const signed = await storage.presignDownload(event, file);
        host.who = 'other';
        expect((await transfer(signed)).status).toBe(403);
        host.who = 'a';
        const response = await transfer(signed);
        expect(response.headers.get('content-type')).toBe('application/octet-stream');
        expect(await response.text()).toBe('abc');
        host.sync.queryCanonicalStorage.mockResolvedValue({ items: [], hasMore: false });
        expect((await transfer(signed)).status).toBe(404);
        expect(await (await storage.readBackupFile!(event, file)).text()).toBe('abc');
        objects.set(file.storageId, Buffer.from('bad'));
        await expect(storage.commit!(event, body)).rejects.toMatchObject({ statusCode: 409 });
        await expect(storage.readBackupFile!(event, file)).rejects.toMatchObject({ statusCode: 409 });
    });

    it('refuses public buckets and compensates a failed post-reservation authorization', async () => {
        isPublic = true;
        await expect(storage.presignUpload(event, input)).rejects.toMatchObject({ statusCode: 503 });
        expect(host.sync.reserveUploadIntent).not.toHaveBeenCalled();
        isPublic = false;
        host.access.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'));
        await expect(storage.presignUpload(event, input)).rejects.toThrow('revoked');
        expect(host.sync.cancelUploadIntent).toHaveBeenCalledWith(event, {
            workspaceId: input.workspaceId, intentId: host.sync.reserveUploadIntent.mock.calls[0]![1].intentId,
        });
    });

    it('requires an exact signed commit without paired intents and refuses unsupported hard quotas', async () => {
        host.paired = false;
        await expect(storage.presignUpload(event, { ...input, workspaceQuotaBytes: 10 }))
            .rejects.toMatchObject({ statusCode: 503 });
        const grant = await storage.presignUpload(event, input);
        expect((await transfer(grant, 'abc')).status).toBe(200);
        const body = {
            workspace_id: input.workspaceId, hash: input.hash, intent_id: grant.intentId,
            storage_id: grant.storageId, storage_provider_id: 'supabase', mime_type: input.mimeType, size_bytes: 3,
        };
        await expect(storage.commit!(event, { ...body, size_bytes: 4 })).rejects.toMatchObject({ statusCode: 403 });
        await storage.commit!(event, body);
        expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
    });
});

it('bounds transfer buffering and releases slots after failure', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const slots = Array.from({ length: 4 }, () => withTransferSlot(() => pending));
    try {
        await expect(withTransferSlot(async () => true)).rejects.toMatchObject({ statusCode: 503 });
    } finally {
        finish();
        await Promise.all(slots);
    }
    for (let n = 0; n < 4; n++) {
        await expect(withTransferSlot(async () => { throw Error('interrupted'); })).rejects.toThrow('interrupted');
    }
    await expect(withTransferSlot(async () => true)).resolves.toBe(true);
});
