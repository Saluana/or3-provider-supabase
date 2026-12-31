import { createHash } from 'node:crypto';

// Keep receipt identity stable across object-key reordering. Array order
// remains significant. The sync and job ledgers must retain this encoding.
export function fingerprint(input: unknown): string {
    const encoded = JSON.stringify(input, (_, value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
            : value);
    return createHash('sha256').update(encoded).digest('hex');
}
