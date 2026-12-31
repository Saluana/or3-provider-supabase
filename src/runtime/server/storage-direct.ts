import { randomUUID } from 'node:crypto';
import { storageConfig } from './config';
import { bucketPath, post, read, unavailable } from './storage-api';
import { putOriginal, verifyOriginal, type objectIdentity } from './storage-objects';
import { discard, verifiedBody } from './storage-stream';

type FileIdentity = ReturnType<typeof objectIdentity>;

// Supabase signs a path, not a digest, size or MIME. Only an unguessable
// staging key may be client-writable. The grant binds it to one OR3 intent.
export const stageName = () => Date.now() + '-' + randomUUID();
export const stagePattern = /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function stageKey(name: string) {
    if (!stagePattern.test(name)) throw unavailable();
    return 'or3-staging/' + name;
}

async function signedUrl(path: string, seconds?: number) {
    const data = await post(path, seconds === undefined ? {} : { expiresIn: seconds }) as
        { url?: unknown; signedURL?: unknown } | null;
    const value = seconds === undefined ? data?.url : data?.signedURL;
    // Accept only the exact relative path we signed. Rebuild the URL so no
    // upstream-supplied origin, query parameters or credentials can escape.
    const prefix = '/' + path + '?token=';
    if (typeof value !== 'string' || !value.startsWith(prefix)) throw unavailable();
    const token = value.slice(prefix.length);
    if (!/^[a-zA-Z0-9_.-]{1,8192}$/.test(token) || token === storageConfig().serviceKey) throw unavailable();
    return storageConfig().url + '/storage/v1' + prefix + token;
}

export function signStagingUpload(name: string) {
    return signedUrl('object/upload/sign/' + bucketPath() + '/' + stageKey(name));
}

export async function signAttachment(file: FileIdentity, filename: string, ttlMs = 60_000) {
    const seconds = Math.max(1, Math.min(60, Math.floor(ttlMs / 1000)));
    const expiresAt = Date.now() + seconds * 1000;
    const url = await signedUrl('object/sign/' + bucketPath() + '/' + file.storageId, seconds);
    return { url: url + '&download=' + encodeURIComponent(filename), expiresAt };
}

// Never trust staged headers, use an upsert or copy a key after verifying it.
// Promote exactly the bytes we read, then verify the actual durable original.
export async function promote(file: FileIdentity, name: string, size: number, admit: () => Promise<void>) {
    const response = await read(stageKey(name));
    const bytes = await verifiedBody(response.body!, size, file.hash);
    try {
        await admit();
        if (await putOriginal(file, bytes, size)) await verifyOriginal(file, size);
    } finally {
        discard(bytes);
    }
}
