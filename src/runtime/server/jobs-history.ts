import { fingerprint } from './fingerprint';
import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import {
    backgroundHistoryDeviceId, parseChatGenerationAdmissionEnvelope,
    type AdmissionIdentity, type CanonicalGenerationSnapshot, type CanonicalHistoryActor,
    type CanonicalHistoryRecord, type ChatGenerationAdmissionEnvelope, type FinalizeChatGenerationResult,
} from '~~/shared/chat/background-history';
import { canonicalToolResultData } from '~~/shared/chat/canonical-tool-transcript';
import {
    matchesToolResultStorage, parseToolResultArtifact, prepareToolResultStorage,
    type ToolResultArtifactRow,
} from '~~/shared/chat/tool-result-artifact';
import { readRequestUsage } from '~~/shared/chat/compaction';
import type { BackgroundJob } from '~~/server/utils/background-jobs/types';
import { nextSyncClock } from '~~/shared/sync/prepare-sync-write';
import type { PendingOp } from '~~/shared/sync/types';
import { transaction, type Database } from './database';
import { notifyWorkspace } from './sync-watch';
import { push } from './sync-push';
import { checkedVersion, type WorkspaceContext } from './sync-workspace';
import { authorize, jobsError } from './jobs-common';
import { live, readHistory, record } from './jobs-reader';

type Admission = ChatGenerationAdmissionEnvelope;
type Receipt = {
    fingerprint: string; generation_id: string; thread_id: string; message_id: string;
    admitted_version: string; outcome: FinalizeChatGenerationResult | null; terminal_fingerprint: string | null;
};
type History = Required<Pick<SyncGatewayAdapter,
    'admitChatGeneration' | 'finalizeChatGeneration' | 'hasSettledChatGeneration' | 'readChatHistory' |
    'readChatToolResult' | 'retainChatToolResult'>>;

function data(row: CanonicalHistoryRecord): Record<string, unknown> {
    return row.data && typeof row.data === 'object' && !Array.isArray(row.data)
        ? row.data as Record<string, unknown> : {};
}

export function validateAdmission(actor: CanonicalHistoryActor, input: Admission) {
    let a;
    try { a = parseChatGenerationAdmissionEnvelope(input); }
    catch { throw jobsError(400, 'Invalid generation admission'); }
    if (a.workspaceId !== actor.workspaceId || a.assistantMessage.deleted || a.userMessage?.deleted ||
        a.thread?.deleted || a.userMessage?.id === a.messageId || a.admissionId.length > 128 ||
        [a.threadId, a.messageId, a.userMessage?.id ?? ''].some(id => Buffer.byteLength(id) > 200) ||
        [a.admissionId, a.generationId, a.threadId, a.messageId, a.userMessage?.id].some(id => id?.includes('\0')) ||
        (a.kind === 'continuation' && (a.thread || a.userMessage))) {
        throw jobsError(400, 'Invalid generation scope');
    }
    return a;
}

async function receipt(tx: TransactionSql, actor: CanonicalHistoryActor, identity: AdmissionIdentity, admission?: Admission) {
    const [saved] = await tx<Receipt[]>`SELECT * FROM or3.chat_generations
        WHERE workspace_id = ${actor.workspaceId} AND user_id = ${actor.userId}
            AND admission_id = ${identity.admissionId}`;
    if (saved && (saved.generation_id !== identity.generationId || saved.thread_id !== identity.threadId ||
        saved.message_id !== identity.messageId || (admission && saved.fingerprint !== fingerprint(admission)))) {
        throw jobsError(409, 'Conflicting generation identity');
    }
    return saved;
}

function put(a: Admission, tableName: string, row: CanonicalHistoryRecord): PendingOp {
    const opId = randomUUID();
    const deviceId = backgroundHistoryDeviceId(a.generationId);
    const hlc = row.hlc || `${Date.now()}:0:${deviceId}`;
    return {
        id: opId, operation: 'put', pk: row.id, tableName, status: 'pending', attempts: 0, createdAt: Date.now(),
        stamp: { opId, deviceId, hlc, clock: row.clock }, payload: { ...row, hlc, op_id: opId },
    };
}

