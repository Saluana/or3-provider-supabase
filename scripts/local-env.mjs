import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function localEnv(directory) {
    const config = readFileSync(join(directory, 'supabase/config.jsonc'), 'utf8');
    if (!/"project_id": "or3-[a-f0-9]{24}-local"/.test(config)) throw Error('Expected an isolated OR3 fixture');
    const cli = process.env.SUPABASE_CLI || 'supabase';
    const status = JSON.parse(execFileSync(cli, ['status', '-o', 'json', '--workdir', directory], {
        stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: '1' },
    }));
    const db = new URL(status.DB_URL);
    if (status.API_URL !== 'http://127.0.0.1:58471' || db.hostname !== '127.0.0.1' || db.port !== '58472' ||
        !status.ANON_KEY || !status.SERVICE_ROLE_KEY) throw Error('Unexpected local stack');
    return {
        OR3_SUPABASE_URL: status.API_URL, OR3_POSTGRES_DATABASE_URL: status.DB_URL,
        OR3_SUPABASE_ANON_KEY: status.ANON_KEY, OR3_SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
        OR3_SUPABASE_BUCKET: 'or3-local-files',
    };
}
