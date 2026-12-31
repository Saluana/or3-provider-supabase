import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { createLimitedWebhook } from '~~/server/utils/webhooks/registration';
import { getActiveWebhookRuntime, setActiveWebhookRuntime, type ActiveWebhookRuntime } from '~~/server/utils/webhooks/runtime';
import { getWebhookStore } from '~~/server/utils/webhooks/store/registry';
import type { WebhookDeliveryLog, WebhookStore } from '~~/server/utils/webhooks/store/types';
import type { PendingOp } from '~~/shared/sync/types';
import type { Database } from '../src/runtime/server/database';
import { createSync } from '../src/runtime/server/sync';
import { createWebhookStore, registerWebhooks } from '../src/runtime/server/webhooks';
import { createWorkspaceStore } from '../src/runtime/server/workspace';

// Extend the disposable PostgreSQL journey. Mock stores and the SQLite suite
// cannot detect independent claimers blocking or exceeding an empty PG scope.
export async function verifyWebhooks(db: Database) {
    registerWebhooks(db);
    const store = getWebhookStore('postgresql');
    assert.ok(store);
    assert.equal(store.registrationLimit, 'atomic-v1');
    const other = createWebhookStore(db);
    const users = createWorkspaceStore(db);
    const identity = { provider: 'basic-auth', providerUserId: randomUUID() };
    const { userId, firstWorkspace } = await users.getOrCreateUser(identity);
    const workspaceId = firstWorkspace!.workspaceId;
    const outsider = await users.getOrCreateUser({ ...identity, providerUserId: randomUUID() });
    const otherWorkspace = outsider.firstWorkspace!.workspaceId;
    const input = {
        scope: 'user' as const, user_id: userId, workspace_id: workspaceId,
        url: 'https://example.invalid/hook', label: 'fixture', events: ['thread.created'],
        custom_hooks: [], signing_secret_enc: 'opaque-fixture', enabled: true,
    };
    const creates = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? store : other).createWebhook(input, 1)));
    assert.equal(creates.filter(r => r.status === 'fulfilled').length, 1);
    for (const result of creates) {
        if (result.status === 'rejected') assert.equal(result.reason.code, 'WEBHOOK_LIMIT_EXCEEDED');
    }
    await assert.rejects(createLimitedWebhook(store, input, 1), { statusCode: 400, statusMessage: 'Webhook limit exceeded' });
    const [user] = await other.listWebhooks(userId, workspaceId);
    assert.ok(user && user.health === 'unknown' && user.signing_secret_enc === input.signing_secret_enc);
    assert.equal(typeof user.created_at, 'number');
    const isolated = await other.createWebhook({ ...input, user_id: outsider.userId, workspace_id: otherWorkspace }, 1);
    assert.deepEqual(await store.listWebhooks(userId, otherWorkspace), []);
    assert.deepEqual(await store.listWebhooksByEvent('thread.created', 'user'), []);
    assert.deepEqual(await store.listWebhooksByEvent('thread.created', 'user', workspaceId), [user]);
    await store.updateWebhookHealth(user.id, 'healthy');
    await Promise.all([
        store.updateWebhook(user.id, { label: 'changed' }),
        other.updateWebhook(user.id, { events: ['thread.updated'] }),
    ]);
    const updated = await other.updateWebhook(user.id, { url: 'https://example.invalid/new' });
    assert.equal(updated.label, 'changed');
    assert.deepEqual(updated.events, ['thread.updated']);
    assert.equal(updated.health, 'unknown');

    const admin = {
        ...input, scope: 'admin' as const, user_id: null, workspace_id: null,
        events: ['admin.user.created'], custom_hooks: ['test:action:global', 'test:action:shared'],
    };
    const global = await store.createWebhook(admin, 2);
    const scoped = { ...admin, workspace_id: workspaceId, custom_hooks: ['test:action:shared'] };
    const race = await Promise.allSettled([store.createWebhook(scoped, 2), other.createWebhook(scoped, 2)]);
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    const local = (await store.listAdminWebhooks()).find(row => row.workspace_id === workspaceId)!;
    assert.ok(local);
    assert.deepEqual(await store.listWebhooksByEvent('admin.user.created', 'admin'), [global]);
    assert.deepEqual(await store.listWebhooksByEvent('admin.user.created', 'admin', otherWorkspace), [global]);
    assert.equal((await store.listWebhooksByEvent('admin.user.created', 'admin', workspaceId)).length, 2);
    assert.equal((await store.listWebhooksByCustomHook('test:action:shared')).length, 2);
    assert.deepEqual(await store.listActiveCustomHookNames(), ['test:action:global', 'test:action:shared']);
    await store.updateWebhook(global.id, { enabled: false });
    assert.deepEqual(await store.listActiveCustomHookNames(), ['test:action:shared']);
    assert.equal((await store.updateWebhook(local.id, { workspace_id: null, custom_hooks: [] })).workspace_id, null);
    assert.deepEqual(await store.listActiveCustomHookNames(), []);

    await verifyClaims(db, store, other, user.id, isolated.id);
    const session = { ...identity, authenticated: true, user: { id: userId }, workspace: { id: workspaceId }, role: 'owner' };
    await verifyDispatch(db, { context: { session } } as unknown as H3Event, workspaceId, userId);
    assert.equal(await store.disableAllWebhooks(userId, workspaceId), 1);
    assert.equal(await store.disableAllWebhooks(userId, workspaceId), 0);
    assert.deepEqual(await other.listWebhooksByEvent('thread.updated', 'user', workspaceId), []);
    assert.equal((await other.getWebhook(isolated.id))?.enabled, true);
    await assert.rejects(store.createWebhook(input, 1), { code: 'WEBHOOK_LIMIT_EXCEEDED' });
    for (const { id } of [user, isolated, global, local]) await store.deleteWebhook(id);
    assert.equal(await other.getWebhook(user.id), null);
    assert.deepEqual(await other.getDeliveryLogs(user.id, 0), []);
}