// A partial push result is never a partial generation. Throw inside the
// workspace transaction to roll back every version, winner and receipt.
async function append(tx: TransactionSql, ctx: WorkspaceContext, workspaceId: string, ops: PendingOp[]) {
    const result = await push(tx, ctx, { scope: { workspaceId }, historyIncarnation: ctx.history,
        historyIncarnationCapability: 'incarnation-v1', ops });
    for (const row of result.results) {
        if (!row.success || !row.applied) {
            throw jobsError(row.errorCode === 'OVERSIZED' ? 413 : 409, 'Canonical generation write refused');
        }
    }
    return result.serverVersion;
}

async function admit(tx: TransactionSql, ctx: WorkspaceContext, a: Admission) {
    const { workspaceId, threadId, messageId, generationId, admissionId } = a;
    const actor = { workspaceId, userId: ctx.userId };
    const saved = await receipt(tx, actor, a, a);
    if (saved) return { status: 'admitted' as const, serverVersion: checkedVersion(saved.admitted_version),
        replayed: true, ...(saved.outcome && { settled: true as const }) };
    const [other] = await tx`SELECT 1 FROM or3.chat_generations WHERE workspace_id = ${workspaceId}
        AND generation_id = ${generationId}`;
    if (other) throw jobsError(409, 'Generation already admitted');

    const ops: PendingOp[] = [];
    const thread = await record(tx, workspaceId, 'threads', threadId);
    if (!thread && a.thread) ops.push(put(a, 'threads', a.thread));
    else if (!live(thread)) throw jobsError(409, 'Thread unavailable');
    else if (a.thread?.project_id && a.thread.project_id !== thread?.payload?.project_id) {
        throw jobsError(409, 'Thread project changed');
    }
    const assistant = await record(tx, workspaceId, 'messages', messageId);
    if (a.kind === 'new-turn') {
        if (assistant) throw jobsError(409, 'Assistant message already exists');
        const user = a.userMessage!;
        const existing = await record(tx, workspaceId, 'messages', user.id);
        const prior = live(existing);
        if (!existing) ops.push(put(a, 'messages', user));
        else if (!prior || prior.role !== 'user' || prior.thread_id !== threadId ||
            prior.clock > user.clock || fingerprint(data(prior).content ?? null) !== fingerprint(data(user).content ?? null)) {
            throw jobsError(409, 'User message changed');
        }
    } else {
        const prior = live(assistant);
        const expected = a.expectedAssistant!;
        if (!prior || prior.role !== 'assistant' || prior.thread_id !== threadId || prior.pending ||
            prior.clock !== expected.clock || data(prior).generation_id !== expected.generationId ||
            data(prior).generation_state === 'superseded' || data(prior).superseded_by) {
            throw jobsError(409, 'Continuation target changed');
        }
    }
    // Viewer-local job IDs and attempt counters never enter workspace history.
    const metadata = { ...data(a.assistantMessage) };
    delete metadata.background_job_id;
    delete metadata.background_job_attempt;
    const placeholder = { ...a.assistantMessage, pending: true, stream_id: generationId,
        data: { ...metadata, generation_id: generationId, generation_mode: 'background',
            generation_state: 'streaming', background_admission_id: admissionId, background_history_version: 1 } };
    ops.push(put(a, 'messages', placeholder));
    const serverVersion = await append(tx, ctx, workspaceId, ops);
    // The host checks materialized ownership after admission. That lets a
    // refusal become a terminal snapshot before any model request is made.
    await tx`INSERT INTO or3.chat_generations (workspace_id, user_id, admission_id, generation_id,
        thread_id, message_id, fingerprint, admitted_version) VALUES (${workspaceId}, ${ctx.userId},
        ${admissionId}, ${generationId}, ${threadId}, ${messageId}, ${fingerprint(a)}, ${serverVersion})`;
    return { status: 'admitted' as const, serverVersion, replayed: false };
}

