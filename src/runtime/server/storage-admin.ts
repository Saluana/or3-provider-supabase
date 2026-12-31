import { createError, type H3Event } from 'h3';
import type { ProviderAdminAdapter } from '~~/server/admin/providers/types';
import { getActiveSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { storageConfig } from './config';
import { bucketPath, post, removePrivate, unavailable, verifyPrivateBucket } from './storage-api';
import { stagePattern } from './storage-direct';
import { objectIdentity, workspacePrefix } from './storage-objects';

async function list(prefix: string, limit: number, offset: number, signal: AbortSignal) {
    const data = await post('object/list/' + bucketPath(), {
        prefix, limit, offset, sortBy: { column: 'name', order: 'asc' },
    }, signal);
    if (!Array.isArray(data) || data.length > limit) throw unavailable();
    return data as { id: string; name: string; metadata: { size: number }; created_at: string }[];
}

function isExpiredStage(
    row: { id?: unknown; name?: unknown; created_at?: unknown } | null | undefined,
    cutoff: number,
): row is { id: string; name: string; created_at: string } {
    return Boolean(row?.id && typeof row.name === 'string' && typeof row.created_at === 'string'
        && stagePattern.test(row.name) && Number(row.name.slice(0, 13)) < cutoff && Date.parse(row.created_at) < cutoff);
}

// Only the private scratch namespace is disposable. Never pass user-provided
// prefixes, canonical IDs, hashes or candidates from a usage scan to DELETE.
export async function expireStaging() {
    const signal = AbortSignal.timeout(20_000);
    await verifyPrivateBucket(signal);
    const cutoff = Date.now() - 86_400_000;
    const pageSize = 250;
    const maxPages = 40;
    let offset = 0;
    const attempted = new Set<string>();
    for (let page = 0; page < maxPages; page++) {
        signal.throwIfAborted();
        const rows = await list('or3-staging/', pageSize, offset, signal);
        const keys: string[] = [];
        for (const row of rows) {
            if (!isExpiredStage(row, cutoff)) continue;
            const key = 'or3-staging/' + row.name;
            if (attempted.has(key)) continue;
            attempted.add(key);
            keys.push(key);
        }
        await removePrivate(keys, signal);
        if (rows.length < pageSize) break;
        offset += rows.length - keys.length;
    }
}

export function startStagingExpiry() {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        running ??= expireStaging().catch(() => {
            console.warn('[or3-supabase] Private staging cleanup failed');
        }).finally(() => { running = undefined; });
    }, 15 * 60_000);
    timer.unref();
    return async () => {
        clearInterval(timer);
        await running;
    };
}

function sum(total: number, value: number | undefined) {
    if (value === undefined || !Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(total + value)) {
        throw unavailable();
    }
    return total + value;
}

