import { backgroundClientToolDigest, backgroundClientToolTokenDigest } from '~~/shared/chat/background-client-tool-claim';
import { backgroundJobClientToolIdentity } from '~~/server/utils/background-jobs/client-tool-identity';
import { toolCallFingerprint } from '~~/shared/chat/tool-ledger';
import { fingerprint } from './fingerprint';
import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import { registerBackgroundJobProvider } from '~~/server/utils/background-jobs/registry';
import { getJobConfig } from '~~/server/utils/background-jobs/store';
import { getScopedAdmissionKey } from '~~/server/utils/background-jobs/admission-cancels';
import {
    getChatJobExecution, type BackgroundJob, type BackgroundJobConfig, type BackgroundJobExecution, type CreateJobParams,
    type DurableBackgroundJobProvider, type GenerationHistoryPhase, type TerminalGenerationSnapshot,
} from '~~/server/utils/background-jobs/types';
import { readRequestUsage } from '~~/shared/chat/compaction';
import { query, transaction, type Database } from './database';
import { authorize, jobsError } from './jobs-common';
import { validateAdmission } from './jobs-history';

export { jobsSchema } from './jobs-schema';

type Job = BackgroundJob & Required<Pick<BackgroundJob, 'kind' | 'execution' | 'historyPhase'>>;
type Row = { job: Job };

function admissionKey(params: CreateJobParams) {
    const { userId, execution, idempotencyKey, generationId, threadId, messageId } = params;
    if (!execution?.workspaceId || execution.version !== 1) throw jobsError(400, 'Missing execution scope');
    if (params.kind === 'workflow' && 'kind' in execution && execution.kind === 'workflow') {
        return idempotencyKey ? fingerprint(['workflow', execution.workspaceId, idempotencyKey]) : null;
    }
    const chat = getChatJobExecution(params);
    if (!chat?.history || params.syncProviderId !== 'postgresql' || params.historyPhase !== 'admission_pending' ||
        chat.delegationRecoveryPolicy || chat.clientToolCall || chat.delegationWait || chat.delegationDispatch || chat.modelDispatch !== 'ready' ||
        !/^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/.test(chat.apiKeyCiphertext)) {
        throw jobsError(400, 'Unsupported chat execution');
    }
    const a = validateAdmission({ userId, workspaceId: execution.workspaceId }, chat.history);
    if (a.generationId !== generationId || a.threadId !== threadId || a.messageId !== messageId ||
        idempotencyKey !== getScopedAdmissionKey(userId, execution.workspaceId, a.admissionId)) {
        throw jobsError(400, 'Invalid admission identity');
    }
    return fingerprint(idempotencyKey);
}

