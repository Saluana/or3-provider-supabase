import { defineEventHandler } from 'h3';
import { resolveRegistrationMode } from '~~/server/auth/registration';
import { admit } from './admission';
import { oauthProviders } from './oauth';

export default defineEventHandler(event => {
    const config = admit(event, 'options');
    return { providers: oauthProviders(), mode: resolveRegistrationMode(config) };
});
