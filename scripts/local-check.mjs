// Requires the packed provider in Chat's SSR build. Never target an existing
// Supabase project. All credentials stay in the child processes.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cli = process.env.SUPABASE_CLI || 'supabase';
// Never inherit a linked project, endpoint or credentials from the parent shell.
const environment = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    SUPABASE_TELEMETRY_DISABLED: '1', SUPABASE_CLI: cli };
const cwd = mkdtempSync(join(tmpdir(), 'or3-supabase-'));
// CLI 3.8 truncates long identifiers when naming Docker resources. Keep
// the complete project ID below 40 characters, including the suffix.
const project = 'or3-' + randomUUID().replaceAll('-', '').slice(0, 24) + '-local';
const config = join(cwd, 'supabase/config.jsonc');
const exclude = 'realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor';
function local(...args) {
    const result = spawnSync(cli, [...args, '--workdir', cwd], {
        cwd, env: environment, stdio: 'ignore',
    });
    if (result.status !== 0) throw Error('Local Supabase ' + args[0] + ' failed for ' + project);
}
function check(script, ...args) {
    const child = spawnSync(process.execPath, [resolve('scripts', script), cwd, ...args], {
        stdio: 'inherit', env: environment,
    });
    if (child.status !== 0) throw Error(script + ' failed');
}
function checkAbsent() {
    for (const command of [['ps', '-a'], ['volume', 'ls'], ['network', 'ls']]) {
        const result = spawnSync('docker', [...command, '-q', '--filter',
            'label=com.supabase.cli.project=' + project], { encoding: 'utf8' });
        if (result.status !== 0 || result.stdout.trim()) {
            throw Error('Cannot confirm absence of Docker resources for ' + project);
        }
    }
}
let attempted = false;
try {
    local('init');
    const original = readFileSync(config, 'utf8');
    const source = original.replace(/"project_id": "[^"]+"/, '"project_id": "' + project + '"')
        .replace(/5432(\d)/g, '5847$1').replace(/8083/g, '58480');
    if (!source.includes('"project_id": "' + project + '"') || !source.includes('"port": 58472')) {
        throw Error('Unexpected Supabase CLI configuration format');
    }
    writeFileSync(config, source);
    console.log('Starting disposable local project', project);
    checkAbsent();
    attempted = true;
    local('start', '--exclude', exclude);
    const smoke = process.argv.includes('--smoke');
    if (!smoke) check('check-db.mjs');
    if (!process.argv.includes('--database-only')) {
        const browser = process.argv.includes('--browser') ? ['--browser'] : [];
        if (browser.length && process.argv.includes('--screenshots')) browser.push('--screenshots');
        // Select each capability independently. An inactive role receives no credentials.
        check('check-http.mjs', '--direct');
        for (const storage of [[], ['--fs']]) {
            for (const auth of [[], ['--basic']]) {
                for (const db of [[], ['--sqlite']]) {
                    if (smoke && (db.length || auth.length || storage.length)) continue;
                    check('check-http.mjs', ...db, ...auth, ...storage, ...browser);
                }
            }
        }
    }
} finally {
    if (attempted) {
        local('stop', '--project-id', project, '--no-backup');
        checkAbsent();
        console.log('Verified disposable project cleanup');
    }
    rmSync(cwd, { recursive: true, force: true });
}
