import { defineEventHandler } from 'h3';
import { signIn } from '../auth';
import { admit, authInput, passwordField } from './admission';
import { registration } from './registration';

export default defineEventHandler(async event => {
    const config = admit(event, 'sign-in');
    const { email, input, inviteToken } = await authInput(event);
    await signIn(event, { email, password: passwordField(input.password) },
        registration(event, config, inviteToken).beforeSession);
    return { ok: true };
});
