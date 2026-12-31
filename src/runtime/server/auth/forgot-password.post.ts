import { defineEventHandler } from 'h3';
import { request } from '../auth';
import { admit, authInput } from './admission';

export default defineEventHandler(async event => {
    admit(event, 'forgot-password');
    const { email } = await authInput(event);
    // Recovery sends a code to an existing mailbox. It cannot create an
    // identity or install a browser session.
    await request('recover', { email });
    return { ok: true };
});
