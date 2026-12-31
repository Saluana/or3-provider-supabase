import { createHash } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import { preservedProjectEntries, projectEntryIdentity } from '~/utils/projects/normalizeProjectData';
import type { CanonicalHistoryRecord } from '~~/shared/chat/background-history';
import {
    encodeCanonicalChatSeek, parseCanonicalChatSeek, validateCanonicalChatQuery,
    type CanonicalChatQuery, type CanonicalChatReadResult,
} from '~~/shared/chat/history-reader';
import { jobsError } from './jobs-common';

type Stored = { payload: CanonicalHistoryRecord | null; deleted: boolean; version: string };

export async function record(tx: TransactionSql, workspace: string, table: string, id: string) {
    const digest = createHash('sha256').update(id).digest();
    const [row] = await tx<Stored[]>`SELECT payload, deleted, version FROM or3.records
        WHERE workspace_id = ${workspace} AND table_name = ${table} AND key_digest = ${digest} AND pk = ${id}`;
    return row;
}

export function live(row?: Stored) {
    return row && !row.deleted && row.payload && !row.payload.deleted ? row.payload : undefined;
}

// Use the browser's legacy membership parser, including string-encoded arrays
// and missing kinds. Unknown or ambiguous ownership must never permit dispatch.
async function threadScope(
    tx: TransactionSql, workspace: string, thread: CanonicalHistoryRecord, signal?: AbortSignal,
): Promise<CanonicalChatReadResult> {
    const [state] = await tx<{ revision: string }[]>`SELECT max(version) AS revision FROM or3.records
        WHERE workspace_id = ${workspace} AND (table_name = 'projects'
            OR (table_name = 'threads' AND pk = ${thread.id})
            OR (table_name = 'messages' AND payload->>'thread_id' = ${thread.id}))`;
    const result = { status: 'ok', thread, revision: state!.revision } as const;
    if (thread.project_id != null) {
        return { ...result, project_ownership: typeof thread.project_id === 'string' && thread.project_id
            ? 'resolved' : 'conflict' };
    }
    let owner: string | undefined;
    let after = Buffer.alloc(0);
    for (;;) {
        signal?.throwIfAborted();
        const rows = await tx<{ key_digest: Buffer; pk: string; data: unknown }[]>`
            SELECT key_digest, pk, payload->'data' AS data FROM or3.records
            WHERE workspace_id = ${workspace} AND table_name = 'projects' AND NOT deleted
                AND payload->>'deleted' = 'false' AND key_digest > ${after}
            ORDER BY key_digest LIMIT 16`;
        for (const row of rows) {
            try {
                if (!preservedProjectEntries(row.data).some(entry => projectEntryIdentity(entry) === 'chat:' + thread.id)) continue;
            } catch {
                return { ...result, project_ownership: 'conflict' };
            }
            if (owner) return { ...result, project_ownership: 'conflict' };
            owner = row.pk;
        }
        if (rows.length < 16) break;
        after = Buffer.from(rows[rows.length - 1]!.key_digest);
    }
    return { ...result, project_ownership: 'resolved', thread: owner ? { ...thread, project_id: owner } : thread };
}

export async function readHistory(
    tx: TransactionSql, workspace: string, head: number, query: CanonicalChatQuery, signal?: AbortSignal,
): Promise<CanonicalChatReadResult> {
    try { validateCanonicalChatQuery(query); }
    catch { throw jobsError(400, 'Invalid canonical history query'); }
    const revision = String(head);
    if (query.kind === 'messages') {
        if (!query.message_ids.length) return { status: 'ok', messages: [], revision };
        const rows = await tx<{ payload: CanonicalHistoryRecord }[]>`SELECT payload FROM or3.records
            WHERE workspace_id = ${workspace} AND table_name = 'messages' AND NOT deleted
            AND payload->>'deleted' = 'false' AND pk IN ${tx(query.message_ids)}`;
        const byId = new Map(rows.map(row => [row.payload.id, row.payload]));
        return { status: 'ok', messages: query.message_ids.flatMap(id => byId.get(id) ?? []), revision };
    }
    const thread = live(await record(tx, workspace, 'threads', query.thread_id));
    if (!thread) return { status: 'scope_incomplete' };
    if (query.kind === 'thread') return threadScope(tx, workspace, thread, signal);

    let seek;
    try { seek = parseCanonicalChatSeek(query.cursor, query.thread_id); }
    catch { throw jobsError(400, 'Invalid canonical history cursor'); }
    if (query.cursor !== undefined && !seek) throw jobsError(400, 'Unknown canonical history cursor');
    const key = seek?.key;
    const backward = seek?.backward ?? false;
    const direction = backward ? tx`DESC` : tx`ASC`;
    const page = await tx<{ payload: CanonicalHistoryRecord }[]>`SELECT payload FROM or3.records
        WHERE workspace_id = ${workspace} AND table_name = 'messages' AND NOT deleted
            AND payload->>'deleted' = 'false' AND payload->>'thread_id' = ${query.thread_id}
            ${key ? tx`AND ((payload->>'index')::numeric, (payload->>'order_key') COLLATE "C", pk COLLATE "C")
                ${backward ? tx`<` : tx`>`} (${key[0]}::numeric, ${key[1]}, ${key[2]})` : tx``}
        ORDER BY (payload->>'index')::numeric ${direction}, (payload->>'order_key') COLLATE "C" ${direction},
            pk COLLATE "C" ${direction} LIMIT ${query.limit + 1}`;
    const messages = page.slice(0, query.limit).map(row => row.payload);
    const last = messages.at(-1);
    const next_cursor = last && page.length > query.limit ? encodeCanonicalChatSeek({
        thread_id: query.thread_id, backward, key: [Number(last.index), String(last.order_key), last.id],
    }) : undefined;
    return { status: 'ok', messages, revision, next_cursor, examined_rows: messages.length };
}
