import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import type { PendingOp, SnapshotItem } from '~~/shared/sync/types';
import { PullResponseSchema, PushResultSchema, SnapshotResponseSchema } from '~~/shared/sync/schemas';

// Run on a disposable workspace only. Existing host suites mock adapters, so
// they cannot catch out-of-order commits, shared cursor races or shifting page
// boundaries while a second PostgreSQL connection is writing.
export async function verifySync(adapter: SyncGatewayAdapter, event: H3Event, workspaceId: string) {
    const scope = { workspaceId };
    const historyIncarnation = await adapter.getHistoryIncarnation!(event, scope);
    const bound = { scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1' as const };
    const prefix = randomUUID();
    const deviceId = randomUUID();
    const op = (key: string, clock = 1, operation: 'put' | 'delete' = 'put'): PendingOp => {
        const pk = prefix + key;
        return { id: randomUUID(), operation, tableName: 'kv', pk,
            stamp: { opId: randomUUID(), deviceId, clock, hlc: String(clock) },
            attempts: 0, createdAt: 1, status: 'pending',
            payload: operation === 'put' ? { id: pk, name: pk, value: key,
                created_at: 1, updated_at: clock, clock } : undefined };
    };
    const push = async (...ops: PendingOp[]) => PushResultSchema.parse(
        await adapter.push(event, { ...bound, ops }));
    const pull = async (cursor: number, limit: number) => PullResponseSchema.parse(
        await adapter.pull(event, { ...bound, cursor, limit }));
    const before = await adapter.snapshot!(event, { ...bound, pageSize: 1, historyIncarnation: null });
    const base = before.highWatermark;
    const writes = Array.from({ length: 8 }, (_, index) => op(String(index)));
    const responses = await Promise.all(writes.map(write => push(write)));
    assert.deepEqual(responses.map(r => r.results[0]?.serverVersion).sort((a, b) => Number(a) - Number(b)),
        writes.map((_, i) => base + i + 1));
    const initial = await pull(base, writes.length);
    assert.equal(initial.requiresSnapshot, false);
    assert.deepEqual(initial.changes.map(change => change.serverVersion), writes.map((_, i) => base + i + 1));
    assert.equal(initial.nextCursor, base + writes.length);
    const retry = await push({ ...writes[0]!, attempts: 2, id: randomUUID() });
    assert.ok(retry.results[0]?.replayed);
    assert.equal(retry.serverVersion, initial.nextCursor);
    const conflict = await push({ ...writes[0]!, payload: { ...writes[0]!.payload as object, value: 'changed' } });
    assert.equal(conflict.results[0]?.errorCode, 'CONFLICT');
    assert.equal(conflict.serverVersion, initial.nextCursor);

    const snapshot = async (pageToken?: string) => SnapshotResponseSchema.parse(
        await adapter.snapshot!(event, { ...bound, pageSize: 2, tables: ['kv'], pageToken }));
    const first = await snapshot();
    assert.ok(first.nextPageToken);
    await assert.rejects(adapter.snapshot!(event, { ...bound, tables: ['messages'], pageSize: 2,
        pageToken: first.nextPageToken }), { statusCode: 410 });
    await assert.rejects(adapter.backupSnapshot!(event, { ...bound, tables: ['kv'], pageSize: 2,
        pageToken: first.nextPageToken }), { statusCode: 410 });
    const deletion = await push(op('7', 3, 'delete'));
    assert.equal(deletion.results[0]?.applied, true);
    const stale = await push(op('7', 2));
    assert.equal(stale.results[0]?.applied, false);
    assert.equal(stale.results[0]?.winner?.kind, 'delete');
    const superseded = (await push(writes[7]!)).results[0];
    assert.ok(superseded?.replayed && !superseded.applied && superseded.winner?.kind === 'delete');

    const frozen: SnapshotItem[] = [...first.items];
    let page = first;
    while (page.nextPageToken) {
        page = await snapshot(page.nextPageToken);
        assert.equal(page.snapshotId, first.snapshotId);
        assert.equal(page.highWatermark, initial.nextCursor);
        frozen.push(...page.items);
        assert.ok(frozen.length <= first.totalRecords!);
    }
    assert.equal(frozen.length, first.totalRecords);
    assert.deepEqual(frozen.filter(item => item.pk.startsWith(prefix)).map(item => [item.pk, item.kind]),
        writes.map(write => [write.pk, 'row']));
    const after = await pull(first.highWatermark, 1);
    assert.equal(after.changes[0]?.op, 'delete');
    assert.ok(after.hasMore);
    const filtered = await adapter.pull(event, { ...bound, cursor: first.highWatermark, limit: 2, tables: ['posts'] });
    assert.deepEqual(filtered.changes, []);
    assert.equal(filtered.nextCursor, stale.serverVersion);
    const staleHistory = { ...bound, historyIncarnation: randomUUID() };
    const discovery = await adapter.pull(event, { ...staleHistory, cursor: base, limit: 10 });
    assert.ok(discovery.requiresSnapshot && !discovery.hasMore && discovery.nextCursor === base);
    await assert.rejects(adapter.push(event, { ...staleHistory, ops: [writes[0]!] }), { statusCode: 409 });
    await assert.rejects(adapter.pull(event, { ...bound, scope: { workspaceId: randomUUID() }, cursor: 0, limit: 1 }),
        { statusCode: 403 });
    const ack = (version: number) => adapter.updateCursor(event, { ...bound, deviceId, version });
    await ack(stale.serverVersion);
    await ack(stale.serverVersion);
    await assert.rejects(ack(stale.serverVersion - 1), { statusCode: 409 });
    await assert.rejects(ack(stale.serverVersion + 1), { statusCode: 409 });

    const text = 'escaped\0value\ud83d';
    const original = op('text', 3);
    const wideKey = op('あ'.repeat(950));
    const mixed = await push({ ...original, payload: { ...original.payload as object, value: text } }, wideKey);
    assert.ok(mixed.results[0]?.success);
    assert.equal(mixed.results[1]?.serverVersion, stale.serverVersion + 2);
    const received = (await pull(stale.serverVersion, 2)).changes;
    assert.equal((received[0]?.payload as { value: string }).value, text);
    assert.equal(received[1]?.pk, wideKey.pk);
    const loser = (await push(op('text', 1))).results[0]?.winner;
    assert.ok(loser?.kind === 'put' && (loser.payload as { value: string }).value === text);
    const pageWithText = await adapter.snapshot!(event, { ...bound, pageSize: 100, tables: ['kv'] });
    const item = pageWithText.items.find(i => i.pk === original.pk);
    assert.ok(item?.kind === 'row' && (item.payload as { value: string }).value === text);

    const target = op('tie');
    const tie = (hlc: string): PendingOp => ({ ...target, stamp: { ...target.stamp, opId: randomUUID(), hlc } });
    // UTF-16 string order disagrees with the sync contract on this pair.
    const higher = tie('\u{10000}');
    const lower = tie('\ue000');
    const tied = await push(higher, lower);
    assert.equal(tied.results[1]?.winner?.revision.opId, higher.stamp.opId);
    const withTombstone = await adapter.snapshot!(event, { ...bound, pageSize: 1000, tables: ['kv'] });
    assert.ok(withTombstone.items.some(item => item.pk === writes[7]!.pk && item.kind === 'tombstone'));
}
