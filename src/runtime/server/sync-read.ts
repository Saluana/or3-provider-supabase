import { createHash, randomUUID } from 'node:crypto';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import { historyChanged } from '~~/server/utils/sync/history-incarnation';
import { incomingRecordDefect, isSyncTable } from '~~/shared/sync/incoming-records';
import { TABLE_PAYLOAD_SCHEMAS, SyncChangeSchema } from '~~/shared/sync/schemas';
import type { PullRequest, PullResponse, SnapshotItem, SnapshotRequest, SnapshotResponse, SyncChange } from '~~/shared/sync/types';
import { computePullRetention } from '~~/shared/sync/history-gc-policy';
import { isDeepStrictEqual } from 'node:util';
import type { SyncGatewayAdapter } from '~~/server/sync/gateway/types';
import { inspect, inconsistent, MAX_CHANGE_BYTES, retain, type Source } from './sync-evidence';
import { checkedVersion, type WorkspaceContext } from './sync-workspace';

const PAGE_BYTES = 1024 * 1024;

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
    const [floor] = await tx`SELECT max(version) AS compacted FROM or3.changes
        WHERE workspace_id=${workspaceId} AND body IS NULL`;
    const oldestRetainedVersion = floor?.compacted == null ? 0 : checkedVersion(floor.compacted) + 1;
    const retention = computePullRetention({ cursor, oldestLogVersion: oldestRetainedVersion, highWatermark: head });
    const restart: PullResponse = {
        historyIncarnation: history, changes: [], nextCursor: cursor,
        hasMore: false, oldestRetainedVersion, requiresSnapshot: true,
    };
    if (input.historyIncarnation !== history || cursor > head || retention.requiresSnapshot) return restart;
    // Check physical versions before applying the reader's filters. Private
    // notifications advance coverage, but their bodies never leave PostgreSQL.
    const rows = await tx<(Source & { visible: boolean; last_version: string; scanned: string })[]>`
        WITH prefix AS MATERIALIZED (
            SELECT version, body_bytes, octet_length(pk) AS key_bytes FROM or3.changes
            WHERE workspace_id = ${workspaceId} AND version > ${cursor}
            ORDER BY version LIMIT ${limit + 1}
        ), sizes AS (
            SELECT version, sum(CASE WHEN body_bytes > ${MAX_CHANGE_BYTES} THEN 8192
                ELSE greatest(body_bytes, 512 + 6 * least(key_bytes, 1024)) END) OVER (ORDER BY version) AS bytes,
                max(version) OVER () AS last_version, count(*) OVER () AS scanned
            FROM prefix
        )
        SELECT c.version, s.last_version, s.scanned,
            c.body_bytes, c.body_digest, c.owner_id, c.op_id, c.table_name, c.operation,
            (c.owner_id IS NULL OR c.owner_id = ${userId}) AS visible,
            CASE WHEN c.owner_id IS NULL OR c.owner_id = ${userId} THEN c.pk END AS pk,
            CASE WHEN (c.owner_id IS NULL OR c.owner_id = ${userId}) AND c.body_bytes <= ${MAX_CHANGE_BYTES}
                THEN c.body END AS body
        FROM sizes s JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = s.version
        WHERE s.bytes <= ${PAGE_BYTES} ORDER BY c.version LIMIT ${limit}`;
    const first = rows[0];
    if (first && (checkedVersion(first.scanned) !== Math.min(head - cursor, limit + 1) ||
        checkedVersion(first.last_version) !== cursor + checkedVersion(first.scanned))) return restart;
    const changes: SyncChange[] = [];
    const unavailable: NonNullable<PullResponse['unavailable']> = [];
    let nextCursor = cursor;
    for (const row of rows) {
        if (checkedVersion(row.version) !== nextCursor + 1 || nextCursor >= head) return restart;
        nextCursor++;
        if (!row.visible) continue;
        const entry = inspect(row, userId);
        if (tables?.length && !tables.includes(entry.tableName)) continue;
        if (entry.change) changes.push(entry.change);
        else unavailable.push({ tableName: entry.tableName, pk: entry.pk, originalKind: entry.operation,
            serverVersion: nextCursor, reason: entry.reason,
            evidenceRef: await retain(tx, workspaceId, history, row, entry.reason) });
    }
    if (nextCursor === cursor && cursor < head) return restart;
    return { historyIncarnation: history, changes, ...(unavailable.length && { unavailable }), nextCursor, hasMore: nextCursor < head,
        oldestRetainedVersion, requiresSnapshot: false };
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

interface SnapshotRow extends Source {
    token: string;
    position: string;
    covered: boolean;
    created_at: string;
    retained_version: string | null;
    retained: string | null;
    retained_digest: Buffer | null;
}