function terminalOps(a: Admission, current: CanonicalHistoryRecord, snapshot: CanonicalGenerationSnapshot) {
    const { status, content, reasoning, error } = snapshot;
    const updated_at = Math.floor(snapshot.completedAt / 1000);
    const tools = snapshot.toolCalls as BackgroundJob['tool_calls'];
    const message = { ...current, clock: nextSyncClock(current.clock), hlc: undefined, updated_at,
        pending: false, error: error ?? (status === 'aborted' ? 'stopped' : undefined),
        data: { ...data(current), content, reasoning_text: reasoning, usage: readRequestUsage(snapshot.usage),
            generation_state: status === 'error' ? 'failed' : status, background_job_status: status,
            background_job_error: error ?? null, error: error ?? null,
            ...(tools && { tool_calls: tools.map(({ transcript: _, ...call }) => call) }) } };
    const ops = [put(a, 'messages', message)];
    for (const call of tools ?? []) {
        const transcript = call.transcript;
        if (!transcript) continue;
        if (transcript.parentAssistantId !== a.messageId || transcript.callId !== call.id || transcript.toolName !== call.name) {
            throw jobsError(409, 'Tool transcript identity mismatch');
        }
        ops.push(put(a, 'messages', { id: randomUUID(), thread_id: a.threadId, role: 'tool', clock: 1,
            index: current.index, order_key: `${String(current.order_key)}:tool:${String(ops.length).padStart(6, '0')}`,
            created_at: updated_at, updated_at, deleted: false, data: canonicalToolResultData(transcript) }));
    }
    return ops;
}

async function finalize(
    tx: TransactionSql, ctx: WorkspaceContext, a: Admission, snapshot: CanonicalGenerationSnapshot,
): Promise<FinalizeChatGenerationResult> {
    const { workspaceId, threadId, messageId, generationId } = a;
    const saved = await receipt(tx, { workspaceId, userId: ctx.userId }, a, a);
    if (!saved) throw jobsError(409, 'Generation was not admitted');
    const { expectedWorkspaceRevision, onlyIfThreadUnavailable, ...terminal } = snapshot;
    const digest = fingerprint(terminal);
    if (saved.outcome) {
        if (saved.terminal_fingerprint !== digest) throw jobsError(409, 'Conflicting terminal snapshot');
        return saved.outcome.status === 'committed' ? { ...saved.outcome, replayed: true } : saved.outcome;
    }
    const thread = await record(tx, workspaceId, 'threads', threadId);
    if ((expectedWorkspaceRevision !== undefined && expectedWorkspaceRevision !== String(ctx.head)) ||
        (onlyIfThreadUnavailable && live(thread))) throw jobsError(503, 'History precondition changed');
    const row = await record(tx, workspaceId, 'messages', messageId);
    const current = live(row);
    let outcome: FinalizeChatGenerationResult;
    if (!thread || !row) outcome = { status: 'superseded', reason: 'missing' };
    else if (!live(thread) || !current) outcome = { status: 'superseded', reason: 'deleted' };
    else if (data(current).generation_id !== generationId) outcome = { status: 'superseded', reason: 'newer_generation' };
    else if (row.version !== saved.admitted_version) outcome = { status: 'superseded', reason: 'edited' };
    else {
        const serverVersion = await append(tx, ctx, workspaceId, terminalOps(a, current, snapshot));
        outcome = { status: 'committed', serverVersion, replayed: false };
    }
    await tx`UPDATE or3.chat_generations SET outcome = ${tx.json(outcome)}, terminal_fingerprint = ${digest}
        WHERE workspace_id = ${workspaceId} AND user_id = ${ctx.userId} AND admission_id = ${a.admissionId}`;
    return outcome;
}

function unavailableResult(): never {
    throw Object.assign(jobsError(409, 'Tool result unavailable'), { code: 'TOOL_RESULT_UNAVAILABLE' });
}

