import { defineEventHandler } from 'h3';
import { mutationOrigin } from '~~/server/utils/security/mutation-guard';
import { admit, authInput } from './admission';
import { beginOAuth } from './oauth';

export default defineEventHandler(async event => {
    admit(event, 'oauth');
    const { input, inviteToken } = await authInput(event, false);
    return { ok: true, url: beginOAuth(event, mutationOrigin(event), input.provider, inviteToken) };
});
