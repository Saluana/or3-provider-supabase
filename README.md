# OR3 PostgreSQL and Supabase provider

One experimental Nuxt module for [OR3 Chat](https://github.com/Saluana/or3-chat). Select PostgreSQL, Supabase Auth and Supabase Storage independently. The default connection mode accepts loopback endpoints only. The integration suite uses disposable local data. Verified TLS connections are opt-in and have not been qualified against a hosted project.

## Install in OR3 Chat

Use a [compatible Chat checkout](https://github.com/Saluana/or3-chat/commit/f41969d81ad20c989aa6704b560cb0361767f751) with the PostgreSQL and Supabase host integration. From the Chat directory, run the following command or select the roles in the custom source wizard.

```sh
bun add --exact or3-provider-supabase@0.1.0
```

Set the provider choices before building Chat. Enable server authentication with `SSR_AUTH_ENABLED=true` and select the roles below. For sync transfer set `OR3_CLOUD_SYNC_ENABLED=true`. For file transfers also set `OR3_CLOUD_STORAGE_ENABLED=true`. Supply credentials only on the server. This module depends on OR3 host contracts and is intended for source installations. The managed Cloud image does not include it. The recovery scripts and test fixtures require the matching provider source checkout.

| Role | Selection | Server settings |
| --- | --- | --- |
| Workspace store and SSR sync | `OR3_SYNC_PROVIDER=postgresql` | `OR3_POSTGRES_DATABASE_URL` |
| Email, password and OAuth | `OR3_AUTH_PROVIDER=supabase` | `OR3_SUPABASE_URL`, `OR3_SUPABASE_ANON_KEY` |
| Private object storage | `NUXT_PUBLIC_STORAGE_PROVIDER=supabase` | `OR3_SUPABASE_URL`, `OR3_SUPABASE_SERVICE_ROLE_KEY`, `OR3_SUPABASE_BUCKET` |

Use the direct local PostgreSQL URL. The store needs schema creation rights and migrates its private `or3` schema on first use. It works with Basic Auth and filesystem storage without API settings. The two Supabase API roles also work with SQLite. Sync transfer can be disabled while retaining workspace provisioning. File storage needs an active compatible sync gateway.

## Configure the selected roles

- [Auth](AUTH.md) provides registration, email confirmation, sign-in, password recovery, password changes and an account menu. Set `OR3_SUPABASE_OAUTH_PROVIDERS=google,github` to show those buttons after configuring the providers and callback allowlist. Leave it unset for email alone. Configure confirmation and recovery templates to include `{{ .Token }}`.
- [PostgreSQL](POSTGRESQL.md) supplies workspaces, sync, document previews, history maintenance and recovery evidence. It can also persist shared limits, plugin connections and the MCP inbox. The database role works without the Supabase API.
- [Storage](STORAGE.md) supports gateway transfers, verified direct staging, signed attachment downloads, private template media and usage reporting. Use a dedicated private bucket with no client access policies. The gateway treats bucket failures during downloads as retryable and verifies bucket availability before reporting a missing object. Direct uploads recheck the bucket limit after verifying staged bytes and before consuming the reservation. Set `OR3_SUPABASE_STORAGE_TRANSFERS=direct` only after reviewing bearer URL lifetimes, CORS and quota constraints.
- Refresh the provider cards in Chat's administration dashboard to probe Auth settings, database migration receipts or private bucket access. A database that has never opened its pool reports unknown until its first normal request.

### TLS endpoints

The source wizard exposes two independent modes. Set `OR3_SUPABASE_CONNECTION=tls` for an HTTPS API origin with no path or embedded credentials. Set `OR3_POSTGRES_CONNECTION=tls` for a PostgreSQL URL containing a URL-encoded username, password, DNS host and database name. Omit driver options, fragments and query strings. The driver requires certificate verification and a matching server name. Supply the trusted CA chain to Node before startup when using a private CA. Never disable verification. Use an HTTPS Chat origin and keep all keys outside the browser and image.

Use the default `local` for a loopback fixture. The verification and offline recovery tools stay restricted to local projects regardless of runtime configuration. See the [source container recipe](https://github.com/Saluana/or3-provider-supabase/blob/v0.1.0/deploy/README.md) for an optional standalone runtime. There is no managed Cloud release profile.

## Build and check

Use Node 24 and Bun. Install Chat's dependencies and prepare its Nuxt types first. From the directory containing `or3-chat`, clone the provider beside it. The tests and type checks share Chat's compiler, Vitest and Nuxt declarations.

```sh
git clone https://github.com/Saluana/or3-provider-supabase.git
cd or3-provider-supabase
bun install --frozen-lockfile --omit peer --ignore-scripts
bun run build
bun run test
node ../or3-chat/scripts/compute/heavy-lock.mjs -- bun run type-check
```

For local development, run the Chat custom source wizard with the built sibling present. It installs `file:../or3-provider-supabase` once. To check the packaged files in a disposable Chat checkout instead, run the following from this directory. The install changes that checkout's manifest and lockfile. Keep the standard Basic Auth, SQLite and filesystem modules in its generated metadata for the mixed HTTP tests.

```sh
npm pack
cd ../or3-chat
bun add ../or3-provider-supabase/or3-provider-supabase-0.1.0.tgz
SSR_AUTH_ENABLED=true OR3_AUTH_PROVIDER=supabase OR3_SYNC_PROVIDER=postgresql \
  NUXT_PUBLIC_STORAGE_PROVIDER=supabase OR3_CLOUD_SYNC_ENABLED=true \
  OR3_CLOUD_STORAGE_ENABLED=true OR3_AUTH_REGISTRATION_MODE=open \
  OR3_AUTH_LOCK_PAGE_ENABLED=true OR3_STRICT_CONFIG=true NUXT_SECRETS_PROVIDER='' \
  node scripts/compute/heavy-lock.mjs -- bun run build
cd ../or3-provider-supabase
bun run test:local
```

The final command needs Docker and the local Supabase CLI (tested with 3.8.0 and its JSONC project format). Set `SUPABASE_CLI` to an absolute executable path if necessary. Leave ports 58470–58488 free. The runner generates a temporary project ID, starts local services, checks the loopback endpoints, obtains keys in memory, seeds only synthetic users and a private bucket, then stops that project with its disposable volumes. It requires no login or link. On interruption, check the project ID printed by the runner before stopping **only** that project.

The database tests exercise concurrent migration, workspace admission, push ordering, replay, snapshots, cursor limits and quota races against PostgreSQL. Run `node scripts/local-check.mjs --database-only` for this subset.

The HTTP tests run all eight combinations of Supabase Auth or Basic Auth, PostgreSQL or SQLite, and Supabase Storage or filesystem storage against the built Nitro server. Each configuration omits the unused credentials.

Each run checks password sessions, refresh, upload integrity, commit replay, metadata sync, download, workspace export and access checks. Run `bun run test:browser` with Chat’s Playwright Chromium installed to add mobile sign-in, desktop reload after removing the access cookie, two-tab sync, file transfers and sign-out. The full server fixture also enables jobs and webhooks on a separate empty database to check lookups without contacting models or receivers.

Run `node ../or3-chat/scripts/compute/heavy-lock.mjs -- bun run test:recovery` separately for offline recovery into empty local targets. All checks use synthetic fixtures.

## Optional stores and recovery

The four migrations cover the workspace and sync schema, [background jobs](JOBS.md), [Connect persistence](CONNECT.md), [webhooks](WEBHOOKS.md), shared services, unavailable-record evidence and held writes. The migration lock serializes startup. Recorded versions and checksums must match. Back up before upgrading. Jobs require enabled PostgreSQL sync. Connect requires PostgreSQL workspaces.

Use the [offline recovery guide](RECOVERY.md) for the local archive and restore procedure. Preserve the original identity authority independently. Backup refuses work that could execute again or reactivate access. Restore requires an empty migrated database and a fresh private bucket, rotates sync history and leaves restored webhooks disabled.

## Qualification and rollback

Run `node ../or3-chat/scripts/compute/heavy-lock.mjs -- node scripts/local-check.mjs --smoke --browser` for the short Auth, signed transfer and browser path. The full browser suite also exercises all eight combinations. Both use local confirmation and reset codes without contacting an email service. OAuth testing stops before redirecting to Google or GitHub. A passing fixture is specific to the tested build and machine.

The managed updater, immutable generations, physical cleanup of canonical originals, erasure on PostgreSQL, direct browser database access, durable server delegation, project-bound server execution and resuming workflows after a crash remain outside the supported scope. Background media and tool tests cover persistence and authorization with synthetic calls. No live model, hosted identity provider or remote relay is exercised.

To roll back, stop the new workers, return to the previous build, settings, module metadata and coordinated pre-upgrade stores, then verify identity, membership, sync and file reads. Changing a role does not migrate existing data or undo schema changes.