async function toolResult(
    tx: TransactionSql, actor: CanonicalHistoryActor, input: {
        admission: Admission; callId: string; reference: string; rows?: ToolResultArtifactRow[];
    }, write: boolean,
) {
    const ctx = await authorize(tx, actor, write);
    const a = validateAdmission(actor, input.admission);
    const saved = await receipt(tx, actor, a, a);
    const { workspaceId, threadId, messageId } = a;
    const parent = await record(tx, workspaceId, 'messages', messageId);
    const current = live(parent);
    if (!saved || !current || current.thread_id !== threadId || current.role !== 'assistant' ||
        data(current).generation_id !== a.generationId || saved.outcome?.status === 'superseded' ||
        (write && (saved.outcome || parent?.version !== saved.admitted_version)) ||
        !live(await record(tx, workspaceId, 'threads', threadId))) {
        throw jobsError(409, 'Tool result generation is no longer live');
    }
    const { callId, reference, rows } = input;
    const manifest = parseToolResultArtifact(reference);
    if (!manifest || manifest.threadId !== threadId || !callId || (write && rows?.length !== manifest.parts)) {
        unavailableResult();
    }
    const chunks = [];
    for (let index = 0; index < manifest.parts; index++) {
        const id = `tool-result:${manifest.id}:${index}`;
        const existing = await record(tx, workspaceId, 'kv', id);
        const stored = live(existing);
        if (existing && !stored) unavailableResult();
        const chunk = write ? rows?.[index] : stored;
        if (!chunk || chunk.id !== id || chunk.deleted || typeof chunk.value !== 'string' ||
            (stored && (stored.value !== chunk.value || stored.name !== chunk.name))) unavailableResult();
        chunks.push({ chunk, stored });
    }
    const identity = { threadId, parentAssistantId: messageId, callId };
    const result = chunks.map(({ chunk }) => chunk.value).join('');
    if (!matchesToolResultStorage(reference, result, identity)) unavailableResult();
    const canonical = await prepareToolResultStorage(result, identity);
    const ops: PendingOp[] = [];
    for (const [index, { chunk, stored }] of chunks.entries()) {
        const row = canonical.rows[index]!;
        if (chunk.name !== row.name || chunk.value !== row.value) unavailableResult();
        if (!stored && write) ops.push(put(a, 'kv', row));
    }
    if (ops.length) await append(tx, ctx, workspaceId, ops);
    return result;
}

export function jobsHistory(db: Database): History {
    return {
        async retainChatToolResult(actor, input) {
            await transaction(db, tx => toolResult(tx, actor, input, true));
            void notifyWorkspace(db, actor.workspaceId);
        },
        readChatToolResult(actor, input) {
            return transaction(db, tx => toolResult(tx, actor, input, false));
        },
        async readChatHistory(actor, query, signal) {
            signal?.throwIfAborted();
            const result = await transaction(db, async tx => {
                const { head } = await authorize(tx, actor, false);
                return readHistory(tx, actor.workspaceId, head, query, signal);
            });
            signal?.throwIfAborted();
            return result;
        },
        hasSettledChatGeneration(actor, identity, admission) {
            return transaction(db, async tx => {
                await authorize(tx, actor, false);
                return !!(await receipt(tx, actor, identity, admission && validateAdmission(actor, admission)))?.outcome;
            });
        },
        async admitChatGeneration(actor, input) {
            const result = await transaction(db, async tx => admit(tx, await authorize(tx, actor, true), validateAdmission(actor, input)));
            if (!result.replayed) void notifyWorkspace(db, actor.workspaceId);
            return result;
        },
        async finalizeChatGeneration(actor, { admission, snapshot }) {
            const result = await transaction(db, async tx => finalize(tx, await authorize(tx, actor, true),
                validateAdmission(actor, admission), snapshot));
            if (result.status === 'committed' && !result.replayed) void notifyWorkspace(db, actor.workspaceId);
            return result;
        },
    };
}
