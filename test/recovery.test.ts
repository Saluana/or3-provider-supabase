// Existing database fixtures use fake storage IDs and never cross a database
// boundary. This suite exercises the operator CLI, real originals, and stale
// client behavior after restoring into a second empty local database.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { H3Event } from 'h3';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import type { PendingOp } from '~~/shared/sync/types';
import { createDatabase } from '../src/runtime/server/database';
import { createWorkspaceStore } from '../src/runtime/server/workspace';
import { createSync } from '../src/runtime/server/sync';
import { committedSize, objectIdentity, publish, putOriginal, readOriginal } from '../src/runtime/server/storage-objects';
import { expireRecoveryState, startRecoveryMaintenance } from '../src/runtime/server/recovery-maintenance';
import { migrationDigests } from '../src/runtime/server/migration-digests';
import { diagnostics } from '../src/runtime/server/diagnostics';
import { deletionIdentity } from '../src/runtime/server/auth/deletion';
import { templateMedia } from '../src/runtime/server/storage-media';
import { privateStorage, verifyIdentities } from '../scripts/recovery-storage.mjs';

vi.mock('~~/server/auth/session', () => ({
    resolveSessionContext: (event: H3Event) => event.context.session,
}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ storage: { provider: 'supabase' } }) }));

it('schedules non-overlapping expiry and drains the active pass on shutdown', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<never>();
    const ready = vi.fn(() => gate.promise);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stop = startRecoveryMaintenance({ ready, close: async () => {} });
    try {
        expect(ready).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(7_200_000);
        expect(ready).toHaveBeenCalledTimes(1);
        const closed = stop();
        gate.reject(Error('sensitive cause'));
        await closed;
        expect(warn).toHaveBeenCalledWith('[or3-postgresql] Expiry pass failed');
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(ready).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); warn.mockRestore(); }
});

function command(env: NodeJS.ProcessEnv, args: string[], success: boolean) {
    const result = spawnSync(process.execPath, ['scripts/recovery.mjs', ...args], {
        env, encoding: 'utf8', timeout: 60_000,
    });
    if (result.status !== (success ? 0 : 1)) {
        const location = result.stderr.match(/error at (\d+)(?: \(([A-Z0-9]{5})\))?/);
        throw Error('Unexpected recovery CLI status ' + (location?.[0] ?? ''));
    }
    if (!success) expect(result.stdout.length).toBe(0);
    return result.stdout.trim();
}

