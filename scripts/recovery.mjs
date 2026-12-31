// Source-checkout operator tool. Never accept SQL, identifiers, paths or network
// destinations from an archive. Diagnostics intentionally omit driver errors.
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import postgres from 'postgres';
import { localProviderEndpoint } from '../../or3-chat/shared/cloud/local-provider-config.ts';
import { migrationDigests } from '../src/runtime/server/migration-digests.ts';
import { digest, exclusive, originals, templates, privateStorage, readFileBounded, RecoveryError, verifyIdentities } from './recovery-storage.mjs';

// Review foreign keys, generated fields and rollback safety before accepting
// another migration. Nothing in the backup can select the tables we touch.
const migration = digest(JSON.stringify(migrationDigests));
const previousMigration = digest(JSON.stringify(migrationDigests.slice(0, 2)));
const thirdMigration = digest(JSON.stringify(migrationDigests.slice(0, 3)));
const previousTables = ['users', 'workspaces', 'members', 'team_invites', 'signup_invites',
    'workspace_settings', 'admin_grants', 'changes', 'records', 'upload_intents',
    'job_cancellations', 'chat_generations'];
const thirdTables = [...previousTables, 'jobs', 'webhooks', 'webhook_deliveries', 'sync_evidence'];
const tables = [...thirdTables, 'push_holds'];
// Devices, delegations and plugin grants must be re-authorized on the restored host.
// Never clone a tunnel, pending side effect, active worker or revocable credential.
const ephemeral = ['device_cursors', 'snapshots', 'snapshot_items', 'connect_authorizations',
    'connect_environments', 'plugin_connections', 'rate_limits', 'mcp_grants', 'mcp_turns', 'mcp_issuer'];
const format = 'or3-postgresql-v1';

