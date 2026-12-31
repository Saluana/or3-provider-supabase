import { defineNuxtPlugin, useRuntimeConfig } from '#imports';
import { fetchClientSession } from '~/composables/auth/client-session-request';
import { registerClientAuthStatusResolver } from '~/composables/auth/useClientAuthStatus.client';
import { registerAuthUiAdapter, resolveAuthUiAdapter, unregisterAuthUiAdapter } from '~/core/auth-ui/registry';
import { registerLockPageAdapter, resolveLockPageAdapter, unregisterLockPageAdapter } from '~/core/lock-page/registry';
import { announceSession, authLink } from '../components/session';
import SupabaseAccount from '../components/SupabaseAccount.client.vue';
import SupabaseSignIn from '../components/SupabaseSignIn.client.vue';

export default defineNuxtPlugin(app => {
    const config = useRuntimeConfig().public;
    const id = 'supabase';
    if (!config.ssrAuthEnabled || config.authProvider !== id) return;

    registerAuthUiAdapter({ id, component: SupabaseAccount, signInComponent: SupabaseAccount });
    registerLockPageAdapter({ id, component: SupabaseSignIn });
    if (new URLSearchParams(window.location.search).get('or3_oauth') === 'complete') {
        authLink();
        app.hook('app:mounted', announceSession);
    }
    const account = resolveAuthUiAdapter(id);
    const lock = resolveLockPageAdapter(id);
    const unregister: unknown = registerClientAuthStatusResolver(async () => {
        try {
            // The host shares 429 backoff, and GoTrue refresh runs server-side
            // only on the session endpoint. A failed probe is never a logout.
            const { session } = await fetchClientSession();
            if (session === null || session?.authenticated === false) return { ready: true, authenticated: false };
            if (session?.authenticated && session.provider === id) return { ready: true, authenticated: true };
        } catch { /* Unknown until the host can verify a session again. */ }
        return { ready: false, authenticated: undefined };
    });
    const dispose = () => {
        // Earlier hosts registered the resolver without a disposer.
        if (typeof unregister === 'function') unregister();
        if (resolveAuthUiAdapter(id) === account) unregisterAuthUiAdapter(id);
        if (resolveLockPageAdapter(id) === lock) unregisterLockPageAdapter(id);
    };
    app.vueApp.onUnmount(dispose);
    import.meta.hot?.dispose(dispose);
});
