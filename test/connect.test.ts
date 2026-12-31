import { expect, it, vi } from 'vitest';
import { getConnectStore } from '~~/server/connect/store/registry';
import { registerConnect } from '../src/runtime/server/connect';

vi.mock('~~/server/auth/session', () => ({ resolveSessionContext: vi.fn() }));

// The disposable journey has a working pool. This check catches eager startup,
// unsafe error propagation and invalid limits reaching PostgreSQL without it.
it('registers lazily, rejects invalid bounds before I/O and hides driver details', async () => {
    const ready = vi.fn(async () => { throw new Error('example driver detail'); });
    registerConnect({ ready, close: async () => {} });
    const store = getConnectStore('postgresql')!;
    expect(store).toBeDefined();
    for (const value of [0, -1, 1.5, Infinity]) {
        await expect(store.getAuthorizationByDeviceHash('test', 0, value)).rejects.toThrow('Invalid Connect limit');
        await expect(store.purgeConnectRecords({
            authorizationUpdatedBefore: 0, revokedEnvironmentUpdatedBefore: 0, batchSize: value,
        })).rejects.toThrow('Invalid Connect limit');
    }
    expect(ready).not.toHaveBeenCalled();
    const unavailable = { statusCode: 503, statusMessage: 'PostgreSQL storage is unavailable' };
    await expect(store.getAuthorizationByDeviceHash('test', 0, 60_000)).rejects.toMatchObject(unavailable);
    await expect(store.createAuthorization({
        now: 0, expiresAt: 100, deviceCodeHash: 'test', userCodeHash: 'test',
        host: { name: 'fake', platform: 'test', architecture: 'test' },
    })).rejects.toMatchObject(unavailable);
    expect(ready).toHaveBeenCalledTimes(2);
});
