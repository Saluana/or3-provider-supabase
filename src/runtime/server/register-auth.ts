import { registerDiagnostics } from './diagnostics';
import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerAuthProvider } from '~~/server/auth/registry';
import { registerAccountIdentityAdapter } from '~~/server/auth/account-identity-adapter';
import { registerProviderTokenBroker } from '~~/server/auth/token-broker/registry';
import { broker } from './auth/broker';
import { deletionIdentity } from './auth/deletion';
import { createAuth } from './auth';
import { authConfig } from './config';

export default defineNitroPlugin(nitro => {
    const { auth } = useRuntimeConfig();
    if (import.meta.prerender || !auth.enabled || auth.provider !== 'supabase') return;
    authConfig();
    registerDiagnostics();
    registerAuthProvider({ id: 'supabase', create: createAuth });
    registerProviderTokenBroker('supabase', () => broker);
    if (process.env.OR3_ACCOUNT_DELETION_ENABLED === 'true') deletionIdentity.binding();
    const dispose = registerAccountIdentityAdapter('supabase', deletionIdentity);
    nitro.hooks.hook('close', () => { dispose(); });
});
