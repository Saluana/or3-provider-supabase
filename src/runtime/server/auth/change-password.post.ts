import { defineEventHandler } from 'h3';
import { changePassword } from '../auth';
import { admit, authInput, passwordField } from './admission';

export default defineEventHandler(async event => {
    admit(event, 'change-password');
    const { input, email } = await authInput(event);
    await changePassword(event, { email, password: passwordField(input.password) },
        passwordField(input.newPassword, true));
    return { ok: true };
});
