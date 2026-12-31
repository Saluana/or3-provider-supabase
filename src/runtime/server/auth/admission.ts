import { useRuntimeConfig } from '#imports';
import { createError, setResponseHeader, type H3Event } from 'h3';
import { getClientIp, normalizeProxyTrustConfig } from '~~/server/utils/net/request-identity';
import { enforceRateLimit } from '~~/server/utils/rate-limit/enforce';
import { createSlidingWindowRateLimiter } from '~~/server/utils/rate-limit/sliding-window';
import { requireSameOriginMutation } from '~~/server/utils/security/mutation-guard';

const limiter = createSlidingWindowRateLimiter({ maxEntries: 10000, entryTtlMs: 60000 });

export function admit(event: H3Event, action: 'sign-in' | 'sign-out') {
    const config = useRuntimeConfig(event);
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (config.auth?.enabled !== true || config.auth.provider !== 'supabase') {
        throw createError({ statusCode: 404, statusMessage: 'Not found' });
    }
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-cloud-intent', intentValue: 'mutation', requireJson: true,
    });
    const ip = getClientIp(event, normalizeProxyTrustConfig(config.security.proxy))
        || event.node.req.socket.remoteAddress || 'unknown';
    enforceRateLimit(event, limiter.checkAndRecord(`${action}:${ip}`, { windowMs: 60000, maxRequests: 20 }));
    return config;
}
