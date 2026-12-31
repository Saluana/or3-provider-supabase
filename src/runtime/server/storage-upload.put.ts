import { discard, verifiedBody } from './storage-stream';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { createError, eventHandler, getHeader, type H3Event } from 'h3';
import { requireMutationOrigin } from '~~/server/utils/security/mutation-guard';
import { consume, openGrant, uploadDetails } from './storage';
import { putOriginal, verifyUploadBucket, withTransferSlot } from './storage-objects';

async function readUpload(event: H3Event, size: number, hash: string, expiresAt: number) {
    const declared = getHeader(event, 'content-length');
    if (declared !== undefined && Number(declared) !== size) throw createError({ statusCode: 400, statusMessage: 'Upload size mismatch' });
    const request = event.web?.request;
    const stream = request
        ? request.body ? Readable.fromWeb(request.body as ReadableStream) : Readable.from([])
        : event.node.req;
    const deadline = setTimeout(() => stream.destroy(), Math.max(0, expiresAt - Date.now()));
    deadline.unref();
    try {
        return await verifiedBody(stream.iterator({ destroyOnReturn: false }), size, hash, true);
    } finally {
        clearTimeout(deadline);
    }
}

export default eventHandler(async event => {
    requireMutationOrigin(event);
    const { grant, recheck } = await openGrant(event, 'upload');
    const { mimeType, sizeBytes } = uploadDetails(getHeader(event, 'content-type') ?? '', grant.sizeBytes);
    if (mimeType !== grant.mimeType) throw createError({ statusCode: 415, statusMessage: 'Upload type mismatch' });
    return withTransferSlot(async () => {
        const bytes = await readUpload(event, sizeBytes, grant.hash, grant.expiresAt);
        try {
            await verifyUploadBucket(sizeBytes);
            await recheck();
            if (Date.now() >= grant.expiresAt) throw createError({ statusCode: 408, statusMessage: 'Upload expired' });
            // Charge verified bytes before durable storage. A failed PUT can be
            // retried safely, including after an ambiguous response from Storage.
            await consume(event, grant, mimeType, sizeBytes, grant.intentId);
            await putOriginal(grant, bytes, sizeBytes);
            return { ok: true, storage_id: grant.storageId };
        } finally {
            discard(bytes);
        }
    });
});