async function verifyClaims(db: Database, store: WebhookStore, other: WebhookStore, id: string, isolated: string) {
    const sql = await db.ready();
    const now = Date.now();
    function log(overrides: Partial<Omit<WebhookDeliveryLog, 'id'>> = {}) {
        return store.createDeliveryLog({
            webhook_id: id, event_id: randomUUID(), event_type: 'thread.updated', attempt: 1,
            status: 'pending', claimed_by: null, claimed_at: null, http_status: null, error_message: null,
            request_payload: '{ "key": "exact bytes" }', response_body: null, duration_ms: null,
            next_retry_at: null, created_at: now, ...overrides,
        });
    }
    const locked = await log({ created_at: now - 1000 });
    const due = await Promise.all(Array.from({ length: 6 }, () => log({ next_retry_at: now - 1 })));
    const later = await log({ next_retry_at: now + 60_000 });
    // Hold the oldest row through both claims. SKIP LOCKED must still fill
    // each batch, without overlapping claims or touching the future row.
    await sql.begin(async tx => {
        await tx`SELECT id FROM or3.webhook_deliveries WHERE id = ${locked.id} FOR UPDATE`;
        const [a, b] = await Promise.all([
            store.claimPendingDeliveries('a', 3), other.claimPendingDeliveries('b', 3),
        ]);
        assert.equal(a.length, 3);
        assert.equal(b.length, 3);
        assert.ok(a.every(row => row.claimed_by === 'a' && typeof row.claimed_at === 'number'));
        assert.ok(b.every(row => row.claimed_by === 'b' && row.status === 'in_flight'));
        assert.deepEqual([...a, ...b].map(row => row.id).sort(), due.map(row => row.id).sort());
    });
    const [resumed] = await other.claimPendingDeliveries('c', 10);
    assert.equal(resumed?.id, locked.id);
    assert.equal(resumed.request_payload, locked.request_payload);
    assert.deepEqual(await store.claimPendingDeliveries('d', 10), []);
    const stale = await log({ status: 'in_flight', claimed_by: 'lost', claimed_at: now - 120_000 });
    assert.equal(await other.resetStaleInFlightDeliveries(60_000), 1);
    assert.equal((await store.claimPendingDeliveries('replacement', 1))[0]?.id, stale.id);
    await store.updateDeliveryLog(stale.id, { status: 'pending', next_retry_at: now - 1, attempt: 2,
        http_status: 500, error_message: 'retry', response_body: 'failure', duration_ms: 5 });
    const [retry] = await other.claimPendingDeliveries('retry', 1);
    assert.equal(retry?.attempt, 2);
    await store.updateDeliveryLog(stale.id, { status: 'success', next_retry_at: null, http_status: 204,
        error_message: null, response_body: 'ok\0body', duration_ms: null });
    await other.updateDeliveryLog(stale.id, { status: 'pending', next_retry_at: now });
    const [settled] = await other.getRecentTerminalDeliveries(id, 3);
    assert.deepEqual(settled, { ...stale, status: 'success', attempt: 2, claimed_by: null,
        claimed_at: null, http_status: 204, response_body: 'ok\0body' });
    const failure = await log({ status: 'failed', created_at: now + 1 });
    assert.deepEqual(await other.getRecentTerminalDeliveries(id, 1), [failure]);
    assert.equal(await other.cancelDeliveriesByWebhook(id), 8);
    await store.updateDeliveryLog(later.id, { status: 'pending', next_retry_at: now });
    assert.deepEqual(await store.claimPendingDeliveries('late', 1), []);
    assert.equal(await store.purgeExpiredLogs(now), 1);
    assert.deepEqual(await store.getDeliveryLogs(id, now + 1), [failure]);
    await log({ webhook_id: isolated });
    assert.equal(await store.deleteDeliveryLogsByWebhook(isolated), 1);
    assert.equal((await other.getDeliveryLogs(id, 0)).length, 9);
}

