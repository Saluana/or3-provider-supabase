// Existing host tests replace AuthProvider entirely. These exercise the GoTrue
// boundary, real h3 cookie headers and out-of-order refresh responses.
import { createHash } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createApp, createEvent, toWebHandler, type H3Event, type EventHandler } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuth, signIn, signOut, oauthCookieName } from '../src/runtime/server/auth';
import signup from '../src/runtime/server/auth/sign-up.post';
import verify from '../src/runtime/server/auth/verify.post';
import reset from '../src/runtime/server/auth/reset-password.post';
import change from '../src/runtime/server/auth/change-password.post';
import forgot from '../src/runtime/server/auth/forgot-password.post';
import oauth from '../src/runtime/server/auth/oauth.post';
import callback from '../src/runtime/server/auth/callback.get';
import { broker } from '../src/runtime/server/auth/broker';
import { deletionIdentity } from '../src/runtime/server/auth/deletion';
import { changeSession } from '../src/runtime/components/session';

const store = vi.hoisted(() => ({
    getUser: vi.fn(), findSignupInviteByTokenHash: vi.fn(), validateSignupInvite: vi.fn(),
    createSignupInvite: vi.fn(), listSignupInvites: vi.fn(), revokeSignupInvite: vi.fn(),
    acceptSignupInviteAndProvisionUser: vi.fn(),
}));
const context = vi.hoisted(() => ({ resolveSessionContext: vi.fn(), verifiedAccountSession: vi.fn() }));
vi.mock('~~/server/auth/session', () => context);
vi.mock('~~/server/auth/store/registry', () => ({ getAuthWorkspaceStore: () => store }));
vi.mock('~~/server/admin/pauses', () => ({ requireNotPaused: vi.fn() }));
vi.mock('../src/runtime/server/config', () => ({
    authConfig: () => ({ url: 'http://127.0.0.1:59999', anonKey: 'fixture' }),
}));

const user = {
    id: 'user1', email: 'confirmed@example.test', email_confirmed_at: '2021-01-01T00:00:00Z',
    user_metadata: { email: 'owner@example.test', role: 'admin' },
};
const credentials = { email: user.email, password: 'fixture' };
const sid = '010c0415-bef4-4650-84d3-0a36cc9e5bfa';
const auth = createAuth();
const fetchMock = vi.fn<typeof fetch>();
const grant = (sessionId = sid, subject = user) => {
    const claims = { exp: Math.floor(Date.now() / 1000) + 900, sub: subject.id, session_id: sessionId };
    return {
        user: subject, refresh_token: 'fixture',
        access_token: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
    };
};

function event(cookies: string[] = [], path = '/api/auth/session') {
    const request = new IncomingMessage(new Socket());
    request.url = path;
    request.headers.cookie = cookies.map(cookie => cookie.split(';')[0]).join('; ');
    return createEvent(request, new ServerResponse(request));
}

function cookies(response: H3Event) {
    return response.node.res.getHeader('set-cookie') as string[];
}

async function login() {
    const initial = event();
    fetchMock.mockResolvedValueOnce(Response.json(grant()));
    await signIn(initial, credentials, async () => {});
    return cookies(initial);
}

