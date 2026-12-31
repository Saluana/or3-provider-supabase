import { createError } from 'h3';
import type { ISql, TransactionSql } from 'postgres';
import type { AdminStoreProvider } from '~~/server/admin/stores/registry';
import type {
    AdminUserStore, WorkspaceAccessStore, WorkspaceMemberInfo, WorkspaceSettingsStore, WorkspaceSummary,
} from '~~/server/admin/stores/types';
import { query, transaction, type Database } from './database';
import { createWorkspaceStore, retireWorkspace } from './workspace';

// Settings are host-owned. Synced kv rows never supply permissions or plugin grants.
export const adminSchema = `
CREATE TABLE or3.workspace_settings (
    workspace_id text NOT NULL,
    key text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (workspace_id, key)
);
CREATE TABLE or3.admin_grants (
    user_id text PRIMARY KEY REFERENCES or3.users(id),
    granted_by text,
    created_at bigint NOT NULL
);
`;

function settings(db: Database): WorkspaceSettingsStore {
    return {
        get: (id, key) => query(db, async sql => {
            const [row] = await sql<{ value: string }[]>`SELECT value FROM or3.workspace_settings
                WHERE workspace_id = ${id} AND key = ${key}`;
            return row?.value ?? null;
        }),
        set: (id, key, value) => query(db, async sql => {
            await sql`INSERT INTO or3.workspace_settings (workspace_id, key, value) VALUES (${id}, ${key}, ${value})
                ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`;
        }),
        compareAndSet: (id, key, expected, next) => query(db, async sql => {
            const rows = expected === null
                ? await sql`INSERT INTO or3.workspace_settings (workspace_id, key, value)
                    VALUES (${id}, ${key}, ${next}) ON CONFLICT DO NOTHING RETURNING 1`
                : await sql`UPDATE or3.workspace_settings SET value = ${next}
                    WHERE workspace_id = ${id} AND key = ${key} AND value = ${expected} RETURNING 1`;
            return rows.length === 1;
        }),
    };
}

type UserRow = { id: string; email: string | null; display_name: string | null };
const userInfo = (row: UserRow) => ({
    userId: row.id, email: row.email ?? undefined, displayName: row.display_name ?? undefined,
});

function admins(db: Database): AdminUserStore {
    return {
        searchUsers: input => query(db, async sql => {
            const needle = input.query.trim().toLowerCase();
            if (!needle) return [];
            const users = await sql<UserRow[]>`SELECT id, email, display_name FROM or3.users
                WHERE strpos(email, ${needle}) > 0 OR strpos(lower(display_name), ${needle}) > 0 OR id = ${needle}
                ORDER BY id LIMIT ${Math.max(1, Math.min(input.limit ?? 20, 100))}`;
            return users.map(userInfo);
        }),
        listAdmins: () => query(db, async sql => {
            const rows = await sql<(UserRow & { created_at: string })[]>`
                SELECT u.id, u.email, u.display_name, g.created_at
                FROM or3.admin_grants g JOIN or3.users u ON u.id = g.user_id
                ORDER BY g.created_at DESC, u.id`;
            return rows.map(row => ({ ...userInfo(row), createdAt: Number(row.created_at) }));
        }),
        grantAdmin: input => transaction(db, async tx => {
            const [user] = await tx`SELECT 1 FROM or3.users WHERE id = ${input.userId}`;
            if (!user) throw createError({ statusCode: 404, statusMessage: 'User not found' });
            await tx`INSERT INTO or3.admin_grants (user_id, granted_by, created_at)
                VALUES (${input.userId}, ${input.createdByUserId ?? null}, ${Date.now()})
                ON CONFLICT (user_id) DO NOTHING`;
        }),
        revokeAdmin: ({ userId }) => query(db, async sql => {
            await sql`DELETE FROM or3.admin_grants WHERE user_id = ${userId}`;
        }),
        isAdmin: ({ userId }) => query(db, async sql => {
            const [grant] = await sql`SELECT 1 FROM or3.admin_grants WHERE user_id = ${userId}`;
            return !!grant;
        }),
    };
}

type Role = WorkspaceMemberInfo['role'];
type MemberChange = { workspaceId: string; userId: string; role?: Role };
const missing = () => createError({ statusCode: 404, statusMessage: 'Workspace not found' });

async function changeMember(tx: TransactionSql, { workspaceId, userId, role }: MemberChange, add = false) {
    // Serialize all membership edits with sync writes, invite acceptance and deletion.
    const [workspace] = await tx`SELECT owner_user_id FROM or3.workspaces
        WHERE id = ${workspaceId} AND deleted_at IS NULL FOR UPDATE`;
    if (!workspace) throw missing();
    const [current] = await tx`SELECT role FROM or3.members
        WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR UPDATE`;
    if (!current && !add) throw createError({ statusCode: 404, statusMessage: 'Workspace member not found' });
    if (current?.role === 'owner' && role !== 'owner') {
        const [next] = await tx<{ user_id: string }[]>`SELECT user_id FROM or3.members
            WHERE workspace_id = ${workspaceId} AND role = 'owner' AND user_id <> ${userId}
            ORDER BY created_at, user_id LIMIT 1`;
        if (!next) throw createError({ statusCode: 409, statusMessage: 'Transfer ownership before removing the last workspace owner.' });
        if (workspace.owner_user_id === userId) {
            await tx`UPDATE or3.workspaces SET owner_user_id = ${next.user_id} WHERE id = ${workspaceId}`;
        }
    }
    if (role) {
        await tx`INSERT INTO or3.members (workspace_id, user_id, role) VALUES (${workspaceId}, ${userId}, ${role})
            ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role`;
    } else {
        await tx`DELETE FROM or3.members WHERE workspace_id = ${workspaceId} AND user_id = ${userId}`;
        await tx`UPDATE or3.users SET active_workspace_id = NULL
            WHERE id = ${userId} AND active_workspace_id = ${workspaceId}`;
    }
}

