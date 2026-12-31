import { createHash } from 'node:crypto';
import { createError, isError } from 'h3';
import type { ProviderSession } from '~~/server/auth/types';
import { provePassword } from '../auth';
import { authConfig } from '../config';

function unavailable(): never {
    throw createError({ statusCode: 503, statusMessage: 'Account identity verification unavailable' });
}

function project() {
    const key = process.env.OR3_SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (process.env.OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE !== 'true' || !key) unavailable();
    return { url: authConfig().url, key };
}

// Keep the authority fixed for the complete worker attempt. A gateway 404
// or a missing/wrong admin credential is never proof of erasure.
async function adminUser(scope: ReturnType<typeof project>, id: string, method: 'GET' | 'DELETE' = 'GET') {
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) unavailable();
    const response = await fetch(scope.url + '/auth/v1/admin/users/' + id, {
        method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
        headers: { apikey: scope.key, authorization: 'Bearer ' + scope.key },
    }).catch(unavailable);
    if (method === 'DELETE' && response.ok) {
        await response.body?.cancel();
        return null;
    }
    const data = await response.json().catch(unavailable);
    if (response.status === 404 && data?.error_code === 'user_not_found') return null;
    if (!response.ok || data?.id !== id) unavailable();
    return data;
}

export const deletionIdentity = {
    binding() {
        const { url, key } = project();
        return createHash('sha256').update(JSON.stringify([url, key])).digest('hex');
    },
    async verify(session: ProviderSession, password: string) {
        const scope = project();
        if (session.provider !== 'supabase' || !session.user.email) return false;
        try {
            if (!await provePassword(session, password)) return false;
        } catch (error) {
            if (isError(error) && error.statusCode === 403) return false;
            throw error;
        }
        const user = await adminUser(scope, session.user.id);
        // Password alone is insufficient for accounts with enrolled factors.
        return user?.email === session.user.email && !!user.email_confirmed_at &&
            !user.deleted_at && (!user.factors || (Array.isArray(user.factors) && !user.factors.length));
    },
    async erase(id: string) {
        const scope = project();
        if (!await adminUser(scope, id)) return;
        await adminUser(scope, id, 'DELETE');
        if (await adminUser(scope, id)) unavailable();
    },
};
