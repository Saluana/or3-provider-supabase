import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localProviderEndpoint, validLocalBucket } from '../../or3-chat/shared/cloud/local-provider-config.ts';

// Only literal, operator-safe messages may cross the CLI diagnostic boundary.
export class RecoveryError extends Error {}

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const exclusive = { flag: 'wx', mode: 0o600 };
const maxBytes = 50 * 1024 * 1024;

export async function readFileBounded(path, limit) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > limit) throw new RecoveryError('Invalid recovery file');
        return await file.readFile();
    } finally { await file.close(); }
}

// External accounts are never exported, created, changed or matched by email.
export async function verifyIdentities(tx, env, basicPreserved) {
    const api = localProviderEndpoint(env.OR3_SUPABASE_URL, 'api');
    const key = env.OR3_SUPABASE_SERVICE_ROLE_KEY;
    const users = tx`SELECT provider, provider_user_id AS id FROM or3.users`;
    for await (const page of users.cursor(64)) {
        for (const { provider, id } of page) {
            if (provider === 'basic-auth' && basicPreserved) continue;
            if (provider !== 'supabase' || api?.hostname !== '127.0.0.1' || !key ||
                !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
                throw new RecoveryError('External identity unavailable');
            }
            const response = await fetch(api.origin + '/auth/v1/admin/users/' + id, {
                headers: { apikey: key, authorization: 'Bearer ' + key },
                redirect: 'error', signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new RecoveryError('External identity unavailable');
            }
            const user = await response.json();
            if (user.id !== id || !user.email_confirmed_at || user.deleted_at) throw new RecoveryError('Identity mismatch');
        }
    }
}

export function privateStorage(env) {
    const api = localProviderEndpoint(env.OR3_SUPABASE_URL, 'api');
    const bucket = env.OR3_SUPABASE_BUCKET;
    const key = env.OR3_SUPABASE_SERVICE_ROLE_KEY;
    if (!api || api.hostname !== '127.0.0.1' || !validLocalBucket(bucket) || bucket !== bucket.trim() || !key) {
        throw new RecoveryError('Local private Storage configuration required');
    }

    async function request(path, body, allowMissing = false) {
        const response = await fetch(api.origin + '/storage/v1/' + path, {
            method: body === undefined ? 'GET' : 'POST', body,
            redirect: 'error', signal: AbortSignal.timeout(120_000),
            headers: { apikey: key, authorization: 'Bearer ' + key, 'x-upsert': 'false',
                'content-type': path === 'bucket' || path.startsWith('object/list/') ? 'application/json' : 'application/octet-stream' },
        });
        if (!response.ok) {
            if (allowMissing && [400, 404].includes(response.status)) {
                const error = await response.json().catch(() => null);
                if (Number(error?.statusCode) === 404 && ['NoSuchKey', 'not_found', 'Not Found'].includes(error.error)) return null;
            } else await response.body?.cancel();
            throw new RecoveryError('Storage request refused');
        }
        return response;
    }
    async function read(path, size, allowMissing = false) {
        const response = await request('object/authenticated/' + bucket + '/' + path, undefined, allowMissing);
        if (!response) return null;
        const bytes = Buffer.alloc(size);
        let offset = 0;
        for await (const chunk of response.body) {
            if (offset + chunk.length > size) throw new RecoveryError('Unexpected object size');
            bytes.set(chunk, offset);
            offset += chunk.length;
        }
        if (offset !== size) throw new RecoveryError('Incomplete object');
        return bytes;
    }
    async function insert(path, bytes) {
        const response = await request('object/' + bucket + '/' + path, bytes);
        await response.body?.cancel();
    }
    return {
        async *templates() {
            async function* list(prefix) {
                const seen = new Set();
                for (let offset = 0; offset < 100000; offset += 100) {
                    const response = await request('object/list/' + bucket, JSON.stringify({
                        prefix, limit: 100, offset, sortBy: { column: 'name', order: 'asc' },
                    }));
                    const page = await response.json();
                    if (!Array.isArray(page) || page.length > 100) throw new RecoveryError('Invalid object listing');
                    for (const item of page) {
                        if (!item?.name || seen.has(item.name)) throw new RecoveryError('Inconsistent object listing');
                        seen.add(item.name);
                        yield item;
                    }
                    if (page.length < 100) return;
                }
                throw new RecoveryError('Template listing exceeds archive limits');
            }
            for await (const folder of list('or3-template/')) {
                if (folder.id || !/^[a-f0-9]{64}$/.test(folder.name)) throw new RecoveryError('Invalid template folder');
                for await (const item of list('or3-template/' + folder.name + '/')) {
                    yield { path: 'or3-template/' + folder.name + '/' + item.name, size: item.metadata?.size };
                }
            }
        },
        async verify() {
            const data = await (await request('bucket/' + bucket)).json();
            if (data.id !== bucket || data.public !== false) throw new RecoveryError('Private bucket required');
        },
        async create() {
            // Even an existing *empty* bucket is ineligible. Do not accept a duplicate response.
            const response = await request('bucket', JSON.stringify({ id: bucket, name: bucket, public: false, file_size_limit: maxBytes }));
            await response.body?.cancel();
            await this.verify();
        },
        async download({ path, size, hash, published }) {
            if (published) {
                const expected = String(size);
                const marker = await read(path + '.committed', expected.length);
                if (!marker.equals(Buffer.from(expected))) throw new RecoveryError('Invalid commit marker');
            }
            const bytes = await read(path, size, !published);
            if (!bytes) return null;
            if (digest(bytes) !== hash) throw new RecoveryError('Invalid original');
            return bytes;
        },
        async restore(file, bytes) {
            await insert(file.path, bytes);
            if (file.published) await insert(file.path + '.committed', Buffer.from(String(file.size)));
            if (!await this.download(file)) throw new RecoveryError('Missing restored original');
        },
    };
}

// Include all consumed identities, even after deletion, a losing revision or
// workspace retirement. Never infer publication from the presence of raw bytes.
export async function originals(tx, directory, storage, operation) {
    const query = tx`
        SELECT workspace_id, hash, storage_id, size_bytes, provider, bool_or(published) AS published
        FROM or3.upload_intents WHERE storage_id IS NOT NULL
        GROUP BY workspace_id, hash, storage_id, size_bytes, provider
        ORDER BY workspace_id COLLATE "C", hash COLLATE "C", size_bytes`;
    // A charge can precede the PUT. Bind the exact set of such absent,
    // unpublished objects to the manifest so lost archive files still fail.
    const absent = createHash('sha256');
    let missing = 0;
    let count = 0;
    for await (const rows of query.cursor(64)) {
        for (const row of rows) {
            if (!storage) throw new RecoveryError('Database-only mode cannot include consumed originals');
            const hash = row.hash;
            const namespace = digest(row.workspace_id);
            const path = 'or3/' + namespace + '/' + hash;
            const size = Number(row.size_bytes);
            if (row.provider !== 'supabase' || !/^[0-9a-f]{64}$/.test(hash) ||
                path !== row.storage_id || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
                throw new RecoveryError('Unsupported original identity');
            }
            const file = { hash, path, size, published: row.published };
            const local = join(directory, namespace + '-' + hash + '.bin');
            let bytes;
            if (operation === 'backup') {
                bytes = await storage.download(file);
                if (bytes) await writeFile(local, bytes, { ...exclusive, flush: true });
            } else {
                try { bytes = await readFileBounded(local, size); }
                catch (error) {
                    if (row.published || error.code !== 'ENOENT') throw error;
                }
                if (bytes && (bytes.length !== size || digest(bytes) !== hash)) throw new RecoveryError('Damaged original');
                if (bytes && operation === 'restore') await storage.restore(file, bytes);
            }
            if (!bytes) {
                if (row.published) throw new RecoveryError('Missing published original');
                absent.update(path + '\n');
                missing++;
            } else count++;
        }
    }
    return { count, missing, missingDigest: absent.digest('hex') };
}

// Template objects are independent of file_meta. Archive the dedicated prefix
// only, never incomplete signed PUTs or unrelated objects in the same bucket.
export async function templates(directory, storage, operation, checksum) {
    const index = join(directory, 'templates.json');
    const entries = [];
    let source;
    if (operation === 'backup') source = storage.templates();
    else {
        const bytes = await readFileBounded(index, 16 * 1024 * 1024);
        if (digest(bytes) !== checksum) throw new RecoveryError('Damaged template index');
        source = JSON.parse(bytes.toString());
        if (!Array.isArray(source)) throw new RecoveryError('Invalid template index');
    }
    for await (const { path, size } of source) {
        const match = /^or3-template\/([a-f0-9]{64})\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(path);
        if (!match || !Number.isSafeInteger(size) || size < 1 || size > 25 * 1024 * 1024 || entries.length >= 100000) {
            throw new RecoveryError('Invalid template object');
        }
        const file = { path, size, hash: match[1], published: false };
        const target = join(directory, 'media-' + match[2] + '.bin');
        if (operation === 'backup') {
            const bytes = await storage.download(file);
            if (!bytes) throw new RecoveryError('Missing template object');
            await writeFile(target, bytes, { ...exclusive, flush: true });
        } else {
            const bytes = await readFileBounded(target, size);
            if (bytes.length !== size || digest(bytes) !== file.hash) throw new RecoveryError('Damaged template media');
            if (operation === 'restore') await storage.restore(file, bytes);
        }
        entries.push({ path, size });
    }
    if (operation === 'backup') {
        const value = JSON.stringify(entries);
        await writeFile(index, value, { ...exclusive, flush: true });
        return digest(value);
    }
}