describe('Supabase password sessions', () => {
    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('uses only GoTrue-confirmed identity and withholds metadata and tokens', async () => {
        const issued = await login();
        expect(issued).toHaveLength(3);
        for (const cookie of issued) expect(cookie).toMatch(/HttpOnly.*SameSite=Lax/);
        fetchMock.mockResolvedValueOnce(Response.json(user));
        const session = await auth.getSession(event(issued));
        expect(session?.user).toEqual({ id: user.id, email: user.email });
        expect(session?.claims).toEqual({ sub: user.id, sid });
        expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:59999/auth/v1/user');
    });

    it('does not issue cookies for unconfirmed emails or denied provisioning', async () => {
        const pending = event();
        const preflight = vi.fn(async () => { throw new Error('registration denied'); });
        fetchMock.mockResolvedValueOnce(Response.json({ ...grant(), user: { ...user, email_confirmed_at: null } }));
        await expect(signIn(pending, credentials, preflight)).rejects.toMatchObject({ statusCode: 403 });
        expect(preflight).not.toHaveBeenCalled();
        fetchMock.mockResolvedValueOnce(Response.json(grant()));
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await expect(signIn(pending, credentials, preflight)).rejects.toThrow('registration denied');
        expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:59999/auth/v1/logout?scope=local');
        expect(cookies(pending)).toBeUndefined();
    });

    it('distinguishes gateway and transport failures from signed-out sessions', async () => {
        const issued = await login();
        fetchMock.mockResolvedValueOnce(Response.json({ message: 'private data' }, { status: 401 }));
        fetchMock.mockRejectedValueOnce(new Error('private data'));
        fetchMock.mockResolvedValueOnce(Response.json({ error_code: 'bad_jwt' }, { status: 503 }));
        for (let i = 0; i < 3; i++) {
            await expect(auth.getSession(event(issued))).rejects.toMatchObject({
                statusCode: 503, statusMessage: 'Sign-in service unavailable',
            });
        }
        expect(await auth.getSession(event())).toBeNull();
    });

    it('coalesces concurrent refreshes only on the session endpoint, without restoring the pointer', async () => {
        const issued = (await login()).filter(value => !value.includes('_access='));
        expect(await auth.getSession(event(issued, '/api/sync/pull'))).toBeNull();
        fetchMock.mockResolvedValueOnce(Response.json(grant()));
        const first = event(issued);
        const second = event(issued);
        const sessions = await Promise.all([auth.getSession(first), auth.getSession(second)]);
        expect(sessions.map(value => value?.user.id)).toEqual([user.id, user.id]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const response of [first, second]) {
            expect(cookies(response)).toHaveLength(2);
            expect(await auth.getSession(event(cookies(response)))).toBeNull();
        }
        fetchMock.mockResolvedValueOnce(Response.json(grant('10000000-0000-0000-0000-000000000000')));
        const mismatch = event(issued);
        expect(await auth.getSession(mismatch)).toBeNull();
        expect(cookies(mismatch)).toBeUndefined();
    });

    it('discards banned refresh credentials without clearing a newer account pointer', async () => {
        const issued = (await login()).filter(value => !value.includes('_access='));
        fetchMock.mockResolvedValueOnce(Response.json({ error_code: 'user_banned' }, { status: 403 }));
        const expired = event(issued);
        expect(await auth.getSession(expired)).toBeNull();
        expect(cookies(expired)).toHaveLength(2);
        for (const cookie of cookies(expired)) expect(cookie).toContain('Max-Age=0');
    });

    it('clears this browser on explicit sign-out during an Auth outage', async () => {
        const end = event([...await login(), oauthCookieName() + '=unfinished'], '/api/supabase/sign-out');
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        expect((await signOut(end)).remoteRevoked).toBe(false);
        expect(cookies(end)).toHaveLength(4);
        expect(cookies(end).some(value => value.startsWith(oauthCookieName() + '='))).toBe(true);
        for (const cookie of cookies(end)) expect(cookie).toContain('Max-Age=0');
    });

    it('revokes the previous session after the incoming account is admitted', async () => {
        const previous = await login();
        const incoming = event(previous, '/api/supabase/sign-in');
        fetchMock.mockResolvedValueOnce(Response.json(grant('22222222-2222-2222-2222-222222222222')));
        fetchMock.mockResolvedValueOnce(Response.json(user));
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        await signIn(incoming, credentials, async () => {});
        expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('logout?scope=local');
        expect(cookies(incoming).filter(value => value.includes('Max-Age=0'))).toHaveLength(2);
    });

    it('ends this session only, clearing both tokens and the session pointer', async () => {
        const issued = await login();
        fetchMock.mockResolvedValueOnce(Response.json(user));
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        const end = event(issued, '/api/supabase/sign-out');
        await signOut(end);
        expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('http://127.0.0.1:59999/auth/v1/logout?scope=local');
        expect(cookies(end)).toHaveLength(3);
        for (const cookie of cookies(end)) expect(cookie).toContain('Max-Age=0');
    });

    it.each(['headers', 'body'])('releases stalled account requests at %s without replaying them', async phase => {
        vi.useFakeTimers();
        try {
            const dispatchEvent = vi.fn();
            vi.stubGlobal('window', { dispatchEvent });
            fetchMock.mockImplementationOnce(async (_, init) => {
                const stall = () => new Promise<never>((_, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
                });
                if (phase === 'headers') return stall();
                const response = Response.json({ ok: true });
                response.json = stall;
                return response;
            });
            const request = changeSession('sign-in', credentials).catch((error: Error) => error.name);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
            expect(await request).toBe('AbortError');
            expect(dispatchEvent).not.toHaveBeenCalled();
            expect(fetchMock).toHaveBeenCalledTimes(1);
            fetchMock.mockResolvedValueOnce(Response.json({}, { status: 403 }));
            expect(await changeSession('sign-in', credentials)).toBe(403);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('announces confirmed identity changes without persisting credentials', async () => {
        const dispatchEvent = vi.fn();
        const setItem = vi.fn();
        vi.stubGlobal('window', { dispatchEvent, localStorage: { setItem } });
        fetchMock.mockResolvedValueOnce(Response.json({}, { status: 403 }));
        expect(await changeSession('sign-in', credentials)).toBe(403);
        expect(dispatchEvent).not.toHaveBeenCalled();
        expect(setItem).not.toHaveBeenCalled();
        fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
        expect(await changeSession('sign-in', credentials)).toBe(200);
        expect(fetchMock).toHaveBeenCalledWith('/api/supabase/sign-in', expect.objectContaining({
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
        }));
        expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'or3:auth-session-changed' }));
        expect(setItem).toHaveBeenCalledExactlyOnceWith('or3:auth-session-changed', expect.stringMatching(/^\d+$/));
    });
});

