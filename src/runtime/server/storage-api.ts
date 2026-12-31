import { Readable } from 'node:stream';
import { createError } from 'h3';
import { storageConfig } from './config';
import { webBody, type VerifiedBody } from './storage-stream';

export const missing = () => createError({ statusCode: 404, statusMessage: 'File not found' });
export const unavailable = () => createError({ statusCode: 503, statusMessage: 'Private storage unavailable' });
export const bucketPath = () => encodeURIComponent(storageConfig().bucket);

export async function boundedBytes(response: Response, limit: number) {
    if (!response.body || response.status === 206 || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel().catch(() => {});
        throw unavailable();
    }
    const parts: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > limit) throw unavailable();
        parts.push(Buffer.from(chunk));
    }
    return Buffer.concat(parts, total);
}

async function json(response: Response, limit = 16_384): Promise<unknown> {
    try { return JSON.parse((await boundedBytes(response, limit)).toString()); }
    catch { throw unavailable(); }
}

interface RequestOptions {
    method?: 'POST' | 'DELETE';
    signal?: AbortSignal;
    data?: object;
    bytes?: VerifiedBody | Uint8Array<ArrayBuffer>;
    size?: number;
}

/** Credentials stay on the configured origin. Never propagate upstream error
 * text, redirects or headers into a client response. */
async function request(path: string, options: RequestOptions = {}) {
    const { url, serviceKey } = storageConfig();
    const { bytes, size, data, signal } = options;
    const timeout = AbortSignal.timeout(120_000);
    const response = await fetch(url + '/storage/v1/' + path, {
        method: options.method ?? 'GET',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
        headers: {
            apikey: serviceKey,
            authorization: 'Bearer ' + serviceKey,
            ...(data ? { 'content-type': 'application/json' } : {}),
            ...(bytes ? { 'content-type': 'application/octet-stream', 'x-upsert': 'false',
                'cache-control': 'no-store' } : {}),
            ...(size !== undefined ? { 'content-length': String(size) } : {}),
        },
        ...(bytes instanceof Readable ? { duplex: 'half' } : {}),
        body: bytes instanceof Readable ? webBody(bytes)
            : bytes ?? (data ? JSON.stringify(data) : undefined),
    }).catch(() => { throw unavailable(); });
    if (response.ok && response.status !== 206) return response;
    // Some Storage versions return HTTP 400 with a logical 404/409.
    const error = await json(response).catch(() => null) as {
        statusCode?: unknown; code?: unknown; error?: unknown; message?: unknown;
    } | null;
    const code = Number(error?.statusCode) || response.status;
    // Storage may report a missing bucket on the object route, even
    // immediately after a successful preflight. Never forward its error text.
    if ([error?.code, error?.error, error?.message].some(value =>
        typeof value === 'string' && /no[ _-]*such[ _-]*bucket|bucket[ _-]*(?:not[ _-]*found|does not exist)/i.test(value)
    )) throw unavailable();
    if (bytes && (code === 409 || error?.error === 'Duplicate')) return null;
    if (!bytes && (code === 404 || error?.error === 'Not Found')) {
        // Only park a missing file if its bucket is still available.
        // Bucket lookups terminate here without recursively probing.
        if (path.startsWith('bucket/')) throw unavailable();
        await verifyPrivateBucket(signal);
        throw missing();
    }
    if (code === 413) throw createError({ statusCode: 413, statusMessage: 'File exceeds bucket limit' });
    throw unavailable();
}

export async function verifyPrivateBucket(signal?: AbortSignal): Promise<number | undefined> {
    const response = await request('bucket/' + bucketPath(), { signal });
    const data = response && await json(response) as { id?: unknown; public?: unknown; file_size_limit?: unknown } | null;
    if (data?.id !== storageConfig().bucket || data.public !== false) throw unavailable();
    return typeof data.file_size_limit === 'number' && Number.isSafeInteger(data.file_size_limit) && data.file_size_limit > 0 ? data.file_size_limit : undefined;
}

export async function read(key: string, signal?: AbortSignal) {
    const response = await request('object/authenticated/' + bucketPath() + '/' + key, { signal });
    if (!response?.body) throw missing();
    return response;
}

export async function insert(key: string, bytes: NonNullable<RequestOptions['bytes']>, size?: number) {
    const response = await request('object/' + bucketPath() + '/' + key, { method: 'POST', bytes, size });
    await response?.body?.cancel();
    return Boolean(response);
}

export async function post(path: string, data: object, signal?: AbortSignal): Promise<unknown> {
    const response = await request(path, { method: 'POST', data, signal });
    if (!response) throw unavailable();
    return json(response, 512 * 1024);
}

// Callers supply only validated staging or host-owned media keys.
export async function removePrivate(keys: string[], signal?: AbortSignal) {
    if (!keys.length) return;
    if (keys.some(key => !/^or3-(?:staging|template)\/[a-f0-9/-]+$/.test(key) || key.endsWith('/'))) throw unavailable();
    const response = await request('object/' + bucketPath(), { method: 'DELETE', data: { prefixes: keys }, signal });
    await response?.body?.cancel();
}
