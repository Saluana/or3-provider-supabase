import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { getBackgroundJobProviderById } from '~~/server/utils/background-jobs/registry';
import {
    supportsClientToolHandoff, supportsDelegationCoordination, supportsDurableBackgroundJobs,
} from '~~/server/utils/background-jobs/capabilities';
import { prepareBackgroundHistory } from '~~/server/utils/background-jobs/admission-history';
import { jobsError } from '../src/runtime/server/jobs-common';
import { registerJobs } from '../src/runtime/server/jobs';
import { validateAdmission } from '../src/runtime/server/jobs-history';

vi.mock('~~/server/auth/session', () => ({}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({}) }));

// The live database fixture explicitly opens its pool. It cannot catch I/O
// during module registration or accidental advertisement of partial features.
it('registers a lazy durable provider with only supported execution capabilities', () => {
    const ready = vi.fn();
    registerJobs({ ready, close: vi.fn() });
    const provider = getBackgroundJobProviderById('postgresql')!;
    expect(supportsDurableBackgroundJobs(provider)).toBe(true);
    expect(supportsClientToolHandoff(provider)).toBe(false);
    expect(supportsDelegationCoordination(provider)).toBe(false);
    expect(provider.getAbortController).toBeUndefined();
    expect(ready).not.toHaveBeenCalled();
});

it('binds sanitized history to its original actor workspace before any write', () => {
    const actor = { userId: randomUUID(), workspaceId: randomUUID() };
    const scope = { workspaceId: actor.workspaceId, threadId: 'thread', messageId: 'assistant',
        syncProviderId: 'postgresql', admissionId: randomUUID() };
    const row = { clock: 1, created_at: 1, updated_at: 1 };
    const history = prepareBackgroundHistory({ ...scope, version: 1, kind: 'new-turn', generationId: randomUUID(),
        thread: { ...row, id: scope.threadId },
        userMessage: { ...row, id: 'question', thread_id: 'thread', role: 'user', index: 0 },
        assistantMessage: { ...row, id: 'assistant', thread_id: 'thread', role: 'assistant', index: 1 } }, scope);
    expect(validateAdmission(actor, history)).toEqual(history);
    expect(() => validateAdmission({ ...actor, workspaceId: randomUUID() }, history)).toThrow();
    expect(() => validateAdmission(actor, { ...history, thread: { ...history.thread!, deleted: true } })).toThrow();
    expect(jobsError(429, 'At capacity', 'BackgroundCapacityError')).toMatchObject({
        statusCode: 429, name: 'BackgroundCapacityError',
    });
});
