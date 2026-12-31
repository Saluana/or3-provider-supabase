import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import type { PendingOp } from '~~/shared/sync/types';
import { PullResponseSchema, SnapshotResponseSchema } from '~~/shared/sync/schemas';
import type { Database } from '../src/runtime/server/database';
import { createInbox } from '../src/runtime/server/database-inbox';
import { pluginConnections, rateLimits } from '../src/runtime/server/database-stores';
import { repairUnavailableRecord } from '../src/runtime/server/sync-repair';
import { closeWatcher } from '../src/runtime/server/sync-watch';
import { databaseUrl } from '../src/runtime/server/config';
import { createSync } from '../src/runtime/server/sync';
import { createWorkspaceStore } from '../src/runtime/server/workspace';

// Extends the disposable PostgreSQL journey. The host's in-memory stores cannot
// exercise row-lock races, database-side evidence copies or pinned log bodies.
export async function verifyExtended(db: Database) {
    const sql = await db.ready();
    const identity = { provider: 'basic-auth', providerUserId: randomUUID() };
    const { userId, firstWorkspace } = await createWorkspaceStore(db).getOrCreateUser(identity);
    const workspaceId = firstWorkspace!.workspaceId;
    const session = { ...identity, authenticated: true, user: { id: userId }, workspace: { id: workspaceId }, role: 'owner' };
    const event = { context: { session } } as unknown as H3Event;
    const connections = pluginConnections(db);
    const id = randomUUID();
    const connection = { ownerUserId: userId, workspaceId, id, pluginId: 'fixture', providerId: 'fixture',
        scopes: ['read'], label: 'synthetic', revision: 1, secretCiphertext: 'sealed-fixture', createdAt: 1, updatedAt: 1 };
    assert.deepEqual((await Promise.all([connections.insert(connection), connections.insert(connection)])).sort(), [false, true]);
    assert.deepEqual(await connections.list({ workspaceId, ownerUserId: randomUUID() }), []);
    const ev = { connectionId: id, revision: 1, operationId: 'fixture', ok: true, checkedAt: 10 };
    assert.ok(await connections.setTestEvidence(ev));
    assert.equal(await connections.setTestEvidence({ ...ev, checkedAt: 9 }), false);
    const rotate = () => connections.update({ id, expectedRevision: 1, revision: 2, updatedAt: 2, secretCiphertext: 'rotated' });
    assert.deepEqual((await Promise.all([rotate(), rotate()])).sort(), [false, true]);
    assert.equal(await connections.setTestEvidence(ev), false);
    assert.equal(await connections.getTestEvidence(id), null);
    assert.equal((await connections.get(id))?.revision, 2);
    await connections.delete(id);

    const limits = rateLimits(db);
    const config = { maxRequests: 3, windowMs: 60_000 };
    const results = await Promise.all(Array.from({ length: 10 }, () => limits.checkAndRecord(id, config)));
    assert.equal(results.filter(r => r.allowed).length, 3);
    assert.ok(results.every(r => r.allowed || Number(r.retryAfterMs) > 0));
    assert.equal((await limits.getStats(id, config))?.remaining, 0);
    assert.equal((await limits.getStats(randomUUID(), config))?.remaining, 3);

    const inbox = createInbox(db);
    const owner = { owner: userId, workspace: workspaceId };
    const binding = 'muse:' + randomUUID();
    const agent = await inbox.invite(owner, 'Fixture', id, 1);
    await inbox.pair(owner, id, binding, 'challenge', 1);
    await inbox.confirm(agent.id, 'challenge');
    await inbox.routine(agent.id);
    const first = await inbox.read(agent.id);
    assert.ok(first);
    await inbox.reply(agent.id, first.requestId, 'challenge');
    const send = () => inbox.send(agent.id, 'client', 'question');
    const [a, b] = await Promise.all([send(), send()]);
    assert.equal(a.requestId, b.requestId);
    await assert.rejects(async () => inbox.send(agent.id, 'client', 'changed'), /conflict/);
    const [alert, second] = await Promise.all([inbox.claim(), inbox.claim()]);
    const claimed = alert ?? second;
    assert.ok(claimed && !(alert && second) && await inbox.pending(claimed));
    await inbox.finish(claimed, 'accepted');
    assert.equal(await inbox.museSignal!(agent.id), a.requestId);
    const pickups = await Promise.all([inbox.claimMuse!(agent.id), inbox.claimMuse!(agent.id)]);
    assert.equal(pickups.filter(Boolean).length, 1);
    await inbox.agentTools!(agent.id, a.requestId, () => ({ value: true, calls: '[1]' }));
    assert.equal(await inbox.agentTools!(agent.id, a.requestId, (_, calls) => ({ value: calls })), '[1]');
    const replies = await Promise.all([1, 2].map(() => inbox.replyOnce!(agent.id, a.requestId, 'answer')));
    assert.equal(replies[0]!.receipt, replies[1]!.receipt);
    assert.equal(replies.filter(r => r.fresh).length, 1);
    const page = await inbox.page(agent.id);
    assert.equal(page.turns.at(-1)?.reply?.text, 'answer');
    const issuer = { kind: 'MuseSignal', id: agent.id, uid: null, binding, owner: userId,
        payload: 'sealed', expires: Date.now() + 60_000 };
    assert.equal(await inbox.compareIssuer!(null, issuer), true);
    assert.equal(await inbox.compareIssuer!(null, issuer), false);
    await inbox.erase(agent.id);
    assert.ok((await inbox.page(agent.id, page.cursor)).reset);
    await inbox.revoke(agent.id);
    assert.equal(await inbox.findIssuer(issuer.kind, agent.id), undefined);
    assert.equal(await inbox.compareIssuer!(null, issuer), false);

    const sync = createSync(db);
    const scope = { workspaceId };
    const historyIncarnation = await sync.getHistoryIncarnation!(event, scope);
    const bound = { scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1' as const,
        unavailableRecordCapability: 'unavailable-v1' as const };
    function op(pk: string, clock: number): PendingOp {
        return { tableName: 'kv', pk, operation: 'put', id: randomUUID(), status: 'pending', createdAt: 1, attempts: 0,
            stamp: { deviceId: 'fixture', opId: randomUUID(), hlc: String(clock), clock },
            payload: { id: pk, name: pk, value: clock, created_at: 1, updated_at: clock, clock } };
    }
    const push = (...ops: PendingOp[]) => sync.push(event, { ...bound, ops });
    const pull = async (cursor: number, limit = 10) => PullResponseSchema.parse(await sync.pull(event, { ...bound, cursor, limit }));
    const firstWrite = op('b', 1);
    assert.equal((await push(firstWrite, op('a', 1))).serverVersion, 2);
    const pinned = await sync.snapshot!(event, { ...bound, pageSize: 1 });
    assert.ok(pinned.nextPageToken);
    await push(op('b', 2), op('b', 3));
    await sql`UPDATE or3.changes SET created_at=1 WHERE workspace_id=${workspaceId}`;
    await sync.gcChangeLog!(event, { scope, retentionSeconds: 3600 });
    const continuation = await sync.snapshot!(event, { ...bound, pageToken: pinned.nextPageToken, pageSize: 1 });
    assert.equal(continuation.items[0]?.revision.clock, 1);
    const reset = await pull(0);
    assert.equal(reset.oldestRetainedVersion, 4);
    assert.ok(reset.requiresSnapshot && reset.nextCursor === 0);
    assert.equal((await pull(3)).changes[0]?.serverVersion, 4);
    await sql`UPDATE or3.snapshots SET expires_at=now() WHERE workspace_id=${workspaceId}`;
    await sync.gcChangeLog!(event, { scope, retentionSeconds: 3600 });
    assert.ok((await push(firstWrite)).results[0]?.replayed);
    const original = op('document', 1);
    const doc = { ...original, tableName: 'posts', payload: { id: original.pk, post_type: 'doc', title: 'Fixture',
        deleted: false, created_at: 1, updated_at: 1, clock: 1, content: JSON.stringify({ type: 'doc', content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Visible' }, { type: 'image', text: 'hidden' }] },
            { type: 'attachment', content: [{ type: 'text', text: 'private' }] },
        ] }) } };
    assert.ok((await push(doc)).results[0]?.success);
    const preview = { workspaceId, principalId: userId, documentId: original.pk, signal: new AbortController().signal };
    assert.equal((await sync.readDocumentPreview!(event, preview))?.excerpt, 'Visible');
    assert.equal(await sync.readDocumentPreview!(event, { ...preview, principalId: randomUUID() }), null);
    const damaged = await push(op('damaged', 1));
    await sql`UPDATE or3.changes SET body=repeat('!',1100000) WHERE workspace_id=${workspaceId}
        AND version=${damaged.serverVersion}`;
    const page1 = await pull(damaged.serverVersion - 1, 1);
    assert.equal(page1.nextCursor, damaged.serverVersion);
    assert.equal(page1.changes.length, 0);
    assert.equal(page1.unavailable?.[0]?.reason, 'oversized_record');
    const ref = page1.unavailable![0]!.evidenceRef;
    const blocked = op('damaged', 2);
    await assert.rejects(sync.push(event, { ...bound, ops: [blocked] }), { statusCode: 426 });
    for (let attempt = 0; attempt < 2; attempt++) {
        const held = await sync.push(event, { ...bound, storedRecordCapability: 'stored-record-v1', ops: [blocked] });
        assert.equal(held.results[0]?.errorCode, 'STORED_RECORD_UNAVAILABLE');
        assert.equal(held.results[0]?.evidenceRef, ref);
        assert.equal(held.serverVersion, damaged.serverVersion);
    }
    assert.equal((await sql`SELECT 1 FROM or3.push_holds WHERE evidence_id=${ref}`).length, 1);
    const frozen = SnapshotResponseSchema.parse(await sync.snapshot!(event, { ...bound, pageSize: 10 }));
    assert.equal(frozen.unavailable?.[0]?.evidenceRef, ref);
    const [saved] = await sql`SELECT octet_length(body) AS n FROM or3.sync_evidence WHERE id=${ref}`;
    assert.equal(saved!.n, 1_100_000);
    await assert.rejects(sync.backupSnapshot!(event, { ...bound, pageSize: 10 }), { statusCode: 503 });
    await assert.rejects(repairUnavailableRecord(db, event, ref, { ...bound, ops: [op('damaged', 1)] }), { statusCode: 409 });
    const fixed = await repairUnavailableRecord(db, event, ref, { ...bound, ops: [op('damaged', 2)] });
    assert.equal(fixed.serverVersion, damaged.serverVersion + 1);
    assert.equal(fixed.superseded, false);
    assert.equal((await sync.snapshot!(event, { ...bound, pageSize: 10 })).unavailable, undefined);

    // Prove a second committed write wakes a registered listener before the
    // fallback interval. The base journey checks membership on polling alone.
    const url = databaseUrl();
    if (new URL(url).port !== '6543' && process.env.OR3_POSTGRESQL_LISTEN !== 'false') {
        const listener = createSync(db, url);
        const initial = Promise.withResolvers<number>();
        const advanced = Promise.withResolvers<number>();
        const stop = await listener.watchVersion!(event, scope, ({ version }) =>
            (version === fixed.serverVersion ? initial : advanced).resolve(version), initial.reject);
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await initial.promise;
            const latest = await push(op('wake', 1));
            const deadline = new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(Error('Timed out waiting for PostgreSQL notification')), 2500);
            });
            assert.equal(await Promise.race([advanced.promise, deadline]), latest.serverVersion);
        } finally {
            clearTimeout(timeout);
            stop();
            await closeWatcher(db);
        }
    }
}
