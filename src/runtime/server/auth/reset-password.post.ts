import { defineEventHandler } from 'h3';
import { request, updatePassword } from '../auth';
import { admit, authInput, passwordField } from './admission';
import { verifyCode } from './email';
import { registration } from './registration';

export default defineEventHandler(async event => {
    const config = admit(event, 'reset-password');
    const { input, email, inviteToken } = await authInput(event);
    const password = passwordField(input.newPassword, true);
    const tokens = await verifyCode('recovery', email, input.code);
    try {
        await registration(event, config, inviteToken).beforeSession(tokens.session);
        await updatePassword(tokens.access, tokens.session.user.id, password);
    } finally {
        await request('logout?scope=local', {}, tokens.access).catch(() => {});
    }
    return { ok: true };
});
