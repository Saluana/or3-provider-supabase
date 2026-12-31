import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

// All three clients must advertise the same wire capabilities.
export function syncScope(workspaceId) {
    return {
        scope: { workspaceId }, historyIncarnationCapability: 'incarnation-v1',
        fileKindCapability: 'v1', workspaceItemCapability: 'v1', explorerCapability: 'v1',
        unavailableRecordCapability: 'unavailable-v1', storedRecordCapability: 'stored-record-v1',
    };
}

// The unit fixture cannot exercise Nitro routing, quota receipts or Supabase's
// object API. The caller owns the disposable stack and authenticated cookie jar.
export async function verifyStorage({ request, workspaceId, historyIncarnation, provider, direct = false }) {
    // Exercise the disk-backed integrity path in the direct-transfer fixture.
    const bytes = direct ? Buffer.alloc(1024 * 1024 + 17, randomUUID()) : Buffer.from('OR3 local file ' + randomUUID());
    const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const control = {
        workspace_id: workspaceId, hash, size_bytes: bytes.length,
        mime_type: 'text/plain', file_kind_capability: 'v1',
    };
    async function post(path, body, expected = 200) {
        const response = await request(path, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, expected, path + ' returned HTTP ' + response.status);
        if (expected === 200) return response.json();
        await response.body?.cancel();
    }

    await post('/api/storage/presign-upload', { ...control, workspace_id: randomUUID() }, 403);
    const grant = await post('/api/storage/presign-upload', control);
    if (direct) {
        assert.ok(new URL(grant.url).pathname.includes('/object/upload/sign/') && grant.intentId && grant.method === 'PUT',
            'Expected direct, private staging PUT');
    } else if (provider === 'supabase') assert.ok(grant.url === '/api/storage/supabase/upload' && grant.method === 'PUT' &&
        grant.headers?.['x-or3-storage-grant'] && grant.intentId && grant.storageId, 'Missing upload grant');
    const put = async (body, expected) => {
        const response = await request(grant.url, { method: grant.method, headers: grant.headers ?? { 'content-type': control.mime_type }, body });
        assert.equal(response.status, expected, 'Storage PUT returned HTTP ' + response.status);
        await response.body?.cancel();
    };
    if (provider === 'supabase' && !direct) await put(Buffer.alloc(bytes.length), 400);
    await put(bytes, 200);
    const metadata = {
        hash, size_bytes: bytes.length, mime_type: control.mime_type, name: 'synthetic.txt',
        kind: 'file', storage_provider_id: provider, storage_id: grant.storageId,
    };
    const commit = { ...control, ...metadata, intent_id: grant.intentId };
    await post('/api/storage/commit', commit);
    await post('/api/storage/commit', commit);

    const now = Math.floor(Date.now() / 1000);
    const push = await post('/api/sync/push', {
        ...syncScope(workspaceId), historyIncarnation,
        ops: [{
            id: randomUUID(), tableName: 'file_meta', pk: hash, operation: 'put',
            payload: { ...metadata, clock: 1, created_at: now, updated_at: now, deleted: false },
            stamp: { opId: randomUUID(), clock: 1, hlc: String(now), deviceId: 'storage-http' },
            status: 'pending', attempts: 0, createdAt: now,
        }],
    });
    assert.equal(push.results[0]?.success, true, 'Sync refused verified file metadata');
    const lookup = {
        workspace_id: workspaceId, hash, storage_id: grant.storageId, file_kind_capability: 'v1', verify_content: true,
    };
    await post('/api/storage/presign-download', { ...lookup, workspace_id: randomUUID() }, 403);
    const signed = await post('/api/storage/presign-download', lookup);
    if (provider === 'supabase') assert.ok(signed.url === '/api/storage/supabase/download' && signed.method === 'GET' &&
        signed.storageId === grant.storageId && signed.verifiedContent?.hash === hash &&
        signed.verifiedContent.sizeBytes === bytes.length, 'Invalid download proof');
    const response = await request(signed.url, { method: signed.method, headers: signed.headers });
    assert.equal(response.status, 200, 'Storage GET returned HTTP ' + response.status);
    if (provider === 'supabase') assert.ok(response.headers.get('content-disposition')?.startsWith('attachment;'));
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), 'Storage GET changed file bytes');
    if (direct) {
        const link = await post('/api/storage/presign-download', { ...lookup, verify_content: false, disposition: 'attachment' });
        assert.ok(new URL(link.url).pathname.includes('/object/sign/') && link.method === 'GET');
        const get = await request(link.url);
        assert.ok(get.ok && get.headers.get('content-disposition')?.startsWith('attachment'));
        assert.ok(Buffer.from(await get.arrayBuffer()).equals(bytes));
        const bad = await post('/api/storage/presign-upload', { ...control, hash: 'sha256:' + 'a'.repeat(64) });
        const result = await request(bad.url, { method: 'PUT', headers: bad.headers, body: bytes });
        assert.ok(result.ok);
        await result.body?.cancel();
        await post('/api/storage/commit', { ...commit, hash: 'sha256:' + 'a'.repeat(64),
            intent_id: bad.intentId, storage_id: bad.storageId }, 409);
        console.log('Verified direct PUT, attachment download and rejected corrupt staging bytes');
    }
    return { hash, storageId: grant.storageId, bytes };
}