type WorkspaceRow = {
    id: string; name: string; description: string | null; owner_user_id: string;
    owner_email: string | null; member_count: string; created_at: string; deleted_at: string | null;
};

function summaries(tx: ISql) {
    return tx`SELECT w.id, w.name, w.description, w.owner_user_id, w.created_at, w.deleted_at, u.email AS owner_email,
        (SELECT count(*) FROM or3.members m WHERE m.workspace_id = w.id) AS member_count
        FROM or3.workspaces w JOIN or3.users u ON u.id = w.owner_user_id`;
}

function summary(row: WorkspaceRow): WorkspaceSummary {
    return {
        id: row.id, name: row.name, description: row.description ?? undefined,
        ownerUserId: row.owner_user_id, ownerEmail: row.owner_email ?? undefined,
        memberCount: Number(row.member_count), createdAt: Number(row.created_at) * 1000,
        deleted: row.deleted_at !== null, deletedAt: row.deleted_at === null ? undefined : Number(row.deleted_at),
    };
}

function workspaces(db: Database, searchUsers: AdminUserStore['searchUsers']): WorkspaceAccessStore {
    const store = createWorkspaceStore(db);
    const upsert: WorkspaceAccessStore['upsertMember'] = input => transaction(db, async tx => {
        const lookup = input.emailOrProviderId.trim();
        const provider = input.provider?.trim();
        const matches = await tx<{ id: string }[]>`SELECT id FROM or3.users WHERE
            ${lookup.includes('@') ? tx`email = ${lookup.toLowerCase()}` : tx`provider_user_id = ${lookup}`}
            ${provider ? tx`AND provider = ${provider}` : tx``} LIMIT 2`;
        // Never manufacture an account or choose between ambiguous external identities.
        if (matches.length !== 1 || !matches[0]) {
            throw createError({ statusCode: 404, statusMessage: 'Send a team invite or specify a unique enrolled identity.' });
        }
        await changeMember(tx, { workspaceId: input.workspaceId, userId: matches[0].id, role: input.role }, true);
    });

    return {
        searchUsers,
        upsertMember: upsert,
        upsertExistingMember: upsert,
        setMemberRole: input => transaction(db, tx => changeMember(tx, input)),
        removeMember: input => transaction(db, tx => changeMember(tx, input)),
        listMembers: ({ workspaceId }) => query(db, async sql => {
            const rows = await sql<{ user_id: string; email: string | null; role: Role }[]>`
                SELECT m.user_id, u.email, m.role FROM or3.members m JOIN or3.users u ON u.id = m.user_id
                WHERE m.workspace_id = ${workspaceId} ORDER BY m.created_at, m.user_id`;
            return rows.map(row => ({ userId: row.user_id, email: row.email ?? undefined, role: row.role }));
        }),
        listWorkspaces: input => transaction(db, async tx => {
            await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
            const limit = Math.min(100, Math.max(1, input.perPage));
            const offset = (Math.max(1, input.page) - 1) * limit;
            const needle = input.search?.trim().toLowerCase();
            const filter = tx`WHERE (${input.includeDeleted === true} OR w.deleted_at IS NULL)
                ${needle ? tx`AND (strpos(lower(w.name), ${needle}) > 0 OR strpos(lower(w.description), ${needle}) > 0)` : tx``}`;
            const [count] = await tx`SELECT count(*) AS total FROM or3.workspaces w ${filter}`;
            const rows = await tx<WorkspaceRow[]>`${summaries(tx)} ${filter}
                ORDER BY w.created_at DESC, w.id LIMIT ${limit} OFFSET ${offset}`;
            return { items: rows.map(summary), total: Number(count?.total) };
        }),
        getWorkspace: ({ workspaceId }) => query(db, async sql => {
            const [row] = await sql<WorkspaceRow[]>`${summaries(sql)} WHERE w.id = ${workspaceId}`;
            return row ? summary(row) : null;
        }),
        createWorkspace: input => store.createWorkspace({ ...input, userId: input.ownerUserId }),
        softDeleteWorkspace: ({ workspaceId, deletedAt }) => transaction(db, async tx => {
            await retireWorkspace(tx, workspaceId, deletedAt);
        }),
        restoreWorkspace: ({ workspaceId }) => query(db, async sql => {
            const changed = await sql`UPDATE or3.workspaces SET deleted_at = NULL WHERE id = ${workspaceId} RETURNING id`;
            if (!changed.length) throw missing();
        }),
    };
}

export function createAdminStores(db: Database): AdminStoreProvider {
    const users = admins(db);
    const access = workspaces(db, users.searchUsers);
    const privateSettings = settings(db);
    return {
        id: 'postgresql',
        createWorkspaceAccessStore: () => access,
        createWorkspaceSettingsStore: () => privateSettings,
        createAdminUserStore: () => users,
        getCapabilities: () => ({
            supportsServerSideAdmin: true, supportsUserSearch: true, supportsWorkspaceList: true,
            supportsWorkspaceManagement: true, supportsDeploymentAdminGrants: true,
        }),
    };
}
