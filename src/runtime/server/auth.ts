import { createHash } from 'node:crypto';
import { createError, deleteCookie, getCookie, isError, setCookie, type H3Event } from 'h3';
import type { AuthProvider, ProviderSession } from '~~/server/auth/types';
import { assertAccountOpen } from '~~/server/utils/account-deletion/registry';
import { authConfig } from './config';

type Credentials = { email: string; password: string };
type Tokens = { access: string; refresh: string; session: ProviderSession; sid: string };
const lifetime = 30 * 24 * 3600;
const sidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const expired = new Set([
    'bad_jwt', 'session_not_found', 'session_expired', 'user_not_found',
    'refresh_token_not_found', 'refresh_token_already_used',
]);

export function unavailable(): never {
    throw createError({ statusCode: 503, statusMessage: 'Sign-in service unavailable' });
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only explicit GoTrue session errors mean the browser has signed out. For
// example, a gateway rejecting the server's API key also responds with 401.
export async function request(path: string, body?: Record<string, string>, access?: string, method = body ? 'POST' : 'GET') {
    const { url, anonKey } = authConfig();
    const response = await fetch(`${url}/auth/v1/${path}`, {
        method,
        headers: {
            apikey: anonKey,
            ...(access ? { authorization: `Bearer ${access}` } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
    }).catch(unavailable);
    if (response.ok && path.startsWith('logout')) return null;
    const data: unknown = await response.json().catch(unavailable);
    if (!record(data)) unavailable();
    if (response.ok) return data;
    if (response.status === 429) throw createError({ statusCode: 429, statusMessage: 'Try again later' });
    const code = data.error_code;
    if (response.status >= 400 && response.status < 500 && typeof code === 'string') {
        if (expired.has(code)) return null;
        if (['weak_password', 'same_password', 'validation_failed', 'email_address_invalid'].includes(code)) {
            throw createError({ statusCode: 400, statusMessage: 'Check your email and password' });
        }
        if (['invalid_credentials', 'email_not_confirmed', 'user_banned', 'signup_disabled',
            'user_already_exists', 'email_exists', 'otp_expired', 'reauthentication_needed',
            'bad_code_verifier', 'flow_state_expired', 'flow_state_not_found'].includes(code)) {
            throw createError({ statusCode: 403, statusMessage: 'Sign-in denied' });
        }
    }
    unavailable();
}

// Call only after GoTrue has validated the token (/user) or issued it
// (/token). Permissions and identity never come from JWT or user metadata.
function verifiedSession(access: string, user: unknown) {
    if (!record(user) || typeof user.id !== 'string' || !user.id) unavailable();
    if (typeof user.email !== 'string' || !user.email.trim() ||
        typeof user.email_confirmed_at !== 'string' || !Number.isFinite(Date.parse(user.email_confirmed_at))) {
        throw createError({ statusCode: 403, statusMessage: 'Confirmed email required' });
    }
    let claims: unknown;
    try {
        claims = JSON.parse(Buffer.from(access.split('.')[1]!, 'base64url').toString());
    } catch { unavailable(); }
    if (!record(claims) || claims.sub !== user.id || typeof claims.exp !== 'number' ||
        !Number.isSafeInteger(claims.exp) || !Number.isFinite(new Date(claims.exp * 1000).getTime()) ||
        typeof claims.session_id !== 'string' || !sidPattern.test(claims.session_id)) unavailable();
    return {
        sid: claims.session_id,
        session: {
            provider: 'supabase',
            user: { id: user.id, email: user.email.trim() },
            expiresAt: new Date(claims.exp * 1000),
            claims: { sub: user.id, sid: claims.session_id },
        },
    };
}

async function grant(input: Credentials | { refresh_token: string }): Promise<Tokens | null> {
    const type = 'password' in input ? 'password' : 'refresh_token';
    const data = await request(`token?grant_type=${type}`, input);
    return data && issuedTokens(data);
}

export function issuedTokens(data: Record<string, unknown>): Tokens {
    const { access_token: access, refresh_token: refresh } = data;
    if (typeof access !== 'string' || !access || access.length > 3800 ||
        typeof refresh !== 'string' || !refresh || refresh.length > 3800) unavailable();
    return { access, refresh, ...verifiedSession(access, data.user) };
}

export function cookieOptions() {
    return { httpOnly: true, sameSite: 'lax' as const, secure: process.env.NODE_ENV === 'production', path: '/' };
}

export function prefix() {
    const project = createHash('sha256').update(authConfig().url).digest('hex').slice(0, 16);
    return `${cookieOptions().secure ? '__Host-' : ''}or3_sb_${project}`;
}

export const oauthCookieName = () => prefix() + '_oauth';

function clearPendingOAuth(event: H3Event) {
    const name = oauthCookieName();
    if (getCookie(event, name)) deleteCookie(event, name, cookieOptions());
}

export function currentId(event: H3Event) {
    const id = getCookie(event, prefix());
    return id && sidPattern.test(id) ? id : undefined;
}

function clearCredentials(event: H3Event, sid: string) {
    for (const key of ['access', 'refresh']) deleteCookie(event, `${prefix()}_${sid}_${key}`, cookieOptions());
}

// Only explicit sign-in sets the pointer. A late refresh can neither restore
// a signed-out browser nor overwrite the next account's credentials.
function setCredentials(event: H3Event, tokens: Tokens) {
    const base = `${prefix()}_${tokens.sid}`;
    const maxAge = Math.ceil((tokens.session.expiresAt.getTime() - Date.now()) / 1000);
    if (maxAge <= 0) unavailable();
    setCookie(event, `${base}_access`, tokens.access, { ...cookieOptions(), maxAge });
    setCookie(event, `${base}_refresh`, tokens.refresh, { ...cookieOptions(), maxAge: lifetime });
}

export async function signIn(event: H3Event, credentials: Credentials, preflight: (session: ProviderSession) => Promise<void>) {
    const tokens = await grant(credentials);
    if (!tokens) throw createError({ statusCode: 403, statusMessage: 'Sign-in denied' });
    await establishSession(event, tokens, preflight);
}

export async function establishSession(event: H3Event, tokens: Tokens, preflight: (session: ProviderSession) => Promise<void>) {
    try {
        await preflight(tokens.session);
    } catch (error) {
        // No browser receives this session. Revoke only the freshly issued
        // grant, preserving the original admission error if cleanup fails.
        await request('logout?scope=local', {}, tokens.access).catch(() => {});
        throw error;
    }
    const previous = currentId(event);
    if (previous && previous !== tokens.sid) {
        await revoke(event);
        clearCredentials(event, previous);
    }
    setCredentials(event, tokens);
    clearPendingOAuth(event);
    setCookie(event, prefix(), tokens.sid, { ...cookieOptions(), maxAge: lifetime });
}

const refreshing = new Map<string, Promise<Tokens | null>>();
async function resolve(event: H3Event, logout = false) {
    const sid = currentId(event);
    if (!sid) return null;
    const base = `${prefix()}_${sid}`;
    const access = getCookie(event, `${base}_access`);
    if (access) {
        const user = await request('user', undefined, access);
        if (user) {
            const verified = verifiedSession(access, user);
            if (verified.sid !== sid) return null;
            if (verified.session.expiresAt.getTime() > Date.now()) return { access, session: verified.session };
        }
    }
    if (!logout && event.path.split('?')[0] !== '/api/auth/session') return null;
    const refresh = getCookie(event, `${base}_refresh`);
    if (!refresh) return null;
    const key = createHash('sha256').update(base).update(refresh).digest('hex');
    let flight = refreshing.get(key);
    if (!flight) {
        flight = grant({ refresh_token: refresh }).finally(() => refreshing.delete(key));
        refreshing.set(key, flight);
    }
    const tokens = await flight;
    if (!tokens || tokens.sid !== sid) return null;
    if (!logout) setCredentials(event, tokens);
    return tokens;
}

// A rejected identity ends only this session. Network and gateway errors
// remain unknown for passive checks and never trigger account cleanup.
async function verifiedEntry(event: H3Event, logout = false) {
    try {
        return await resolve(event, logout);
    } catch (error) {
        if (!isError(error) || error.statusCode !== 403) throw error;
        const sid = currentId(event);
        // A late refresh must not erase another tab's new account pointer.
        if (sid && !logout) clearCredentials(event, sid);
        return null;
    }
}

async function revoke(event: H3Event) {
    let session: ProviderSession | undefined;
    try {
        const entry = await verifiedEntry(event, true);
        session = entry?.session;
        if (entry) await request('logout?scope=local', {}, entry.access);
        return { session, remoteRevoked: Boolean(entry) };
    } catch {
        return { session, remoteRevoked: false };
    }
}

export async function signOut(event: H3Event) {
    const sid = currentId(event);
    try {
        return await revoke(event);
    } finally {
        if (sid) clearCredentials(event, sid);
        clearPendingOAuth(event);
        deleteCookie(event, prefix(), cookieOptions());
    }
}

// Use only a fresh password grant for the current verified subject. Never
// install the temporary session in the browser, including on a failed proof.
export async function provePassword(session: ProviderSession, password: string) {
    if (!session.user.email || !password || password.length > 512) return false;
    const proof = await grant({ email: session.user.email, password });
    if (!proof) return false;
    try {
        return proof.session.user.id === session.user.id &&
            proof.session.user.email === session.user.email &&
            proof.session.expiresAt.getTime() > Date.now();
    } finally {
        await request('logout?scope=local', {}, proof.access);
    }
}

export async function updatePassword(access: string, id: string, password: string) {
    const user = await request('user', { password }, access, 'PUT');
    if (!user || user.id !== id) unavailable();
}

export async function changePassword(event: H3Event, credentials: Credentials, newPassword: string) {
    const entry = await verifiedEntry(event);
    if (!entry || entry.session.user.email?.toLowerCase() !== credentials.email.toLowerCase() ||
        !await provePassword(entry.session, credentials.password)) {
        throw createError({ statusCode: 403, statusMessage: 'Check your current password and account' });
    }
    assertAccountOpen(entry.session.provider, entry.session.user.id);
    await updatePassword(entry.access, entry.session.user.id, newPassword);
}

// A broker can retrieve only a credential from the exact provider session
// object verified for this request. Keep it out of serializable claims.
const verifiedCredentials = new WeakMap<ProviderSession, string>();
export function verifiedAccess(session: ProviderSession) {
    return verifiedCredentials.get(session) ?? null;
}

export function createAuth(): AuthProvider {
    return {
        name: 'supabase',
        async getSession(event) {
            const entry = await verifiedEntry(event);
            if (!entry) return null;
            verifiedCredentials.set(entry.session, entry.access);
            return entry.session;
        },
    };
}
