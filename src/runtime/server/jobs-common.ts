import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import { requireCan } from '~~/server/auth/can';
import type { CanonicalHistoryActor } from '~~/shared/chat/background-history';
import { checkedVersion, type WorkspaceContext } from './sync-workspace';

export function jobsError(statusCode: number, message: string, name = 'BackgroundHistoryAdmissionError') {
    return Object.assign(createError({ statusCode, message }), { name });
}

// A worker has no HTTP event. Use the admitted internal subject and recheck
// live membership under the same lock order as the sync gateway.
export async function authorize(
    tx: TransactionSql, { workspaceId, userId }: CanonicalHistoryActor, write: boolean,
): Promise<WorkspaceContext> {
    const [workspace] = await tx<{ name: string; head: string; history: string }[]>`
        SELECT name, head, history FROM or3.workspaces
        WHERE id = ${workspaceId} AND deleted_at IS NULL ${write ? tx`FOR UPDATE` : tx`FOR SHARE`}`;
    const [member] = await tx<{ role: 'owner' | 'editor' | 'viewer' }[]>`
        SELECT role FROM or3.members WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR SHARE`;
    if (!workspace || !member) throw createError({ statusCode: 403, statusMessage: 'Forbidden' });
    requireCan({ authenticated: true, user: { id: userId }, workspace: { id: workspaceId, name: workspace.name },
        role: member.role }, write ? 'workspace.write' : 'workspace.read', { kind: 'workspace', id: workspaceId });
    return { userId, history: workspace.history, head: checkedVersion(workspace.head) };
}