async function observeUsage(event: H3Event, workspaceId: string, requested: unknown) {
    const startedAt = new Date().toISOString();
    const now = Math.floor(Date.now() / 1000);
    const signal = AbortSignal.timeout(20_000);
    await verifyPrivateBucket(signal);
    const sync = getActiveSyncGatewayAdapter();
    const warnings: string[] = [];
    const metadata = new Set<string>();
    async function canonical(kind: 'live_metadata' | 'retained_metadata' | 'active_reservations') {
        let bytes = 0;
        let cursor: string | undefined;
        const seen = new Set<string>();
        const ids = new Set<string>();
        try {
            if (!sync?.queryCanonicalStorage || (kind === 'retained_metadata' &&
                sync.capabilities?.retainedStorageMetadata !== 'v1')) throw unavailable();
            for (let page = 0; page < 100; page++) {
                signal.throwIfAborted();
                const result = await sync.queryCanonicalStorage(event, {
                    scope: { workspaceId }, kind, cursor, limit: 250, now,
                });
                if (!Array.isArray(result.items) || result.items.length > 250 || typeof result.hasMore !== 'boolean') {
                    throw unavailable();
                }
                for (const item of result.items) {
                    const hash = objectIdentity(workspaceId, item.hash).hash;
                    if (kind === 'active_reservations') {
                        if (item.kind !== 'reservation' || !item.reservationId || ids.has(item.reservationId) ||
                            !Number.isSafeInteger(item.expiresAt)) throw unavailable();
                        ids.add(item.reservationId);
                        if (item.expiresAt <= now) continue;
                    } else {
                        if (item.kind !== (kind === 'live_metadata' ? 'metadata' : 'retained_metadata') ||
                            metadata.has(hash)) throw unavailable();
                        metadata.add(hash);
                    }
                    bytes = sum(bytes, item.sizeBytes);
                }
                if (!result.hasMore && result.nextCursor === undefined) return bytes;
                if (!result.hasMore || !result.nextCursor || seen.has(result.nextCursor)) throw unavailable();
                seen.add(result.nextCursor);
                cursor = result.nextCursor;
            }
        } catch { /* Missing capabilities, malformed and incomplete pages are unknown. */ }
        warnings.push(kind + '_incomplete');
        return null;
    }
    const active = await canonical('live_metadata');
    const trash = await canonical('retained_metadata');
    const reserved = await canonical('active_reservations');
    const limit = typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0
        ? Math.min(10_000, requested) : 10_000;
    const prefix = workspacePrefix(workspaceId);
    const objectStore = { complete: false, scannedObjects: 0, objectBytes: null as number | null };
    const names = new Set<string>();
    try {
        while (objectStore.scannedObjects < limit) {
            const count = Math.min(250, limit - objectStore.scannedObjects);
            const rows = await list(prefix, count, objectStore.scannedObjects, signal);
            for (const row of rows) {
                if (!row.id || typeof row.name !== 'string' || !row.name || row.name.includes('/') || names.has(row.name)) {
                    throw unavailable();
                }
                objectStore.objectBytes = sum(objectStore.objectBytes ?? 0, row.metadata.size);
                names.add(row.name);
                objectStore.scannedObjects++;
            }
            if (rows.length < count) {
                objectStore.objectBytes ??= 0;
                objectStore.complete = true;
                break;
            }
        }
    } catch { /* Preserve measured bytes as a partial observation only. */ }
    if (!objectStore.complete) warnings.push('object_listing_incomplete');
    return {
        startedAt, completedAt: new Date().toISOString(), consistency: 'non_atomic_observation',
        coverage: 'workspace_originals_and_markers_only', warnings, objectStore,
        canonical: {
            activeMetadataBytes: active, retainedDeletedMetadataBytes: trash, reservedUploadBytes: reserved,
            complete: { activeMetadata: active !== null, retainedDeletedMetadata: trash !== null, reservedUploads: reserved !== null },
        },
    };
}

export const storageAdmin: ProviderAdminAdapter = {
    id: 'supabase', kind: 'storage',
    async getStatus() {
        return {
            details: { transfers: storageConfig().transfers, gcStatus: 'disabled' },
            warnings: [{ level: 'warning', message: 'Deleted originals remain in private storage. Workspace usage excludes staging and template media.' }],
            actions: [{ id: 'storage.usage', label: 'Storage usage', description: 'Measure workspace files, Trash and private objects.' }],
        };
    },
    async check() {
        const scope = { kind: 'availability', scope: 'storage' };
        try {
            await verifyPrivateBucket(AbortSignal.timeout(1200));
            return { ...scope, result: 'passed', code: 'private_bucket_accessible' };
        } catch {
            return { ...scope, result: 'failed', code: 'private_bucket_unavailable' };
        }
    },
    async runAction(event, actionId, payload, ctx) {
        const workspaceId = ctx.session.workspace?.id;
        if (!ctx.enabled || ctx.provider !== 'supabase' || !workspaceId || actionId !== 'storage.usage') {
            throw createError({ statusCode: 400, statusMessage: 'Invalid storage action' });
        }
        return observeUsage(event, workspaceId, payload?.limit);
    },
};
