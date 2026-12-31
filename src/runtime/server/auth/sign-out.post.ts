import { defineEventHandler, deleteCookie } from 'h3';
import { INVITE_TOKEN_COOKIE } from '~~/server/auth/registration';
import { invalidateSharedSessionCacheForIdentity } from '~~/server/auth/session';
import { getAuthWorkspaceStore } from '~~/server/auth/store/registry';
import { revokeHostActivationsForUser } from '~~/server/utils/plugins/isolation/activation-registry';
import { readLimitedJsonBody } from '~~/server/utils/security/limited-json-body';
import { signOut } from '../auth';
import { admit } from './admission';

export default defineEventHandler(async event => {
    const config = admit(event, 'sign-out');
    await readLimitedJsonBody(event, 1024);
    const { session, remoteRevoked } = await signOut(event);
    deleteCookie(event, INVITE_TOKEN_COOKIE, { path: '/' });
    if (session) {
        const identity = { provider: session.provider, providerUserId: session.user.id };
        const storeId = config.sync.provider;
        invalidateSharedSessionCacheForIdentity({ ...identity, storeId });
        const store = getAuthWorkspaceStore(storeId);
        // A store outage must not trap a person in an already revoked session.
        const user = await store?.getUser?.(identity).catch(() => null);
        if (user) revokeHostActivationsForUser(user.userId, 'logout');
    }
    return { ok: true, remoteRevoked };
});
