import { createError, defineEventHandler, setCookie } from 'h3';
import {
    evaluateUnknownUserRegistration, getInviteTokenFromEvent, INVITE_TOKEN_COOKIE,
    resolveRegistrationMode, validateInviteRegistration,
} from '~~/server/auth/registration';
import { getAuthWorkspaceStore } from '~~/server/auth/store/registry';
import { readLimitedJsonBody } from '~~/server/utils/security/limited-json-body';
import { signIn } from '../auth';
import { admit } from './admission';

export default defineEventHandler(async event => {
    const config = admit(event, 'sign-in');
    const input = await readLimitedJsonBody<Record<string, unknown>>(event, 16384);
    if (!input || typeof input.email !== 'string' || !input.email.trim() || input.email.length > 320 ||
        typeof input.password !== 'string' || !input.password || input.password.length > 512 ||
        (input.inviteToken !== undefined && (typeof input.inviteToken !== 'string' || input.inviteToken.length > 4096))) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid sign-in request' });
    }
    const inviteToken = input.inviteToken?.trim() || undefined;
    await signIn(event, { email: input.email.trim(), password: input.password }, async session => {
        // Keep invite/registration denials out of the browser cookie jar. Chat
        // repeats these checks and owns atomic provisioning on the first read.
        const store = getAuthWorkspaceStore(config.sync.provider);
        if (!store) throw createError({ statusCode: 503, statusMessage: 'Workspace store unavailable' });
        if (await store.getUser?.({ provider: session.provider, providerUserId: session.user.id })) return;
        const parameters = { event, store, mode: resolveRegistrationMode(config), email: session.user.email! };
        const decision = inviteToken || getInviteTokenFromEvent(event)
            ? await validateInviteRegistration({ ...parameters, inviteToken })
            : await evaluateUnknownUserRegistration({ ...parameters, bootstrapEmail: config.auth.bootstrapEmail });
        if (!decision.allowed) {
            const unsupported = ['invite_secret_missing', 'invite_unsupported'].includes(decision.reason);
            throw createError({ statusCode: unsupported ? 503 : 403, statusMessage: 'Registration unavailable' });
        }
        if (decision.invite) {
            setCookie(event, INVITE_TOKEN_COOKIE, decision.invite.cookieValue, {
                httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production',
                path: '/', maxAge: Math.min(600, decision.invite.payload.exp - Math.floor(Date.now() / 1000)),
            });
        }
    });
    return { ok: true };
});
