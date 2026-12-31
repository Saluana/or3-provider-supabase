// The host tests stop at the adapter boundary. Run the actual Supabase byte
// handlers to catch account changes, premature publication and corrupt replays.
import { createHash } from 'node:crypto';
import { createApp, toWebHandler, type H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expireStaging, storageAdmin } from '../src/runtime/server/storage-admin';
import { stageName } from '../src/runtime/server/storage-direct';
import { createStorage } from '../src/runtime/server/storage';
import { withTransferSlot } from '../src/runtime/server/storage-objects';
import upload from '../src/runtime/server/storage-upload.put';
import download from '../src/runtime/server/storage-download.get';

const host = vi.hoisted(() => ({
    who: 'a',
    transfers: 'standard',
    limit: 52428800,
    signedOverride: '',
    list: vi.fn(),
    removed: vi.fn(),
    paired: true,
    access: vi.fn(),
    sync: {
        id: 'postgresql', capabilities: { retainedStorageMetadata: 'v1' }, confirmUploadPublication: vi.fn(), reserveUploadIntent: vi.fn(), consumeUploadIntent: vi.fn(),
        cancelUploadIntent: vi.fn(), queryCanonicalStorage: vi.fn(),
    },
}));
vi.mock('../src/runtime/server/config', () => ({
    storageConfig: () => ({ url: 'http://127.0.0.1:9999', bucket: 'private', transfers: host.transfers, serviceKey: 'synthetic-service-key' }),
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
    host.transfers = 'standard';
    host.limit = 52428800;
    host.signedOverride = '';
    host.paired = true;
    host.access.mockResolvedValue(undefined);
    host.sync.cancelUploadIntent.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === '/storage/v1/bucket/private') return Response.json({ id: 'private', public: isPublic, file_size_limit: host.limit });
        if (path.includes('/sign/private/')) {
            const result = host.signedOverride || path.slice('/storage/v1'.length) + '?token=temporary';
            return Response.json(path.includes('/upload/sign/') ? { url: result } : { signedURL: result });
        }
        if (path === '/storage/v1/object/list/private') return Response.json(host.list(JSON.parse(String(init.body))));
        if (init.method === 'DELETE') {
            const { prefixes } = JSON.parse(String(init.body));
            host.removed(prefixes);
            for (const key of prefixes) objects.delete(key);
            return Response.json([]);
        }
        const key = path.replace(/^\/storage\/v1\/object\/(authenticated\/)?private\//, '');
        if (init.method === 'POST') {
            if (objects.has(key)) return Response.json({ statusCode: '409' }, { status: 400 });
            objects.set(key, new Uint8Array(await new Response(init.body).arrayBuffer()));
            return Response.json({});
        }
        return objects.has(key) ? new Response(objects.get(key)) : Response.json({}, { status: 404 });
    });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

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

    it('keeps bucket outages retryable while preserving missing object responses', async () => {
        const grant = await storage.presignUpload(event, input);
        const file = { ...input, storageId: grant.storageId! };
        objects.set(file.storageId, Buffer.from('abc'));
        objects.set(file.storageId + '.committed', Buffer.from('3'));
        host.sync.queryCanonicalStorage.mockResolvedValue({ items: [{ kind: 'metadata', ...file }], hasMore: false });
        const signed = await storage.presignDownload(event, file);
        const upstream = vi.spyOn(globalThis, 'fetch');
        upstream.mockResolvedValueOnce(Response.json({ statusCode: '404' }, { status: 400 }));
        expect((await transfer(signed)).status).toBe(503);
        upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
        expect((await transfer(signed)).status).toBe(503);
        expect(await (await transfer(signed)).text()).toBe('abc');
        objects.delete(file.storageId);
        expect((await transfer(signed)).status).toBe(404);
    });

    it.each(['marker', 'original'])('distinguishes bucket loss during the %s read from an absent file', async step => {
        const grant = await storage.presignUpload(event, input);
        const file = { ...input, storageId: grant.storageId! };
        objects.set(file.storageId, Buffer.from('abc'));
        objects.set(file.storageId + '.committed', Buffer.from('3'));
        host.sync.queryCanonicalStorage.mockResolvedValue({ items: [{ kind: 'metadata', ...file }], hasMore: false });
        const signed = await storage.presignDownload(event, file);
        const upstream = vi.spyOn(globalThis, 'fetch');
        const failRead = (response: Response) => {
            upstream.mockResolvedValueOnce(Response.json({ id: 'private', public: false }));
            if (step === 'original') upstream.mockResolvedValueOnce(new Response('3'));
            upstream.mockResolvedValueOnce(response);
        };

        // Explicit bucket errors stay retryable even if the bucket recovers immediately.
        failRead(Response.json({ statusCode: '404', error: 'Not Found', message: 'Bucket not found' }, { status: 400 }));
        expect((await transfer(signed)).status).toBe(503);
        failRead(Response.json({ code: 'NoSuchBucket' }, { status: 404 }));
        expect((await transfer(signed)).status).toBe(503);

        failRead(new Response(null, { status: 404 }));
        upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
        expect((await transfer(signed)).status).toBe(503);
        expect(String(upstream.mock.calls.at(-1)?.[0])).toMatch(/bucket\/private$/);
        expect(await (await transfer(signed)).text()).toBe('abc');

        objects.delete(file.storageId + (step === 'marker' ? '.committed' : ''));
        expect((await transfer(signed)).status).toBe(404);
        expect(String(upstream.mock.calls.at(-1)?.[0])).toMatch(/bucket\/private$/);
    });

    it('rejects oversized files before reserving quota or signing staging uploads', async () => {
        host.limit = 2;
        await expect(storage.presignUpload(event, { ...input, workspaceQuotaBytes: 10 }))
            .rejects.toMatchObject({ statusCode: 413 });
        host.transfers = 'direct';
        await expect(storage.presignUpload(event, input)).rejects.toMatchObject({ statusCode: 413 });
        expect(host.sync.reserveUploadIntent).not.toHaveBeenCalled();
    });

    it('rechecks the bucket limit before consuming a quota receipt', async () => {
        host.limit = 3;
        const grant = await storage.presignUpload(event, { ...input, workspaceQuotaBytes: 10 });
        host.limit = 2;
        expect((await transfer(grant, 'abc')).status).toBe(413);
        expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
        expect(objects.size).toBe(0);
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

it('rechecks a bucket limit lowered while the staged response is pending', async () => {
    host.transfers = 'direct';
    const grant = await storage.presignUpload(event, input);
    const stage = new URL(grant.url).pathname.split('/private/')[1]!;
    objects.set(stage, Buffer.from('abc'));
    const payload = {
        workspace_id: input.workspaceId, hash: input.hash, intent_id: grant.intentId,
        storage_id: grant.storageId, storage_provider_id: 'supabase', mime_type: input.mimeType, size_bytes: 3,
    };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const upstream = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (String(url).endsWith('/' + stage)) {
            started.resolve();
            await release.promise;
        }
        return upstream(url, init);
    });
    const commit = storage.commit!(event, payload);
    await started.promise;
    host.limit = 2;
    release.resolve();
    await expect(commit).rejects.toMatchObject({ statusCode: 413 });
    expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
    expect(objects.has(grant.storageId!)).toBe(false);
    expect(objects.has(grant.storageId! + '.committed')).toBe(false);
    host.limit = 3;
    await storage.commit!(event, payload);
    expect(host.sync.consumeUploadIntent).toHaveBeenCalledTimes(1);
});

it('isolates direct staging, verifies promotion and binds exact replay to the issuing user', async () => {
    host.transfers = 'direct';
    const grant = await storage.presignUpload(event, input);
    expect(grant.url).toMatch(/^http:\/\/127\.0\.0\.1:9999\/storage\/v1\/object\/upload\/sign\/private\/or3-staging\//);
    expect(JSON.stringify(grant)).not.toContain('synthetic-service-key');
    expect(grant.headers).toEqual({ 'content-type': 'application/octet-stream', 'x-upsert': 'false' });
    const stage = new URL(grant.url).pathname.split('/private/')[1]!;
    const payload = {
        workspace_id: input.workspaceId, hash: input.hash, intent_id: grant.intentId,
        storage_id: grant.storageId, storage_provider_id: 'supabase', mime_type: input.mimeType, size_bytes: 3,
    };
    const file = { ...input, disposition: 'attachment', storageId: grant.storageId };
    objects.set(stage, Buffer.from('bad'));
    await expect(storage.commit!(event, payload)).rejects.toMatchObject({ statusCode: 409 });
    expect(objects.has(grant.storageId!)).toBe(false);
    await expect(storage.presignDownload(event, file)).rejects.toMatchObject({ statusCode: 404 });
    objects.set(stage, Buffer.from('abc'));
    host.who = 'other';
    await expect(storage.commit!(event, payload)).rejects.toMatchObject({ statusCode: 403 });
    host.who = 'a';
    await expect(storage.commit!(event, { ...payload, mime_type: 'image/png' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(storage.commit!(event, { ...payload, workspace_id: 'other' })).rejects.toMatchObject({ statusCode: 404 });
    expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
    host.limit = 2;
    await expect(storage.commit!(event, payload)).rejects.toMatchObject({ statusCode: 413 });
    expect(host.sync.consumeUploadIntent).not.toHaveBeenCalled();
    host.limit = 3;
    host.sync.consumeUploadIntent.mockRejectedValueOnce(new Error('expired'));
    await expect(storage.commit!(event, payload)).rejects.toThrow('expired');
    expect(objects.has(grant.storageId!)).toBe(false);
    await storage.commit!(event, payload);
    await storage.commit!(event, payload);
    expect(host.sync.confirmUploadPublication).toHaveBeenCalledTimes(2);
    expect(host.sync.confirmUploadPublication.mock.calls[1]![1].intentId)
        .toEqual(host.sync.reserveUploadIntent.mock.calls[0]![1].intentId);
    host.sync.queryCanonicalStorage.mockResolvedValue({ items: [], hasMore: false });
    await expect(storage.presignDownload(event, file)).rejects.toMatchObject({ statusCode: 404 });
    host.sync.queryCanonicalStorage.mockResolvedValue({ items: [{ kind: 'metadata', ...file, name: 'doc/1.txt' }], hasMore: false });
    host.sync.queryCanonicalStorage.mockResolvedValueOnce({ items: [{ kind: 'metadata', ...file }], hasMore: false })
        .mockResolvedValueOnce({ items: [], hasMore: false });
    await expect(storage.presignDownload(event, file)).rejects.toMatchObject({ statusCode: 404 });
    const download = await storage.presignDownload(event, file);
    expect(download.url).toBe('http://127.0.0.1:9999/storage/v1/object/sign/private/' + grant.storageId + '?token=temporary&download=doc_1.txt');
    expect(download.expiresAt!).toBeLessThanOrEqual(Date.now() + 60000);
    expect(download.headers).toBeUndefined();
    expect((await storage.presignDownload(event, { ...file, verifyContent: true })).url).toBe('/api/storage/supabase/download');
    objects.set(grant.storageId!, Buffer.from('bad'));
    await expect(storage.commit!(event, payload)).rejects.toMatchObject({ statusCode: 409 });
    await expect(storage.presignDownload(event, { ...file, verifyContent: true })).rejects.toMatchObject({ statusCode: 409 });
    vi.spyOn(Date, 'now').mockReturnValue(grant.expiresAt! + 1);
    await expect(storage.commit!(event, payload)).rejects.toMatchObject({ statusCode: 403 });
});

it('rejects foreign signing responses, compensates holds, and uses gateway for unbounded staging or hard quotas', async () => {
    host.transfers = 'direct';
    host.signedOverride = 'https://example.invalid/other?token=fake';
    await expect(storage.presignUpload(event, input)).rejects.toMatchObject({ statusCode: 503 });
    expect(host.sync.cancelUploadIntent).toHaveBeenCalledTimes(1);
    expect((await storage.presignUpload(event, { ...input, workspaceQuotaBytes: 10 })).url).toBe('/api/storage/supabase/upload');
    host.limit = 0;
    expect((await storage.presignUpload(event, input)).url).toBe('/api/storage/supabase/upload');
    host.limit = 100_000_000;
    expect((await storage.presignUpload(event, input)).url).toBe('/api/storage/supabase/upload');
    expect(storage.externalStorageGenerations).toBeUndefined();
    expect(storage.deleteObject).toBeUndefined();
});

it('spools large transfers, then verifies backups and detects missing or changed originals', async () => {
    const bytes = 'a'.repeat(1024 * 1024 + 13);
    const details = { ...input, sizeBytes: bytes.length, hash: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
    const grant = await storage.presignUpload(event, details);
    expect((await transfer(grant, bytes)).status).toBe(200);
    const file = { ...details, storageId: grant.storageId! };
    await storage.commit!(event, {
        workspace_id: file.workspaceId, hash: file.hash, intent_id: grant.intentId,
        storage_id: file.storageId, storage_provider_id: 'supabase', mime_type: file.mimeType, size_bytes: file.sizeBytes,
    });
    host.sync.queryCanonicalStorage.mockResolvedValue({ items: [{ kind: 'metadata', ...file }], hasMore: false });
    const response = await transfer(await storage.presignDownload(event, file));
    expect((await response.text()) === bytes).toBe(true);
    expect((await (await storage.readBackupFile!(event, file)).text()) === bytes).toBe(true);
    objects.set(file.storageId, Buffer.from('short'));
    await expect(storage.readBackupFile!(event, file)).rejects.toMatchObject({ statusCode: 409 });
});

it('keeps template media private, verifies its digest and only retires a specific publication', async () => {
    const media = storage.templateMedia!;
    const a = await media.put(Buffer.from('abc'), 'text/plain');
    const b = await media.put(Buffer.from('abc'), 'text/plain');
    expect(a).not.toBe(b);
    expect(Buffer.from(await media.read(a)).toString()).toBe('abc');
    await expect(media.remove('../or3/other')).rejects.toMatchObject({ statusCode: 404 });
    await media.remove(a);
    expect(host.removed).toHaveBeenCalledWith(['or3-template/' + a]);
    objects.set('or3-template/' + b, Buffer.from('bad'));
    await expect(media.read(b)).rejects.toMatchObject({ statusCode: 409 });
    isPublic = true;
    await expect(media.remove(b)).rejects.toMatchObject({ statusCode: 503 });
    expect(objects.has('or3-template/' + b)).toBe(true);
});

it('limits cleanup to expired random staging names confirmed old by Storage', async () => {
    const old = new Date(Date.now() - 2 * 86400000);
    const expired = String(old.getTime()) + stageName().slice(13);
    const row = { id: 'synthetic', name: expired, created_at: old.toISOString() };
    host.list.mockReturnValue([row, { ...row, name: stageName() }, { ...row, name: '../or3/unsafe' },
        { ...row, name: expired.replace(/.$/, '0'), created_at: new Date().toISOString() }]);
    await expireStaging();
    expect(host.list).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'or3-staging/', limit: 250 }));
    expect(host.removed).toHaveBeenCalledWith(['or3-staging/' + expired]);
    isPublic = true;
    await expect(expireStaging()).rejects.toMatchObject({ statusCode: 503 });
    expect(host.removed).toHaveBeenCalledTimes(1);
});

it('paginates staging expiry past non-expiring prefixes and mixed pages without deleting ineligible keys', async () => {
    const now = Date.now();
    const old = new Date(now - 2 * 86400000);
    const fresh = new Date(now - 60_000);
    const makeStage = (ts: number, n: number) =>
        `${String(ts).padStart(13, '0')}-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const entries: { id: string | null; name: string; created_at: string }[] = [
        // 250 non-expiring entries sorting before valid timestamp-prefixed staging names
        ...Array.from({ length: 125 }, (_, i) => ({
            id: null, name: `00-folder-${String(i).padStart(4, '0')}`, created_at: old.toISOString(),
        })),
        ...Array.from({ length: 125 }, (_, i) => ({
            id: `nonstage-${i}`, name: `01-keep-${String(i).padStart(4, '0')}`, created_at: old.toISOString(),
        })),
        // Mixed page after offset 250: 100 fresh (old prefix but fresh created_at) + 160 expired + 5 fresh current
        ...Array.from({ length: 100 }, (_, i) => ({
            id: `clock-${i}`, name: makeStage(old.getTime() + i, i), created_at: fresh.toISOString(),
        })),
        ...Array.from({ length: 160 }, (_, i) => ({
            id: `exp-${i}`, name: makeStage(old.getTime() + 1000 + i, i), created_at: old.toISOString(),
        })),
        ...Array.from({ length: 5 }, (_, i) => ({
            id: `new-${i}`, name: makeStage(now - 1000 + i, i), created_at: fresh.toISOString(),
        })),
    ].sort((a, b) => a.name.localeCompare(b.name));
    const expectedExpired = entries
        .filter(e => e.id?.startsWith('exp-'))
        .map(e => 'or3-staging/' + e.name);
    const retained = new Map(entries.map(e => [e.name, e]));
    host.list.mockImplementation(({ offset = 0, limit = 250 }: { offset?: number; limit?: number }) =>
        [...retained.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit));
    host.removed.mockImplementation((prefixes: string[]) => {
        for (const key of prefixes) retained.delete(key.replace(/^or3-staging\//, ''));
    });

    await expireStaging();

    const deleted = host.removed.mock.calls.flatMap(call => call[0] as string[]);
    expect(deleted.sort()).toEqual(expectedExpired.sort());
    expect(retained.size).toBe(250 + 100 + 5);
    expect([...retained.values()].some(e => e.id?.startsWith('exp-'))).toBe(false);

    // Also verify back-to-back >250 expired keys and stale-list termination without duplicate deletes.
    host.list.mockClear();
    host.removed.mockClear();
    const staleRows = Array.from({ length: 260 }, (_, i) => ({
        id: `stale-${i}`, name: makeStage(old.getTime() + 5000 + i, i), created_at: old.toISOString(),
    }));
    // Simulate a lagging listing that never drops deleted rows during the same sweep.
    host.list.mockImplementation(({ offset = 0, limit = 250 }: { offset?: number; limit?: number }) =>
        staleRows.slice(offset, offset + limit));
    host.removed.mockImplementation(() => {});
    await expireStaging();
    const staleDeleted = host.removed.mock.calls.flatMap(call => call[0] as string[]);
    expect(staleDeleted).toHaveLength(260);
    expect(new Set(staleDeleted).size).toBe(260);
});

it('reports bounded partial usage without leaking keys or accepting a payload-selected workspace', async () => {
    const ctx = { enabled: true, provider: 'supabase', session: { workspace: { id: input.workspaceId } } } as
        Parameters<NonNullable<typeof storageAdmin.runAction>>[3];
    host.sync.queryCanonicalStorage.mockImplementation(async (_, { kind }) => ({
        items: kind === 'live_metadata' ? [{ kind: 'metadata', hash: input.hash, sizeBytes: 3 }] :
            kind === 'retained_metadata' ? [{ kind, hash: 'b'.repeat(64) }] : [], hasMore: false,
    }));
    host.list.mockReturnValue([{ id: 'secret-id', name: 'private-name', metadata: { size: 7 } }]);
    const result = await storageAdmin.runAction!(event, 'storage.usage', { workspaceId: 'other', limit: 1 }, ctx);
    expect(result).toMatchObject({
        canonical: { activeMetadataBytes: 3, retainedDeletedMetadataBytes: null, reservedUploadBytes: 0 },
        objectStore: { complete: false, scannedObjects: 1, objectBytes: 7 },
    });
    expect(JSON.stringify(result)).not.toContain('private-name');
    expect(host.list).toHaveBeenCalledWith(expect.objectContaining({
        prefix: 'or3/' + createHash('sha256').update(input.workspaceId).digest('hex') + '/',
    }));
    expect(host.removed).not.toHaveBeenCalled();
    await expect(storageAdmin.runAction!(event, 'storage.gc', {}, ctx)).rejects.toMatchObject({ statusCode: 400 });
});
