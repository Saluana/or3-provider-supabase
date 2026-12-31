export type Action = 'sign-in' | 'sign-out' | 'sign-up' | 'verify' | 'forgot-password' | 'reset-password' | 'change-password' | 'oauth';

export async function accountRequest(action: Action, input: Record<string, string> = {}) {
    // The account modal cannot be dismissed while a mutation is pending.
    // Bound both the request and response body without replaying the action.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
        const response = await fetch(`/api/supabase/${action}`, {
            method: 'POST', signal: controller.signal, cache: 'no-store', redirect: 'error',
            headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
            body: JSON.stringify(input),
        });
        if (!response.ok) return { status: response.status };
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('ok' in data) || data.ok !== true) {
            throw new Error('Could not confirm account change');
        }
        const authenticated = 'authenticated' in data && data.authenticated === true;
        if (action === 'sign-in' || action === 'sign-out' || authenticated) announceSession();
        const url = 'url' in data && typeof data.url === 'string' ? data.url : undefined;
        return { status: 200, authenticated, url };
    } finally {
        clearTimeout(timer);
    }
}

// Announce a change only. The host owns session comparison, workspace
// switching, and confirmation before clearing any local data.
export function announceSession() {
    const key = 'or3:auth-session-changed';
    window.dispatchEvent(new CustomEvent(key));
    try { window.localStorage.setItem(key, String(Date.now())); } catch { /* Storage disabled. */ }
}

export async function changeSession(action: 'sign-in' | 'sign-out', input: Record<string, string> = {}) {
    return (await accountRequest(action, input)).status;
}

export function authLink() {
    const url = new URL(window.location.href);
    const next = url.searchParams.get('next');
    let nested = url;
    if (next?.startsWith('/') && !next.startsWith('//')) {
        try {
            const target = new URL(next, url.origin);
            if (target.origin === url.origin) nested = target;
        } catch { /* Ignore malformed destinations. */ }
    }
    const invite = url.searchParams.get('invite') || nested.searchParams.get('invite') || '';
    const result = url.searchParams.get('or3_oauth') || nested.searchParams.get('or3_oauth');
    if (invite || result) {
        for (const source of [url, nested]) {
            source.searchParams.delete('invite');
            source.searchParams.delete('or3_oauth');
        }
        if (nested !== url) url.searchParams.set('next', nested.pathname + nested.search + nested.hash);
        window.history.replaceState(window.history.state, '', url.href);
    }
    return { invite, result };
}
