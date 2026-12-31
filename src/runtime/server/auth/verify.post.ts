import { defineEventHandler } from 'h3';
import { establishSession } from '../auth';
import { admit, authInput } from './admission';
import { verifyCode } from './email';
import { registration } from './registration';

export default defineEventHandler(async event => {
    const config = admit(event, 'verify');
    const { input, email, inviteToken } = await authInput(event);
    const gate = registration(event, config, inviteToken);
    await gate.beforeSignup(email);
    const tokens = await verifyCode('signup', email, input.code);
    await establishSession(event, tokens, gate.beforeSession);
    return { ok: true, authenticated: true };
});
