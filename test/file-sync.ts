import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import type { Publication } from '../src/runtime/server/file-sync';
import type { PendingOp } from '~~/shared/sync/types';

/** Run only against an empty disposable workspace. The existing in-memory
 * fixture cannot exercise PostgreSQL lock ordering or rollback of quota holds. */
export async function verifyFileSync(adapter: SyncGatewayAdapter, event: H3Event, workspaceId: string) {
    const scope = { workspaceId };
    const historyIncarnation = await adapter.getHistoryIncarnation!(event, scope);
    const now = Math.floor(Date.now() / 1000);
    const requests = ['a', 'b'].map(digit => ({
        workspaceId, intentId: randomUUID(), hash: 'sha256:' + digit.repeat(64),
        mimeType: 'image/png', sizeBytes: 32, expiresAt: now + 300, workspaceQuotaBytes: 32,
    }));
    const outcomes = await Promise.allSettled(requests.map(input => adapter.reserveUploadIntent!(event, input)));
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const denied = outcomes.find(result => result.status === 'rejected');
    assert.equal(denied?.reason.statusCode, 413);
    const granted = requests[outcomes.findIndex(result => result.status === 'fulfilled')]!;
    const other = requests.find(request => request !== granted)!;
    const { hash } = granted;
    await assert.rejects(adapter.reserveUploadIntent!(event, { ...other, expiresAt: now - 1 }), { statusCode: 400 });
    const duplicate = { ...granted, intentId: randomUUID() };
    await adapter.reserveUploadIntent!(event, duplicate);
    await adapter.cancelUploadIntent!(event, duplicate);
    const query = adapter.queryCanonicalStorage!.bind(adapter);
    const holds = await query(event, { scope, kind: 'active_reservations' });
    assert.equal(holds.items.length, 1);
    assert.equal(holds.items[0]?.hash, hash.slice(7));
    const receipt = { ...granted, storageId: 'synthetic-' + randomUUID() };
    await assert.rejects(adapter.consumeUploadIntent!(event, { ...receipt, sizeBytes: 31 }), { statusCode: 409 });
    await adapter.consumeUploadIntent!(event, receipt);
    await adapter.consumeUploadIntent!(event, receipt);
    await assert.rejects(adapter.consumeUploadIntent!(event, { ...receipt, storageId: 'other' }), { statusCode: 409 });
    await assert.rejects(adapter.cancelUploadIntent!(event, granted), { statusCode: 409 });
    assert.deepEqual((await query(event, { scope, kind: 'active_reservations', now: now + 301 })).items, []);

    function operation(tableName: string, pk: string, clock: number, data?: Record<string, unknown>): PendingOp {
        return {
            id: randomUUID(), tableName, pk, status: 'pending', attempts: 0, createdAt: now,
            operation: data ? 'put' : 'delete',
            payload: data ? { ...data, clock, created_at: now, updated_at: now, deleted: false } : undefined,
            stamp: { clock, deviceId: 'storage-contract', opId: randomUUID(), hlc: String(clock) },
        };
    }
    const push = (ops: PendingOp[]) => adapter.push(event, {
        scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1', ops,
    });
    const file = {
        hash, storage_provider_id: 'supabase', storage_id: receipt.storageId,
        kind: 'image', mime_type: receipt.mimeType, size_bytes: receipt.sizeBytes,
    };
    const premature = await push([operation('file_meta', hash, 1, file)]);
    assert.equal(premature.results[0]?.errorCode, 'VALIDATION_ERROR');
    const gateway = adapter as SyncGatewayAdapter & Publication;
    await assert.rejects(gateway.confirmUploadPublication(event, { ...receipt, storageId: 'different' }), { statusCode: 409 });
    await assert.rejects(gateway.confirmUploadPublication(event, { ...receipt, mimeType: 'text/plain' }), { statusCode: 409 });
    await gateway.confirmUploadPublication(event, receipt);
    await gateway.confirmUploadPublication(event, receipt);
    const result = await push([
        operation('file_meta', hash, 1, { ...file, storage_id: 'unverified' }),
        operation('file_meta', hash, 1, { ...file, storage_provider_id: 's3' }),
        operation('file_meta', hash, 1, { ...file, size_bytes: 31 }),
        operation('file_meta', hash, 2, file),
        operation('posts', 'doc', 1, { id: 'doc', title: '', content: '', post_type: 'doc',
            file_hashes: JSON.stringify([hash, hash, other.hash]) }),
    ]);
    assert.ok(result.results.slice(0, 3).every(row => row.errorCode === 'VALIDATION_ERROR'));
    assert.deepEqual(result.results.map(row => row.success), [false, false, false, true, true]);
    const metadata = await query(event, { scope, kind: 'live_metadata', hash });
    assert.equal(metadata.items.length, 1);
    const item = metadata.items[0];
    assert.ok(item?.kind === 'metadata' && item.storageId === receipt.storageId && item.sizeBytes === 32);
    assert.deepEqual((await query(event, { scope, kind: 'active_reservations' })).items, []);

    const first = await query(event, { scope, kind: 'reference_edges', limit: 1 });
    assert.ok(first.hasMore && first.nextCursor);
    const last = await query(event, { scope, kind: 'reference_edges', limit: 1, cursor: first.nextCursor });
    assert.equal(last.hasMore, false);
    assert.deepEqual([...first.items, ...last.items].map(row => row.hash), ['a'.repeat(64), 'b'.repeat(64)]);
    await assert.rejects(query(event, { scope, kind: 'live_metadata', cursor: first.nextCursor }), { statusCode: 400 });
    assert.ok((await push([operation('file_meta', hash, 3)])).results[0]?.success);
    assert.deepEqual((await query(event, { scope, kind: 'live_metadata', hash })).items, []);
    const retained = (await query(event, { scope, kind: 'retained_metadata', hash })).items[0];
    assert.ok(retained?.kind === 'retained_metadata' && retained.sizeBytes === 32);
    await assert.rejects(adapter.reserveUploadIntent!(event, other), { statusCode: 413 });
}
