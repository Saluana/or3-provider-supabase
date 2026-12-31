import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getConnectStore } from '~~/server/connect/store/registry';
import {
    ConnectStoreError, type ConnectEnvironmentScope, type ReserveConnectAuthorizationInput,
} from '~~/server/connect/store/types';
import { registerConnect } from '../src/runtime/server/connect';
import type { Database } from '../src/runtime/server/database';
import { createWorkspaceStore } from '../src/runtime/server/workspace';

const host = {
    name: 'Test computer', architecture: 'arm64', platform: 'test', driver: 'runs', runtime: 'openclaw',
    base_path: '/or3/', host_id: 'test-host', signing_public_key: 'test-signing', noise_public_key: 'test-noise',
} as const;
const now = 1_800_000_000_000;

function oneWinner<T>(results: PromiseSettledResult<T>[], code: ConnectStoreError['code']) {
    const successes = results.filter(result => result.status === 'fulfilled');
    const failures = results.filter(result => result.status === 'rejected');
    assert.equal(successes.length, 1);
    assert.equal(failures.length, results.length - 1);
    for (const { reason } of failures) {
        assert.ok(reason instanceof ConnectStoreError);
        assert.equal(reason.code, code);
    }
    return successes[0]!.value;
}

// Extend the disposable database journey. Host mocks cannot observe lock order,
// unique constraints, rollback or concurrent claims on independent connections.
export async function verifyConnect(db: Database) {
    registerConnect(db);
    const store = getConnectStore('postgresql')!;
    assert.ok(store);
    const sql = await db.ready();
    const workspaces = createWorkspaceStore(db);
    const createUser = () => workspaces.getOrCreateUser({ provider: 'basic-auth', providerUserId: randomUUID() });
    const { userId, firstWorkspace } = await createUser();
    const primary = { userId, workspaceId: firstWorkspace!.workspaceId };
    const second = { userId, ...await workspaces.createWorkspace({ userId, name: 'Second' }) };
    const outsider = { ...primary, userId: (await createUser()).userId };

    const request = () => ({
        deviceCodeHash: randomUUID(), userCodeHash: randomUUID(), host, now, expiresAt: now + 10_000,
    });
    async function reservation(scope: ConnectEnvironmentScope) {
        const input = request();
        await store.createAuthorization(input);
        const auth = await store.getAuthorizationByUserHash(input.userCodeHash, now);
        assert.ok(auth);
        assert.deepEqual(auth.host, host);
        assert.equal(auth.expires_at, input.expiresAt);
        assert.equal(auth.status, 'pending');
        const data: ReserveConnectAuthorizationInput = {
            ...scope, authorizationId: auth._id, now,
            environment: {
                ...host, id: randomUUID(), control_token_hash: randomUUID(),
                access_credential_ciphertext: 'access', tunnel_secret_ciphertext: 'tunnel',
            },
            limitPolicy: { scope: 'account', maxActiveEnvironments: 1 },
            claimToken: randomUUID(), claimUntil: now + 20, provisioningDeadlineAt: now + 100,
            activationDeadlineAt: now + 20_000, authorizationExpiresAt: now + 12_000,
        };
        return { input, data, scope };
    }
    const relay = { hostname: 'fixture.example.test', tunnelId: 'test-tunnel', dnsRecordId: 'test-dns' };
    function direct(data: ReserveConnectAuthorizationInput) {
        return { authorizationId: data.authorizationId, userId: data.userId, workspaceId: data.workspaceId,
            environment: { ...data.environment, hostname: relay.hostname, tunnel_id: relay.tunnelId,
                dns_record_id: relay.dnsRecordId }, now, limitPolicy: data.limitPolicy, credentialCiphertext: 'delivery' };
    }
    const poll = (hash: string, offset: number) => store.getAuthorizationByDeviceHash(hash, now + offset, 100);
    const claim = (token: string, offset: number) =>
        store.claimNextEnvironmentLifecycle(token, now + offset, now + offset + 100);

    const code = request();
    oneWinner(await Promise.allSettled([code, { ...code, deviceCodeHash: randomUUID() }]
        .map(input => store.createAuthorization(input))), 'conflict');
    const pending = await store.getAuthorizationByUserHash(code.userCodeHash, now);
    assert.ok(pending);
    assert.equal(await store.denyAuthorization(pending._id, now), true);
    assert.equal(await store.denyAuthorization(pending._id, now), false);
    assert.equal(await store.getAuthorizationByUserHash(code.userCodeHash, now), null);
    const stale = request();
    await store.createAuthorization(stale);
    assert.equal((await poll(stale.deviceCodeHash, 10_000))?.status, 'expired');
    await store.createAuthorization({ ...request(), userCodeHash: stale.userCodeHash, now: now + 10_000,
        expiresAt: now + 11_000 });

    const pair = await Promise.all([reservation(primary), reservation(second)]);
    await assert.rejects(store.reserveAuthorization({ ...pair[0].data, ...outsider }), { code: 'authorization_unavailable' });
    const reserved = oneWinner(await Promise.allSettled(pair.map(item => store.reserveAuthorization(item.data))),
        'environment_limit_reached');
    const { id, control_token_hash: hash } = reserved;
    const winner = pair.find(item => item.data.environment.id === id)!;
    const loser = pair.find(item => item !== winner)!;
    const { data, input, scope } = winner;
    assert.equal(reserved.status, 'provisioning');
    assert.equal(reserved.lifecycle_claimed_until, now + 20);
    assert.equal(reserved.runtime, host.runtime);
    assert.equal(reserved.noise_public_key, host.noise_public_key);
    assert.equal((await poll(input.deviceCodeHash, 1))?.expires_at, data.authorizationExpiresAt);
    assert.equal((await poll(loser.input.deviceCodeHash, 1))?.status, 'pending');
    await assert.rejects(store.reserveAuthorization(data), { code: 'authorization_unavailable' });
    await assert.rejects(store.approveAuthorization(direct(loser.data)), { code: 'environment_limit_reached' });
    const local = await reservation(loser.scope);
    local.data.limitPolicy.scope = 'workspace';
    await assert.rejects(store.reserveAuthorization({ ...local.data,
        environment: { ...local.data.environment, control_token_hash: hash! },
    }), { code: 'conflict' });
    assert.equal((await poll(local.input.deviceCodeHash, 1))?.status, 'pending');
    const localApproval = await store.approveAuthorization(direct(local.data));
    assert.equal(await store.revokeEnvironment(localApproval.environment_id, local.scope, now + 1), true);
    assert.equal(await store.rotateEnvironmentCredential(id, 'tunnel', 'tunnel', 'new-tunnel', now), true);
    assert.equal(await store.rotateEnvironmentCredential(id, 'tunnel', 'tunnel', 'stale', now), false);
    assert.equal(await store.completeEnvironmentProvisioning(id, data.claimToken, 'incomplete', now), false);
    assert.equal(await store.saveEnvironmentRelayProgress(id, 'provisioning', data.claimToken,
        { hostname: relay.hostname, relayAuthenticator: 'partial' }, now + 1), true);
    assert.equal(await claim('early', 19), null);
    const competing = await Promise.all(['one', 'two', 'three'].map(token => claim(token, 20)));
    assert.equal(competing.filter(Boolean).length, 1);
    const receipt = competing.find(entry => entry !== null)!;
    assert.equal(receipt.tunnel_secret_ciphertext, 'new-tunnel');
    assert.equal(receipt.relay_authenticator, 'partial');
    assert.equal(await store.saveEnvironmentRelayProgress(id, 'provisioning', data.claimToken, relay, now + 21), false);
    assert.equal(await store.abandonEnvironmentProvisioning(id, data.claimToken, now + 21), null);
    assert.equal(await store.recordEnvironmentLifecycleFailure(id, 'provisioning', receipt.lifecycle_claim_token!,
        'retry', now + 40, now + 21), true);
    assert.equal(await claim('too-soon', 39), null);
    const retried = await claim('retry', 40);
    assert.equal(retried?.lifecycle_attempts, 1);
    assert.equal(retried?.hostname, relay.hostname);
    assert.equal(await store.saveEnvironmentRelayProgress(id, 'provisioning', 'retry',
        { tunnelId: relay.tunnelId, dnsRecordId: relay.dnsRecordId, relayAuthenticator: 'complete' }, now + 41), true);
    assert.equal(await store.completeEnvironmentProvisioning(id, data.claimToken, 'stale', now + 42), false);
    assert.equal(await store.completeEnvironmentProvisioning(id, 'retry', 'delivery', now + 42), true);
    const [active] = await store.listEnvironments(scope);
    assert.equal(active?.id, id);
    assert.equal(active?.tunnel_secret_ciphertext, undefined);
    assert.equal(active?.relay_authenticator, 'complete');
    assert.equal(active?.base_path, host.base_path);
    assert.equal(await store.rotateEnvironmentCredential(id, 'access', 'access', 'rotated', now + 43), true);
    const revoke = { environmentId: id, scope, claimToken: 'remove', claimUntil: now + 400, now: now + 200 };
    for (const wrong of [loser.scope, { ...scope, userId: outsider.userId }]) {
        assert.equal((await store.listEnvironments(wrong)).length, 0);
        assert.equal(await store.getEnvironmentByControlTokenHash(hash!, wrong), null);
        assert.equal(await store.beginEnvironmentRevocation({ ...revoke, scope: wrong }), null);
        assert.equal(await store.revokeEnvironment(id, wrong, now + 44), false);
    }
    const deliveries = await Promise.all([0, 1, 2, 3].map(() => poll(input.deviceCodeHash, 50)));
    assert.ok(deliveries.every(row => row?.status === 'approved' && row.credential_ciphertext === 'delivery'));
    assert.equal((await store.getAuthorizationByUserHash(input.userCodeHash, now + 51))?.status, 'delivering');
    assert.equal((await store.listEnvironments(scope))[0]?.activation_claimed_at, now + 50);
    assert.equal(await store.rotateAuthorizationCredential(data.authorizationId, 'delivery', 'rotated', now + 51), true);
    assert.equal(await store.rotateAuthorizationCredential(data.authorizationId, 'delivery', 'stale', now + 52), false);
    assert.equal((await poll(input.deviceCodeHash, 150))?.credential_ciphertext, 'rotated');
    const consumed = await poll(input.deviceCodeHash, 151);
    assert.equal(consumed?.status, 'consumed');
    assert.equal(consumed?.credential_ciphertext, undefined);
    assert.equal((await poll(input.deviceCodeHash, 152))?.credential_ciphertext, undefined);
    assert.equal(await claim('claimed-computer', 20_001), null);

    const removals = await Promise.all([revoke, { ...revoke, claimToken: 'other' }]
        .map(item => store.beginEnvironmentRevocation(item)));
    assert.equal(removals.filter(item => item?.claimed).length, 1);
    const removing = removals.find(item => item?.claimed)!.environment;
    assert.equal(removing.access_credential_ciphertext, '');
    assert.equal((await store.listEnvironments(scope)).length, 0);
    assert.equal(await store.rotateEnvironmentCredential(id, 'access', '', 'stale', now + 201), false);
    await assert.rejects(store.reserveAuthorization(loser.data), { code: 'environment_limit_reached' });
    const removeToken = removing.lifecycle_claim_token!;
    assert.equal(await store.saveEnvironmentRelayProgress(id, 'revoking', removeToken,
        { dnsRecordId: '', relayAuthenticator: 'deleted-dns' }, now + 202), true);
    assert.equal((await claim('takeover', 400))?.dns_record_id, '');
    assert.equal(await store.completeEnvironmentRevocation(id, removeToken, now + 401), false);
    assert.equal(await store.completeEnvironmentRevocation(id, 'takeover', now + 402), true);
    assert.equal((await store.getEnvironmentByControlTokenHash(hash!, scope))?.status, 'revoked');

    const race = direct(loser.data);
    const created = oneWinner(await Promise.allSettled([store.approveAuthorization(race),
        store.approveAuthorization(race)]), 'authorization_unavailable');
    assert.equal(created.environment_id, race.environment.id);
    assert.equal((await poll(loser.input.deviceCodeHash, 10))?.status, 'approved');
    assert.equal(await store.revokeEnvironment(created.environment_id, loser.scope, now + 11), true);
    assert.equal((await poll(loser.input.deviceCodeHash, 12))?.status, 'expired');

    const abandoned = await reservation(primary);
    const late = await store.reserveAuthorization(abandoned.data);
    assert.equal((await claim('expired', 101))?.id, late.id);
    assert.equal((await store.abandonEnvironmentProvisioning(late.id, 'expired', now + 102))?.status, 'revoking');
    assert.equal(await store.completeEnvironmentRevocation(late.id, 'expired', now + 103), true);
    assert.equal((await poll(abandoned.input.deviceCodeHash, 104))?.status, 'expired');
    const activation = await reservation(primary);
    const unclaimed = await store.reserveAuthorization(activation.data);
    const token = activation.data.claimToken;
    await store.saveEnvironmentRelayProgress(unclaimed.id, 'provisioning', token, relay, now);
    assert.equal(await store.completeEnvironmentProvisioning(unclaimed.id, token, 'delivery', now + 1), true);
    assert.equal((await claim('unclaimed', 20_000))?.status, 'revoking');
    assert.equal(await store.completeEnvironmentRevocation(unclaimed.id, 'unclaimed', now + 20_001), true);

    // A viewer qualifies for workspace.read, but removal between reservation
    // and completion must bar publication and still allow worker cleanup.
    await sql`INSERT INTO or3.members (workspace_id, user_id, role)
        VALUES (${outsider.workspaceId}, ${outsider.userId}, 'viewer')`;
    const viewer = await reservation(outsider);
    const revokedMember = await store.reserveAuthorization(viewer.data);
    const viewerToken = viewer.data.claimToken;
    await store.saveEnvironmentRelayProgress(revokedMember.id, 'provisioning', viewerToken, relay, now);
    await sql`DELETE FROM or3.members WHERE workspace_id = ${outsider.workspaceId} AND user_id = ${outsider.userId}`;
    assert.equal(await store.completeEnvironmentProvisioning(revokedMember.id, viewerToken, 'delivery', now + 1), false);
    assert.equal((await claim('lost-member', 20))?.status, 'revoking');
    assert.equal(await store.completeEnvironmentRevocation(revokedMember.id, 'lost-member', now + 21), true);
    assert.equal((await poll(viewer.input.deviceCodeHash, 22))?.status, 'expired');

    const orphan = await reservation(second);
    await store.approveAuthorization(direct(orphan.data));
    await workspaces.removeWorkspace(second);
    assert.equal((await store.listEnvironments(second)).length, 0);
    assert.equal(await store.getEnvironmentByControlTokenHash(orphan.data.environment.control_token_hash, second), null);
    assert.equal(await store.getAuthorizationByUserHash(orphan.input.userCodeHash, now + 1), null);
    assert.equal((await poll(orphan.input.deviceCodeHash, 1))?.status, 'expired');
    const cleanup = await claim('orphan', 2);
    assert.equal(cleanup?.id, orphan.data.environment.id);
    assert.equal(cleanup?.status, 'revoking');
    assert.equal(await store.completeEnvironmentRevocation(cleanup!.id, 'orphan', now + 3), true);
    const purge = { authorizationUpdatedBefore: now + 30_000, revokedEnvironmentUpdatedBefore: now + 30_000, batchSize: 1 };
    assert.deepEqual(await store.purgeConnectRecords(purge), { authorizations: 1, environments: 1 });
    await store.purgeConnectRecords({ ...purge, batchSize: 500 });
    assert.equal((await sql`SELECT 1 FROM or3.connect_authorizations`).length, 0);
    assert.equal((await sql`SELECT 1 FROM or3.connect_environments`).length, 0);
}