async function guard(tx, restore) {
    await tx`SET LOCAL search_path = pg_catalog`;
    await tx`SET LOCAL row_security = off`;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('or3:postgresql:migrations'))`;
    const expected = [...tables, ...ephemeral, 'migrations'].sort();
    for (const table of expected) {
        const name = tx('or3.' + table);
        if (restore) await tx`LOCK TABLE ${name} IN ACCESS EXCLUSIVE MODE NOWAIT`;
        else await tx`LOCK TABLE ${name} IN ACCESS SHARE MODE`;
        if (restore && table !== 'migrations' && (await tx`SELECT 1 FROM ${name} LIMIT 1`).length) {
            throw new RecoveryError('Target must be empty');
        }
    }
    const actual = await tx`SELECT tablename, rowsecurity, tableowner = current_user AS owned
        FROM pg_tables WHERE schemaname = 'or3'`;
    const applied = await tx`SELECT version, digest FROM or3.migrations ORDER BY version`;
    const exposed = await tx`SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated')
        AND has_schema_privilege(oid, 'or3', 'USAGE') LIMIT 1`;
    if (migrationDigests.length !== 4 || applied.length !== migrationDigests.length ||
        applied.some((r, i) => r.version !== i + 1 || r.digest !== migrationDigests[i]) ||
        actual.length !== expected.length || actual.some(r => !expected.includes(r.tablename) || !r.owned || !r.rowsecurity) ||
        exposed.length) throw new RecoveryError('Unsupported OR3 schema');
}

async function validate(tx) {
    const gap = await tx`SELECT 1 FROM or3.workspaces w LEFT JOIN (
        SELECT workspace_id, max(version) AS last, count(*) AS total
        FROM or3.changes GROUP BY workspace_id
    ) c ON c.workspace_id = w.id
    WHERE w.head <> coalesce(c.last, 0) OR w.head <> coalesce(c.total, 0) LIMIT 1`;
    const missing = await tx`SELECT 1 FROM or3.records r
        WHERE table_name = 'file_meta' AND coalesce(payload->>'storage_id', '') <> ''
        AND NOT EXISTS (
            SELECT 1 FROM or3.upload_intents i WHERE i.workspace_id = r.workspace_id
            AND i.published AND i.storage_id = r.payload->>'storage_id' AND i.provider = r.payload->>'storage_provider_id'
            AND i.hash = regexp_replace(lower(r.pk), '^(sha256|md5):', '')
            AND i.size_bytes = (r.payload->>'size_bytes')::bigint
        ) LIMIT 1`;
    const unsafe = await tx`SELECT 1 FROM or3.chat_generations
        WHERE outcome IS NULL OR terminal_fingerprint IS NULL
        UNION ALL SELECT 1 FROM or3.jobs WHERE status = 'streaming' OR lease_until IS NOT NULL
            OR phase NOT IN ('committed','superseded')
            OR job->>'status' IS DISTINCT FROM status OR job->>'historyPhase' IS DISTINCT FROM phase
        UNION ALL SELECT 1 FROM or3.webhook_deliveries WHERE status IN ('pending','in_flight')
            OR next_retry_at IS NOT NULL OR claimed_by IS NOT NULL
        UNION ALL SELECT 1 FROM or3.connect_environments WHERE status <> 'revoked'
        UNION ALL SELECT 1 FROM or3.connect_authorizations WHERE status NOT IN ('denied','expired','consumed')
        UNION ALL SELECT 1 FROM or3.mcp_turns WHERE state IN ('queued','fetched')
        UNION ALL SELECT 1 FROM or3.upload_intents WHERE published AND storage_id IS NULL
        UNION ALL SELECT 1 FROM or3.users WHERE provider NOT IN ('supabase', 'basic-auth') LIMIT 1`;
    if (gap.length || missing.length || unsafe.length) throw new RecoveryError('Incomplete or unsupported OR3 data');
}

// COPY text escapes newlines and transfers the exact JSON representation,
// including escaped NUL and split surrogates. Generated columns are omitted
// automatically in both directions. No SQL or filenames come from the stream.
async function copy(input, output) {
    const hash = createHash('sha256');
    await pipeline(input, new Transform({
        transform(chunk, _, done) {
            hash.update(chunk);
            done(null, chunk);
        },
    }), output, { signal: AbortSignal.timeout(30 * 60_000) });
    return hash.digest('hex');
}

async function dump(tx, directory, table) {
    const name = tx('or3.' + table);
    const [row] = await tx`SELECT count(*) AS count FROM ${name}`;
    // Keep terminal results and idempotency keys. Strip the dispatch credential
    // before it leaves PostgreSQL. json_each preserves escaped NULs and surrogates.
    const stream = table === 'jobs'
        ? await tx`COPY (
            SELECT id, user_id, workspace_id, admission_key, kind, started_at, activity_at,
                completed_at, status, phase, lease_until, retry_at, retries, revision,
                (SELECT json_object_agg(key, CASE WHEN key = 'execution' THEN
                    (SELECT json_object_agg(e.key, e.value) FROM json_each(value) e
                        WHERE e.key <> 'apiKeyCiphertext')
                    ELSE value END) FROM json_each(job))
            FROM or3.jobs
        ) TO STDOUT`.readable()
        : await tx`COPY ${name} TO STDOUT`.readable();
    const output = createWriteStream(join(directory, table + '.copy'), { flags: 'wx', mode: 0o600, flush: true });
    return { count: row.count, sha256: await copy(stream, output) };
}

async function load(tx, directory, table, expected, previous) {
    // users.active_workspace_id and workspaces.owner_user_id form a cycle.
    const target = tx(table === 'users' ? 'pg_temp.saved_users' : 'or3.' + table);
    const file = await open(join(directory, table + '.copy'),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (!(await file.stat()).isFile()) throw new RecoveryError('Invalid table file');
        // Never feed damaged input to COPY. Hash the same open file again
        // during import so a change between passes aborts the transaction.
        const check = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) check.update(chunk);
        if (check.digest('hex') !== expected.sha256) throw new RecoveryError('Damaged table');
        const stream = previous && table === 'changes'
            ? await tx`COPY or3.changes (workspace_id, version, op_id, fingerprint, body, owner_id, created_at)
                FROM STDIN`.writable()
            : await tx`COPY ${target} FROM STDIN`.writable();
        const sha256 = await copy(file.createReadStream({ start: 0 }), stream);
        const [row] = await tx`SELECT count(*) AS count FROM ${target}`;
        if (expected.count !== row.count || expected.sha256 !== sha256) throw new RecoveryError('Damaged table');
    } finally { await file.close(); }
    if (table === 'users') await tx`INSERT INTO or3.users
        SELECT id, provider, provider_user_id, email, display_name, NULL, created_at FROM pg_temp.saved_users`;
    if (table === 'workspaces') {
        await tx`UPDATE or3.users u SET active_workspace_id = s.active_workspace_id
            FROM pg_temp.saved_users s WHERE u.id = s.id`;
        await tx`UPDATE or3.workspaces SET history = gen_random_uuid()::text`;
    }
}

async function backup(sql, directory, storage) {
    await mkdir(directory, { mode: 0o700 });
    const manifest = await sql.begin('isolation level repeatable read read only', async tx => {
        await guard(tx, false);
        await validate(tx);
        await storage?.verify();
        const data = {};
        for (const table of tables) data[table] = await dump(tx, directory, table);
        const files = await originals(tx, directory, storage, 'backup');
        const media = storage ? await templates(directory, storage, 'backup') : null;
        await storage?.verify();
        return JSON.stringify({ format, migration, storage: Boolean(storage), data, files, media });
    });
    await writeFile(join(directory, 'manifest.json'), manifest, { ...exclusive, flush: true });
    return digest(manifest);
}

async function restore(sql, directory, storage, checksum, env, basicPreserved) {
    const bytes = await readFileBounded(join(directory, 'manifest.json'), 16_384);
    if (digest(bytes) !== checksum) throw new RecoveryError('Manifest mismatch');
    const manifest = JSON.parse(bytes.toString());
    const previous = manifest.migration === previousMigration;
    const third = manifest.migration === thirdMigration;
    if (manifest.format !== format || (!previous && !third && manifest.migration !== migration) || manifest.storage !== Boolean(storage)) {
        throw new RecoveryError('Incompatible backup');
    }
    await sql.begin(async tx => {
        await guard(tx, true);
        await tx`CREATE TEMP TABLE saved_users ON COMMIT DROP AS SELECT * FROM or3.users WITH NO DATA`;
        for (const table of previous ? previousTables : third ? thirdTables : tables) {
            await load(tx, directory, table, manifest.data[table], previous);
        }
        // A previous registration may have been disabled after the backup.
        await tx`UPDATE or3.webhooks SET enabled = false, health = 'unknown'`;
        await validate(tx);
        await verifyIdentities(tx, env, basicPreserved);
        async function checkFiles(operation) {
            if (storage && (!previous && !third || manifest.media)) await templates(directory, storage, operation, manifest.media);
            const files = await originals(tx, directory, storage, operation);
            if (files.count !== manifest.files.count || files.missing !== manifest.files.missing ||
                files.missingDigest !== manifest.files.missingDigest) throw new RecoveryError('Missing files');
        }
        await checkFiles('verify');
        // A storage failure leaves at most a new, private, unattached bucket.
        // Never compensate by deleting objects or reusing an interrupted target.
        if (storage) {
            await storage.create();
            await checkFiles('restore');
            await storage.verify();
        }
    });
}

export async function runRecovery(args, env) {
    const [action, mode, directory, checksum, auth] = args;
    const basicPreserved = auth === '--basic-auth-preserved';
    const backingUp = action === 'backup' && args.length === 3;
    const restoring = action === 'restore' && args.length === (basicPreserved ? 5 : 4) && /^[a-f0-9]{64}$/.test(checksum);
    const url = localProviderEndpoint(env.OR3_POSTGRES_DATABASE_URL, 'database');
    if (!url || url.hostname !== '127.0.0.1' || !url.port || !url.username || !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname) ||
        !['--supabase', '--database-only'].includes(mode) || !directory ||
        (!backingUp && !restoring)) {
        throw new RecoveryError('Invalid local recovery arguments');
    }
    const storage = mode === '--supabase' ? privateStorage(env) : null;
    const sql = postgres(url.href, { max: 1, connect_timeout: 5, prepare: false, onnotice() {} });
    try {
        if (action === 'backup') return await backup(sql, directory, storage);
        await restore(sql, directory, storage, checksum, env, basicPreserved);
    } finally { await sql.end({ timeout: 5 }); }
}

if (import.meta.main) {
    try {
        const checksum = await runRecovery(process.argv.slice(2), process.env);
        console.log(checksum ?? 'Restored into fresh local target');
    } catch (error) {
        if (process.env.OR3_RECOVERY_FIXTURE) {
            const line = error.stack?.match(/recovery(?:-storage)?.mjs:(\d+)/)?.[1];
            console.error('error at ' + line + (/^[A-Z0-9]{5}$/.test(error.code) ? ' (' + error.code + ')' : ''));
        }
        if (error instanceof RecoveryError) console.error(error.message);
        console.error('Recovery refused or failed. Keep the source and archive. Check RECOVERY.md before retrying.');
        process.exitCode = 1;
    }
}