// The host replaces AuthProvider, and its session tests cannot exercise a
// provider's pre-provisioning POSTs, code exchange or temporary grant cleanup.
const origin = 'http://127.0.0.1:58381';
const jar = (values: string[]) => values.map(value => value.split(';')[0]).join('; ');
const http = (handler: EventHandler, body: unknown, cookie = '', source = origin) =>
    toWebHandler(createApp().use(handler))(new Request(origin + '/api/supabase/fixture', {
        method: 'POST', headers: { host: '127.0.0.1:58381', origin: source, cookie,
            'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
        body: JSON.stringify(body),
    }));
const returnTo = (url: URL, cookie: string) =>
    toWebHandler(createApp().use(callback))(new Request(url, { headers: { cookie } }));

describe('Supabase account flows', () => {
    const runtime = { auth: { provider: 'supabase', enabled: true, registrationMode: 'open',
        invite: { tokenSecret: 'fixture' } }, security: {}, sync: { provider: 'postgresql' } };
    const signupInput = { ...credentials, password: 'synthetic password' };
    beforeEach(() => {
        runtime.auth.registrationMode = 'open';
        vi.stubGlobal('useRuntimeConfig', () => runtime);
        vi.stubEnv('OR3_SUPABASE_CONNECTION', 'local');
        vi.stubEnv('OR3_ACCOUNT_DELETION_ENABLED', 'false');
        vi.stubGlobal('fetch', fetchMock.mockReset());
        store.getUser.mockReset().mockResolvedValue(null);
        vi.stubEnv('OR3_SUPABASE_OAUTH_PROVIDERS', 'google,github');
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it('denies cross-origin requests and disabled or uninvited registration before signup', async () => {
        expect((await http(signup, signupInput, '', 'http://localhost')).status).toBe(403);
        for (const mode of ['disabled', 'invite_only']) {
            runtime.auth.registrationMode = mode;
            expect((await http(signup, signupInput)).status).toBe(403);
            expect((await http(verify, { email: user.email, code: '123456' })).status).toBe(403);
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('issues no session for pending signup and repeats email-bound invitation checks on verification', async () => {
        runtime.auth.registrationMode = 'invite_only';
        const input = { ...signupInput, inviteToken: 'ABCDEFGH' };
        store.findSignupInviteByTokenHash.mockResolvedValue({ id: 'fixture', email: user.email, expires_at: Date.now() + 90_000 });
        store.validateSignupInvite.mockResolvedValue({ ok: true });
        expect((await http(signup, { ...input, email: 'someone@example.test' })).status).toBe(403);
        fetchMock.mockResolvedValueOnce(Response.json(user));
        const response = await http(signup, input);
        expect(await response.json()).toEqual({ ok: true, authenticated: false });
        expect(response.headers.get('set-cookie')).toBeNull();
        fetchMock.mockResolvedValueOnce(Response.json(grant()));
        const accepted = await http(verify, { email: user.email, inviteToken: input.inviteToken, code: '123456' });
        expect(await accepted.json()).toEqual({ ok: true, authenticated: true });
        expect(accepted.headers.get('set-cookie')).toContain('or3_invite_token=ABCDEFGH');
        expect(store.acceptSignupInviteAndProvisionUser).not.toHaveBeenCalled();
        expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ email: user.email, token: '123456', type: 'signup' });
    });

    it('refuses remote enrollment when mailbox confirmation is disabled', async () => {
        vi.stubEnv('OR3_SUPABASE_CONNECTION', 'tls');
        fetchMock.mockResolvedValueOnce(Response.json({ mailer_autoconfirm: true }));
        expect((await http(signup, signupInput)).status).toBe(503);
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/settings$/), expect.anything());
    });

    it('admits an auto-confirmed CLI signup without sending access or refresh tokens in JSON', async () => {
        fetchMock.mockResolvedValueOnce(Response.json(grant()));
        const response = await http(signup, signupInput);
        expect(await response.json()).toEqual({ ok: true, authenticated: true });
        expect(response.headers.getSetCookie()).toHaveLength(3);
    });

    it('requires recovery proof, checks registration and never signs the recovery grant into the browser', async () => {
        runtime.auth.registrationMode = 'disabled';
        fetchMock.mockResolvedValueOnce(Response.json({}));
        expect((await http(forgot, { email: user.email })).status).toBe(200);
        const input = { email: user.email, code: '012345', newPassword: 'replacement' };
        fetchMock.mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(new Response(null, { status: 204 }));
        expect((await http(reset, input)).status).toBe(403);
        store.getUser.mockResolvedValue({ userId: 'known' });
        fetchMock.mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(Response.json(user))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        const response = await http(reset, input);
        expect(response.status).toBe(200);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(JSON.parse(String(fetchMock.mock.calls.at(-3)?.[1]?.body))).toEqual({ email: user.email, token: '012345', type: 'recovery' });
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
        expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('logout?scope=local');
    });

    it('checks current and fresh identity before a password change and revokes each proof', async () => {
        const cookie = jar(await login());
        const body = { ...credentials, newPassword: 'changed password' };
        for (const subject of [{ ...user, id: 'other' }, user]) {
            fetchMock.mockResolvedValueOnce(Response.json(user))
                .mockResolvedValueOnce(Response.json(grant('00000000-0000-0000-0000-000000000001', subject)))
                .mockResolvedValueOnce(new Response(null, { status: 204 }));
            if (subject === user) fetchMock.mockResolvedValueOnce(Response.json(user));
            expect((await http(change, body, cookie)).status).toBe(subject === user ? 200 : 403);
        }
        expect(fetchMock.mock.calls.filter(([path]) => String(path).includes('logout?scope=local'))).toHaveLength(2);
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    });

    it('binds OAuth state to the browser and PKCE verifier and redirects only to Chat', async () => {
        expect((await http(oauth, { provider: 'unknown' })).status).toBe(403);
        const start = await http(oauth, { provider: 'github', next: 'https://wrong.example' });
        const destination = new URL((await start.json()).url);
        const target = new URL(destination.searchParams.get('redirect_to')!);
        expect(target.origin + target.pathname).toBe(origin + '/api/supabase/callback');
        expect(destination.searchParams.get('provider')).toBe('github');
        expect(destination.searchParams.has('code_verifier')).toBe(false);
        expect(start.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Lax/);
        const cookie = jar(start.headers.getSetCookie());
        target.searchParams.set('code', 'fixture');
        const mismatch = new URL(target);
        mismatch.searchParams.set('state', 'x'.repeat(43));
        expect((await returnTo(mismatch, cookie)).headers.get('location')).toBe('/?or3_oauth=failed');
        expect((await returnTo(target, '')).headers.get('location')).toBe('/?or3_oauth=failed');
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockResolvedValueOnce(Response.json(grant()));
        const result = await returnTo(target, cookie);
        expect(result.headers.get('location')).toBe('/?or3_oauth=complete');
        expect(result.headers.get('set-cookie')).toContain('_oauth=;');
        const body = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));
        expect(body.auth_code).toBe('fixture');
        expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(destination.searchParams.get('code_challenge'));
    });

    it('revokes a denied OAuth exchange without switching the browser', async () => {
        runtime.auth.registrationMode = 'invite_only';
        const start = await http(oauth, { provider: 'google' });
        const target = new URL(new URL((await start.json()).url).searchParams.get('redirect_to')!);
        target.searchParams.set('code', 'fixture');
        fetchMock.mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(new Response(null, { status: 204 }));
        const result = await returnTo(target, jar(start.headers.getSetCookie()));
        expect(result.headers.get('location')).toBe('/?or3_oauth=failed');
        expect(result.headers.get('set-cookie')).not.toContain('_access=');
        expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('logout?scope=local');
    });

    it('brokers only this request’s verified Supabase access token and no templates', async () => {
        const issued = await login();
        const request = event(issued);
        fetchMock.mockResolvedValueOnce(Response.json(user));
        const session = await auth.getSession(request);
        context.verifiedAccountSession.mockReturnValue(session);
        context.resolveSessionContext.mockResolvedValue({ authenticated: true, workspace: { id: 'workspace' },
            provider: 'supabase', providerUserId: user.id });
        expect(await broker.getProviderToken(request, { providerId: 'supabase' })).toBe(
            issued.find(cookie => cookie.includes('_access='))?.split(';')[0]?.split('=')[1]);
        expect(await broker.getProviderToken(request, { providerId: 'convex' })).toBeNull();
        expect(await broker.getProviderToken(request, { providerId: 'supabase', template: 'other' })).toBeNull();
        context.verifiedAccountSession.mockReturnValue({ ...session });
        expect(await broker.getProviderToken(request, { providerId: 'supabase' })).toBeNull();
    });

    it('requires fresh matching password proof and refuses deletion for enrolled factors', async () => {
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE', 'true');
        vi.stubEnv('OR3_SUPABASE_SERVICE_ROLE_KEY', 'fixture-key');
        const subject = { ...user, id: sid };
        const session = { user: subject, provider: 'supabase', expiresAt: new Date(Date.now() + 60_000) };
        for (const factors of [[], [{ status: 'verified' }]]) {
            fetchMock.mockResolvedValueOnce(Response.json(grant(sid, subject)))
                .mockResolvedValueOnce(new Response(null, { status: 204 }))
                .mockResolvedValueOnce(Response.json({ ...subject, factors }));
            expect(await deletionIdentity.verify(session, 'proof')).toBe(factors.length === 0);
        }
        fetchMock.mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(new Response(null, { status: 204 }));
        expect(await deletionIdentity.verify(session, 'proof')).toBe(false);
        expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('/logout?scope=local');
    });

    it('requires a dedicated authority and confirms exact identity absence after deletion', async () => {
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE', 'false');
        expect(() => deletionIdentity.binding()).toThrow();
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE', 'true');
        vi.stubEnv('OR3_SUPABASE_SERVICE_ROLE_KEY', 'fixture-key');
        const before = deletionIdentity.binding();
        vi.stubEnv('OR3_SUPABASE_SERVICE_ROLE_KEY', 'replacement');
        expect(deletionIdentity.binding()).not.toBe(before);
        fetchMock.mockResolvedValueOnce(Response.json({ id: 'someone-else' }));
        await expect(deletionIdentity.erase(sid)).rejects.toMatchObject({ statusCode: 503 });
        fetchMock.mockResolvedValueOnce(Response.json({}, { status: 404 }));
        await expect(deletionIdentity.erase(sid)).rejects.toMatchObject({ statusCode: 503 });
        fetchMock.mockResolvedValueOnce(Response.json({ id: sid })).mockResolvedValueOnce(Response.json({ id: sid }))
            .mockResolvedValueOnce(Response.json({ error_code: 'user_not_found' }, { status: 404 }));
        await deletionIdentity.erase(sid);
        expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET', 'DELETE', 'GET']);
    });
});
