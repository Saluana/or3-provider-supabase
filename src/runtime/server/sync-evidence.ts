import { createHash } from 'node:crypto';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import { incomingRecordDefect, isSyncTable } from '~~/shared/sync/incoming-records';
import { SyncChangeSchema } from '~~/shared/sync/schemas';
import type { SyncChange } from '~~/shared/sync/types';

// Leave room for the stamp, key and envelope around a 256 KiB payload.
export const MAX_CHANGE_BYTES = 384 * 1024;
export interface Source {
    version: string;
    body: string | null;
    body_bytes: number | null;
    body_digest: Buffer | null;
    owner_id: string | null;
    op_id: string;
    table_name: string | null;
    pk: string | null;
    operation: string | null;
}
export function inconsistent(): never {
    throw createError({ statusCode: 503, statusMessage: 'Inconsistent sync history' });
}

type Identity = { tableName: string; pk: string; operation: 'put' | 'delete' };
type Result = Identity & ({ change: SyncChange; reason?: never } | { reason: string; change?: never });

export function inspect(row: Source, userId: string): Result {
    const { table_name: tableName, pk, operation, body } = row;
    if (row.body_bytes === null || (row.owner_id !== null && row.owner_id !== userId)) inconsistent();
    let change: SyncChange | undefined;
    if (body !== null) {
        try { change = SyncChangeSchema.parse(JSON.parse(body)); }
        catch { /* Only independently recorded identities may become markers. */ }
    }
    if (change && (change.serverVersion !== Number(row.version) || change.stamp.opId !== row.op_id)) inconsistent();
    if (change?.tableName === 'notifications' || tableName === 'notifications' || row.owner_id !== null) {
        if (row.owner_id !== userId || change?.tableName !== 'notifications' ||
            (change.payload as { user_id?: string } | undefined)?.user_id !== userId) inconsistent();
    }
    // Legacy bodies have no independent identity. Admit only a healthy read.
    if (tableName === null && pk === null && operation === null && row.body_digest === null) {
        if (!change || incomingRecordDefect('pull', change)) inconsistent();
        return { tableName: change.tableName, pk: change.pk, operation: change.op, change };
    }
    if (!tableName || !isSyncTable(tableName) || !pk || pk.length > 1024 ||
        (operation !== 'put' && operation !== 'delete') || row.body_digest?.length !== 32) inconsistent();
    if (change && (change.tableName !== tableName || change.pk !== pk || change.op !== operation)) inconsistent();
    if (body === null && row.body_bytes <= MAX_CHANGE_BYTES) inconsistent();
    const reason = body === null ? 'oversized_record' : !change ? 'invalid_record_envelope'
        : incomingRecordDefect('pull', change) ??
            (!createHash('sha256').update(body).digest().equals(row.body_digest) ? 'body_digest_mismatch' : null);
    return reason ? { tableName, pk, operation, reason } : { tableName, pk, operation, change: change! };
}

// The same immutable revision can surface in both a pull and many independent
// snapshots. Copy the exact source once, inside PostgreSQL, before advancing.
export async function retain(tx: TransactionSql, workspaceId: string, history: string, row: Omit<Source, 'body'>, reason: string) {
    const [saved] = await tx<{ id: string }[]>`INSERT INTO or3.sync_evidence AS e
        (workspace_id,history,version,owner_id,table_name,pk,operation,op_id,fingerprint,body,digest,reason)
        SELECT workspace_id,${history},version,owner_id,table_name,pk,operation,op_id,fingerprint,body,
            sha256(convert_to(body,'UTF8')),${reason} FROM or3.changes
        WHERE workspace_id=${workspaceId} AND version=${row.version} AND body IS NOT NULL
            AND owner_id IS NOT DISTINCT FROM ${row.owner_id} AND op_id=${row.op_id}
            AND table_name=${row.table_name} AND pk=${row.pk} AND operation=${row.operation}
        ON CONFLICT (workspace_id,history,version,digest,reason) DO UPDATE SET id=e.id RETURNING id`;
    return saved?.id ?? inconsistent();
}
