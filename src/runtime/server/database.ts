import { createHash } from 'node:crypto';
import { createError, isError } from 'h3';
import postgres from 'postgres';
import { localProviderEndpoint, providerEndpoint } from '~~/shared/cloud/local-provider-config';
import { adminSchema } from './admin';
import { workspaceSchema } from './workspace';
import { syncSchema } from './sync';
import { fileSchema } from './file-sync';
import { connectSchema } from './connect-schema';
import { jobsSchema } from './jobs-schema';
import { webhookSchema } from './webhooks';
import { upgradeSchema } from './upgrade-schema';
import { pushHoldSchema } from './push-holds';
import { databaseUpgradeSchema } from './database-upgrade';
import { migrationDigests } from './migration-digests';

export interface Database {
    ready(): Promise<postgres.Sql>;
    probe?(): Promise<boolean | undefined>;
    close(): Promise<void>;
}

function unavailable() {
    // Driver errors may contain the connection URL, SQL parameters, or row contents.
    return createError({ statusCode: 503, statusMessage: 'PostgreSQL storage is unavailable' });
}

/** Keep single-statement session revalidation to one round trip. */
export async function query<T>(db: Database, run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
    try {
        return await run(await db.ready());
    } catch (error) {
        if (isError(error)) throw error;
        throw unavailable();
    }
}

export function transaction<T>(
    db: Database,
    run: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
    return query(db, sql => sql.begin(run) as Promise<T>);
}

async function migrate(sql: postgres.Sql) {
    // Append migrations, never rewrite an applied definition or adopt existing tables.
    const migrations = [
        [workspaceSchema, adminSchema, syncSchema, fileSchema].join('\n'),
        [connectSchema, jobsSchema, webhookSchema, upgradeSchema].join('\n'),
        databaseUpgradeSchema,
        pushHoldSchema,
    ];
    await sql.begin(async tx => {
        await tx`SET LOCAL search_path = pg_catalog`;
        await tx`SELECT pg_advisory_xact_lock(hashtext('or3:postgresql:migrations'))`;
        const [schema] = await tx`
            SELECT nspowner = current_user::regrole AS owned
            FROM pg_namespace WHERE nspname = 'or3'`;
        if (!schema) {
            await tx`CREATE SCHEMA or3`;
            await tx`CREATE TABLE or3.migrations (
                version integer PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
            )`;
        } else if (!schema.owned) {
            throw unavailable();
        }
        const applied = await tx`SELECT version, digest FROM or3.migrations ORDER BY version`;
        if (applied.length > migrations.length || (schema && !applied.length)) throw unavailable();
        for (const [index, ddl] of migrations.entries()) {
            const version = index + 1;
            const digest = createHash('sha256').update(ddl).digest('hex');
            if (migrationDigests[index] !== digest) throw unavailable();
            const row = applied[index];
            if (row) {
                if (row.version !== version || row.digest !== digest) throw unavailable();
                continue;
            }
            // Only provider-owned static SQL reaches unsafe. DDL and its receipt commit together.
            await tx.unsafe(ddl).simple();
            await tx`INSERT INTO or3.migrations (version, digest) VALUES (${version}, ${digest})`;
        }
        if (applied.length !== migrations.length) {
            await tx`REVOKE ALL ON SCHEMA or3 FROM PUBLIC`;
            await tx`REVOKE ALL ON ALL TABLES IN SCHEMA or3 FROM PUBLIC`;
            await tx`DO $migration$
                DECLARE target text;
                BEGIN
                    FOR target IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
                        EXECUTE format('REVOKE ALL ON SCHEMA or3 FROM %I', target);
                        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA or3 FROM %I', target);
                    END LOOP;
                    FOR target IN SELECT tablename FROM pg_tables WHERE schemaname = 'or3' LOOP
                        EXECUTE format('ALTER TABLE or3.%I ENABLE ROW LEVEL SECURITY', target);
                    END LOOP;
                END;
            $migration$`;
        }
        // Check the owner's core contract on every pool startup, even after a restore.
        const [exposed] = await tx`SELECT 1 FROM pg_roles
            WHERE rolname IN ('anon', 'authenticated') AND has_schema_privilege(oid, 'or3', 'USAGE')
            UNION ALL SELECT 1 FROM pg_tables WHERE schemaname = 'or3' AND NOT rowsecurity LIMIT 1`;
        if (exposed) throw unavailable();
        await tx`SELECT u.id, m.role, w.history, w.head, w.deleted_at, r.payload
            FROM or3.users u JOIN or3.members m ON m.user_id = u.id
            JOIN or3.workspaces w ON w.id = m.workspace_id
            LEFT JOIN or3.records r ON r.workspace_id = w.id LIMIT 0`;
    });
}

/** One lazy pool per provider registration. Prerender and validation perform no I/O. */
export function createDatabase(url: string): Database {
    let closed = false;
    let attempt: Promise<postgres.Sql> | undefined;

    async function initialize() {
        let pool: postgres.Sql | undefined;
        try {
            const local = localProviderEndpoint(url, 'database');
            const target = local ?? providerEndpoint(url, 'database', process.env.OR3_POSTGRES_CONNECTION);
            if (!target) throw unavailable();
            pool = postgres(target.href, {
                ssl: local ? false : { rejectUnauthorized: true, servername: target.hostname },
                max: 8, connect_timeout: 5, idle_timeout: 20, prepare: false,
                onnotice: () => {},
            });
            await migrate(pool);
            return pool;
        } catch {
            await pool?.end({ timeout: 1 }).catch(() => {});
            throw unavailable();
        }
    }

    return {
        ready() {
            if (closed) return Promise.reject(unavailable());
            return attempt ??= initialize().catch(error => {
                attempt = undefined;
                throw error;
            });
        },
        async probe() {
            if (closed) return false;
            if (!attempt) return undefined;
            const sql = await attempt;
            const rows = await sql`SELECT version, digest FROM or3.migrations ORDER BY version
                LIMIT ${migrationDigests.length + 1}`;
            return rows.length === migrationDigests.length &&
                rows.every((row, i) => row.version === i + 1 && row.digest === migrationDigests[i]);
        },
        async close() {
            if (closed) return;
            closed = true;
            const pool = await attempt?.catch(() => undefined);
            await pool?.end({ timeout: 5 });
        },
    };
}
