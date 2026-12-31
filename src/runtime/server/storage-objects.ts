import { createHash } from 'node:crypto';
import { createError } from 'h3';
import { readVerifiedOriginal } from '~~/server/utils/storage/live-storage';
import { storageConfig } from './config';

// Transfers are verified in memory before any upload is published. Keep the
// local provider's ceiling independent of a more permissive host policy.
export const maxBytes = 50 * 1024 * 1024;

// Bound simultaneous in-memory verification per Nitro process. Reject excess
// work before reading the body so clients can retry without holding queue slots.
let activeTransfers = 0;
export async function withTransferSlot<T>(run: () => Promise<T>): Promise<T> {
    if (activeTransfers >= 4) throw createError({ statusCode: 503, statusMessage: 'Storage is busy' });
    activeTransfers++;
    try {
        return await run();
    } finally {
        activeTransfers--;
    }
}

export function objectIdentity(workspaceId: string, value: string, expectedId?: string) {
    const match = /^(?:sha256:)?([a-f0-9]{64})$/i.exec(value);
    if (!workspaceId || !match) throw createError({ statusCode: 400, statusMessage: 'A workspace and SHA-256 hash are required' });
    const digest = match[1]!.toLowerCase();
    const namespace = createHash('sha256').update(workspaceId).digest('hex');
    const storageId = `or3/${namespace}/${digest}`;
    if (expectedId !== undefined && expectedId !== storageId) throw missing();
    return { workspaceId, hash: 'sha256:' + digest, storageId };
}

type Identity = ReturnType<typeof objectIdentity>;
const missing = () => createError({ statusCode: 404, statusMessage: 'File not found' });
const unavailable = () => createError({ statusCode: 503, statusMessage: 'Private storage unavailable' });

/** The server credential never leaves the configured storage origin. */
async function request(path: string, signal?: AbortSignal, bytes?: Uint8Array<ArrayBuffer>) {
    const { url, serviceKey } = storageConfig();
    const timeout = AbortSignal.timeout(120_000);
    const response = await fetch(`${url}/storage/v1/${path}`, {
        method: bytes ? 'POST' : 'GET',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
        headers: {
            apikey: serviceKey,
            authorization: 'Bearer ' + serviceKey,
            ...(bytes ? { 'content-type': 'application/octet-stream', 'x-upsert': 'false' } : {}),
        },
        body: bytes,
    }).catch(() => { throw unavailable(); });
    if (response.ok) return response;
    // Some local Storage versions return HTTP 400 with a logical 404/409.
    const error = await response.json().catch(() => null) as { statusCode?: string; error?: string } | null;
    const code = Number(error?.statusCode) || response.status;
    if (bytes && (code === 409 || error?.error === 'Duplicate')) return null;
    if (!bytes && (code === 404 || error?.error === 'Not Found')) throw missing();
    if (code === 413) throw createError({ statusCode: 413, statusMessage: 'File exceeds bucket limit' });
    throw unavailable();
}

export async function verifyPrivateBucket(signal?: AbortSignal) {
    const { bucket } = storageConfig();
    const response = await request('bucket/' + encodeURIComponent(bucket), signal);
    const data = await response?.json().catch(() => null) as { id?: string; public?: boolean } | null;
    if (!data || data.id !== bucket || data.public !== false) throw unavailable();
}

async function read(key: string, signal?: AbortSignal) {
    const response = await request(`object/authenticated/${encodeURIComponent(storageConfig().bucket)}/${key}`, signal);
    if (!response) throw missing();
    return response;
}

async function insert(key: string, bytes: Uint8Array<ArrayBuffer>) {
    const response = await request(`object/${encodeURIComponent(storageConfig().bucket)}/${key}`, undefined, bytes);
    await response?.body?.cancel();
    return Boolean(response);
}

/** Never overwrite a concurrent upload. A retry must prove the same bytes. */
export async function putOriginal(file: Identity, bytes: Uint8Array<ArrayBuffer>) {
    if (!await insert(file.storageId, bytes)) {
        // The upload handler already holds a slot.
        await readVerifiedOriginal(await read(file.storageId), bytes.length, file.hash);
    }
}

export async function readOriginal(file: Identity, sizeBytes: number, signal?: AbortSignal) {
    return withTransferSlot(async () => readVerifiedOriginal(await read(file.storageId, signal), sizeBytes, file.hash));
}

// Pre-commit uploads are private even to a workspace member who knows the
// digest. Markers are created only after verification and quota consumption.
export async function committedSize(file: Identity, signal?: AbortSignal) {
    const response = await read(file.storageId + '.committed', signal);
    const raw = await response.text().catch(() => '');
    const size = Number(raw);
    if (!/^\d{1,8}$/.test(raw) || size > maxBytes) throw missing();
    return size;
}

export async function publish(file: Identity, sizeBytes: number) {
    const created = await insert(file.storageId + '.committed', Buffer.from(String(sizeBytes)));
    if (!created && await committedSize(file) !== sizeBytes) {
        throw createError({ statusCode: 409, statusMessage: 'Committed object size mismatch' });
    }
}