async function verifyDispatch(db: Database, event: H3Event, workspaceId: string, userId: string) {
    const sql = await db.ready();
    const sync = createSync(db);
    const scope = { workspaceId };
    const historyIncarnation = await sync.getHistoryIncarnation!(event, scope);
    const push = (...ops: PendingOp[]) => sync.push(event, { scope, historyIncarnation, ops });
    const pk = randomUUID();
    const thread = (clock: number): PendingOp => ({
        tableName: 'threads', operation: 'put', pk, id: randomUUID(), status: 'pending', attempts: 0, createdAt: 1,
        stamp: { clock, hlc: String(clock), deviceId: 'fixture', opId: randomUUID() },
        payload: { id: pk, title: 'fixture', clock, created_at: 1, updated_at: clock },
    });
    const calls: { name: string; data: Record<string, unknown>; head: number }[] = [];
    const previous = getActiveWebhookRuntime();
    // Observe the host bridge boundary from another connection. No dispatcher,
    // DNS, HTTP, generated secret or background timer is needed.
    const callHook = async (name: string, data: Record<string, unknown>) => {
        const [row] = await sql`SELECT head FROM or3.workspaces WHERE id = ${workspaceId}`;
        calls.push({ name, data, head: Number(row!.head) });
    };
    setActiveWebhookRuntime({ nitroApp: { hooks: { callHook } } } as unknown as ActiveWebhookRuntime);
    try {
        await assert.rejects(push(thread(1), { ...thread(2), tableName: 'posts', operation: 'delete',
            pk: 'explorer-folder-' + randomUUID(), payload: undefined }), { statusCode: 426 });
        assert.equal(calls.length, 0);
        const winner = thread(3);
        const result = await push(thread(1), winner, thread(2));
        assert.deepEqual(calls.map(c => c.name), ['db.threads.create:action:after', 'db.threads.update:action:after']);
        assert.ok(calls.every(c => c.head === result.serverVersion && c.data.workspace_id === workspaceId &&
            c.data.user_id === userId && c.data.id === pk));
        assert.ok((await push(winner)).results[0]?.replayed);
        await push(thread(4), { ...thread(5), operation: 'delete', payload: undefined });
        assert.deepEqual(calls.slice(2).map(c => c.name), ['db.threads.update:action:after', 'db.threads.delete:action:soft:after']);
        assert.equal(calls[3]?.data.deleted, true);
        const notification = (owner: string): PendingOp => ({
            ...thread(1), tableName: 'notifications',
            payload: { id: pk, user_id: owner, type: 'fixture', title: 'fixture', deleted: false,
                clock: 1, created_at: 1, updated_at: 1 },
        });
        const mixed = await push(notification(randomUUID()), notification(userId));
        assert.equal(mixed.results[0]?.errorCode, 'UNAUTHORIZED');
        assert.deepEqual(calls.slice(4).map(c => c.name), ['notify:action:push']);
        assert.equal(calls[4]?.data.user_id, userId);
    } finally {
        setActiveWebhookRuntime(previous);
    }
}