async function create(tx: TransactionSql, params: CreateJobParams, config: BackgroundJobConfig) {
    const key = admissionKey(params);
    const { userId, threadId, messageId, model, generationId, syncProviderId } = params;
    const execution = params.execution!;
    const { workspaceId } = execution;
    const kind = params.kind ?? 'chat';
    // One short admission gate across all pools. Under READ COMMITTED the
    // following statements see the winning admission or Stop before capacity.
    await tx`SELECT pg_advisory_xact_lock(hashtext('or3:jobs:admission'))`;
    const ctx = await authorize(tx, { workspaceId, userId }, true);
    const media = getChatJobExecution(params)?.media;
    if (media) {
        const [principal] = await tx`SELECT 1 FROM or3.users WHERE id=${userId}
            AND provider=${media.provider} AND provider_user_id=${media.providerUserId}`;
        if (!principal || media.incarnation !== ctx.history || !media.storage ||
            (media.credential !== null && !/^[a-f0-9]{64}$/.test(media.credential))) {
            throw jobsError(409, 'Media admission changed');
        }
    }
    if (key) {
        const [existing] = await tx<Row[]>`SELECT job FROM or3.jobs
            WHERE user_id = ${userId} AND admission_key = ${key} FOR UPDATE`;
        if (existing) {
            const job = existing.job;
            if (job.execution.workspaceId !== workspaceId || job.kind !== kind || job.threadId !== threadId ||
                job.messageId !== messageId || job.generationId !== generationId || job.model !== model ||
                fingerprint(getChatJobExecution(job)?.media ?? null) !== fingerprint(media ?? null) ||
                fingerprint(getChatJobExecution(job)?.history ?? null) !== fingerprint(getChatJobExecution(params)?.history ?? null)) {
                throw jobsError(409, 'Admission already belongs to another request');
            }
            return job.id;
        }
        const [marker] = await tx`SELECT 1 FROM or3.job_cancellations WHERE user_id = ${userId}
            AND admission_key = ${key} AND expires_at > ${Date.now()}`;
        if (marker) throw jobsError(409, 'Background admission cancelled', 'AdmissionCancelledError');
    }
    const [count] = await tx<{ total: number; by_user: number; by_workspace: number }[]>`
        SELECT count(*)::integer AS total, (count(*) FILTER (WHERE user_id = ${userId}))::integer AS by_user,
            (count(*) FILTER (WHERE workspace_id = ${workspaceId}))::integer AS by_workspace
        FROM or3.jobs WHERE status = 'streaming'`;
    if (count!.total >= config.maxConcurrentJobs || count!.by_user >= config.maxConcurrentJobsPerUser ||
        count!.by_workspace >= config.maxConcurrentJobsPerWorkspace) {
        throw jobsError(429, 'Maximum concurrent background jobs reached', 'BackgroundCapacityError');
    }
    const now = Date.now();
    const job: Job = {
        id: randomUUID(), userId, threadId, messageId, model, generationId, syncProviderId, kind, execution,
        content: params.initialContent ?? '', reasoning: params.initialReasoning ?? '', chunksReceived: 0,
        startedAt: now, lastActivityAt: now, attempts: 0, status: 'streaming',
        historyPhase: kind === 'workflow' ? 'committed' : 'admission_pending',
        tool_calls: params.tool_calls, workflow_state: params.workflow_state,
    };
    await tx`INSERT INTO or3.jobs (id, user_id, workspace_id, admission_key, kind, started_at, activity_at, status, phase, job)
        VALUES (${job.id}, ${userId}, ${workspaceId}, ${key}, ${kind}, ${now}, ${now}, ${job.status},
            ${job.historyPhase}, ${JSON.stringify(job)}::text::json)`;
    return job.id;
}

// Keep the indexed worker projection and the host document in one mutation.
// Every caller holds the row lock before checking the lease and changing it.
async function save(tx: TransactionSql, job: Job) {
    await tx`UPDATE or3.jobs SET job = ${JSON.stringify(job)}::text::json, status = ${job.status},
        activity_at = ${job.lastActivityAt ?? job.startedAt}, completed_at = ${job.completedAt ?? null},
        lease_until = ${job.leaseExpiresAt ?? null}, revision = revision + 1,
        retry_at = CASE WHEN phase = ${job.historyPhase} THEN retry_at END,
        retries = CASE WHEN phase = ${job.historyPhase} THEN retries ELSE 0 END,
        phase = ${job.historyPhase} WHERE id = ${job.id}`;
}

function owns(job: Job, owner?: string) {
    if (job.kind === 'workflow') return owner === undefined;
    return !!owner && job.leaseOwner === owner && (job.leaseExpiresAt ?? 0) > Date.now();
}

function stopped(): never {
    throw jobsError(409, 'Job stopped by user', 'AbortError');
}

function terminate(job: Job, snapshot: TerminalGenerationSnapshot) {
    if (getChatJobExecution(job)?.cancellationRequestedAt && snapshot.status !== 'aborted') stopped();
    job.status = snapshot.status;
    job.content = snapshot.content;
    job.reasoning = snapshot.reasoning;
    job.tool_calls = snapshot.toolCalls ?? job.tool_calls;
    job.usage = readRequestUsage(snapshot.usage) ?? job.usage;
    job.completedAt = snapshot.completedAt;
    job.error = snapshot.error;
    delete job.leaseOwner;
    delete job.leaseExpiresAt;
    if (job.historyPhase === 'ready') job.historyPhase = 'finalization_pending';
}

function stop(job: Job) {
    const execution = getChatJobExecution(job);
    if (execution && (job.leaseExpiresAt ?? 0) > Date.now()) {
        execution.cancellationRequestedAt ??= Date.now();
    } else {
        terminate(job, { status: 'aborted', content: job.content, reasoning: job.reasoning, completedAt: Date.now() });
    }
}

