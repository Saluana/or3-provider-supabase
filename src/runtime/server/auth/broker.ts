import type { ProviderTokenBroker } from '~~/server/auth/token-broker/types';
import { resolveSessionContext, verifiedAccountSession } from '~~/server/auth/session';
import { verifiedAccess } from '../auth';

// This is a server-only broker for this project's existing user credential.
// It cannot mint arbitrary templates, admin credentials or a browser token.
export const broker: ProviderTokenBroker = {
    async getProviderToken(event, request) {
        if (request.providerId !== 'supabase' || request.template !== undefined) return null;
        const context = await resolveSessionContext(event);
        const session = verifiedAccountSession(event);
        if (!context.authenticated || !context.workspace || context.provider !== 'supabase' ||
            session?.provider !== 'supabase' || session.user.id !== context.providerUserId ||
            session.expiresAt.getTime() <= Date.now()) return null;
        return verifiedAccess(session);
    },
};
