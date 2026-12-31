import { createError } from 'h3';
import { issuedTokens, request } from '../auth';
import { invalid } from './admission';

export async function verifyCode(type: 'signup' | 'recovery', email: string, code: unknown) {
    if (typeof code !== 'string' || !/^\d{6,10}$/.test(code)) invalid();
    const data = await request('verify', { type, email, token: code });
    if (!data) invalid();
    const tokens = issuedTokens(data);
    if (tokens.session.user.email?.toLowerCase() !== email.toLowerCase()) {
        await request('logout?scope=local', {}, tokens.access).catch(() => {});
        throw createError({ statusCode: 403, statusMessage: 'Email mismatch' });
    }
    return tokens;
}
