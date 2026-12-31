import { randomUUID } from 'node:crypto';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import { historyChanged } from '~~/server/utils/sync/history-incarnation';
import { isSyncTable } from '~~/shared/sync/incoming-records';
import { TABLE_PAYLOAD_SCHEMAS, SyncChangeSchema } from '~~/shared/sync/schemas';
import type { PullRequest, PullResponse, SnapshotItem, SnapshotRequest, SnapshotResponse, SyncChange } from '~~/shared/sync/types';
import { checkedVersion, type WorkspaceContext } from './sync-workspace';

const PAGE_BYTES = 1024 * 1024;

function inconsistent(): never {
    throw createError({ statusCode: 503, statusMessage: 'Inconsistent sync history' });
}

function readChange(body: string, version: number, userId: string): SyncChange {
    const change = SyncChangeSchema.parse(JSON.parse(body));
    if (change.serverVersion !== version) inconsistent();
    if (change.tableName === 'notifications' &&
        (change.payload as { user_id?: string } | undefined)?.user_id !== userId) inconsistent();
    return change;
}

export async function pull(
    tx: TransactionSql, { history, head, userId }: WorkspaceContext, input: PullRequest,
): Promise<PullResponse> {
    const { scope: { workspaceId }, cursor, limit, tables } = input;
    const restart: PullResponse = {
        historyIncarnation: history, changes: [], nextCursor: cursor,
        hasMore: false, oldestRetainedVersion: 0, requiresSnapshot: true,
    };
    if (input.historyIncarnation !== history || cursor > head) return restart;
    // Check physical versions before applying the reader's filters. Private
    // notifications advance coverage, but their bodies never leave PostgreSQL.
    const rows = await tx<{ version: string; body: string | null; last_version: string; scanned: string }[]>`
        WITH prefix AS MATERIALIZED (
            SELECT version, body_bytes FROM or3.changes
            WHERE workspace_id = ${workspaceId} AND version > ${cursor}
            ORDER BY version LIMIT ${limit + 1}
        ), sizes AS (
            SELECT version, sum(body_bytes) OVER (ORDER BY version) AS bytes,
                max(version) OVER () AS last_version, count(*) OVER () AS scanned
            FROM prefix
        )
        SELECT c.version, s.last_version, s.scanned,
            CASE WHEN c.owner_id IS NULL OR c.owner_id = ${userId} THEN c.body END AS body
        FROM sizes s JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = s.version
        WHERE s.bytes <= ${PAGE_BYTES} ORDER BY c.version LIMIT ${limit}`;
    const first = rows[0];
    if (first && (checkedVersion(first.scanned) !== Math.min(head - cursor, limit + 1) ||
        checkedVersion(first.last_version) !== cursor + checkedVersion(first.scanned))) return restart;
    const changes: SyncChange[] = [];
    let nextCursor = cursor;
    for (const row of rows) {
        if (checkedVersion(row.version) !== nextCursor + 1 || nextCursor >= head) return restart;
        nextCursor++;
        if (row.body === null) continue;
        const change = readChange(row.body, nextCursor, userId);
        if (!tables?.length || tables.includes(change.tableName)) changes.push(change);
    }
    if (nextCursor === cursor && cursor < head) return restart;
    return { historyIncarnation: history, changes, nextCursor, hasMore: nextCursor < head,
        oldestRetainedVersion: 0, requiresSnapshot: false };
}

interface Capture {
    id: string;
    watermark: string;
    item_count: string;
    position: string;
}

async function capture(
    tx: TransactionSql, context: WorkspaceContext, input: SnapshotRequest, backup: boolean,
): Promise<Capture> {
    const { workspaceId } = input.scope;
    const { userId, history, head } = context;
    const tables = (input.tables?.length ? [...new Set(input.tables)] : Object.keys(TABLE_PAYLOAD_SCHEMAS)).sort();
    if (!tables.every(isSyncTable)) throw createError({ statusCode: 400, statusMessage: 'Invalid snapshot table' });
    const selection = JSON.stringify({ backup, tables });
    if (input.pageToken !== undefined) {
        if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.pageToken)) {
            throw createError({ statusCode: 410, statusMessage: 'Snapshot expired or unavailable' });
        }
        const [existing] = await tx<Capture[]>`
            SELECT s.id, s.watermark, s.item_count, i.position
            FROM or3.snapshot_items i JOIN or3.snapshots s ON s.id = i.snapshot_id
            WHERE i.token = ${input.pageToken}
                AND s.workspace_id = ${workspaceId} AND s.user_id = ${userId}
                AND s.history = ${history} AND s.selection = ${selection}
                AND s.expires_at > now() FOR SHARE OF s`;
        if (!existing) throw createError({ statusCode: 410, statusMessage: 'Snapshot expired or unavailable' });
        return existing;
    }
    // Bound abandoned chains per principal, including overlapping tabs and
    // archive exports. A superseded continuation fails explicitly with 410.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${workspaceId}), hashtext(${userId}))`;
    await tx`DELETE FROM or3.snapshots WHERE expires_at <= now()`;
    await tx`DELETE FROM or3.snapshots WHERE id IN (
        SELECT id FROM or3.snapshots WHERE workspace_id = ${workspaceId} AND user_id = ${userId}
        ORDER BY expires_at DESC, id DESC OFFSET 3)`;
    const id = randomUUID();
    await tx`INSERT INTO or3.snapshots (id, workspace_id, user_id, history, watermark, selection)
        VALUES (${id}, ${workspaceId}, ${userId}, ${history}, ${head}, ${selection})`;
    // A workspace lock fences writes while capturing pointers. The log keeps
    // those bodies immutable even across later edits and deletion/restoration.
    const inserted = await tx`INSERT INTO or3.snapshot_items (snapshot_id, position, version, retained_version)
        SELECT ${id}, row_number() OVER (ORDER BY table_name COLLATE "C", pk COLLATE "C"),
            version, CASE WHEN ${backup} AND deleted AND table_name = 'file_meta' THEN payload_version END
        FROM or3.records WHERE workspace_id = ${workspaceId}
            AND (owner_id IS NULL OR owner_id = ${userId}) AND table_name IN ${tx(tables)}`;
    await tx`UPDATE or3.snapshots SET item_count = ${inserted.count} WHERE id = ${id}`;
    return { id, position: '1', watermark: String(head), item_count: String(inserted.count) };
}

