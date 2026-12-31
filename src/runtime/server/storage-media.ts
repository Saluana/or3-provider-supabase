import { createHash, randomUUID } from 'node:crypto';
import { createError } from 'h3';
import type { TemplateMediaStorage } from '~~/server/storage/gateway/types';
import { boundedBytes, insert, missing, read, removePrivate, unavailable, verifyPrivateBucket } from './storage-api';
import { withTransferSlot } from './storage-objects';

const limit = 25 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function key(id: string) {
    if (!/^[a-f0-9]{64}\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw missing();
    return 'or3-template/' + id;
}

// The host owns publication and retirement. Fresh IDs prevent compensation
// for one failed edit from removing the same artwork in another publication.
export const templateMedia: TemplateMediaStorage = {
    async put(bytes, mimeType) {
        if (!bytes.length || bytes.length > limit) throw createError({ statusCode: 413 });
        if (!['image/webp', 'image/png', 'image/gif', 'text/plain'].includes(mimeType)) throw createError({ statusCode: 415 });
        return withTransferSlot(async () => {
            const body = Buffer.from(bytes);
            const id = digest(body) + '/' + randomUUID();
            await verifyPrivateBucket();
            if (!await insert(key(id), body)) throw unavailable();
            return id;
        });
    },
    async read(id) {
        const path = key(id);
        return withTransferSlot(async () => {
            await verifyPrivateBucket();
            const bytes = await boundedBytes(await read(path), limit);
            if (digest(bytes) !== id.slice(0, 64)) throw createError({ statusCode: 409 });
            return bytes;
        });
    },
    async remove(id) {
        const path = key(id);
        await verifyPrivateBucket();
        await removePrivate([path]);
    },
};
