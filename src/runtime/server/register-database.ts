import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerAdminStoreProvider } from '~~/server/admin/stores/registry';
import { registerAuthWorkspaceStore } from '~~/server/auth/store/registry';
import { registerSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { createAdminStores } from './admin';
import { databaseUrl } from './config';
import { createDatabase } from './database';
import { registerConnect } from './connect';
import { registerWebhooks } from './webhooks';
import { registerJobs } from './jobs';
import { startRecoveryMaintenance } from './recovery-maintenance';
import { createSync } from './sync';
import { createWorkspaceStore } from './workspace';

export default defineNitroPlugin(app => {
    const { auth, sync, connect, webhooks, backgroundJobs } = useRuntimeConfig();
    if (import.meta.prerender || !auth.enabled || sync.provider !== 'postgresql') return;
    const db = createDatabase(databaseUrl());
    const stop = sync.enabled ? startRecoveryMaintenance(db) : undefined;
    app.hooks.hook('close', async () => {
        await stop?.();
        await db.close();
    });
    const id = 'postgresql';
    registerAuthWorkspaceStore({ id, create: () => createWorkspaceStore(db) });
    registerAdminStoreProvider(createAdminStores(db));
    if (connect?.enabled && connect.provider === id) registerConnect(db);
    if (webhooks?.enabled) registerWebhooks(db);
    if (sync.enabled && backgroundJobs?.enabled && backgroundJobs.storageProvider === id) registerJobs(db);
    if (sync.enabled) registerSyncGatewayAdapter({ id, create: () => createSync(db) });
});
