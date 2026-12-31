import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { createError, eventHandler, getHeader, type H3Event } from 'h3';
import { requireMutationOrigin } from '~~/server/utils/security/mutation-guard';
import { consume, openGrant, uploadDetails } from './storage';
import { putOriginal, verifyPrivateBucket, withTransferSlot } from './storage-objects';

async function readUpload(event: H3Event, size: number, hash: string, expiresAt: number) {
    const declared = getHeader(event, 'content-length');
    if (declared !== undefined && Number(declared) !== size) throw createError({ statusCode: 400, statusMessage: 'Upload size mismatch' });
    const request = event.web?.request;
    const stream = request
        ? request.body ? Readable.fromWeb(request.body as ReadableStream) : Readable.from([])
        : event.node.req;
    const deadline = setTimeout(() => stream.destroy(), Math.max(0, expiresAt - Date.now()));
    deadline.unref();
    const digest = createHash('sha256');
    const chunks: Buffer[] = [];
    let count = 0;
    try {
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
            count += chunk.length;
            if (count > size) throw createError({ statusCode: 413, statusMessage: 'Upload too large' });
            digest.update(chunk);
            chunks.push(chunk);
        }
    } finally {
        clearTimeout(deadline);
    }
    if (count !== size || 'sha256:' + digest.digest('hex') !== hash) {
        throw createError({ statusCode: 400, statusMessage: 'Upload integrity mismatch' });
    }
    return Buffer.concat(chunks, count);
}

export default eventHandler(async event => {
    requireMutationOrigin(event);
    const { grant, recheck } = await openGrant(event, 'upload');
    const { mimeType, sizeBytes } = uploadDetails(getHeader(event, 'content-type') ?? '', grant.sizeBytes);
    if (mimeType !== grant.mimeType) throw createError({ statusCode: 415, statusMessage: 'Upload type mismatch' });
    return withTransferSlot(async () => {
        const bytes = await readUpload(event, sizeBytes, grant.hash, grant.expiresAt);
        await verifyPrivateBucket();
        await recheck();
        if (Date.now() >= grant.expiresAt) throw createError({ statusCode: 408, statusMessage: 'Upload expired' });
        // Charge verified bytes before durable storage. A failed PUT can be
        // retried safely, including after an ambiguous response from Storage.
        await consume(event, grant, mimeType, sizeBytes, grant.intentId);
        await putOriginal(grant, bytes);
        return { ok: true, storage_id: grant.storageId };
    });
});
