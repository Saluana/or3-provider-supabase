import { registerProviderAdminAdapter } from '~~/server/admin/providers/registry';
import type { ProviderAdminAdapter } from '~~/server/admin/providers/types';
import { authConfig } from './config';
import type { Database } from './database';
import { migrationDigests } from './migration-digests';

// Do not initiate a migration when an admin opens the provider cards. Only a
// deliberate refresh probes the service. No upstream response leaves the adapter.
export function diagnostics(db?: Database): ProviderAdminAdapter {
    const kind = db ? 'sync' : 'auth';
    return {
        kind, id: db ? 'postgresql' : 'supabase',
        async getStatus() {
            return {
                actions: [], warnings: [],
                details: db
                    ? { migrations: migrationDigests.length, connection: process.env.OR3_POSTGRES_CONNECTION || 'local' }
                    : { connection: process.env.OR3_SUPABASE_CONNECTION || 'local' },
            };
        },
        async check() {
            const scope = db ? 'postgresql.schema' : 'supabase.auth.settings';
            const base = { kind: 'availability', scope };
            try {
                if (db) {
                    const ok = await db.probe?.();
                    if (ok === undefined) return { ...base, result: 'unknown', code: 'pool_not_started' };
                    if (!ok) throw Error();
                } else {
                    const { url, anonKey } = authConfig();
                    const response = await fetch(url + '/auth/v1/settings', {
                        headers: { apikey: anonKey }, signal: AbortSignal.timeout(1100), redirect: 'error',
                    });
                    if (!response.ok) { await response.body?.cancel(); throw Error(); }
                    const settings = await response.json();
                    if (typeof settings?.disable_signup !== 'boolean') throw Error();
                }
                return { ...base, result: 'passed', code: 'available' };
            } catch {
                return { ...base, result: 'failed', code: 'unavailable' };
            }
        },
    };
}

export function registerDiagnostics(db?: Database) {
    registerProviderAdminAdapter(diagnostics(db));
}
