import { addPlugin, addServerHandler, addServerPlugin, createResolver, defineNuxtModule } from '@nuxt/kit';

export default defineNuxtModule({
    meta: { name: 'or3-provider-supabase' },
    setup(_options, nuxt) {
        const { resolve } = createResolver(import.meta.url);
        const { auth, sync, storage } = nuxt.options.runtimeConfig;
        if (!auth?.enabled) return;
        if (sync?.provider === 'postgresql') addServerPlugin(resolve('runtime/server/register-database'));
        if (auth.provider === 'supabase') {
            addServerPlugin(resolve('runtime/server/register-auth'));
            addPlugin(resolve('runtime/plugins/auth.client'), { append: true });
            for (const action of ['sign-in', 'sign-out', 'sign-up', 'verify', 'forgot-password',
                'reset-password', 'change-password', 'oauth']) {
                addServerHandler({ method: 'post', route: '/api/supabase/' + action,
                    handler: resolve('runtime/server/auth/' + action + '.post') });
            }
            for (const action of ['callback', 'options']) {
                addServerHandler({ method: 'get', route: '/api/supabase/' + action,
                    handler: resolve('runtime/server/auth/' + action + '.get') });
            }
        }
        if (storage?.enabled && storage.provider === 'supabase') {
            addServerPlugin(resolve('runtime/server/register-storage'));
            addServerHandler({ method: 'put', route: '/api/storage/supabase/upload',
                handler: resolve('runtime/server/storage-upload.put') });
            addServerHandler({ method: 'get', route: '/api/storage/supabase/download',
                handler: resolve('runtime/server/storage-download.get') });
        }
    },
});
