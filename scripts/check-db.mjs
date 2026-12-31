import { spawnSync } from 'node:child_process';
import { localEnv } from './local-env.mjs';
const { OR3_POSTGRES_DATABASE_URL } = localEnv(process.argv[2]);
const result = spawnSync('../or3-chat/node_modules/.bin/vitest', ['run', 'test/postgres.test.ts'], {
    stdio: 'inherit', env: { ...process.env, OR3_POSTGRES_DATABASE_URL, OR3_DISPOSABLE_POSTGRES: 'true' },
});
process.exitCode = result.status ?? 1;
