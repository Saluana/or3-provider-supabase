import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerStorageGatewayAdapter } from '~~/server/storage/gateway/registry';
import { createStorage } from './storage';
import { storageConfig } from './config';

export default defineNitroPlugin(() => {
    const { auth, storage } = useRuntimeConfig();
    if (import.meta.prerender || !auth.enabled || !storage.enabled || storage.provider !== 'supabase') return;
    storageConfig();
    registerStorageGatewayAdapter({ id: 'supabase', create: createStorage });
});
