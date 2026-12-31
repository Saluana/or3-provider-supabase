import { createHash, randomBytes } from 'node:crypto';
import { createError, deleteCookie, getCookie, setCookie, type H3Event } from 'h3';
import { cookieOptions, currentId, establishSession, issuedTokens, oauthCookieName, request } from '../auth';
import { authConfig } from '../config';
import type { ProviderSession } from '~~/server/auth/types';

const providers = ['google', 'github'];
export function oauthProviders() {
    const configured = process.env.OR3_SUPABASE_OAUTH_PROVIDERS?.split(',').map(item => item.trim());
    return providers.filter(provider => configured?.includes(provider));
}

const nonce = () => randomBytes(32).toString('base64url');
const validNonce = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{43}$/.test(value);
function reject(): never {
    throw createError({ statusCode: 403, statusMessage: 'Restart sign-in' });
}

export function beginOAuth(event: H3Event, origin: string, provider: unknown, inviteToken?: string) {
    if (typeof provider !== 'string' || !oauthProviders().includes(provider)) reject();
    const state = nonce();
    const verifier = nonce();
    const flow = { state, verifier, provider, inviteToken, previous: currentId(event), expires: Date.now() + 600_000 };
    const cookie = Buffer.from(JSON.stringify(flow)).toString('base64url');
    if (cookie.length > 3800) reject();
    setCookie(event, oauthCookieName(), cookie, { ...cookieOptions(), maxAge: 600 });
    const callback = new URL('/api/supabase/callback', origin);
    callback.searchParams.set('state', state);
    const destination = new URL('/auth/v1/authorize', authConfig().url);
    destination.search = new URLSearchParams({
        provider, redirect_to: callback.href, code_challenge_method: 's256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    return destination.href;
}

export async function finishOAuth(event: H3Event, query: Record<string, unknown>,
    preflight: (session: ProviderSession, invite?: string) => Promise<void>) {
    const cookie = getCookie(event, oauthCookieName());
    if (!cookie || cookie.length > 3800 || !validNonce(query.state)) reject();
    let flow: Record<string, unknown>;
    try {
        flow = JSON.parse(Buffer.from(cookie, 'base64url').toString());
    } catch { reject(); }
    if (!flow || flow.state !== query.state) reject();
    deleteCookie(event, oauthCookieName(), cookieOptions());
    if (!validNonce(flow.verifier) || typeof flow.expires !== 'number' || !Number.isSafeInteger(flow.expires) || flow.expires <= Date.now() ||
        flow.previous !== currentId(event) || typeof flow.provider !== 'string' || !oauthProviders().includes(flow.provider) ||
        (flow.inviteToken !== undefined && typeof flow.inviteToken !== 'string') ||
        typeof query.code !== 'string' || !/^[\w-]{1,512}$/.test(query.code)) reject();
    const invite = flow.inviteToken;
    const data = await request('token?grant_type=pkce', { auth_code: query.code, code_verifier: flow.verifier });
    if (!data) reject();
    await establishSession(event, issuedTokens(data), session => preflight(session, invite));
}
