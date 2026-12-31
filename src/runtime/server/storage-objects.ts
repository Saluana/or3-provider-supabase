import { createHash } from 'node:crypto';
import { createError } from 'h3';
import { boundedBytes, insert, missing, read, verifyPrivateBucket } from './storage-api';
import { discard, maxBytes, verifiedBody, verifyBytes, type VerifiedBody } from './storage-stream';

export { verifyPrivateBucket };
export { maxBytes } from './storage-stream';

// Consumed quota receipts survive expiry. Reject a known bucket mismatch
// before reserving and again before writing if the policy changed in flight.
export async function verifyUploadBucket(sizeBytes: number) {
    const limit = await verifyPrivateBucket();
    if (limit !== undefined && sizeBytes > limit) {
        throw createError({ statusCode: 413, statusMessage: 'File exceeds bucket limit' });
    }
    return limit;
}

// Bound simultaneous verification per Nitro process. Reject excess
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

export function workspacePrefix(workspaceId: string) {
    if (!workspaceId) throw missing();
    return 'or3/' + createHash('sha256').update(workspaceId).digest('hex') + '/';
}

export function objectIdentity(workspaceId: string, value: string, expectedId?: string) {
    const match = /^(?:sha256:)?([a-f0-9]{64})$/i.exec(value);
    if (!workspaceId || !match) throw createError({ statusCode: 400, statusMessage: 'A workspace and SHA-256 hash are required' });
    const digest = match[1]!.toLowerCase();
    const storageId = workspacePrefix(workspaceId) + digest;
    if (expectedId !== undefined && expectedId !== storageId) throw missing();
    return { workspaceId, hash: 'sha256:' + digest, storageId };
}

type Identity = ReturnType<typeof objectIdentity>;

/** Never overwrite a concurrent upload. A retry must prove the same bytes. */
export async function putOriginal(file: Identity, bytes: Uint8Array<ArrayBuffer> | VerifiedBody, size?: number) {
    const created = await insert(file.storageId, bytes, size);
    if (!created) {
        const length = size ?? (bytes instanceof Uint8Array ? bytes.byteLength : -1);
        await verifyOriginal(file, length);
    }
    return created;
}

export async function verifyOriginal(file: Identity, sizeBytes: number) {
    await verifyBytes((await read(file.storageId)).body!, sizeBytes, file.hash);
}

// Keep the Buffer API for offline recovery fixtures. Runtime transfers spool
// large files and proof-only reads discard the bytes as they are hashed.
export async function readOriginal(file: Identity, sizeBytes: number, signal?: AbortSignal) {
    return withTransferSlot(async () => {
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > maxBytes) throw missing();
        const bytes = Buffer.alloc(sizeBytes);
        await verifyBytes((await read(file.storageId, signal)).body!, sizeBytes, file.hash, false,
            async (chunk, offset) => { bytes.set(chunk, offset); });
        return bytes;
    });
}

export async function verifiedRead<T>(file: Identity, sizeBytes: number, recheck: () => Promise<T>, signal?: AbortSignal) {
    return withTransferSlot(async () => {
        const response = await read(file.storageId, signal);
        const bytes = await verifiedBody(response.body!, sizeBytes, file.hash);
        try {
            return { bytes, live: await recheck() };
        } catch (error) {
            discard(bytes);
            throw error;
        }
    });
}

// Pre-commit uploads are private even to a workspace member who knows the
// digest. Markers are created only after verification and quota consumption.
export async function committedSize(file: Identity, signal?: AbortSignal) {
    const response = await read(file.storageId + '.committed', signal);
    const raw = (await boundedBytes(response, 8)).toString();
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
