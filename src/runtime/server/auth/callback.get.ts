import { defineEventHandler, getQuery, sendRedirect, setResponseHeader } from 'h3';
import { admit } from './admission';
import { finishOAuth } from './oauth';
import { registration } from './registration';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Referrer-Policy', 'no-referrer');
    const config = admit(event, 'callback');
    try {
        await finishOAuth(event, getQuery(event), (session, invite) =>
            registration(event, config, invite).beforeSession(session));
    } catch {
        // Never forward the provider response, code or arbitrary return URLs.
        return sendRedirect(event, '/?or3_oauth=failed', 303);
    }
    return sendRedirect(event, '/?or3_oauth=complete', 303);
});
