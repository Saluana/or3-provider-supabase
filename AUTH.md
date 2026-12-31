# Supabase Auth for OR3 Chat

Select `SSR_AUTH_ENABLED=true` and `OR3_AUTH_PROVIDER=supabase`. Supply `OR3_SUPABASE_URL` and `OR3_SUPABASE_ANON_KEY` on the server. Use the default local connection for disposable CLI projects. A remote project requires `OR3_SUPABASE_CONNECTION=tls`, an HTTPS endpoint and a trusted HTTPS Chat origin.

## Email and account access

If an account request stalls, the form becomes available again after one minute. OR3 does not automatically repeat the request. A change may already have reached the server, so check your account or inbox before resubmitting.

Enable Email in Supabase Auth. Enable **Confirm email** for deployed projects. Remote registration checks the project's Auth settings and refuses enrollment if automatic email confirmation is enabled or the setting cannot be verified. A disposable CLI project can auto-confirm synthetic addresses.

In Supabase Auth, replace the confirmation and recovery links in the **Confirm signup** and **Reset password** templates with one-time codes. Include `{{ .Token }}` in each message, for example `Your OR3 verification code is {{ .Token }}`. Use 6–10 digits and a short expiration. OR3 verifies the code on the server. Default link templates are incompatible with the in-app code screens.

- Choose **Create account**, enter an email and a password of at least eight characters, then enter the email code. Supabase can enforce a stronger policy. To resume verification, choose **Create account** and **Enter email code**.
- Choose **Forgot password?** to request a recovery code. Enter the code and a new password, then sign in. To resume after closing the page, choose **Enter reset code**. Recovery grants stay on the server.
- Open **Account** to change a password or sign out. Password changes require the current password and a fresh grant for the same Supabase user. Projects requiring additional factors or a separate password-change nonce may reject these operations.

`OR3_AUTH_REGISTRATION_MODE` controls new OR3 accounts. In `invite_only`, use the invitation link or enter the invitation code. A new email signup checks eligibility before contacting the signup endpoint. OR3 checks the confirmed identity again before setting session cookies. Existing mapped accounts can sign in when registration is disabled. The workspace store owns final admission and atomic invitation consumption. Configure Supabase's own signup policy separately. An OAuth attempt can create a Supabase identity even when OR3 rejects workspace access.

## Google and GitHub

1. Enable the desired providers in Supabase Auth. Keep OAuth app secrets there. Set the OAuth app callback to Supabase's Auth callback for this project.
2. In Supabase's redirect allowlist, permit only the deployed Chat callback and its state query, for example `https://chat.example.org/api/supabase/callback?state=*`. Set the correct Site URL. The proxy must preserve Chat's external origin according to Chat's proxy trust configuration.
3. Set `OR3_SUPABASE_OAUTH_PROVIDERS=google,github` on the Chat server. Omit either name to hide that button. Both are off by default.

Chat starts OAuth with a same-origin POST. Supabase receives an S256 PKCE challenge. A project-specific HttpOnly cookie holds the verifier, random state, existing session pointer and any invitation for ten minutes. Completing a second attempt invalidates the first. The server compares the callback state and session pointer, exchanges the code, rechecks admission and redirects to the Chat root. It accepts no return URL. Keep callback query strings out of access logs.

## Server credentials and deletion

The host's server-side token broker accepts only the `supabase` target without a template. It requires a verified Supabase identity and authenticated workspace on that request. There is no direct browser token endpoint. Keep privileged Supabase keys server-only.

Self-service deletion requires Chat's existing account-deletion service with versioned SQLite and S3, a recovery journal and the other host prerequisites. PostgreSQL or Supabase Storage alone cannot run that service. Only enable `OR3_ACCOUNT_DELETION_DEDICATED_SUPABASE=true` for a project dedicated to this deployment, with its own unique `OR3_SUPABASE_SERVICE_ROLE_KEY`. Enabling intake with `OR3_ACCOUNT_DELETION_ENABLED=true` requires both settings. Keep them available for outstanding work after disabling intake.

The **Account** dashboard's deletion confirmation requires the current password. The provider checks a fresh grant for the same subject and verifies the administrative record. OAuth-only accounts without a password and accounts with enrolled MFA factors cannot use this confirmation. The worker binds the job to the original project URL and key digest, addresses the exact user ID and checks for an explicit user-not-found response. Changing the project or rotating credentials suspends pending erasure. Preserve the original authority until the queue drains. Closing an account removes the corresponding Supabase identity.

## Local verification

Run `bun run test test/auth.test.ts` from this provider. The existing auth suite exercises actual h3 handlers with synthetic GoTrue replies, including code verification, invitation denial, session races, PKCE callbacks, broker isolation and deletion. Run Chat's account identity and deletion component tests for the host handoff.

For an end-to-end signup check, use the disposable local CLI project and built Chat server described in the README. Keep all traffic on loopback. Use a new random address under `example.test` and a generated fixture password. Avoid seeding the identity through the admin API for this journey.

1. At phone width, choose **Create account** and submit the new address. On the CLI's auto-confirm profile verify that **Account** appears and `/api/auth/session` returns an authenticated Supabase identity with a workspace. Reload at desktop width and check that the workspace is unchanged.
2. Under **Account**, reject a wrong current password, change the password with the correct one, sign out and check that only the replacement works. Confirm a second tab locks after sign-out.
3. To exercise email delivery, use a disposable local project with confirmation enabled, both code templates and local Mailpit running. The default runner excludes Mailpit. Check that signup provides no session until the correct code is entered. Request a reset, reject an incorrect code, accept the mailed code once and confirm that signing in requires the new password.
4. Repeat with registration disabled and with an email-bound invite. Confirm an unrelated address cannot register and an existing user can sign in. Inspect only status codes, UI and session identity. Keep cookies, passwords, codes and links out of evidence.

The local mock tests do not establish hosted OAuth callback or email delivery behavior. Live provider credentials are unnecessary for these checks.
