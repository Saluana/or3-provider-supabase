// HTTP checks cannot observe Nuxt hydration, the session change signal,
// cookie policy, the lock screen, or teardown on browser sign-out.
import { chromium } from '../../or3-chat/node_modules/playwright/index.mjs';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { syncScope, verifyStorage } from './storage-http.mjs';

// Use the actual page origin, browser headers and HttpOnly cookies. Keep the
// shared transfer assertions identical to the independent Nitro HTTP journey.
function browserRequest(page) {
    return async (path, init = {}) => {
        const { body, ...options } = init;
        const result = await page.evaluate(async ({ path, options, body }) => {
            const response = await fetch(path, {
                ...options,
                headers: { ...options.headers, 'x-or3-cloud-intent': 'mutation-incarnation-v1' },
                body: Array.isArray(body) ? new Uint8Array(body) : body,
            });
            return { status: response.status, headers: [...response.headers],
                bytes: Array.from(new Uint8Array(await response.arrayBuffer())) };
        }, { path, options, body: Buffer.isBuffer(body) ? [...body] : body });
        return new Response(new Uint8Array(result.bytes), { status: result.status, headers: result.headers });
    };
}

export async function verifyBrowser(origin, email, password, auth, storage) {
    const basic = auth === 'basic-auth';
    const browser = await chromium.launch({ headless: true });
    let stage = 'navigation';
    try {
        const context = await browser.newContext({
            viewport: { width: 390, height: 844 }, serviceWorkers: 'block',
        });
        await context.route('**/*', route => new URL(route.request().url()).origin === origin
            ? route.continue() : route.abort());
        const errors = [];
        context.on('page', tab => tab.on('pageerror', error => errors.push(error.name)));
        context.on('response', response => {
            if (response.url().startsWith(origin + '/api/') && response.status() >= 500) errors.push('HTTP ' + response.status());
        });
        const page = await context.newPage();
        page.setDefaultTimeout(18000);
        const visible = locator => locator.first().waitFor({ state: 'visible' });
        const button = name => page.getByRole('button', { name, exact: true });
        const form = page.locator('form').filter({ has: page.locator('input[type="password"]') });
        const responseFor = action => page.waitForResponse(r =>
            r.url() === origin + '/api/' + auth + '/' + action && r.request().method() === 'POST');
        const session = async () => {
            const response = await context.request.get(origin + '/api/auth/session');
            assert.equal(response.status(), 200);
            return (await response.json()).session;
        };
        await page.goto(origin, { waitUntil: 'domcontentloaded' });
        stage = 'mobile lock screen';
        const signIn = button('Sign in');
        const account = basic ? 'Account menu' : 'Account';
        const signOut = basic ? 'Sign Out' : 'Sign out';
        if (basic) await signIn.first().click();
        await visible(form);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        if (!basic) {
            stage = 'account options';
            if (storage === 'supabase') {
                await visible(button('Continue with Google'));
                await visible(button('Continue with GitHub'));
                if (process.argv.includes('--screenshots') && origin.endsWith(':58481')) {
                    // Capture only the empty sign-in form, before typing any fixture secrets.
                    await mkdir('test-results', { recursive: true });
                    await page.evaluate(() => document.fonts.ready);
                    for (const [width, height] of [[390, 844], [1440, 900]]) {
                        await page.setViewportSize({ width, height });
                        await page.screenshot({ path: 'test-results/signin-' + width + '.png', animations: 'disabled' });
                    }
                    await page.setViewportSize({ width: 390, height: 844 });
                }
            } else {
                assert.equal(await button('Continue with Google').count(), 0);
            }
            await button('Create account').click();
            await visible(button('Back to sign in'));
            await button('Back to sign in').click();
            await button('Forgot password?').click();
            await visible(button('Send reset code'));
            await button('Back to sign in').click();
        }
        stage = 'invalid password';
        const emailInput = form.locator('input[type=email]');
        const passwordInput = form.locator('input[type=password]');
        await emailInput.fill(email);
        await passwordInput.fill('incorrect-fixture-password');
        const failed = responseFor('sign-in');
        await form.getByRole('button', { name: 'Sign in' }).click();
        assert.equal((await failed).status(), basic ? 401 : 403);
        await visible(form.getByRole('alert'));
        assert.ok((await session()) === null);
        stage = 'sign-in';
        await passwordInput.fill(password);
        const accepted = responseFor('sign-in');
        await form.getByRole('button', { name: 'Sign in' }).click();
        assert.equal((await accepted).status(), 200);
        await form.waitFor({ state: 'hidden' });
        const signedIn = await session();
        assert.ok(signedIn?.authenticated && signedIn.provider === auth && signedIn.workspace?.id);
        stage = 'desktop reload';
        await page.setViewportSize({ width: 1440, height: 900 });
        await context.clearCookies({ name: /_access$/ });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await visible(button(account));
        stage = 'refresh after full navigation';
        await page.waitForFunction(() => document.readyState === 'complete');
        stage = 'rotated access cookie';
        assert.ok((await context.cookies()).some(cookie => cookie.name.endsWith('_access')));
        stage = 'second tab navigation';
        const peer = await context.newPage();
        peer.setDefaultTimeout(18000);
        await peer.setViewportSize({ width: 1440, height: 900 });
        await peer.goto(origin, { waitUntil: 'domcontentloaded' });
        stage = 'second tab account';
        await visible(peer.getByRole('button', { name: account, exact: true }));
        stage = 'two-tab session and sync';
        // A surviving access token could mask a stale Supabase refresh cookie.
        // Basic Auth uses a separate browser recovery flow during navigation.
        if (!basic) {
            await new Promise(resolve => setTimeout(resolve, 11_000));
            await context.clearCookies({ name: /_access$/ });
        }
        const workspaceId = signedIn.workspace.id;
        const scope = syncScope(workspaceId);
        const sync = async (tab, operation, data) => {
            const response = await browserRequest(tab)('/api/sync/' + operation, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ...scope, ...data }),
            });
            assert.equal(response.status, 200);
            return response.json();
        };
        const [primary, secondary] = await Promise.all([page, peer].map(async tab => {
            const check = await browserRequest(tab)('/api/auth/session', { cache: 'no-store' });
            assert.ok(check.ok && (await check.json()).session?.workspace?.id === workspaceId);
            return sync(tab, 'snapshot', { historyIncarnation: null, pageSize: 5 });
        }));
        const { historyIncarnation } = primary;
        assert.ok(historyIncarnation && historyIncarnation === secondary.historyIncarnation);
        stage = 'browser transfer and authorization';
        const { hash } = await verifyStorage({ request: browserRequest(page), workspaceId,
            historyIncarnation, provider: storage });
        stage = 'second tab pull';
        const pull = await sync(peer, 'pull', { historyIncarnation, cursor: secondary.highWatermark, limit: 100 });
        assert.ok(pull.changes.some(change => change.pk === hash));
        const welcome = button('Dismiss welcome');
        if (await welcome.isVisible()) await welcome.click();
        stage = 'account menu';
        await button(account).first().click();
        await visible(button(signOut));
        if (!basic) {
            stage = 'password settings';
            await button('Change password').click();
            await visible(page.getByLabel('Current password', { exact: true }));
            await visible(page.getByLabel('New password', { exact: true }));
            await button('Cancel').click();
            await visible(button(signOut));
        }
        stage = 'sign-out';
        const ended = responseFor('sign-out');
        await button(signOut).click();
        assert.equal((await ended).status(), 200);
        await visible(basic ? signIn : form);
        assert.ok((await session()) === null);
        stage = 'other tab locks after sign-out';
        await visible(peer.getByRole('button', { name: 'Sign in', exact: true }));
        const denied = await browserRequest(peer)('/api/sync/pull', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...scope, historyIncarnation, cursor: 0, limit: 1 }),
        });
        assert.ok([401, 403].includes(denied.status));
        await peer.close();
        stage = 'uncaught errors or server failures (' + errors.join(', ') + ')';
        assert.equal(errors.length, 0);
        console.log('Chromium passed mobile login, desktop refresh, two-tab sync, file integrity and logout');
    } catch {
        // Playwright errors can contain typed credentials. Report only the step.
        throw Error('Local Chromium check failed at ' + stage);
    } finally {
        await browser.close();
    }
}
