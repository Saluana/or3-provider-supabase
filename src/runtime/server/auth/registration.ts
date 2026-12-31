import { createError, setCookie, type H3Event } from 'h3';
import {
    evaluateUnknownUserRegistration, getInviteTokenFromEvent, INVITE_TOKEN_COOKIE,
    resolveRegistrationMode, validateInviteRegistration,
} from '~~/server/auth/registration';
import { getAuthWorkspaceStore } from '~~/server/auth/store/registry';
import type { ProviderSession } from '~~/server/auth/types';
import { assertAccountOpen } from '~~/server/utils/account-deletion/registry';
import { request } from '../auth';
import type { admit } from './admission';

export function registration(event: H3Event, config: ReturnType<typeof admit>, inviteToken?: string) {
    async function check(email: string, session?: ProviderSession) {
        // Keep invite/registration denials out of the browser cookie jar. Chat
        // repeats these checks and owns atomic provisioning on the first read.
        const store = getAuthWorkspaceStore(config.sync.provider);
        if (!store) throw createError({ statusCode: 503, statusMessage: 'Workspace store unavailable' });
        if (session) {
            const identity = { provider: session.provider, providerUserId: session.user.id };
            const existing = await store.getUser?.(identity);
            assertAccountOpen(identity.provider, identity.providerUserId, existing?.userId);
            if (existing) return;
        }
        const parameters = { event, store, mode: resolveRegistrationMode(config), email };
        const decision = inviteToken || getInviteTokenFromEvent(event)
            ? await validateInviteRegistration({ ...parameters, inviteToken })
            : await evaluateUnknownUserRegistration({ ...parameters, bootstrapEmail: config.auth.bootstrapEmail });
        if (!decision.allowed) {
            const unsupported = ['invite_secret_missing', 'invite_unsupported'].includes(decision.reason);
            throw createError({ statusCode: unsupported ? 503 : 403, statusMessage: 'Registration unavailable' });
        }
        // A project configured to auto-confirm an arbitrary submitted email
        // cannot prove ownership of a mailbox. Only disposable CLI fixtures
        // may use that setting, including for invite or bootstrap addresses.
        if (process.env.OR3_SUPABASE_CONNECTION?.trim() === 'tls') {
            const settings = await request('settings');
            if (settings?.mailer_autoconfirm !== false) {
                throw createError({ statusCode: 503, statusMessage: 'Email confirmation required' });
            }
        }
        if (session && decision.invite) {
            setCookie(event, INVITE_TOKEN_COOKIE, decision.invite.cookieValue, {
                httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production',
                path: '/', maxAge: Math.min(600, decision.invite.payload.exp - Math.floor(Date.now() / 1000)),
            });
        }
    }
    return {
        beforeSignup: (email: string) => check(email),
        beforeSession: (session: ProviderSession) => check(session.user.email!, session),
    };
}
