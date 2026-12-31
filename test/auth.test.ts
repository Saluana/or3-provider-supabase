// Existing host tests replace AuthProvider entirely. These exercise the GoTrue
// boundary, real h3 cookie headers and out-of-order refresh responses.
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createEvent, type H3Event } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuth, signIn, signOut } from '../src/runtime/server/auth';
import { changeSession } from '../src/runtime/components/session';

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
const grant = (sessionId = sid) => {
    const claims = { exp: Math.floor(Date.now() / 1000) + 900, sub: user.id, session_id: sessionId };
    return {
        user, refresh_token: 'fixture',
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
        const end = event(await login(), '/api/supabase/sign-out');
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        expect((await signOut(end)).remoteRevoked).toBe(false);
        expect(cookies(end)).toHaveLength(3);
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