it('rejects nonlocal settings without exposing connection details', () => {
    const env = { OR3_POSTGRES_DATABASE_URL: 'postgresql://fake:fixture@invalid.example:5432/postgres' };
    const result = spawnSync(process.execPath, ['scripts/recovery.mjs', 'backup', '--database-only', '.'],
        { env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('fixture');
    expect(result.stdout).toBe('');
});

it('requires the same confirmed Supabase subject on the target', async () => {
    const id = randomUUID();
    const tx = () => ({ cursor: () => [[{ provider: 'supabase', id }]] });
    const env = { OR3_SUPABASE_URL: 'http://127.0.0.1:58671', OR3_SUPABASE_SERVICE_ROLE_KEY: 'test-only' };
    const confirmed = new Date().toISOString();
    const request = vi.fn()
        .mockResolvedValueOnce(Response.json({ id: randomUUID(), email_confirmed_at: confirmed }))
        .mockResolvedValueOnce(Response.json({ id, email_confirmed_at: null }))
        .mockResolvedValueOnce(Response.json({ id, email_confirmed_at: confirmed }));
    vi.stubGlobal('fetch', request);
    try {
        await expect(verifyIdentities(tx, {}, true)).rejects.toThrow('External identity unavailable');
        await expect(verifyIdentities(tx, env, true)).rejects.toThrow('Identity mismatch');
        await expect(verifyIdentities(tx, env, false)).rejects.toThrow('Identity mismatch');
        await verifyIdentities(tx, env, false);
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[0]?.[0]).toBe(env.OR3_SUPABASE_URL + '/auth/v1/admin/users/' + id);
    } finally { vi.unstubAllGlobals(); }
});

it.runIf(process.env.OR3_RECOVERY_FIXTURE)('restores exact private data, retained files and fresh histories', async () => {
    const cwd = process.env.OR3_RECOVERY_FIXTURE!;
    const config = readFileSync(join(cwd, 'supabase/config.jsonc'), 'utf8');
    const db = URL.parse(process.env.OR3_POSTGRES_DATABASE_URL!);
    if (!/"project_id": "or3-recovery-[a-f0-9]{20}"/.test(config) || db?.hostname !== '127.0.0.1' ||
        db.port !== '58672' || db.pathname !== '/postgres' || db.search || db.hash ||
        process.env.OR3_SUPABASE_URL !== 'http://127.0.0.1:58671') throw Error('Isolated CLI project required');
    const admin = postgres(db.href, { max: 1, onnotice() {} });
    const urls = [new URL(db), new URL(db), new URL(db), new URL(db)];
    for (const url of urls) url.pathname = '/recovery_' + randomUUID().replaceAll('-', '');
    const source = createDatabase(urls[0]!.href);
    const target = createDatabase(urls[1]!.href);
    const databaseOnly = createDatabase(urls[2]!.href);
    const upgraded = createDatabase(urls[3]!.href);
    const from: NodeJS.ProcessEnv = { ...process.env, OR3_POSTGRES_DATABASE_URL: urls[0]!.href };
    const to = { ...process.env, OR3_POSTGRES_DATABASE_URL: urls[1]!.href, OR3_SUPABASE_BUCKET: 'or3-recovery-new' };
    let stage = 'isolated database creation';
    try {
        for (const url of urls) await admin`CREATE DATABASE ${admin(url.pathname.slice(1))} TEMPLATE template0`;
        const sql = await source.ready();
        const dest = await target.ready();
        stage = 'provider seed';
        await privateStorage(from).create();
        const identity = { provider: 'basic-auth', providerUserId: randomUUID() };
        const { userId, firstWorkspace } = await createWorkspaceStore(source).getOrCreateUser(identity);
        const workspaceId = firstWorkspace!.workspaceId;
        const session = { ...identity, authenticated: true, user: { id: userId }, workspace: { id: workspaceId }, role: 'owner' };
        const event = { context: { session } } as unknown as H3Event;
        const sync = createSync(source);
        const scope = { workspaceId };
        const historyIncarnation = await sync.getHistoryIncarnation!(event, scope);
        const bound = { scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1' as const };
        stage = 'database-only roundtrip';
        const bare = await databaseOnly.ready();
        const databaseArchive = join(cwd, 'database-only');
        const hash = command({ OR3_POSTGRES_DATABASE_URL: urls[0]!.href },
            ['backup', '--database-only', databaseArchive], true);
        command({ OR3_POSTGRES_DATABASE_URL: urls[2]!.href },
            ['restore', '--database-only', databaseArchive, hash, '--basic-auth-preserved'], true);
        const [workspace] = await bare`SELECT history, owner_user_id FROM or3.workspaces`;
        expect(workspace?.owner_user_id).toBe(userId);
        expect(workspace?.history).not.toBe(historyIncarnation);
        stage = 'legacy archive import';
        // A v2 COPY row has seven physical columns. Reproduce that exact shape
        // using a real write and check that the migrated reader accepts it.
        const before = createSync(databaseOnly);
        const legacy = { ...bound, historyIncarnation: String(workspace!.history) };
        await before.push(event, { ...legacy, ops: [{
            id: randomUUID(), tableName: 'kv', pk: 'legacy', operation: 'put', status: 'pending',
            attempts: 0, createdAt: 1, stamp: { clock: 1, hlc: '1', opId: randomUUID(), deviceId: randomUUID() },
            payload: { id: 'legacy', name: 'legacy', value: 'preserved', created_at: 1, updated_at: 1, clock: 1 },
        }] });
        const v2 = join(cwd, 'legacy');
        command({ OR3_POSTGRES_DATABASE_URL: urls[2]!.href }, ['backup', '--database-only', v2], true);
        const manifest = JSON.parse(readFileSync(join(v2, 'manifest.json'), 'utf8'));
        const digest = (text: string) => createHash('sha256').update(text).digest('hex');
        const columns = readFileSync(join(v2, 'changes.copy'), 'utf8').trimEnd().split('\t');
        expect(columns.length).toBe(11);
        const row = columns.slice(0, 7).join('\t') + '\n';
        writeFileSync(join(v2, 'changes.copy'), row);
        manifest.data.changes.sha256 = digest(row);
        for (const extra of ['jobs', 'webhooks', 'webhook_deliveries', 'sync_evidence', 'push_holds']) delete manifest.data[extra];
        manifest.migration = digest(JSON.stringify(migrationDigests.slice(0, 2)));
        delete manifest.media;
        writeFileSync(join(v2, 'manifest.json'), JSON.stringify(manifest));
        await upgraded.ready();
        command({ OR3_POSTGRES_DATABASE_URL: urls[3]!.href },
            ['restore', '--database-only', v2, digest(JSON.stringify(manifest)), '--basic-auth-preserved'], true);
        const reader = createSync(upgraded);
        const version = await reader.getHistoryIncarnation!(event, scope);
        const restoredLog = await reader.pull(event, { ...bound, historyIncarnation: version, cursor: 0, limit: 2 });
        expect(restoredLog.changes[0]?.payload).toMatchObject({ value: 'preserved' });
        stage = 'preserved local Auth identity';
        const email = randomUUID() + '@example.test';
        const password = randomUUID() + 'Aa1!';
        const service = from.OR3_SUPABASE_SERVICE_ROLE_KEY!;
        async function localAuth(path: string, body: Record<string, unknown>) {
            const response = await fetch(from.OR3_SUPABASE_URL + '/auth/v1/' + path, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
                headers: { apikey: service, authorization: 'Bearer ' + service, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!response.ok) throw Error('Local Auth request failed');
            return response.json();
        }
        stage = 'Auth diagnostics and dedicated synthetic subject removal';
        expect((await diagnostics().check!(event)).result).toBe('passed');
        const testEmail = randomUUID() + '@example.test';
        const disposable = await localAuth('admin/users', { email: testEmail, password, email_confirm: true });
        vi.stubEnv('OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE', 'true');
        const proof = { provider: 'supabase', user: { id: disposable.id, email: testEmail }, expiresAt: new Date(Date.now() + 60000) };
        expect(await deletionIdentity.verify(proof, password)).toBe(true);
        expect(await deletionIdentity.verify(proof, 'incorrect-password')).toBe(false);
        await deletionIdentity.erase(disposable.id);
        await deletionIdentity.erase(disposable.id);
        stage = 'preserved local Auth identity';
        const subject = await localAuth('admin/users', { email, password, email_confirm: true });
        const account = await createWorkspaceStore(source).getOrCreateUser({ provider: 'supabase', providerUserId: subject.id });
        stage = 'template media';
        const artwork = Buffer.from('synthetic template body');
        const media = await templateMedia.put(artwork, 'text/plain');
        expect(Buffer.from(await templateMedia.read(media))).toEqual(artwork);
        stage = 'private originals';
        const deviceId = randomUUID();
        const bytes = [Buffer.from('live\0original'), Buffer.from('retained original'), Buffer.from('provisional'), Buffer.from('consume-before-put')];
        const files = bytes.map(b => objectIdentity(workspaceId, createHash('sha256').update(b).digest('hex')));
        const ops: PendingOp[] = [];
        for (const [index, file] of files.entries()) {
            const body = bytes[index]!;
            const input = { ...file, intentId: randomUUID(), mimeType: 'application/octet-stream',
                sizeBytes: body.length, expiresAt: Math.floor(Date.now() / 1000) + 300 };
            await sync.reserveUploadIntent!(event, input);
            await sync.consumeUploadIntent!(event, input);
            if (index === 3) continue; // Process exited before the first Storage write.
            await putOriginal(file, body);
            if (index === 2) continue; // Charged but never published.
            await publish(file, body.length);
            await sql`UPDATE or3.upload_intents SET published = true WHERE id = ${input.intentId}`;
            ops.push({
                id: randomUUID(), tableName: 'file_meta', pk: file.hash, operation: 'put', status: 'pending',
                attempts: 0, createdAt: 1, stamp: { clock: 1, hlc: '1', opId: randomUUID(), deviceId },
                payload: { hash: file.hash, storage_id: file.storageId, storage_provider_id: 'supabase',
                    mime_type: input.mimeType, kind: 'file', size_bytes: body.length, created_at: 1,
                    updated_at: 1, clock: 1, deleted: false },
            });
        }
        ops.push({ ...ops[1]!, id: randomUUID(), operation: 'delete', payload: undefined,
            stamp: { clock: 2, hlc: '2', opId: randomUUID(), deviceId } });
        const value = 'mixed\n' + '☃'.repeat(24_000) + '\0\ud800';
        ops.push({ ...ops[0]!, id: randomUUID(), tableName: 'kv', pk: 'recovery-test',
            stamp: { clock: 1, hlc: '1', opId: randomUUID(), deviceId },
            payload: { id: 'recovery-test', name: 'recovery-test', value, created_at: 1, updated_at: 1, clock: 1 } });
        const pushed = await sync.push(event, { ...bound, ops });
        expect(pushed.serverVersion).toBe(4);
        await sync.updateCursor(event, { ...bound, version: 4, deviceId });
        const page = await sync.snapshot!(event, { ...bound, pageSize: 1 });
        expect(page.nextPageToken).toBeTruthy();

        stage = 'bounded expiry';
        await sql`UPDATE or3.upload_intents SET expires_at = 1`;
        await sql`INSERT INTO or3.upload_intents
            (id,workspace_id,user_id,provider,hash,mime_type,size_bytes,expires_at)
            SELECT i::text, ${workspaceId}, ${userId}, 'supabase', 'pending', 'image/png', 1,
            CASE WHEN i = 0 THEN 4000000000 ELSE 1 END FROM generate_series(0,257) i`;
        await sql`INSERT INTO or3.snapshots (id,workspace_id,user_id,history,watermark,selection,expires_at)
            VALUES (gen_random_uuid(),${workspaceId},${userId},${historyIncarnation},3,'[]',now() - interval '1 day')`;
        expect(await expireRecoveryState(source)).toEqual({ snapshots: 1, intents: 256 });
        expect(await expireRecoveryState(source)).toEqual({ snapshots: 0, intents: 1 });
        expect((await sql`SELECT 1 FROM or3.upload_intents`).length).toBe(5);
        expect((await sql`SELECT 1 FROM or3.snapshots`).length).toBe(1);

        await sql`INSERT INTO or3.rate_limits VALUES ('expired',1,0), ('active',2,9007199254740991)`;
        await expireRecoveryState(source);
        expect((await sql`SELECT hits FROM or3.rate_limits`).map(r => Number(r.hits))).toEqual([2]);
        stage = 'settled integrations';
        await sql`INSERT INTO or3.jobs (id,user_id,workspace_id,kind,started_at,activity_at,completed_at,status,phase,job)
            VALUES ('done',${userId},${workspaceId},'chat',1,1,2,'complete','committed',
                '{"status":"complete","historyPhase":"committed","content":"saved","execution":{"version":1,"apiKeyCiphertext":"fixture-secret"}}')`;
        await sql`INSERT INTO or3.webhooks (id,scope,url,label,events,custom_hooks,signing_secret_enc,enabled,created_at,updated_at)
            VALUES ('test','admin','https://fixture.invalid','test','[]','[]','fixture',true,1,1)`;
        stage = 'backup';
        const archive = join(cwd, 'archive');
        const backup = ['backup', '--supabase', archive];
        const checksum = command(from, backup, true);
        expect(readFileSync(join(archive, 'jobs.copy'), 'utf8')).not.toContain('fixture-secret');
        expect(checksum).toMatch(/^[0-9a-f]{64}$/);
        const restore = ['restore', '--supabase', archive, checksum, '--basic-auth-preserved'];
        stage = 'refusals and rollback';
        command(from, backup, false);
        command(to, restore.slice(0, 4), false);
        command(from, ['backup', '--database-only', join(cwd, 'incomplete')], false);
        await sql`INSERT INTO or3.upload_intents
            (id,workspace_id,user_id,provider,hash,mime_type,size_bytes,expires_at,storage_id,published)
            VALUES ('other', ${workspaceId}, ${userId}, 'fs', 'other', 'image/png', 1, 1, 'other', true)`;
        command(from, ['backup', '--supabase', join(cwd, 'mixed-storage')], false);
        await sql`DELETE FROM or3.upload_intents WHERE id = 'other'`;
        await sql`INSERT INTO or3.jobs (id,user_id,workspace_id,kind,started_at,activity_at,status,phase,job)
            VALUES ('test',${userId},${workspaceId},'chat',1,1,'streaming','admission_pending','{}')`;
        command(from, ['backup', '--supabase', join(cwd, 'active-job')], false);

        command({ ...to, OR3_SUPABASE_BUCKET: from.OR3_SUPABASE_BUCKET }, restore, false);
        command(to, [...restore.slice(0, 3), '0'.repeat(64), '--basic-auth-preserved'], false);
        for (const filename of ['users.copy', readdirSync(archive).find(f => f.endsWith('.bin'))!]) {
            const path = join(archive, filename);
            const original = readFileSync(path);
            writeFileSync(path, Buffer.from('corrupt'));
            command(to, restore, false);
            writeFileSync(path, original);
        }
        expect((await dest`SELECT 1 FROM or3.users`).length).toBe(0);

        stage = 'restore';
        command(to, restore, true);
        const [mediaHash] = media.split('/');
        const copy = await privateStorage(to).download({ path: 'or3-template/' + media, size: artwork.length,
            hash: mediaHash, published: false });
        expect(copy).toEqual(artwork);
        expect((await dest`SELECT enabled FROM or3.webhooks`)[0]?.enabled).toBe(false);
        expect((await dest`SELECT job FROM or3.jobs`)[0]?.job).toMatchObject({ content: 'saved', execution: { version: 1 } });
        expect(await dest`SELECT 1 FROM or3.rate_limits`).toHaveLength(0);
        stage = 'sign-in with restored membership';
        const login = await localAuth('token?grant_type=password', { email, password });
        const restored = await createWorkspaceStore(target).getUser!({ provider: 'supabase', providerUserId: login.user.id });
        expect(restored?.userId).toBe(account.userId);
        expect((await createWorkspaceStore(target).getOrCreateDefaultWorkspace(account.userId)).workspaceId)
            .toBe(account.firstWorkspace!.workspaceId);
        command({ ...to, OR3_SUPABASE_BUCKET: 'unused-target' }, restore, false);
        stage = 'target history';
        const recovered = createSync(target);
        const history = await recovered.getHistoryIncarnation!(event, scope);
        expect(history).not.toBe(historyIncarnation);
        const current = { ...bound, historyIncarnation: history };
        expect((await recovered.pull(event, { ...bound, cursor: 2, limit: 5 })).requiresSnapshot).toBe(true);
        await expect(recovered.push(event, { ...bound, ops: [ops[0]!] })).rejects.toMatchObject({ statusCode: 409 });
        await expect(recovered.updateCursor(event, { ...bound, deviceId, version: 4 })).rejects.toMatchObject({ statusCode: 409 });
        await expect(recovered.snapshot!(event, { ...current, pageSize: 1, pageToken: page.nextPageToken! }))
            .rejects.toMatchObject({ statusCode: 410 });
        expect((await dest`SELECT 1 FROM or3.device_cursors`).length).toBe(0);
        expect((await dest`SELECT 1 FROM or3.upload_intents`).length).toBe(5);
        expect((await dest`SELECT active_workspace_id FROM or3.users WHERE id = ${userId}`)[0]?.active_workspace_id).toBe(workspaceId);
        expect((await dest`SELECT 1 FROM or3.upload_intents WHERE published`).length).toBe(2);
        const [saved] = await dest`SELECT payload FROM or3.records WHERE table_name = 'kv'`;
        expect(saved?.payload.value === value).toBe(true);
        const replay = await recovered.push(event, { ...current, ops: [ops[0]!] });
        expect(replay.results[0]?.replayed).toBe(true);
        expect(replay.serverVersion).toBe(4);
        const snapshot = await recovered.snapshot!(event, { ...current, pageSize: 10 });
        expect(snapshot.items.some(i => i.pk === files[1]!.hash && i.kind === 'tombstone')).toBe(true);
        const retained = await recovered.backupSnapshot!(event, { ...current, pageSize: 10 });
        expect(retained.items.some(i => i.pk === files[1]!.hash && i.kind === 'row')).toBe(true);
        stage = 'target originals';
        vi.stubEnv('OR3_SUPABASE_BUCKET', to.OR3_SUPABASE_BUCKET);
        for (const [index, file] of files.entries()) {
            if (index === 3) {
                await expect(readOriginal(file, bytes[index]!.length)).rejects.toMatchObject({ statusCode: 404 });
                continue;
            }
            if (index === 2) {
                await expect(committedSize(file)).rejects.toMatchObject({ statusCode: 404 });
                expect(await readOriginal(file, bytes[index]!.length)).toEqual(bytes[index]);
                continue;
            }
            const size = await committedSize(file);
            expect(await readOriginal(file, size)).toEqual(bytes[index]);
        }
    } catch (error) {
        const code = (error as { code?: string }).code;
        const line = (error as Error).stack?.match(/recovery.test.ts:(\d+)/g)?.join(', ');
        const info = (error as Error).message.match(/error at (\d+)(?: \(([A-Z0-9]{5})\))?/)?.[0] ?? '';
        if ((error as Error).name === 'AssertionError') throw error;
        throw Error('Recovery fixture failed during ' + stage + ' ' + line + ' ' + info + (code && /^[A-Z0-9]{5}$/.test(code) ? ' (' + code + ')' : ''));
    } finally {
        vi.unstubAllEnvs();
        await Promise.all([source.close(), target.close(), databaseOnly.close(), upgraded.close(), admin.end()]);
    }
}, 120_000);
