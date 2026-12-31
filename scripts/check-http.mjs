import postgres from 'postgres';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localEnv } from './local-env.mjs';
import { syncScope, verifyStorage } from '../test/storage-http.mjs';

const cwd = resolve(process.argv[2]);
const env = localEnv(cwd);
const sqlite = process.argv.includes('--sqlite');
const basic = process.argv.includes('--basic');
const fs = process.argv.includes('--fs');
const direct = process.argv.includes('--direct');
if (direct) env.OR3_SUPABASE_STORAGE_TRANSFERS = 'direct';
if (!basic && !fs) env.OR3_SUPABASE_OAUTH_PROVIDERS = 'google,github';
const storage = fs ? 'fs' : 'supabase';
const auth = basic ? 'basic-auth' : 'supabase';
const port = 58481 + Number(sqlite) + 2 * Number(basic) + 4 * Number(fs);
console.log('Checking', auth, sqlite ? 'sqlite' : 'postgresql', storage);
const origin = 'http://127.0.0.1:' + port;
const key = env.OR3_SUPABASE_SERVICE_ROLE_KEY;
async function seed(path, body, method = 'POST') {
    const res = await fetch(env.OR3_SUPABASE_URL + path, {
        headers: { apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        method, body: JSON.stringify(body), redirect: 'error',
    });
    if (!res.ok && !(path === '/storage/v1/bucket' && [400,409].includes(res.status))) {
        throw Error('Local seed returned ' + res.status);
    }
    if (path === '/auth/v1/admin/generate_link') return (await res.json()).email_otp;
    if (path === '/auth/v1/admin/users') return (await res.json()).id;
    await res.body?.cancel();
}
if (!fs) await seed('/storage/v1/bucket', { id: env.OR3_SUPABASE_BUCKET, name: env.OR3_SUPABASE_BUCKET, public: false, file_size_limit: 52428800 });
const email = randomUUID() + '@example.test';
const password = randomUUID() + 'Aa1!';
if (basic) {
    delete env.OR3_SUPABASE_ANON_KEY;
    Object.assign(env, {
        NUXT_AUTH_PROVIDER: auth, NUXT_PUBLIC_AUTH_PROVIDER: auth, OR3_AUTH_PROVIDER: auth,
        OR3_BASIC_AUTH_BOOTSTRAP_EMAIL: email, OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD: password,
        OR3_BASIC_AUTH_DB_PATH: resolve(cwd, randomUUID() + '.sqlite'),
        OR3_BASIC_AUTH_JWT_SECRET: randomUUID() + randomUUID(),
        OR3_BASIC_AUTH_REFRESH_SECRET: randomUUID() + randomUUID(),
    });
} else await seed('/auth/v1/admin/users', { email, password, email_confirm: true });
if (fs) {
    delete env.OR3_SUPABASE_SERVICE_ROLE_KEY;
    delete env.OR3_SUPABASE_BUCKET;
    if (basic) delete env.OR3_SUPABASE_URL;
    Object.assign(env, {
        NUXT_STORAGE_PROVIDER: storage, NUXT_PUBLIC_STORAGE_PROVIDER: storage,
        OR3_STORAGE_FS_ROOT: resolve(cwd, 'objects-' + port), OR3_STORAGE_FS_TOKEN_SECRET: randomUUID() + randomUUID(),
    });
}
if (sqlite) {
    delete env.OR3_POSTGRES_DATABASE_URL;
    Object.assign(env, { NUXT_SYNC_PROVIDER: 'sqlite', NUXT_PUBLIC_SYNC_PROVIDER: 'sqlite',
        OR3_SYNC_PROVIDER: 'sqlite', OR3_SQLITE_DB_PATH: resolve(cwd, 'mixed-' + port + '.sqlite') });
}
if (!basic && !sqlite) {
    // Start workers only against a new, empty database. The independent
    // adapter checks create synthetic jobs and webhook delivery records.
    const database = new URL(env.OR3_POSTGRES_DATABASE_URL);
    const admin = postgres(database.href, { max: 1, onnotice() {} });
    const name = 'http_' + randomUUID().replaceAll('-', '');
    try { await admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`; }
    catch { throw Error('Unable to create empty HTTP fixture database'); }
    finally { await admin.end(); }
    database.pathname = '/' + name;
    Object.assign(env, {
        OR3_POSTGRES_DATABASE_URL: database.href,
        NUXT_LIMITS_STORAGE_PROVIDER: 'postgresql', OR3_LIMITS_STORAGE_PROVIDER: 'postgresql',
        NUXT_BACKGROUND_JOBS_ENABLED: 'true', NUXT_BACKGROUND_JOBS_STORAGE_PROVIDER: 'postgresql',
        OR3_BACKGROUND_STREAMING_ENABLED: 'true', OR3_BACKGROUND_STREAMING_PROVIDER: 'postgresql',
        OR3_BACKGROUND_ENCRYPTION_KEY: randomUUID() + randomUUID(),
        NUXT_WEBHOOKS_ENABLED: 'true', OR3_WEBHOOKS_ENCRYPTION_KEY: randomUUID() + randomUUID(),
    });
}
const server = spawn(process.execPath, [resolve('../or3-chat/.output/server/index.mjs')], {
    cwd, env: { PATH: process.env.PATH, NODE_ENV: 'production', NITRO_HOST: '127.0.0.1',
        NITRO_PORT: String(port), NUXT_SECRETS_PROVIDER: '', OR3_STRICT_CONFIG: 'true', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
});
let ready = false;
server.stdout.on('data', buf => { if (buf.toString().includes('Listening on')) ready = true; });
server.stderr.resume(); // Never surface raw server logs containing fixture credentials.
const jar = new Map();
async function request(path, options = {}) {
    const url = new URL(path, origin);
    if (direct && url.origin === env.OR3_SUPABASE_URL && url.pathname.startsWith('/storage/v1/object/')) {
        return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
    }
    assert.ok(url.origin === origin);
    const headers = new Headers(options.headers);
    headers.set('cookie', [...jar].map(([k,v]) => k + '=' + v).join('; '));
    headers.set('origin', origin);
    headers.set('x-or3-cloud-intent', path.startsWith('/api/supabase/') ? 'mutation' : 'mutation-incarnation-v1');
    const res = await fetch(url, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    for (const cookie of res.headers.getSetCookie()) {
        const [name, value] = cookie.split(';')[0].split('=');
        if (!value) jar.delete(name);
        else jar.set(name, value);
    }
    return res;
}
async function json(path, body) {
    const res = await request(path, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, path + ' returned ' + res.status);
    return res.json();
}
try {
    for (let n = 0; n < 150 && server.exitCode === null && !ready; n++) await delay(100);
    assert.ok(ready, 'Local Nitro failed to start');
    if (process.argv.includes('--browser')) {
        const { verifyBrowser } = await import('../test/browser.mjs');
        await verifyBrowser(origin, email, password, auth, storage);
    }
    if (direct) {
        const options = await json('/api/supabase/options');
        assert.deepEqual(options.providers, ['google', 'github']);
        for (const provider of options.providers) {
            const authUrl = new URL((await json('/api/supabase/oauth', { provider })).url);
            const callback = new URL(authUrl.searchParams.get('redirect_to'));
            assert.ok(authUrl.origin === env.OR3_SUPABASE_URL && authUrl.pathname === '/auth/v1/authorize');
            assert.ok(authUrl.searchParams.get('provider') === provider && callback.origin === origin);
            assert.ok(callback.pathname === '/api/supabase/callback' && callback.searchParams.has('state'));
            assert.ok(authUrl.searchParams.get('code_challenge_method') === 's256');
        }
        const unconfirmed = { email: randomUUID() + '@example.test', password: randomUUID() + 'Aa1!' };
        const confirmation = await seed('/auth/v1/admin/generate_link', { ...unconfirmed, type: 'signup' });
        assert.ok((await json('/api/supabase/verify', { email: unconfirmed.email, code: confirmation })).authenticated);
        assert.ok((await json('/api/auth/session')).session.authenticated);
        await json('/api/supabase/sign-out', {});
        const signup = { email: randomUUID() + '@example.test', password: randomUUID() + 'Aa1!' };
        assert.ok((await json('/api/supabase/sign-up', signup)).authenticated);
        const signed = (await json('/api/auth/session')).session;
        assert.ok(signed?.authenticated);
        const changed = randomUUID() + 'Bb2!';
        await json('/api/supabase/change-password', { ...signup, newPassword: changed });
        await json('/api/supabase/sign-out', {});
        await json('/api/supabase/sign-in', { email: signup.email, password: changed });
        assert.ok((await json('/api/auth/session')).session.workspace.id === signed.workspace.id);
        await json('/api/supabase/sign-out', {});
        // No outbound mail. Obtain an isolated recovery code from the local Auth fixture.
        const code = await seed('/auth/v1/admin/generate_link', { type: 'recovery', email: signup.email });
        const reset = randomUUID() + 'Cc3!';
        await json('/api/supabase/reset-password', { email: signup.email, code, newPassword: reset });
        assert.ok(!(await json('/api/auth/session')).session);
        await json('/api/supabase/sign-in', { email: signup.email, password: reset });
        assert.ok((await json('/api/auth/session')).session.workspace.id === signed.workspace.id);
        await json('/api/supabase/sign-out', {});
        console.log('Verified signup, confirmation, password change, recovery and both PKCE starts');
    }
    await json('/api/' + auth + '/sign-in', { email, password });
    const { session } = await json('/api/auth/session');
    assert.ok(session?.authenticated && session.provider === auth && session.user.id !== session.providerUserId);
    const workspaceId = session.workspace.id;
    console.log('Confirmed identity and internal workspace');
    if (!basic) {
        for (const name of jar.keys()) if (name.endsWith('_access')) jar.delete(name);
        assert.ok((await json('/api/auth/session')).session?.workspace?.id === workspaceId);
        assert.ok([...jar.keys()].some(k => k.endsWith('_access')));
        console.log('Refreshed session');
    }
    const bound = syncScope(workspaceId);
    const { historyIncarnation } = await json('/api/sync/snapshot', { ...bound, historyIncarnation: null, pageSize: 10 });
    assert.ok(historyIncarnation);
    if (!basic && !sqlite) {
        const { webhooks } = await json('/api/webhooks');
        assert.ok(Array.isArray(webhooks) && !webhooks.length);
        const response = await request('/api/jobs/admission/' + randomUUID() + '?workspaceId=' + encodeURIComponent(workspaceId));
        assert.equal(response.status, 404);
        assert.ok((await response.json()).error === 'No job for this admission');
        console.log('Verified empty webhook list and background admission lookup');
    }
    const { hash, storageId, bytes } = await verifyStorage({ request, workspaceId, historyIncarnation, provider: storage, direct });
    const pull = await json('/api/sync/pull', { ...bound, historyIncarnation, cursor: 0, limit: 10 });
    assert.ok(pull.changes.some(change => change.pk === hash));
    if (!sqlite) {
        const params = new URLSearchParams({ workspaceId, historyIncarnation, historyIncarnationCapability: 'incarnation-v1' });
        const stream = await request('/api/sync/events?' + params);
        assert.equal(stream.status, 200);
        const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
        try {
            let buffer = '';
            while (!buffer.includes('\n\n') && buffer.length < 4096) {
                const chunk = await reader.read();
                if (chunk.done) break;
                buffer += chunk.value.replaceAll('\r', '');
            }
            const data = buffer.split('\n').find(line => line.startsWith('data:'));
            assert.ok(data, 'Missing sync wakeup');
            const position = JSON.parse(data.slice(5));
            assert.ok(position.historyIncarnation === historyIncarnation && position.version === pull.nextCursor);
            console.log('Verified authorized PostgreSQL event stream');
        } finally { await reader.cancel(); }
    }
    console.log('Verified upload, replay, pull, download and cross-workspace denial');
    const archive = await request('/api/workspaces/backup?workspaceId=' + encodeURIComponent(workspaceId));
    assert.equal(archive.status, 200, 'Backup request failed');
    const contents = Buffer.from(await archive.arrayBuffer());
    assert.ok(contents.includes(hash) && contents.includes(bytes), 'Backup omitted an original');
    console.log('Verified workspace backup');
    await json('/api/' + auth + '/sign-out', {});
    assert.ok((await json('/api/auth/session')).session === null);
    if (!basic) {
        const other = { email: randomUUID() + '@example.test', password: randomUUID() + 'Aa1!' };
        const otherId = await seed('/auth/v1/admin/users', { ...other, email_confirm: true });
        await json('/api/supabase/sign-in', other);
        const second = (await json('/api/auth/session')).session;
        assert.ok(second?.authenticated && second.workspace.id !== workspaceId);
        for (const [path, body] of [
            ['/api/sync/snapshot', { ...bound, historyIncarnation: null, pageSize: 10 }],
            ['/api/storage/presign-download', { workspace_id: workspaceId, hash, storage_id: storageId, file_kind_capability: 'v1' }],
        ]) {
            const response = await request(path, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
            });
            assert.equal(response.status, 403, path + ' must deny the second user');
            await response.body?.cancel();
        }
        assert.match(otherId, /^[0-9a-f-]{36}$/);
        await seed('/auth/v1/admin/users/' + otherId, { ban_duration: '1h' }, 'PUT');
        for (const name of jar.keys()) if (name.endsWith('_access')) jar.delete(name);
        assert.ok((await json('/api/auth/session')).session === null);
        await json('/api/supabase/sign-out', {});
        assert.ok(![...jar.keys()].some(name => name.includes('or3_sb_')));
        console.log('Verified local ban, expired access and cookie cleanup');
        console.log('Denied second account access to the first workspace and file');
    }
    console.log('Signed out', sqlite ? 'SQLite' : 'PostgreSQL');
} finally {
    if (server.exitCode === null) {
        const done = once(server, 'exit');
        server.kill('SIGTERM');
        const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
        await done;
        clearTimeout(timer);
    }
}
