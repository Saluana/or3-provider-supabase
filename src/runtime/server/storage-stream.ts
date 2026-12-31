import { createHash, randomUUID } from 'node:crypto';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createError } from 'h3';

export const maxBytes = 50 * 1024 * 1024;
const memoryLimit = 1024 * 1024;
export type Source = AsyncIterable<Uint8Array>;

// Never expose or promote a prefix before the final digest matches. Larger
// originals use a private, unlinked file. A crash releases its last descriptor.
export async function verifyBytes(
    stream: Source, size: number, hash: string, upload = false,
    write?: (chunk: Uint8Array, offset: number) => Promise<void>,
) {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw createError({ statusCode: 413 });
    const digest = createHash('sha256');
    let count = 0;
    for await (const chunk of stream) {
        if (count + chunk.byteLength > size) {
            throw createError({ statusCode: upload ? 413 : 409, statusMessage: 'Storage size mismatch' });
        }
        digest.update(chunk);
        if (write) await write(chunk, count);
        count += chunk.byteLength;
    }
    if (count !== size || 'sha256:' + digest.digest('hex') !== hash) {
        throw createError({ statusCode: upload ? 400 : 409, statusMessage: 'Storage integrity mismatch' });
    }
}

export type VerifiedBody = Buffer<ArrayBuffer> | Readable;
export async function verifiedBody(stream: Source, size: number, hash: string, upload = false): Promise<VerifiedBody> {
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw createError({ statusCode: 413 });
    if (size <= memoryLimit) {
        const bytes = Buffer.alloc(size);
        await verifyBytes(stream, size, hash, upload, async (chunk, offset) => { bytes.set(chunk, offset); });
        return bytes;
    }
    const path = join(tmpdir(), 'or3-' + randomUUID());
    let file: FileHandle | undefined;
    try {
        file = await open(path, 'wx+', 0o600);
        await unlink(path);
        await verifyBytes(stream, size, hash, upload, async chunk => {
            await file!.writeFile(chunk);
        });
        const body = file.createReadStream({ start: 0, autoClose: true });
        // A slow authorization check or abandoned response must not pin a
        // descriptor indefinitely. The deadline may precede the first reader.
        const timer = setTimeout(() => body.destroy(new Error('Storage read timed out')), 120_000);
        timer.unref();
        body.on('error', () => { /* Consumers observe the stream error on read. */ });
        body.once('close', () => clearTimeout(timer));
        return body;
    } catch (error) {
        await file?.close().catch(() => {});
        throw error;
    }
}

// Node's default Web-stream strategy counts chunks, not bytes. Bound the
// bridge independently so a slow peer cannot queue an entire verified file.
export function webBody(body: Readable) {
    return Readable.toWeb(body, {
        strategy: { highWaterMark: 128 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
    }) as ReadableStream<Uint8Array>;
}

export function discard(body: VerifiedBody) {
    if (body instanceof Readable) body.destroy();
}

export function verifiedResponse(body: VerifiedBody, sizeBytes: number, signal?: AbortSignal) {
    if (signal?.aborted) {
        discard(body);
        signal.throwIfAborted();
    }
    if (body instanceof Readable && signal) {
        const abort = () => body.destroy();
        signal.addEventListener('abort', abort, { once: true });
        body.once('close', () => signal.removeEventListener('abort', abort));
    }
    return new Response(body instanceof Readable ? webBody(body) : body,
        { headers: { 'content-length': String(sizeBytes) } });
}
