import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { registerSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { getScopedAdmissionKey } from '~~/server/utils/background-jobs/admission-cancels';
import { encryptBackgroundCredential } from '~~/server/utils/background-jobs/crypto';
import { reconcileBackgroundJobHistory } from '~~/server/utils/background-jobs/history';
import { DEFAULT_CONFIG, getChatJobExecution, type CreateJobParams } from '~~/server/utils/background-jobs/types';
import type { ChatGenerationAdmissionEnvelope } from '~~/shared/chat/background-history';
import { backgroundClientToolDigest } from '~~/shared/chat/background-client-tool-claim';
import { backgroundJobClientToolIdentity } from '~~/server/utils/background-jobs/client-tool-identity';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { canonicalToolResult } from '~~/shared/chat/canonical-tool-transcript';
import { prepareToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { encodeCanonicalChatSeek } from '~~/shared/chat/history-reader';
import { PullResponseSchema } from '~~/shared/sync/schemas';
import type { Database } from '../src/runtime/server/database';
import { createJobs } from '../src/runtime/server/jobs';
import { createSync } from '../src/runtime/server/sync';
import { createWorkspaceStore } from '../src/runtime/server/workspace';

function turn(userId: string, workspaceId: string) {
    const threadId = randomUUID();
    const messageId = randomUUID();
    const admissionId = randomUUID();
    const generationId = randomUUID();
    const fields = { clock: 1, created_at: 1, updated_at: 1, deleted: false };
    const history: ChatGenerationAdmissionEnvelope = {
        version: 1, kind: 'new-turn', workspaceId, admissionId, generationId, threadId, messageId,
        thread: { ...fields, id: threadId, status: 'ready', pinned: false },
        userMessage: { ...fields, id: randomUUID(), thread_id: threadId, role: 'user', index: 0,
            order_key: 'a', data: { content: 'fixture question' } },
        assistantMessage: { ...fields, id: messageId, thread_id: threadId, role: 'assistant', index: 1,
            order_key: 'b', data: { content: '', generation_id: generationId } },
    };
    const params = {
        userId, threadId, messageId, model: 'fixture', generationId, kind: 'chat', syncProviderId: 'postgresql',
        idempotencyKey: getScopedAdmissionKey(userId, workspaceId, admissionId), historyPhase: 'admission_pending',
        execution: { version: 1, body: {}, workspaceId, referer: 'fixture', modelDispatch: 'ready',
            history, apiKeyCiphertext: encryptBackgroundCredential('fixture', randomUUID()) },
    } satisfies CreateJobParams;
    return { params, history };
}

// Reuse the disposable database fixture. Mocks cannot reproduce transaction
// interleaving, stale leases, or rollback of an already allocated sync version.
export async function verifyJobs(db: Database) {
    const sql = await db.ready();
    const store = createWorkspaceStore(db);
    const identity = { provider: 'basic-auth', providerUserId: randomUUID() };
    const { userId, firstWorkspace } = await store.getOrCreateUser(identity);
    const workspaceId = firstWorkspace!.workspaceId;
    const actor = { userId, workspaceId };
    const other = await store.getOrCreateUser({ ...identity, providerUserId: randomUUID() });
    const event = { context: { session: { ...identity, authenticated: true, role: 'owner',
        user: { id: userId }, workspace: { id: workspaceId } } } } as unknown as H3Event;
    const sync = createSync(db);
    assert.equal(sync.capabilities?.backgroundGenerationHistory, 'v1');
    assert.equal(sync.capabilities?.canonicalChatHistory, 'v1');
    registerSyncGatewayAdapter({ id: 'postgresql', create: () => sync });
    const bound = { scope: { workspaceId }, historyIncarnationCapability: 'incarnation-v1' as const,
        historyIncarnation: await sync.getHistoryIncarnation!(event, { workspaceId }) };
    const read = sync.readChatHistory!;
    const config = { ...DEFAULT_CONFIG, maxConcurrentJobsPerUser: 1, completedJobRetentionMs: 0 };
    const jobs = createJobs(db, () => config);
    const peer = createJobs(db, () => config);
    const reconcile = async (id: string) => reconcileBackgroundJobHistory(jobs, (await jobs.getJob(id, userId))!);
    const claim = (id: string, owner: string) => jobs.claimJob(id, owner, Date.now(), Date.now() + 60_000);
    const { params, history } = turn(userId, workspaceId);
    const { threadId, messageId } = history;
    const ids = await Promise.all(Array.from({ length: 6 }, () => jobs.createJob(params)));
    assert.equal(new Set(ids).size, 1);
    const id = ids[0]!;
    assert.equal(await jobs.getJob(id, other.userId), null);
    assert.equal(await jobs.getJobControl!(id, other.userId), null);
    assert.equal(await jobs.findJobByIdempotencyKey!(params.idempotencyKey, other.userId), null);
    assert.equal(await jobs.abortJob(id, other.userId), false);
    assert.equal(await claim(id, 'too-soon'), null);
    await assert.rejects(jobs.createJob({ ...params, model: 'different' }), { statusCode: 409 });
    await assert.rejects(jobs.createJob(turn(userId, workspaceId).params), { name: 'BackgroundCapacityError' });
    await assert.rejects(jobs.createJob(turn(other.userId, workspaceId).params), { statusCode: 403 });
    await assert.rejects(read({ workspaceId, userId: other.userId }, { kind: 'thread', thread_id: threadId }), { statusCode: 403 });
    const admitted = await Promise.all([sync.admitChatGeneration!(actor, history), sync.admitChatGeneration!(actor, history)]);
    assert.deepEqual(admitted.map(row => row.replayed).sort(), [false, true]);
    assert.ok(admitted.every(row => row.serverVersion === 3));
    assert.equal(await reconcile(id), 'ready');
    const claims = await Promise.all([claim(id, 'direct'), peer.claimNextJob('scan', Date.now(), Date.now() + 60_000)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const winner = claims.find(Boolean)!;
    const owner = winner.leaseOwner!;
    const control = await jobs.getJobControl!(id, userId);
    assert.equal(control?.leaseOwner, owner);
    assert.equal(control?.workspaceId, workspaceId);
    assert.equal(await jobs.renewJobLease(id, owner, Date.now(), Date.now() + 80_000), true);
    await jobs.updateJob(id, { leaseOwner: owner, contentChunk: 'partial', chunksReceived: 1 });
    assert.ok((await jobs.getJobControl!(id, userId))!.revision! > control!.revision!);
    const execution = getChatJobExecution(winner)!;
    assert.equal(await jobs.updateJobExecution(id, { ...execution, workspaceId: other.firstWorkspace!.workspaceId }, owner), false);
    assert.equal(await jobs.updateJobExecution(id, { ...execution, modelDispatch: 'started' }, owner), true);
    // Expire a real lease deterministically, without sleeping or changing host clocks.
    await sql`UPDATE or3.jobs SET lease_until = 1, job = jsonb_set(job::jsonb, '{leaseExpiresAt}', '1')::json WHERE id = ${id}`;
    assert.equal(await jobs.renewJobLease(id, owner, Date.now(), Date.now() + 80_000), false);
    const recovered = await claim(id, 'replacement');
    assert.equal(recovered?.attempts, 2);
    assert.equal(recovered?.content, 'partial');
    assert.equal(getChatJobExecution(recovered!)?.modelDispatch, 'started');
    await assert.rejects(jobs.updateJob(id, { leaseOwner: owner, contentChunk: 'late' }), { name: 'BackgroundJobLeaseLostError' });
    const transcript = canonicalToolResult({ turnId: messageId, parentAssistantId: messageId, callId: 'call',
        toolName: 'fixture', status: 'complete', result: 'output' });
    const snapshot = { status: 'complete' as const, content: 'final', reasoning: 'reasoning', completedAt: Date.now(),
        toolCalls: [{ id: 'call', name: 'fixture', status: 'complete' as const, result: 'output', transcript }] };
    assert.equal(await jobs.saveTerminalSnapshot(id, snapshot, owner), false);
    const writes = await Promise.all([jobs, peer].map(provider => provider.saveTerminalSnapshot(id, snapshot, 'replacement')));
    assert.deepEqual(writes.sort(), [false, true]);
    assert.equal(await jobs.getActiveJobCount!(), 0);
    assert.equal(await jobs.getShutdownBlockerCount!(), 1);
    await jobs.deferHistoryRetry!(id, userId);
    assert.equal((await jobs.getPendingHistoryJobs(5)).length, 0);
    await jobs.cleanupExpired();
    assert.equal((await peer.getJob(id, userId))?.historyPhase, 'finalization_pending');
    const deliveries = await Promise.all([reconcile(id), reconcile(id)]);
    assert.ok(deliveries.includes('committed'));
    assert.equal(await jobs.setHistoryPhase(id, 'blocked', { from: ['finalization_pending'] }), false);
    assert.equal(await jobs.getShutdownBlockerCount!(), 0);
    assert.equal(await sync.hasSettledChatGeneration!(actor, history, history), true);
    await assert.rejects(sync.finalizeChatGeneration!(actor, { admission: history, snapshot: { ...snapshot, content: 'different' } }),
        { statusCode: 409 });
    const pull = PullResponseSchema.parse(await sync.pull(event, { ...bound, cursor: 0, limit: 10 }));
    assert.deepEqual(pull.changes.map(row => row.serverVersion), [1, 2, 3, 4, 5]);
    assert.ok(!JSON.stringify(pull).includes(params.execution.apiKeyCiphertext));
    const first = await read(actor, { kind: 'thread_page', thread_id: threadId, limit: 1 });
    assert.equal(first.messages?.[0]?.id, history.userMessage!.id);
    assert.ok(first.next_cursor);
    const next = await read(actor, { kind: 'thread_page', thread_id: threadId, cursor: first.next_cursor, limit: 2 });
    assert.deepEqual(next.messages?.map(row => row.role), ['assistant', 'tool']);
    assert.equal(next.messages?.[0]?.pending, false);
    const reverse = await read(actor, { kind: 'thread_page', thread_id: threadId, limit: 3,
        cursor: encodeCanonicalChatSeek({ thread_id: threadId, backward: true }) });
    assert.deepEqual(reverse.messages?.map(row => row.role), ['tool', 'assistant', 'user']);
    await jobs.cleanupExpired();
    assert.equal(await jobs.getJob(id, userId), null);
    const replayId = await peer.createJob(params);
    assert.equal(await reconcile(replayId), 'settled');
    assert.equal(await claim(replayId, 'duplicate'), null);

    const continuation: ChatGenerationAdmissionEnvelope = { version: 1, kind: 'continuation',
        workspaceId, admissionId: randomUUID(), generationId: randomUUID(), threadId, messageId,
        expectedAssistant: { clock: 2, generationId: history.generationId },
        assistantMessage: { ...next.messages![0]!, clock: 3 } };
    await assert.rejects(sync.admitChatGeneration!(actor, { ...continuation, expectedAssistant: { clock: 1 } }), { statusCode: 409 });
    await sync.admitChatGeneration!(actor, continuation);
    const output = 'tool fixture'.repeat(6000);
    const artifact = await prepareToolResultStorage(output, { threadId, parentAssistantId: messageId, callId: 'large' });
    const input = { admission: continuation, callId: 'large', reference: artifact.result };
    assert.ok(artifact.rows.length > 1);
    const retain = () => sync.retainChatToolResult!(actor, { ...input, rows: artifact.rows });
    await Promise.all([retain(), retain()]);
    assert.equal(await sync.readChatToolResult!(actor, input), output);
    await assert.rejects(sync.readChatToolResult!(actor, { ...input, callId: 'wrong' }), { code: 'TOOL_RESULT_UNAVAILABLE' });
    await assert.rejects(sync.readChatToolResult!({ ...actor, userId: other.userId }, input), { statusCode: 403 });
    assert.equal((await read(actor, { kind: 'messages', message_ids: [] })).revision, String(6 + artifact.rows.length));
    const deletion = await sync.push(event, { ...bound, ops: [{ id: randomUUID(), tableName: 'kv',
        operation: 'delete', pk: artifact.rows[0]!.id, status: 'pending', attempts: 0, createdAt: 1,
        stamp: { opId: randomUUID(), deviceId: 'fixture', hlc: 'delete', clock: 2 } }] });
    assert.equal(deletion.results[0]?.applied, true);
    await assert.rejects(retain(), { code: 'TOOL_RESULT_UNAVAILABLE' });
    await assert.rejects(sync.readChatToolResult!(actor, input), { code: 'TOOL_RESULT_UNAVAILABLE' });
    const edited = { ...next.messages![0]!, clock: 4, hlc: 'edit', op_id: randomUUID(),
        data: { generation_id: continuation.generationId, content: 'newer edit' } };
    const edit = await sync.push(event, { ...bound, ops: [{ id: randomUUID(), operation: 'put', tableName: 'messages',
        pk: messageId, payload: edited, attempts: 0, createdAt: 1, status: 'pending',
        stamp: { deviceId: 'fixture', opId: edited.op_id, clock: edited.clock, hlc: edited.hlc } }] });
    assert.equal(edit.results[0]?.applied, true);
    const superseded = await sync.finalizeChatGeneration!(actor, { admission: continuation, snapshot });
    assert.deepEqual(superseded, { status: 'superseded', reason: 'edited' });
    assert.equal((await read(actor, { kind: 'messages', message_ids: [messageId] })).messages?.[0]?.clock, 4);

    // A rejected final row must roll back earlier versions in the same batch.
    const denied = turn(userId, workspaceId).history;
    denied.assistantMessage.workspace_id = other.firstWorkspace!.workspaceId;
    await assert.rejects(sync.admitChatGeneration!(actor, denied), { statusCode: 409 });
    assert.equal((await read(actor, { kind: 'thread', thread_id: denied.threadId })).status, 'scope_incomplete');
    assert.equal((await read(actor, { kind: 'messages', message_ids: [] })).revision, String(edit.serverVersion));

    // Legacy project rows can use either encoded string IDs or object entries.
    const addProject = async (data: unknown) => {
        const pk = randomUUID();
        const result = await sync.push(event, { ...bound, ops: [{ id: randomUUID(), operation: 'put',
            tableName: 'projects', pk, status: 'pending', attempts: 0, createdAt: 1,
            stamp: { opId: randomUUID(), deviceId: 'fixture', hlc: 'project', clock: 1 },
            payload: { id: pk, name: 'Fixture project', data, clock: 1, created_at: 1, updated_at: 1, deleted: false } }] });
        assert.equal(result.results[0]?.applied, true);
        return pk;
    };
    const project = await addProject(JSON.stringify([threadId]));
    const scope = await read(actor, { kind: 'thread', thread_id: threadId });
    assert.equal(scope.thread?.project_id, project);
    assert.equal(scope.project_ownership, 'resolved');
    await addProject([{ kind: 'chat', id: threadId }]);
    assert.equal((await read(actor, { kind: 'thread', thread_id: threadId })).project_ownership, 'conflict');

    const race = turn(userId, workspaceId).params;
    const [cancelled, late] = await Promise.allSettled([
        jobs.cancelAdmission!(userId, race.idempotencyKey), peer.createJob(race),
    ]);
    assert.equal(cancelled.status, 'fulfilled');
    if (late.status === 'fulfilled') {
        assert.equal((await jobs.getJob(late.value, userId))?.status, 'aborted');
        assert.equal(await reconcile(late.value), 'committed');
    } else {
        assert.equal(late.reason.name, 'AdmissionCancelledError');
        await assert.rejects(jobs.createJob(race), { name: 'AdmissionCancelledError' });
    }
    const contenders = await Promise.allSettled(Array.from({ length: 6 }, () => jobs.createJob(turn(userId, workspaceId).params)));
    const active = contenders.filter(result => result.status === 'fulfilled');
    assert.equal(active.length, 1);
    assert.ok(contenders.every(result => result.status === 'fulfilled' || result.reason.name === 'BackgroundCapacityError'));
    const running = active[0]!.value;
    assert.equal(await reconcile(running), 'ready');
    assert.ok(await claim(running, 'live'));
    assert.equal(await peer.abortJob(running, userId), true);
    assert.equal(await jobs.checkJobAborted!(running), true);
    await assert.rejects(jobs.saveTerminalSnapshot(running, snapshot, 'live'), { name: 'AbortError' });
    assert.equal(await jobs.saveTerminalSnapshot(running, { status: 'aborted', completedAt: Date.now(),
        content: 'buffered', reasoning: '' }, 'live'), true);
    assert.equal(await reconcile(running), 'committed');
    assert.equal(await jobs.getShutdownBlockerCount!(), 0);

    // A browser handoff survives worker replacement, binds approval to the
    // exact arguments and keeps media identity immutable through resumption.
    const browser = turn(userId, workspaceId).params;
    const media = { bindings: [], defaults: {}, ...identity, storage: 'supabase',
        credential: null, incarnation: bound.historyIncarnation };
    await assert.rejects(jobs.createJob({ ...browser, execution: { ...browser.execution,
        media: { ...media, incarnation: randomUUID() } } }), { statusCode: 409 });
    const parkedId = await jobs.createJob({ ...browser, execution: { ...browser.execution, media } });
    assert.equal(await reconcile(parkedId), 'ready');
    const worker = await claim(parkedId, 'browser-worker');
    assert.ok(worker);
    const originalExecution = getChatJobExecution(worker)!;
    const call = { callId: 'browser', name: 'fixture_tool', arguments: '{}',
        argumentFingerprint: toolCallFingerprint('fixture_tool', '{}'),
        definition: { type: 'function' as const, function: { name: 'fixture_tool', description: 'test',
            parameters: { type: 'object' as const, properties: {} } } } };
    const parked = { ...originalExecution, clientToolCall: call, pendingToolCalls: [{
        id: call.callId, type: 'function' as const, function: { name: call.name, arguments: call.arguments } }] };
    assert.equal(await jobs.updateJobExecution(parkedId, { ...parked, media: undefined }, 'browser-worker'), false);
    assert.equal(await jobs.updateJobExecution(parkedId, parked, 'browser-worker'), true);
    assert.equal(await claim(parkedId, 'other-worker'), null);
    assert.equal(await jobs.updateJobExecution(parkedId, originalExecution, 'browser-worker'), false);
    const awaiting = await peer.getJob(parkedId, userId);
    const digest = backgroundClientToolDigest(backgroundJobClientToolIdentity(awaiting!)!);
    const claimBrowser = (token: string) => peer.claimClientToolCall!(parkedId, userId, call.callId, token, Date.now() + 60_000);
    assert.equal(await claimBrowser('or3ct1.' + '0'.repeat(64) + '.' + randomUUID()), null);
    const tabs = await Promise.all([1, 2].map(() => claimBrowser('or3ct1.' + digest + '.' + randomUUID())));
    assert.equal(tabs.filter(Boolean).length, 1);
    const token = getChatJobExecution(tabs.find(Boolean)!)!.clientToolCall!.claimToken!;
    const settle = () => jobs.settleClientToolCall!(parkedId, userId, call.callId, token,
        { ...originalExecution, checkpointedToolCallIds: [call.callId] }, []);
    assert.deepEqual((await Promise.all([settle(), settle()])).sort(), [false, true]);
    const resumed = await claim(parkedId, 'after-browser');
    assert.deepEqual(getChatJobExecution(resumed!)?.media, media);
    await jobs.completeJob(parkedId, 'finished', 'after-browser');
    assert.equal(await reconcile(parkedId), 'committed');

    // Distinct owners isolate the workspace and global caps from the per-user cap.
    await sql`INSERT INTO or3.members (workspace_id, user_id, role) VALUES (${workspaceId}, ${other.userId}, 'editor')`;
    const workflow = (user: string, workspace: string): CreateJobParams => ({
        userId: user, threadId, messageId: randomUUID(), model: 'fixture', kind: 'workflow',
        execution: { version: 1, kind: 'workflow', workspaceId: workspace }, historyPhase: 'committed',
    });
    for (const shared of [true, false]) {
        config.maxConcurrentJobs = shared ? 2 : 1;
        config.maxConcurrentJobsPerWorkspace = shared ? 1 : 2;
        const attempts = await Promise.allSettled([
            jobs.createJob(workflow(userId, workspaceId)),
            peer.createJob(workflow(other.userId, shared ? workspaceId : other.firstWorkspace!.workspaceId)),
        ]);
        const one = attempts.find(result => result.status === 'fulfilled');
        assert.ok(one && attempts.some(result => result.status === 'rejected' && result.reason.name === 'BackgroundCapacityError'));
        assert.equal(await jobs.claimNextJob('workflow', Date.now(), Date.now() + 60_000), null);
        await jobs.updateJob(one.value, { contentChunk: 'working' });
        await jobs.completeJob(one.value, 'done');
        assert.equal((await jobs.getJob(one.value, '*'))?.content, 'done');
    }
    const revoked = turn(other.userId, workspaceId);
    const revokedId = await peer.createJob(revoked.params);
    await sync.admitChatGeneration!({ userId: other.userId, workspaceId }, revoked.history);
    await peer.completeAdmissionHistoryPhase!(revokedId, other.userId);
    await sql`UPDATE or3.members SET role = 'viewer' WHERE workspace_id = ${workspaceId} AND user_id = ${other.userId}`;
    assert.equal(await claim(revokedId, 'revoked'), null);
    const terminal = (await peer.getJob(revokedId, other.userId))!;
    assert.equal(terminal.status, 'aborted');
    assert.equal(await reconcileBackgroundJobHistory(peer, terminal), 'blocked');
    await jobs.cleanupExpired();
    assert.equal((await jobs.getJob(revokedId, other.userId))?.historyPhase, 'blocked');
    assert.equal(await jobs.getShutdownBlockerCount!(), 0);
}
