import { useRuntimeConfig } from '#imports';
import { createError, setResponseHeader, type H3Event } from 'h3';
import { getClientIp, normalizeProxyTrustConfig } from '~~/server/utils/net/request-identity';
import { enforceRateLimit } from '~~/server/utils/rate-limit/enforce';
import { createSlidingWindowRateLimiter } from '~~/server/utils/rate-limit/sliding-window';
import { requireSameOriginMutation } from '~~/server/utils/security/mutation-guard';
import { readLimitedJsonBody } from '~~/server/utils/security/limited-json-body';

const limiter = createSlidingWindowRateLimiter({ maxEntries: 10000, entryTtlMs: 60000 });

export function admit(event: H3Event, action: 'sign-in' | 'sign-out' | 'sign-up' | 'verify' |
    'forgot-password' | 'reset-password' | 'change-password' | 'oauth' | 'callback' | 'options') {
    const config = useRuntimeConfig(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (config.auth?.enabled !== true || config.auth.provider !== 'supabase') {
        throw createError({ statusCode: 404, statusMessage: 'Not found' });
    }
    if (action !== 'callback' && action !== 'options') requireSameOriginMutation(event, {
        intentHeader: 'x-or3-cloud-intent', intentValue: 'mutation', requireJson: true,
    });
    const ip = getClientIp(event, normalizeProxyTrustConfig(config.security.proxy))
        || event.node.req.socket.remoteAddress || 'unknown';
    enforceRateLimit(event, limiter.checkAndRecord(`${action}:${ip}`, { windowMs: 60000, maxRequests: action === 'options' ? 120 : 20 }));
    return config;
}

export function invalid(): never {
    throw createError({ statusCode: 400, statusMessage: 'Invalid account request' });
}

export function passwordField(value: unknown, creating = false) {
    if (typeof value !== 'string' || value.length < (creating ? 8 : 1) || value.length > 512) invalid();
    return value;
}

export async function authInput(event: H3Event, requireEmail = true) {
    const input = await readLimitedJsonBody<Record<string, unknown>>(event, 16384);
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid();
    const email = typeof input.email === 'string' ? input.email.trim() : '';
    if ((requireEmail && (!email || email.length > 320)) ||
        (input.inviteToken !== undefined && (typeof input.inviteToken !== 'string' || input.inviteToken.length > 4096))) invalid();
    return { input, email, inviteToken: input.inviteToken?.trim() || undefined };
}
