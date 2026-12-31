import { createError } from 'h3';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { query, type Database } from './database';
import { checkedVersion } from './sync-workspace';

type Watch = NonNullable<SyncGatewayAdapter['watchVersion']>;
type Row = { user_id: string; role: 'owner' | 'editor' | 'viewer'; history: string; head: string };
type Listener = { userId: string; deliver(row?: Row): void; fail(error: unknown): void };
type Group = { listeners: Set<Listener>; timer?: ReturnType<typeof setTimeout> };

// A single statement sees the head and live membership in the same snapshot.
// Never share an authorization decision, callback, or previous head across tabs.
export function workspaceWatcher(db: Database): Watch {
    const groups = new Map<string, Group>();
    async function poll(id: string, group: Group) {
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
        if (group.listeners.size) group.timer = setTimeout(poll, 3000, id, group);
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
            group.timer = setTimeout(poll, 0, workspaceId, group);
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
        function stop() {
            if (!group?.listeners.delete(listener) || group.listeners.size) return;
            clearTimeout(group.timer);
            groups.delete(workspaceId);
        }
        return stop;
    };
}