function snapshotItem(row: SnapshotRow, userId: string, backup: boolean, change: SyncChange): SnapshotItem {
    const { tableName, pk, stamp, op, payload } = change;
    const revision = { clock: stamp.clock, hlc: stamp.hlc, opId: stamp.opId };
    if (op === 'put') return { kind: 'row', tableName, pk, revision, payload };
    const serverDeletedAt = checkedVersion(row.created_at);
    if (row.retained_version !== null) {
        if (!row.retained || !backup || tableName !== 'file_meta') inconsistent();
        if (row.retained_digest && !createHash('sha256').update(row.retained).digest().equals(row.retained_digest)) inconsistent();
        const original = readChange(row.retained, checkedVersion(row.retained_version), userId);
        if (incomingRecordDefect('pull', original)) inconsistent();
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
            SELECT p.*, sum(CASE WHEN c.body_bytes > ${MAX_CHANGE_BYTES} THEN 8192 ELSE greatest(c.body_bytes, 512 + 6 * least(octet_length(c.pk), 1024)) END
                + least(coalesce(r.body_bytes, 0),${MAX_CHANGE_BYTES})) OVER (ORDER BY position) AS bytes
            FROM page p JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = p.version
            LEFT JOIN or3.changes r ON r.workspace_id = ${workspaceId} AND r.version = p.retained_version
        )
        SELECT s.position, s.token, s.version, s.retained_version, c.created_at, r.body_digest AS retained_digest,
            c.body_bytes, c.body_digest, c.owner_id, c.op_id, c.table_name, c.pk, c.operation,
            s.bytes <= ${PAGE_BYTES} AS covered,
            CASE WHEN s.bytes <= ${PAGE_BYTES} AND c.body_bytes <= ${MAX_CHANGE_BYTES}
                AND (c.owner_id IS NULL OR c.owner_id=${userId}) THEN c.body END AS body,
            CASE WHEN s.bytes <= ${PAGE_BYTES} AND r.body_bytes <= ${MAX_CHANGE_BYTES} AND r.owner_id IS NULL
                THEN r.body END AS retained
        FROM sizes s JOIN or3.changes c ON c.workspace_id = ${workspaceId} AND c.version = s.version
        LEFT JOIN or3.changes r ON r.workspace_id = ${workspaceId} AND r.version = s.retained_version
        ORDER BY s.position`;
    if (rows.length !== Math.min(count - start + 1, input.pageSize + 1)) inconsistent();
    const items: SnapshotItem[] = [];
    const unavailable: NonNullable<SnapshotResponse['unavailable']> = [];
    const highWatermark = checkedVersion(header.watermark);
    let nextPageToken: string | null = null;
    for (const row of rows) {
        const scanned = items.length + unavailable.length;
        if (checkedVersion(row.position) !== start + scanned || checkedVersion(row.version) > highWatermark) inconsistent();
        if (!row.covered || scanned === input.pageSize) {
            if (!scanned) inconsistent();
            nextPageToken = row.token;
            break;
        }
        const entry = inspect(row, userId);
        if (!entry.change) {
            if (backup) inconsistent();
            unavailable.push({ tableName: entry.tableName, pk: entry.pk, snapshotId: header.id, highWatermark,
                originalKind: entry.operation === 'put' ? 'row' : 'tombstone', reason: entry.reason,
                evidenceRef: await retain(tx, workspaceId, history, row, entry.reason) });
            continue;
        }
        const item = snapshotItem(row, userId, backup, entry.change);
        if (incomingRecordDefect('snapshot', item)) inconsistent();
        items.push(item);
    }
    return { historyIncarnation: history, workspaceId, snapshotId: header.id,
        highWatermark, items, nextPageToken, ...(unavailable.length && { unavailable }),
        ...(!input.pageToken && { totalRecords: count }) };
}

// Host fallback for defects classified after adapter projection. Never retain
// caller-supplied bytes. Reconstruct the exact authorized entry under its own
// history and (for snapshots) its original, unexpired capture.
export async function retainReaderDefect(
    tx: TransactionSql, ctx: WorkspaceContext,
    input: Parameters<NonNullable<SyncGatewayAdapter['retainUnavailableRecord']>>[1],
) {
    const { historyIncarnation, scope: { workspaceId }, marker, source, record } = input;
    if (historyIncarnation !== ctx.history) historyChanged(ctx.history);
    const fromPull = 'serverVersion' in marker;
    if ((source === 'pull') !== fromPull || !incomingRecordDefect(source, record)) inconsistent();
    const [row] = await tx<SnapshotRow[]>`SELECT c.version,c.body_bytes,c.body_digest,c.owner_id,
        c.op_id,c.table_name,c.pk,c.operation,c.created_at,NULL::bigint AS retained_version,
        CASE WHEN c.body_bytes <= ${MAX_CHANGE_BYTES} THEN c.body END AS body
        FROM or3.changes c WHERE c.workspace_id=${workspaceId} AND c.table_name=${marker.tableName}
        AND c.pk=${marker.pk} AND (c.owner_id IS NULL OR c.owner_id=${ctx.userId})
        AND ${fromPull ? tx`c.version=${marker.serverVersion}` : tx`EXISTS (
            SELECT 1 FROM or3.snapshots s JOIN or3.snapshot_items i ON i.snapshot_id=s.id
            WHERE s.workspace_id=c.workspace_id AND s.user_id=${ctx.userId} AND s.id=${marker.snapshotId}
                AND s.history=${ctx.history} AND s.watermark=${marker.highWatermark} AND s.expires_at>now()
                AND i.version=c.version AND i.retained_version IS NULL
                AND s.selection::json->>'backup'='false')`}`;
    if (!row?.body) inconsistent();
    inspect(row, ctx.userId);
    const change = readChange(row.body, checkedVersion(row.version), ctx.userId);
    const expected = fromPull ? change : snapshotItem(row, ctx.userId, false, change);
    const reason = incomingRecordDefect(source, expected);
    if (!reason || reason !== marker.reason || !isDeepStrictEqual(record, expected) ||
        ('op' in expected ? expected.op : expected.kind) !== marker.originalKind) inconsistent();
    return { evidenceRef: await retain(tx, workspaceId, ctx.history, row, reason) };
}
