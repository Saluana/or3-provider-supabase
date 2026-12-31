import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { createAdminStores } from '../src/runtime/server/admin';
import { transaction, type Database } from '../src/runtime/server/database';
import { createWorkspaceStore } from '../src/runtime/server/workspace';

/** Real transactions catch concurrent identity and invite races that the host's mock stores cannot. */
export async function verifyWorkspace(db: Database) {
    const store = createWorkspaceStore(db);
    const sql = await db.ready();
    const [privacy] = await sql`SELECT
        NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
            AND has_schema_privilege(rolname, 'or3', 'USAGE')) AS private,
        NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'or3' AND NOT rowsecurity) AS guarded`;
    assert.ok(privacy?.private && privacy.guarded);

    const owner = { provider: 'supabase', providerUserId: randomUUID(), email: randomUUID() + '@example.test' };
    await assert.rejects(transaction(db, async tx => {
        await tx`INSERT INTO or3.users (id, provider, provider_user_id) VALUES
            (${randomUUID()}, ${owner.provider}, ${owner.providerUserId})`;
        throw new Error('Simulated interruption');
    }), { statusCode: 503, statusMessage: 'PostgreSQL storage is unavailable' });
    assert.equal(await store.getUser!(owner), null);
    const logins = await Promise.all(Array.from({ length: 6 }, () => store.getOrCreateUser(owner)));
    const created = logins.filter(result => result.createdUser);
    assert.equal(created.length, 1);
    const { userId, firstWorkspace } = created[0]!;
    assert.ok(firstWorkspace);
    assert.ok(logins.every(result => result.userId === userId));
    assert.notEqual(userId, owner.providerUserId);
    assert.equal((await store.listUserWorkspaces(userId)).length, 1);
    const workspaceId = firstWorkspace.workspaceId;
    const outsider = await store.getOrCreateUser({ ...owner, provider: 'basic-auth' });
    assert.notEqual(outsider.userId, userId);
    assert.equal((await store.listUserWorkspaces(outsider.userId, workspaceId)).length, 0);
    assert.equal(await store.getWorkspaceRole({ userId: outsider.userId, workspaceId }), null);
    await assert.rejects(store.setActiveWorkspace({ userId: outsider.userId, workspaceId }), { statusCode: 403 });

    const team = {
        workspaceId, tokenHash: randomUUID(), email: randomUUID() + '@example.test',
        provider: 'supabase', providerUserId: randomUUID(),
    };
    await store.createInvite!({
        ...team, role: 'viewer', invitedByUserId: userId, expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    assert.deepEqual(await store.validateInvite!({ ...team, email: owner.email }), { ok: false, reason: 'email_mismatch' });
    const joins = await Promise.all([store.acceptInviteWithPersonalWorkspace!(team), store.acceptInviteWithPersonalWorkspace!(team)]);
    const joined = joins.find(result => result.ok);
    assert.ok(joined?.ok && joined.personalWorkspace);
    assert.equal(joins.filter(result => !result.ok && result.reason === 'already_used').length, 1);
    assert.notEqual((await store.getOrCreateDefaultWorkspace(joined.userId)).workspaceId, workspaceId);
    assert.equal(await store.getWorkspaceRole({ userId: joined.userId, workspaceId }), 'viewer');
    await assert.rejects(store.updateWorkspace({ userId: joined.userId, workspaceId, name: 'Refused' }), { statusCode: 403 });
    await assert.rejects(store.removeWorkspace({ userId: joined.userId, workspaceId }), { statusCode: 403 });

    const signup = {
        invite_id: randomUUID(), token_hash: randomUUID(), email: randomUUID() + '@example.test',
        provider: 'supabase', provider_user_id: randomUUID(),
    };
    const revoked = {
        id: randomUUID(), email: signup.email, token_hash: randomUUID(),
        expires_at: Date.now() + 600_000, created_by_admin: 'test',
    };
    await store.createSignupInvite!(revoked);
    assert.equal((await store.findSignupInviteByTokenHash!(revoked))?.expires_at, revoked.expires_at);
    assert.deepEqual(await store.revokeSignupInvite!(revoked), { ok: true });
    assert.deepEqual(await store.validateSignupInvite!(revoked), { ok: false, reason: 'revoked' });
    await store.createSignupInvite!({ ...signup, id: signup.invite_id, expires_at: Date.now() + 600_000, created_by_admin: 'test' });
    const attempts = await Promise.all([store.acceptSignupInviteAndProvisionUser!(signup), store.acceptSignupInviteAndProvisionUser!(signup)]);
    const [a, b] = attempts;
    assert.ok(a?.ok && b?.ok);
    assert.equal(a.user_id, b.user_id);
    assert.equal(a.workspace_id, b.workspace_id);
    assert.notEqual(a.created, b.created);
    assert.deepEqual(await store.acceptSignupInviteAndProvisionUser!({ ...signup, provider_user_id: randomUUID() }),
        { ok: false, reason: 'already_used' });
    assert.equal(await store.findSignupInviteByTokenHash!(signup), null);
    assert.ok(!(await store.listSignupInvites!({ limit: 100 })).invites.some(row => 'token_hash' in row));

    await store.removeWorkspace({ userId, workspaceId });
    assert.equal(await store.getWorkspaceRole({ userId: joined.userId, workspaceId }), null);
    const fallback = await Promise.all(Array.from({ length: 4 }, () => store.getOrCreateDefaultWorkspace(userId)));
    assert.equal(fallback.filter(result => result.created).length, 1);
    assert.equal(new Set(fallback.map(result => result.workspaceId)).size, 1);
    assert.notEqual(fallback[0]?.workspaceId, workspaceId);

    // The default lookup locks the user and reads membership via MVCC.
    // Race it against a switch and retirement, which lock the workspace first.
    const temporary = await store.createWorkspace({ userId, name: 'Temporary' });
    const selection = { userId, workspaceId: temporary.workspaceId };
    await store.setActiveWorkspace(selection);
    const [, switched] = await Promise.all([
        store.getOrCreateDefaultWorkspace(userId),
        store.setActiveWorkspace(selection).then(() => 200, error => error.statusCode),
        store.removeWorkspace(selection),
    ]);
    assert.ok(switched === 200 || switched === 403);
    assert.equal((await store.getOrCreateDefaultWorkspace(userId)).workspaceId, fallback[0]!.workspaceId);

    const admin = createAdminStores(db);
    const event = {} as H3Event;
    const users = admin.createAdminUserStore(event);
    await users.grantAdmin({ userId });
    assert.equal(await users.isAdmin({ userId }), true);
    assert.equal(await users.isAdmin({ userId: outsider.userId }), false);
    await users.revokeAdmin({ userId });
    assert.equal(await users.isAdmin({ userId }), false);

    const access = admin.createWorkspaceAccessStore(event);
    await access.restoreWorkspace({ workspaceId });
    assert.equal((await access.getWorkspace({ workspaceId }))?.memberCount, 2);
    await assert.rejects(access.upsertExistingMember!({
        workspaceId, emailOrProviderId: owner.email, role: 'editor',
    }), { statusCode: 404 }); // Same email, different external identities.
    await access.upsertExistingMember!({ workspaceId, emailOrProviderId: team.email, role: 'owner' });
    const changes = await Promise.allSettled([
        access.setMemberRole({ workspaceId, userId, role: 'editor' }),
        access.removeMember({ workspaceId, userId: joined.userId }),
    ]);
    assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(changes.find(result => result.status === 'rejected')?.reason.statusCode, 409);
    const owners = (await access.listMembers({ workspaceId })).filter(member => member.role === 'owner');
    assert.equal(owners.length, 1);
    assert.equal((await access.getWorkspace({ workspaceId }))?.ownerUserId, owners[0]?.userId);
    assert.ok((await access.listWorkspaces({ page: 1, perPage: 1 })).total >= 2);

    const settings = admin.createWorkspaceSettingsStore(event);
    const key = 'plugins.grants.example';
    const writes = await Promise.all(['a', 'b'].map(value => settings.compareAndSet!(workspaceId, key, null, value)));
    assert.equal(writes.filter(Boolean).length, 1);
    assert.equal(await settings.get(workspaceId, key), writes[0] ? 'a' : 'b');
    assert.equal(await settings.compareAndSet!(workspaceId, key, 'stale', 'unsafe'), false);
    assert.equal(await settings.get(fallback[0]!.workspaceId, key), null);
}
