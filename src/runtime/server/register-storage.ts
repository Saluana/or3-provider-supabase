import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerStorageGatewayAdapter } from '~~/server/storage/gateway/registry';
import { registerProviderAdminAdapter } from '~~/server/admin/providers/registry';
import { startStagingExpiry, storageAdmin } from './storage-admin';
import { createStorage } from './storage';
import { storageConfig } from './config';

export default defineNitroPlugin(app => {
    const { auth, storage } = useRuntimeConfig();
    if (import.meta.prerender || !auth.enabled || !storage.enabled || storage.provider !== 'supabase') return;
    const config = storageConfig();
    registerProviderAdminAdapter(storageAdmin);
    if (config.transfers === 'direct' && process.env.OR3_CLOUD_UPDATE_VALIDATION !== 'true') {
        app.hooks.hook('close', startStagingExpiry());
    }
    registerStorageGatewayAdapter({ id: 'supabase', create: createStorage });
});
