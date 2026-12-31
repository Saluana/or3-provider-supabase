import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import type { H3Event } from 'h3';
import { it, vi, expect } from 'vitest';
import { databaseUrl } from '../src/runtime/server/config';
import { createDatabase } from '../src/runtime/server/database';
import { createWorkspaceStore } from '../src/runtime/server/workspace';
import { createSync } from '../src/runtime/server/sync';
import { verifyJobs } from './jobs-checks';
import { workspaceSchema } from '../src/runtime/server/workspace';
import { adminSchema } from '../src/runtime/server/admin';
import { syncSchema } from '../src/runtime/server/sync-schema';
import { fileSchema } from '../src/runtime/server/file-sync';
import { migrationDigests } from '../src/runtime/server/migration-digests';
import { verifyConnect } from './connect-checks';
import { verifyWebhooks } from './webhook-checks';
import { verifyWorkspace } from './workspace-checks';
import { verifySync } from './sync-contract';
import { verifyFileSync } from './file-sync';

// Supply an authenticated principal at the HTTP boundary. All authorization,
// database transactions and sync queries here use the actual implementations.
vi.mock('~~/server/auth/session', () => ({
    resolveSessionContext: (event: H3Event) => event.context.session,
}));
vi.mock('#imports', () => ({ useRuntimeConfig: () => ({ storage: { provider: 'supabase' } }) }));

it.runIf(process.env.OR3_DISPOSABLE_POSTGRES === 'true')('migrates concurrently and preserves workspace, sync and file invariants across pools', async () => {
    const url = databaseUrl();
    // Never exercise failure recovery on a pre-existing OR3 schema.
    const legacyId = randomUUID();
    const probe = postgres(url, { max: 1 });
    try {
        const [row] = await probe`SELECT to_regnamespace('or3') IS NULL AS fresh`;
        expect(row?.fresh).toBe(true);
        // Start from the exact first migration and a persisted identity. Fresh
        // installation is also exercised by the independent recovery fixture.
        await probe.begin(async tx => {
            await tx`CREATE SCHEMA or3`;
            await tx`CREATE TABLE or3.migrations (version integer PRIMARY KEY, digest text NOT NULL,
                applied_at timestamptz NOT NULL DEFAULT now())`;
            await tx.unsafe([workspaceSchema, adminSchema, syncSchema, fileSchema].join('\n')).simple();
            await tx`INSERT INTO or3.migrations(version, digest) VALUES (1, ${migrationDigests[0]})`;
            await tx`INSERT INTO or3.users(id, provider, provider_user_id)
                VALUES (${legacyId}, 'basic-auth', ${legacyId})`;
        });
    } finally { await probe.end(); }
    const first = createDatabase(url);
    const second = createDatabase(url);
    try {
        await Promise.all([first.ready(), second.ready()]);
        const sql = await first.ready();
        const [retained] = await sql`SELECT id FROM or3.users WHERE id = ${legacyId}`;
        expect(retained?.id).toBe(legacyId);
        const applied = await sql`SELECT digest FROM or3.migrations ORDER BY version`;
        expect(applied.map(row => row.digest)).toEqual(migrationDigests);
        const [initial] = await sql`SELECT digest FROM or3.migrations WHERE version = 1`;
        expect(initial?.digest).toMatch(/^[a-f0-9]{64}$/);
        const retry = createDatabase(url);
        try {
            await sql`UPDATE or3.migrations SET digest = 'fixture-drift' WHERE version = 1`;
            await expect(retry.ready()).rejects.toMatchObject({ statusCode: 503 });
        } finally {
            await sql`UPDATE or3.migrations SET digest = ${initial!.digest} WHERE version = 1`;
            await retry.close();
        }
        await verifyWorkspace(first);
        await verifyJobs(first);
        await verifyConnect(first);
        await verifyWebhooks(first);
        const store = createWorkspaceStore(first);
        for (const check of [verifySync, verifyFileSync]) {
            const identity = { provider: 'basic-auth', providerUserId: randomUUID() };
            const { userId, firstWorkspace } = await store.getOrCreateUser(identity);
            const workspaceId = firstWorkspace!.workspaceId;
            const session = { ...identity, authenticated: true, user: { id: userId },
                workspace: { id: workspaceId }, role: 'owner' };
            const event = { context: { session } } as unknown as H3Event;
            await check(createSync(second), event, workspaceId);
            const outsider = await store.getOrCreateUser({ ...identity, providerUserId: randomUUID() });
            // Coalesced workspace polls must authorize each subscriber independently.
            const adapter = createSync(second);
            const allowed = Promise.withResolvers<number>();
            const denied = Promise.withResolvers<number>();
            const foreign = { context: { session: { ...session, user: { id: outsider.userId } } } } as unknown as H3Event;
            const close = await adapter.watchVersion!(event, { workspaceId },
                ({ version }) => allowed.resolve(version), allowed.reject);
            const cancel = await adapter.watchVersion!(foreign, { workspaceId },
                () => denied.reject(Error('Foreign notification')), error => denied.resolve((error as { statusCode: number }).statusCode));
            try {
                expect(await allowed.promise).toBeGreaterThanOrEqual(0);
                expect(await denied.promise).toBe(403);
            } finally { close(); cancel(); }
            session.user.id = outsider.userId;
            await expect(createSync(first).getHistoryIncarnation!(event, { workspaceId }))
                .rejects.toMatchObject({ statusCode: 403 });
        }
        await first.close();
        const reopened = createDatabase(url);
        try {
            const sql = await reopened.ready();
            const [row] = await sql`SELECT count(*)::integer AS count FROM or3.records`;
            expect(row!.count).toBeGreaterThan(1);
        } finally { await reopened.close(); }
    } finally {
        await Promise.all([first.close(), second.close()]);
    }
}, 30000);
