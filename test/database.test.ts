import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { inspect, MAX_CHANGE_BYTES, type Source } from '../src/runtime/server/sync-evidence';

// The disposable fixture exercises persisted content faults. Inject read-side
// metadata faults separately so tests never have to disable schema protections
// or fabricate foreign private rows in a real workspace.
function fixture(): Source {
    const op_id = randomUUID();
    const body = JSON.stringify({ serverVersion: 1, tableName: 'kv', pk: 'k', op: 'put',
        stamp: { clock: 1, hlc: '1', opId: op_id, deviceId: 'fixture' },
        payload: { id: 'k', name: 'k', value: 'fixture', created_at: 1, updated_at: 1, clock: 1 } });
    return { version: '1', op_id, body, body_bytes: Buffer.byteLength(body), owner_id: null,
        table_name: 'kv', pk: 'k', operation: 'put', body_digest: createHash('sha256').update(body).digest() };
}

it('distinguishes trusted content damage from untrustworthy coverage', () => {
    const source = fixture();
    expect(inspect(source, 'owner').change?.pk).toBe('k');
    expect(inspect({ ...source, body: '{' }, 'owner').reason).toBe('invalid_record_envelope');
    expect(inspect({ ...source, body: source.body!.replace('fixture', 'changed') }, 'owner').reason)
        .toBe('body_digest_mismatch');
    expect(inspect({ ...source, body: null, body_bytes: MAX_CHANGE_BYTES + 1 }, 'owner').reason).toBe('oversized_record');
    for (const fault of [{ pk: 'wrong' }, { version: '2' }, { body: null }, { body_digest: null }]) {
        expect(() => inspect({ ...source, ...fault }, 'owner')).toThrow();
    }
    const legacy = { ...source, table_name: null, operation: null, pk: null, body_digest: null };
    expect(inspect(legacy, 'owner').change?.pk).toBe('k');
    expect(() => inspect({ ...legacy, body: '{' }, 'owner')).toThrow();
});

it('never produces a private notification marker for unknown, different or unverified ownership', () => {
    const source = { ...fixture(), table_name: 'notifications', body: null, body_bytes: MAX_CHANGE_BYTES + 1 };
    for (const owner_id of [null, 'owner', 'foreign']) {
        expect(() => inspect({ ...source, owner_id }, 'owner')).toThrow();
    }
});
