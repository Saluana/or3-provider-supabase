import { createError, type H3Event } from 'h3';
import type { TransactionSql } from 'postgres';
import { requireCan } from '~~/server/auth/can';
import { resolveSessionContext } from '~~/server/auth/session';
import { transaction, type Database } from './database';

type Access = 'read' | 'write' | 'backup' | 'cursor' | 'maintenance';
export interface WorkspaceContext {
    userId: string;
    head: number;
    history: string;
}

export function checkedVersion(raw: string | number): number {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
        throw createError({ statusCode: 503, statusMessage: 'Invalid sync version' });
    }
    return value;
}

// Acquire the workspace before the membership, in the same order as the
// workspace store. History, membership and head stay fixed until commit.
export async function withWorkspace<T>(
    db: Database,
    event: H3Event,
    workspaceId: string,
    access: Access,
    run: (tx: TransactionSql, context: WorkspaceContext) => Promise<T>,
): Promise<T> {
    const session = await resolveSessionContext(event);
    const userId = session.user?.id;
    if (!session.authenticated || !userId) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }
    const permission = access === 'write' ? 'workspace.write'
        : access === 'backup' || access === 'maintenance' ? 'workspace.settings.manage' : 'workspace.read';
    const resource = { kind: 'workspace', id: workspaceId };
    requireCan(session, permission, resource);
    return transaction(db, async tx => {
        const [state] = await tx<{ head: string; history: string }[]>`
            SELECT head, history FROM or3.workspaces
            WHERE id = ${workspaceId} AND deleted_at IS NULL
            ${access === 'write' || access === 'maintenance' ? tx`FOR UPDATE` : tx`FOR SHARE`}`;
        const [member] = await tx<{ role: 'owner' | 'editor' | 'viewer' }[]>`
            SELECT role FROM or3.members
            WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR SHARE`;
        if (!member || !state) throw createError({ statusCode: 403, statusMessage: 'Forbidden' });
        requireCan({ ...session, role: member.role }, permission, resource);
        return run(tx, { userId, head: checkedVersion(state.head), history: state.history });
    });
}