interface SnapshotRow {
    token: string;
    position: string;
    version: string;
    body: string | null;
    created_at: string;
    retained_version: string | null;
    retained: string | null;
}

function snapshotItem(row: SnapshotRow, userId: string, backup: boolean): SnapshotItem {
    if (!row.body) inconsistent();
    const { tableName, pk, stamp, op, payload } = readChange(row.body, checkedVersion(row.version), userId);
    const revision = { clock: stamp.clock, hlc: stamp.hlc, opId: stamp.opId };
    if (op === 'put') return { kind: 'row', tableName, pk, revision, payload };
    const serverDeletedAt = checkedVersion(row.created_at);
    if (row.retained_version !== null) {
        if (!row.retained || !backup || tableName !== 'file_meta') inconsistent();
        const original = readChange(row.retained, checkedVersion(row.retained_version), userId);
        if (original.op !== 'put' || original.tableName !== tableName || original.pk !== pk) inconsistent();
        return { kind: 'row', tableName, pk, revision, payload: {
            ...original.payload as Record<string, unknown>, deleted: true, updated_at: serverDeletedAt,
            clock: stamp.clock, hlc: stamp.hlc, op_id: stamp.opId,
        } };
    }
    return { kind: 'tombstone', tableName, pk, revision, serverDeletedAt };
}

export async function snapshot(
    tx: TransactionSql, context: WorkspaceContext, input: SnapshotRequest, backup: boolean,
): Promise<SnapshotResponse> {
    const { workspaceId } = input.scope;
    const { history, userId } = context;
    // The host archive reader has no browser cursor. Its first request binds
    // the current history, and continuation tokens may never change it.
    if (!backup && input.historyIncarnation !== history &&
        !(input.historyIncarnation === null && !input.pageToken)) historyChanged(history);
    const header = await capture(tx, context, input, backup);
    const start = checkedVersion(header.position);
    const count = checkedVersion(header.item_count);
    const rows = await tx<SnapshotRow[]>`
        WITH page AS MATERIALIZED (
            SELECT position, token, version, retained_version FROM or3.snapshot_items
            WHERE snapshot_id = ${header.id} AND position >= ${start}
            ORDER BY position LIMIT ${input.pageSize + 1}
        ), sizes AS (
            SELECT p.*, sum(c.body_bytes + coalesce(r.body_bytes, 0)) OVER (ORDER BY position) AS bytes
            FROM page p JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = p.version
            LEFT JOIN or3.changes r ON r.workspace_id = ${workspaceId} AND r.version = p.retained_version
        )
        SELECT s.position, s.token, s.version, s.retained_version, c.created_at,
            CASE WHEN s.bytes <= ${PAGE_BYTES} THEN c.body END AS body,
            CASE WHEN s.bytes <= ${PAGE_BYTES} THEN r.body END AS retained
        FROM sizes s JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = s.version
        LEFT JOIN or3.changes r ON r.workspace_id = ${workspaceId} AND r.version = s.retained_version
        ORDER BY s.position`;
    if (rows.length !== Math.min(count - start + 1, input.pageSize + 1)) inconsistent();
    const items: SnapshotItem[] = [];
    let nextPageToken: string | null = null;
    for (const row of rows) {
        if (checkedVersion(row.position) !== start + items.length) inconsistent();
        if (!row.body || items.length === input.pageSize) {
            if (!items.length) inconsistent();
            nextPageToken = row.token;
            break;
        }
        items.push(snapshotItem(row, userId, backup));
    }
    return { historyIncarnation: history, workspaceId, snapshotId: header.id,
        highWatermark: checkedVersion(header.watermark), items, nextPageToken,
        ...(!input.pageToken && { totalRecords: count }) };
}
