// Announce a change only. The host owns session comparison, workspace
// switching, and confirmation before clearing any local data.
export async function changeSession(action: 'sign-in' | 'sign-out', input: Record<string, string> = {}) {
    const response = await fetch(`/api/supabase/${action}`, {
        method: 'POST', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-or3-cloud-intent': 'mutation' },
        body: JSON.stringify(input),
    });
    if (!response.ok) return response.status;
    if ((await response.json())?.ok !== true) throw new Error('Could not confirm session change');
    const key = 'or3:auth-session-changed';
    window.dispatchEvent(new CustomEvent(key));
    try { window.localStorage.setItem(key, String(Date.now())); } catch { /* Storage disabled. */ }
    return 200;
}
