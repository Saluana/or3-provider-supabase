// Independent local proof. Do not inherit a provider endpoint or print CLI status.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cli = process.env.SUPABASE_CLI || 'supabase';
const cwd = mkdtempSync(join(tmpdir(), 'or3-recovery-'));
const project = 'or3-recovery-' + randomUUID().replaceAll('-', '').slice(0, 20);
const config = join(cwd, 'supabase/config.jsonc');
const exclude = 'realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor';
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    SUPABASE_TELEMETRY_DISABLED: '1', SUPABASE_CLI: cli };

function local(...args) {
    const result = spawnSync(cli, [...args, '--workdir', cwd], {
        cwd, env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    });
    if (result.status !== 0) throw Error('Local ' + args[0] + ' failed for ' + project);
    return result.stdout;
}
function checkAbsent() {
    for (const command of [['ps', '-a'], ['volume', 'ls'], ['network', 'ls']]) {
        const result = spawnSync('docker', [...command, '-q', '--filter',
            'label=com.supabase.cli.project=' + project], { env, encoding: 'utf8' });
        if (result.status !== 0 || result.stdout.trim()) throw Error('Check local resources for ' + project);
    }
}

let attempted = false;
try {
    local('init');
    const source = readFileSync(config, 'utf8')
        .replace(/"project_id": "[^"]+"/, '"project_id": "' + project + '"')
        .replace(/5432(\d)/g, '5867$1').replace(/8083/g, '58680');
    if (!source.includes('"project_id": "' + project + '"') || !source.includes('"port": 58672')) {
        throw Error('Unexpected Supabase CLI configuration format');
    }
    writeFileSync(config, source);
    console.log('Starting disposable recovery project', project);
    checkAbsent();
    attempted = true;
    local('start', '--exclude', exclude);
    let status;
    try { status = JSON.parse(local('status', '-o', 'json')); } catch { throw Error('Missing local CLI status'); }
    const db = URL.parse(status.DB_URL);
    if (status.API_URL !== 'http://127.0.0.1:58671' || db?.hostname !== '127.0.0.1' ||
        db.port !== '58672' || db.pathname !== '/postgres' || db.search || !status.ANON_KEY || !status.SERVICE_ROLE_KEY) {
        throw Error('Unexpected local stack');
    }
    const result = spawnSync(resolve('../or3-chat/node_modules/.bin/vitest'),
        ['run', '--maxWorkers=1', 'test/recovery.test.ts'], {
            stdio: 'inherit', env: { ...env, OR3_RECOVERY_FIXTURE: cwd, OR3_POSTGRES_DATABASE_URL: db.href,
                OR3_SUPABASE_URL: status.API_URL, OR3_SUPABASE_ANON_KEY: status.ANON_KEY, OR3_SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
                OR3_SUPABASE_BUCKET: 'or3-recovery-source' },
        });
    if (result.status !== 0) throw Error('Local recovery check failed');
} finally {
    if (attempted) {
        local('stop', '--project-id', project, '--no-backup');
        checkAbsent();
        console.log('Verified project container, volume and network cleanup');
    }
    rmSync(cwd, { recursive: true, force: true });
}