async function claim(tx: TransactionSql, id: string | undefined, owner: string, now: number, until: number) {
    if (!owner || !Number.isSafeInteger(until) || until <= now) return null;
    const [row] = await tx<Row[]>`SELECT job FROM or3.jobs
        WHERE kind = 'chat' AND status = 'streaming' AND phase = 'ready'
            AND job->'execution'->'clientToolCall' IS NULL
            AND (lease_until IS NULL OR lease_until <= ${Math.min(now, Date.now())})
            ${id === undefined ? tx`` : tx`AND id = ${id}`}
        ORDER BY started_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!row || until <= Date.now()) return null;
    const { job } = row;
    const execution = getChatJobExecution(job)!;
    // No dispatch before a canonical admission, or after a settled receipt,
    // role revocation, changed assistant or deleted thread. The host rechecks
    // permissions and project scope again immediately before dispatch.
    const [eligible] = await tx`SELECT 1 FROM or3.chat_generations g
        JOIN or3.workspaces w ON w.id = g.workspace_id AND w.deleted_at IS NULL
        JOIN or3.members m ON m.workspace_id = w.id AND m.user_id = g.user_id AND m.role IN ('owner','editor')
        JOIN or3.records a ON a.workspace_id = w.id AND a.table_name = 'messages'
            AND a.pk = g.message_id AND a.version = g.admitted_version
        JOIN or3.records t ON t.workspace_id = w.id AND t.table_name = 'threads'
            AND t.pk = g.thread_id AND NOT t.deleted AND t.payload->>'deleted' = 'false'
        WHERE g.workspace_id = ${execution.workspaceId} AND g.user_id = ${job.userId}
            AND g.admission_id = ${execution.history!.admissionId} AND g.generation_id = ${job.generationId!}
            AND g.outcome IS NULL`;
    if (!eligible) {
        terminate(job, { status: 'aborted', content: job.content, reasoning: job.reasoning, completedAt: Date.now() });
        await save(tx, job);
        return null;
    }
    // Leave interrupted dispatch and cancellation evidence intact. The host
    // classifies those attempts without calling the model again.
    if (job.attempts && execution.modelDispatch === 'ready' && !execution.cancellationRequestedAt) {
        job.content = execution.contentBase ?? '';
        job.reasoning = execution.reasoningBase ?? '';
        job.usage = readRequestUsage(execution.normalizedToolState?.requestUsage);
        job.chunksReceived = 0;
    }
    job.attempts = (job.attempts ?? 0) + 1;
    job.leaseOwner = owner;
    job.leaseExpiresAt = until;
    await save(tx, job);
    return job;
}

function transition(job: Job, phase: GenerationHistoryPhase) {
    const before = job.historyPhase;
    if (before === phase) return true;
    if (before === 'admission_pending') {
        if (phase === 'blocked' && job.status === 'streaming') {
            terminate(job, { status: 'error', error: 'Canonical admission refused', completedAt: Date.now(),
                content: job.content, reasoning: job.reasoning });
        } else if (phase !== 'blocked' && phase !== (job.status === 'streaming' ? 'ready' : 'finalization_pending')
            && !(phase === 'superseded' && job.status !== 'streaming')) return false;
    } else if (before !== 'finalization_pending' || !['committed', 'superseded', 'blocked'].includes(phase)) return false;
    job.historyPhase = phase;
    return true;
}

function sameAdmission(prior: BackgroundJobExecution, next: BackgroundJobExecution) {
    return next.version === 1 && !!next.history && !!next.modelDispatch &&
        !next.delegationWait && !next.delegationRecoveryPolicy && !next.delegationDispatch &&
        !next.cancellationRequestedAt && next.workspaceId === prior.workspaceId &&
        next.apiKeyCiphertext === prior.apiKeyCiphertext && next.credentialSource === prior.credentialSource &&
        fingerprint(next.history) === fingerprint(prior.history) &&
        fingerprint(next.media ?? null) === fingerprint(prior.media ?? null);
}

function reviewedCall(job: Job, callId: string, token: string) {
    const execution = getChatJobExecution(job);
    const call = execution?.clientToolCall;
    const identity = backgroundJobClientToolIdentity(job);
    if (job.status !== 'streaming' || job.historyPhase !== 'ready' || execution?.cancellationRequestedAt ||
        !call || call.callId !== callId || !identity || backgroundClientToolDigest(identity) !== backgroundClientToolTokenDigest(token))
        return;
    return call;
}

export function createJobs(db: Database, config: () => BackgroundJobConfig = getJobConfig): DurableBackgroundJobProvider {
    function mutate<T>(id: string, missing: T, apply: (job: Job) => T, user?: string) {
        return transaction(db, async tx => {
            const [row] = await tx<Row[]>`SELECT job FROM or3.jobs WHERE id = ${id}
                ${user === undefined ? tx`` : tx`AND user_id = ${user}`} FOR UPDATE`;
            if (!row) return missing;
            const result = apply(row.job);
            if (result !== false) await save(tx, row.job);
            return result;
        });
    }
    // A parked job has no worker lease. A browser must prove both the exact
    // reviewed call and current write access before claiming or settling it.
    function handoff<T>(id: string, userId: string, rejected: T, apply: (job: Job) => T) {
        return transaction(db, async tx => {
            // Match creation's workspace-before-job lock order on retry.
            const [scope] = await tx<{ workspace_id: string }[]>`SELECT workspace_id FROM or3.jobs
                WHERE id=${id} AND user_id=${userId}`;
            if (!scope) return rejected;
            const workspaceId = scope.workspace_id;
            const state = await authorize(tx, { workspaceId, userId }, true);
            const [row] = await tx<Row[]>`SELECT job FROM or3.jobs WHERE id=${id} AND user_id=${userId}
                AND workspace_id=${workspaceId} AND status='streaming' AND phase='ready' AND lease_until IS NULL FOR UPDATE`;
            if (!row || row.job.execution.workspaceId !== workspaceId) return rejected;
            const { job } = row;
            const execution = getChatJobExecution(job);
            if (!execution?.history || (execution.media && execution.media.incarnation !== state.history)) return rejected;
            const [eligible] = await tx`SELECT 1 FROM or3.chat_generations g JOIN or3.records a
                ON a.workspace_id=g.workspace_id AND a.table_name='messages' AND a.pk=g.message_id AND a.version=g.admitted_version
                JOIN or3.records t ON t.workspace_id=g.workspace_id AND t.table_name='threads' AND t.pk=g.thread_id
                WHERE g.workspace_id=${workspaceId} AND g.user_id=${userId} AND g.generation_id=${job.generationId!}
                AND g.admission_id=${execution.history.admissionId} AND g.outcome IS NULL
                AND NOT t.deleted AND t.payload->>'deleted'='false'`;
            if (!eligible) return rejected;
            const result = apply(job);
            if (result !== rejected) {
                job.lastActivityAt = Date.now();
                await save(tx, job);
            }
            return result;
        });
    }
    function finish(id: string, owner: string | undefined, snapshot: (job: Job) => TerminalGenerationSnapshot) {
        return mutate(id, false, job => {
            if (job.status !== 'streaming' || !owns(job, owner)) return false;
            terminate(job, snapshot(job));
            return true;
        });
    }
    return {
        name: 'postgresql',
        progressWritesCheckAbort: true,
        createJob(params) {
            return transaction(db, tx => create(tx, params, config()));
        },
        async getJob(id, user, signal) {
            signal?.throwIfAborted();
            const row = await query(db, async sql => (await sql<Row[]>`SELECT job FROM or3.jobs
                WHERE id = ${id} AND (${user} = '*' OR user_id = ${user})`)[0]);
            signal?.throwIfAborted();
            return row?.job ?? null;
        },
        async getJobControl(id, user, signal) {
            signal?.throwIfAborted();
            type Control = {
                status: Job['status']; attempts: number; owner: string | null; workspace_id: string; revision: string;
            };
            const row = await query(db, async sql => (await sql<Control[]>`SELECT status, workspace_id, revision,
                (job->>'attempts')::integer AS attempts, job->>'leaseOwner' AS owner FROM or3.jobs
                WHERE id = ${id} AND (${user} = '*' OR user_id = ${user})`)[0]);
            signal?.throwIfAborted();
            return row ? { status: row.status, attempts: row.attempts, workspaceId: row.workspace_id,
                leaseOwner: row.owner ?? undefined, revision: Number(row.revision) } : null;
        },
        findJobByIdempotencyKey(key, user) {
            return query(db, async sql => (await sql<Row[]>`SELECT job FROM or3.jobs
                WHERE user_id = ${user} AND admission_key = ${fingerprint(key)}`)[0]?.job ?? null);
        },
        cancelAdmission(user, key) {
            return transaction(db, async tx => {
                const digest = fingerprint(key);
                await tx`SELECT pg_advisory_xact_lock(hashtext('or3:jobs:admission'))`;
                const [row] = await tx<Row[]>`SELECT job FROM or3.jobs WHERE user_id = ${user}
                    AND admission_key = ${digest} FOR UPDATE`;
                if (row && row.job.status !== 'streaming') return { aborted: false, pending: false, jobId: row.job.id };
                await tx`INSERT INTO or3.job_cancellations (user_id, admission_key, expires_at)
                    VALUES (${user}, ${digest}, ${Date.now() + 600_000}) ON CONFLICT (user_id, admission_key)
                    DO UPDATE SET expires_at = excluded.expires_at`;
                if (!row) return { aborted: false, pending: true };
                stop(row.job);
                await save(tx, row.job);
                return { aborted: true, pending: false, jobId: row.job.id };
            });
        },
        abortJob(id, user) {
            return mutate(id, false, job => {
                if (job.status !== 'streaming') return false;
                stop(job);
                return true;
            }, user);
        },
        checkJobAborted(id) {
            return query(db, async sql => {
                const [row] = await sql`SELECT 1 FROM or3.jobs WHERE id = ${id} AND status = 'streaming'
                    AND job->'execution'->>'cancellationRequestedAt' IS NULL`;
                return !row;
            });
        },
        claimJob: (id, owner, now, until) => transaction(db, tx => claim(tx, id, owner, now, until)),
        claimNextJob: (owner, now, until) => transaction(db, tx => claim(tx, undefined, owner, now, until)),
        renewJobLease(id, owner, now, until) {
            return mutate(id, false, job => {
                if (job.status !== 'streaming' || !owns(job, owner) || job.leaseExpiresAt! <= now ||
                    !Number.isSafeInteger(until) || until <= Math.max(now, Date.now())) return false;
                job.leaseExpiresAt = Math.max(job.leaseExpiresAt!, until);
                return true;
            });
        },
        updateJobExecution(id, execution, owner) {
            return mutate(id, false, job => {
                const prior = getChatJobExecution(job);
                if (!prior || job.status !== 'streaming' || !owns(job, owner)) return false;
                if (prior.cancellationRequestedAt) stopped();
                if (!sameAdmission(prior, execution) || prior.clientToolCall) return false;
                const call = execution.clientToolCall;
                if (call) {
                    const pending = execution.pendingToolCalls?.[0];
                    if (execution.modelDispatch !== 'ready' || call.claimToken || call.claimExpiresAt ||
                        pending?.id !== call.callId || pending.function.name !== call.name ||
                        pending.function.arguments !== call.arguments || call.definition.function.name !== call.name ||
                        toolCallFingerprint(call.name, call.arguments) !== call.argumentFingerprint) return false;
                    delete job.leaseOwner;
                    delete job.leaseExpiresAt;
                }
                job.execution = execution;
                job.lastActivityAt = Date.now();
                return true;
            });
        },
        claimClientToolCall(id, user, callId, token, until) {
            return handoff<Job | null>(id, user, null, job => {
                const call = reviewedCall(job, callId, token);
                if (!call || !Number.isSafeInteger(until) || until <= Date.now() ||
                    (call.claimToken && (call.claimExpiresAt ?? 0) > Date.now())) return null;
                call.claimToken = token;
                call.claimExpiresAt = until;
                call.claimFingerprint = toolCallFingerprint(call.name, call.arguments);
                return job;
            });
        },
        settleClientToolCall(id, user, callId, token, execution, toolCalls) {
            return handoff(id, user, false, job => {
                const call = reviewedCall(job, callId, token);
                if (!call || call.claimToken !== token || (call.claimExpiresAt ?? 0) <= Date.now() ||
                    call.claimFingerprint !== toolCallFingerprint(call.name, call.arguments) ||
                    !sameAdmission(getChatJobExecution(job)!, execution) || execution.clientToolCall ||
                    execution.modelDispatch !== 'ready' || !execution.checkpointedToolCallIds?.includes(callId)) return false;
                job.execution = execution;
                job.tool_calls = toolCalls;
                return true;
            });
        },
        async updateJob(id, update) {
            const saved = await mutate(id, false, job => {
                if (job.status === 'aborted') stopped();
                if (job.status !== 'streaming' || !owns(job, update.leaseOwner)) return false;
                if (getChatJobExecution(job)?.cancellationRequestedAt) stopped();
                job.content += update.contentChunk ?? '';
                job.reasoning += update.reasoningChunk ?? '';
                job.chunksReceived = update.chunksReceived ?? job.chunksReceived;
                job.usage = readRequestUsage(update.usage) ?? job.usage;
                job.tool_calls = update.tool_calls ?? job.tool_calls;
                job.workflow_state = update.workflow_state ?? job.workflow_state;
                job.lastActivityAt = Date.now();
                return true;
            });
            if (!saved && update.leaseOwner) throw jobsError(409, 'Worker lease lost', 'BackgroundJobLeaseLostError');
        },
        saveTerminalSnapshot: (id, snapshot, owner) => finish(id, owner, () => snapshot),
        async completeJob(id, content, owner) {
            await finish(id, owner, job => ({ status: 'complete', content, reasoning: job.reasoning, completedAt: Date.now() }));
        },
        async failJob(id, error, owner) {
            await finish(id, owner, job => ({ status: 'error', error, content: job.content, reasoning: job.reasoning,
                completedAt: Date.now() }));
        },
        completeAdmissionHistoryPhase(id, user) {
            return mutate<Job | null>(id, null, job => {
                if (job.historyPhase === 'admission_pending') {
                    transition(job, job.status === 'streaming' ? 'ready' : 'finalization_pending');
                }
                return job;
            }, user);
        },
        setHistoryPhase(id, phase, options) {
            return mutate(id, false, job => (!options?.from || options.from.includes(job.historyPhase)) && transition(job, phase));
        },
        async deferHistoryRetry(id, user, options) {
            const now = Date.now();
            const min = Math.max(0, options?.minDelayMs ?? 0);
            await query(db, async sql => sql`UPDATE or3.jobs SET retries = retries + 1,
                retry_at = greatest(retry_at, ${now}::bigint + greatest(${min}::bigint, least(60000, 10000 << least(retries, 3))))
                WHERE id = ${id} AND user_id = ${user} AND phase IN ('admission_pending','finalization_pending')`);
        },
        getPendingHistoryJobs(limit) {
            return query(db, async sql => (await sql<Row[]>`SELECT job FROM or3.jobs
                WHERE phase IN ('admission_pending','finalization_pending') AND (retry_at IS NULL OR retry_at <= ${Date.now()})
                ORDER BY coalesce(retry_at, started_at), started_at, id LIMIT ${Math.min(100, Math.max(1, limit))}`)
                .map(row => row.job));
        },
        cleanupExpired() {
            const now = Date.now();
            const { jobTimeoutMs, completedJobRetentionMs } = config();
            return transaction(db, async tx => {
                const expired = await tx<Row[]>`SELECT job FROM or3.jobs WHERE status = 'streaming'
                    AND activity_at < ${now - jobTimeoutMs} ORDER BY activity_at LIMIT 100 FOR UPDATE SKIP LOCKED`;
                for (const { job } of expired) {
                    const cancelled = !!getChatJobExecution(job)?.cancellationRequestedAt;
                    terminate(job, { status: cancelled ? 'aborted' : 'error', error: cancelled ? undefined : 'Job timed out',
                        content: job.content, reasoning: job.reasoning, completedAt: now });
                    await save(tx, job);
                }
                const removed = await tx`DELETE FROM or3.jobs WHERE id IN (SELECT id FROM or3.jobs
                    WHERE phase IN ('committed','superseded') AND completed_at < ${now - completedJobRetentionMs}
                    ORDER BY completed_at LIMIT 100 FOR UPDATE SKIP LOCKED)`;
                await tx`DELETE FROM or3.job_cancellations WHERE expires_at <= ${now}`;
                return expired.length + removed.count;
            });
        },
        getActiveJobCount() {
            return query(db, async sql => (await sql`SELECT count(*)::integer AS n FROM or3.jobs WHERE status = 'streaming'`)[0]!.n);
        },
        getShutdownBlockerCount() {
            return query(db, async sql => (await sql`SELECT count(*)::integer AS n FROM or3.jobs
                WHERE status = 'streaming' OR phase IN ('admission_pending','finalization_pending')`)[0]!.n);
        },
    };
}

export function registerJobs(db: Database) {
    registerBackgroundJobProvider('postgresql', createJobs(db));
}
