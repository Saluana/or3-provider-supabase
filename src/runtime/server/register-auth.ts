import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerAuthProvider } from '~~/server/auth/registry';
import { createAuth } from './auth';
import { authConfig } from './config';

export default defineNitroPlugin(() => {
    const { auth } = useRuntimeConfig();
    if (import.meta.prerender || !auth.enabled || auth.provider !== 'supabase') return;
    authConfig();
    registerAuthProvider({ id: 'supabase', create: createAuth });
});
