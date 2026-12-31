import { providerEndpoint, validLocalBucket } from '~~/shared/cloud/local-provider-config';

// Credentials are read at runtime and never projected to public Nuxt config.
function required(name: string) {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`[or3-provider-supabase] Missing ${name}`);
    return value;
}
function endpoint(name: string, role: 'database' | 'api') {
    const mode = role === 'database' ? process.env.OR3_POSTGRES_CONNECTION : process.env.OR3_SUPABASE_CONNECTION;
    const url = providerEndpoint(required(name), role, mode?.trim() || 'local');
    if (!url) {
        throw new Error(`[or3-provider-supabase] Invalid endpoint or connection mode for ${name}`);
    }
    return url;
}
const project = () => endpoint('OR3_SUPABASE_URL', 'api').origin;

export function databaseUrl() {
    return endpoint('OR3_POSTGRES_DATABASE_URL', 'database').href;
}
export function authConfig() {
    return { url: project(), anonKey: required('OR3_SUPABASE_ANON_KEY') };
}
export function storageConfig() {
    const transfers = process.env.OR3_SUPABASE_STORAGE_TRANSFERS?.trim() || 'standard';
    if (transfers !== 'standard' && transfers !== 'direct') {
        throw new Error('[or3-provider-supabase] Invalid OR3_SUPABASE_STORAGE_TRANSFERS');
    }
    const bucket = required('OR3_SUPABASE_BUCKET');
    if (!validLocalBucket(bucket)) {
        throw new Error('[or3-provider-supabase] Invalid OR3_SUPABASE_BUCKET');
    }
    return { url: project(), serviceKey: required('OR3_SUPABASE_SERVICE_ROLE_KEY'), bucket, transfers };
}
