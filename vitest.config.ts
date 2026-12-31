import { resolve } from 'node:path';
import vue from '../or3-chat/node_modules/@vitejs/plugin-vue/dist/index.mjs';
const host = resolve(import.meta.dirname, '../or3-chat');
export default {
    plugins: [vue()],
    resolve: { alias: {
        '~~': host, '~': host + '/app', '#imports': host + '/tests/stubs/nuxt-imports.ts',
        h3: host + '/node_modules/h3', vitest: host + '/node_modules/vitest',
    } },
    test: { include: ['test/**/*.test.ts'] },
};
