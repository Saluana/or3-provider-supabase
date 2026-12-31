import { defineEventHandler } from 'h3';
import { establishSession, issuedTokens, request, unavailable } from '../auth';
import { admit, authInput, passwordField } from './admission';
import { registration } from './registration';

export default defineEventHandler(async event => {
    const config = admit(event, 'sign-up');
    const { input, email, inviteToken } = await authInput(event);
    const password = passwordField(input.password, true);
    const gate = registration(event, config, inviteToken);
    await gate.beforeSignup(email);
    const data = await request('signup', { email, password });
    if (!data) unavailable();
    // Confirmation-enabled projects return just the user. Never project that
    // record (which may also be a duplicate-signup decoy) to the browser.
    if (!data.access_token) {
        if (typeof data.id !== 'string') unavailable();
        return { ok: true, authenticated: false };
    }
    await establishSession(event, issuedTokens(data), gate.beforeSession);
    return { ok: true, authenticated: true };
});
