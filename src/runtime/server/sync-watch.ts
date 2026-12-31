import { createHash } from 'node:crypto';
import postgres from 'postgres';
import { localProviderEndpoint } from '~~/shared/cloud/local-provider-config';
import { createError } from 'h3';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { query, type Database } from './database';
import { checkedVersion } from './sync-workspace';

type Watch = NonNullable<SyncGatewayAdapter['watchVersion']>;
type Row = { user_id: string; role: 'owner' | 'editor' | 'viewer'; history: string; head: string };
type Listener = { userId: string; deliver(row?: Row): void; fail(error: unknown): void };
type Group = { listeners: Set<Listener>; timer?: ReturnType<typeof setTimeout>; polling?: boolean; dirty?: boolean };
const channel = 'or3_sync_v1';
const hint = (workspace: string) => createHash('sha256').update(workspace).digest('hex');

// The transaction has already committed. An unavailable notification service
// must never turn it into an apparent write failure. Payloads contain no data.
export async function notifyWorkspace(db: Database, id: string) {
    if (process.env.OR3_POSTGRESQL_LISTEN === 'false') return;
    try {
        const sql = await db.ready();
        if (Number(sql.options.port[0]) !== 6543) await sql`SELECT pg_notify(${channel}, ${hint(id)})`;
    } catch { /* Every subscriber also polls. */ }
}

const shutdown = new WeakMap<Database, () => Promise<void>>();
export async function closeWatcher(db: Database) {
    await shutdown.get(db)?.();
    shutdown.delete(db);
}

// A single statement sees the head and live membership in the same snapshot.
// Never share an authorization decision, callback, or previous head across tabs.
export function workspaceWatcher(db: Database, url?: string): Watch {
    const groups = new Map<string, Group>();
    const byHint = new Map<string, string>();
    let listenerPool: postgres.Sql | undefined;
    let closing = Promise.resolve();
    function release() {
        const old = listenerPool;
        listenerPool = undefined;
        if (old) closing = closing.then(() => old.end({ timeout: 1 })).catch(() => {});
        return closing;
    }
    if (url) shutdown.set(db, async () => {
        for (const group of groups.values()) {
            clearTimeout(group.timer);
            group.listeners.clear();
        }
        groups.clear();
        byHint.clear();
        await release();
    });
    function wake(id: string, group: Group) {
        if (group.dirty) return;
        group.dirty = true;
        if (group.polling) return;
        clearTimeout(group.timer);
        group.timer = setTimeout(poll, 0, id, group);
    }
    function listen() {
        if (listenerPool || !url || process.env.OR3_POSTGRESQL_LISTEN === 'false') return;
        // The URL is the same validated server-only value as the main pool.
        // Close the entire LISTEN session on final unsubscribe, including any
        // driver-managed reconnect. Transaction poolers cannot pin a session.
        const target = new URL(url);
        if (target.port === '6543') return;
        const pool = listenerPool = postgres(url, { max: 1, prepare: false, connect_timeout: 5, onnotice: () => {},
            ssl: localProviderEndpoint(url, 'database') ? false : { rejectUnauthorized: true, servername: target.hostname } });
        void pool.listen(channel, value => {
            if (pool !== listenerPool) return;
            const id = byHint.get(value);
            const group = id && groups.get(id);
            if (id && group) wake(id, group);
        }, () => {
            if (pool === listenerPool) for (const [id, group] of groups) wake(id, group);
        }).catch(() => { if (pool === listenerPool) void release(); });
    }
    async function poll(id: string, group: Group) {
        group.polling = true;
        group.dirty = false;
        const listeners = [...group.listeners];
        const ids = [...new Set(listeners.map(listener => listener.userId))];
        try {
            const rows = await query(db, async sql => sql<Row[]>`
                SELECT m.user_id, m.role, w.history, w.head FROM or3.workspaces w
                JOIN or3.members m ON m.workspace_id = w.id
                WHERE w.id = ${id} AND w.deleted_at IS NULL AND m.user_id = ANY(${sql.array(ids)}::text[])`);
            const members = new Map(rows.map(row => [row.user_id, row]));
            for (const listener of listeners) {
                if (!group.listeners.has(listener)) continue;
                try { listener.deliver(members.get(listener.userId)); }
                catch (error) { listener.fail(error); }
            }
        } catch (error) {
            for (const listener of listeners) if (group.listeners.has(listener)) listener.fail(error);
        }
        group.polling = false;
        if (group.listeners.size) group.timer = setTimeout(poll, group.dirty ? 0 : 3000, id, group);
    }

    return async (event, { workspaceId }, onVersion, onError) => {
        const session = await resolveSessionContext(event);
        const userId = session.user?.id;
        if (!session.authenticated || !userId) throw createError({ statusCode: 401 });
        const resource = { kind: 'workspace', id: workspaceId };
        requireCan(session, 'workspace.read', resource);
        let group = groups.get(workspaceId);
        if (!group) {
            group = { listeners: new Set() };
            groups.set(workspaceId, group);
            byHint.set(hint(workspaceId), workspaceId);
        }
        let last: string | undefined;
        const listener: Listener = {
            userId,
            deliver(row) {
                if (!row) throw createError({ statusCode: 403 });
                requireCan({ ...session, role: row.role }, 'workspace.read', resource);
                const key = row.history + ':' + row.head;
                if (last === key) return;
                last = key;
                onVersion({ historyIncarnation: row.history, version: checkedVersion(row.head) });
            },
            fail(error) {
                stop();
                try { onError(error); } catch { /* Isolate failed stream teardown. */ }
            },
        };
        group.listeners.add(listener);
        wake(workspaceId, group);
        listen();
        function stop() {
            if (!group?.listeners.delete(listener) || group.listeners.size) return;
            clearTimeout(group.timer);
            groups.delete(workspaceId);
            byHint.delete(hint(workspaceId));
            if (!groups.size) void release();
        }
        return stop;
    };
}
