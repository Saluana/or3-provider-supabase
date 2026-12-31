# OR3 local Supabase provider

One experimental Nuxt module for [OR3 Chat](https://github.com/Saluana/or3-chat). Select PostgreSQL, Supabase Auth and Supabase Storage independently. The module accepts only loopback endpoints. Use it with disposable local data.

**Source installation only.** This repository is public. The package is unpublished on npm and has `private: true` to prevent accidental publication. It requires a Chat checkout with the PostgreSQL and Supabase host integration. Before running the checks, confirm that Chat contains `shared/cloud/local-provider-config.ts` and `scripts/providers/check.mjs`.

| Role | Selection | Server settings |
| --- | --- | --- |
| Workspace store and SSR sync | `OR3_SYNC_PROVIDER=postgresql` | `OR3_POSTGRES_DATABASE_URL` |
| Email and password | `OR3_AUTH_PROVIDER=supabase` | `OR3_SUPABASE_URL`, `OR3_SUPABASE_ANON_KEY` |
| Private object storage | `NUXT_PUBLIC_STORAGE_PROVIDER=supabase` | `OR3_SUPABASE_URL`, `OR3_SUPABASE_SERVICE_ROLE_KEY`, `OR3_SUPABASE_BUCKET` |

Use the direct local PostgreSQL URL. The store needs schema creation rights and migrates its private `or3` schema on first use. It works with Basic Auth and filesystem storage without API settings. The two Supabase API roles also work with SQLite. Sync transfer can be disabled while retaining workspace provisioning. File storage needs an active compatible sync gateway.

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

For a source installation, run the Chat custom source wizard with the built sibling present. It installs `file:../or3-provider-supabase` once. To check the packaged files in a disposable Chat checkout instead, run the following from this directory. The install changes that checkout's manifest and lockfile. Keep the standard Basic Auth, SQLite and filesystem modules in its generated metadata for the mixed HTTP tests.

```sh
npm pack --ignore-scripts
cd ../or3-chat
bun add ../or3-provider-supabase/or3-provider-supabase-0.0.0-local.tgz
SSR_AUTH_ENABLED=true OR3_AUTH_PROVIDER=supabase OR3_SYNC_PROVIDER=postgresql \
  NUXT_PUBLIC_STORAGE_PROVIDER=supabase OR3_CLOUD_SYNC_ENABLED=true \
  OR3_CLOUD_STORAGE_ENABLED=true OR3_AUTH_REGISTRATION_MODE=open \
  OR3_AUTH_LOCK_PAGE_ENABLED=true OR3_STRICT_CONFIG=true NUXT_SECRETS_PROVIDER='' \
  node scripts/compute/heavy-lock.mjs -- bun run build
cd ../or3-provider-supabase
bun run test:local
```

The final command needs Docker and the local Supabase CLI (tested with 3.8.0 and its JSONC project format). Set `SUPABASE_CLI` to an absolute executable path if necessary. Leave ports 58370–58388 free. The runner generates a temporary project ID, starts local services, checks the loopback endpoints, obtains keys in memory, seeds only synthetic users and a private bucket, then stops that project with its disposable volumes. It requires no login or link. On interruption, check the project ID printed by the runner before stopping **only** that project.

The database tests exercise concurrent migration, workspace admission, push ordering, replay, snapshots, cursor limits and quota races against PostgreSQL. Run `node scripts/local-check.mjs --database-only` for this subset.

The HTTP tests run all eight combinations of Supabase Auth or Basic Auth, PostgreSQL or SQLite, and Supabase Storage or filesystem storage against the built Nitro server. Each configuration omits the unused credentials.

Each run checks password sessions, refresh, upload integrity, commit replay, metadata sync, download, workspace export and access checks. Run `bun run test:browser` with Chat’s Playwright Chromium installed to add mobile sign-in, desktop reload after removing the access cookie, two-tab sync, file transfers and sign-out. The full server fixture also enables jobs and webhooks on a separate empty database to check lookups without contacting models or receivers.

Run `node ../or3-chat/scripts/compute/heavy-lock.mjs -- bun run test:recovery` separately for offline recovery into empty local targets. All checks use synthetic fixtures.

## Optional stores and recovery

Migration 2 adds [background text jobs](JOBS.md), [Connect persistence](CONNECT.md) and [webhooks](WEBHOOKS.md). Jobs require enabled PostgreSQL sync. Connect requires PostgreSQL workspaces. See the [offline recovery guide](RECOVERY.md) before enabling optional stores. Recovery requires a separate preserved identity authority and rejects populated jobs, Connect, webhooks, unsettled generations and mixed stored originals. It restores into empty targets and rotates sync history. Preserve a separate pre-upgrade database for rollback.

## Limits and rollback

Use disposable data. The server verifies confirmed users with local Auth. There is no signup, OAuth or password reset UI. Use a private bucket without client access policies. The server limits simultaneous verification to four operations per process, buffers up to 50 MiB per file, and accepts SHA-256 originals. The append-only log, receipts and consumed upload charges are retained, including ambiguous failed writes. There is no physical object cleanup, immutable generation support, managed restore, account erasure, direct sync or inbox here. Only expired unused intents and snapshots are automatically removed by the provider.

Restore the previous source settings, generated module list and package selection, then rebuild and restart. Changing roles does not move data or rewrite identities. Never reuse an existing database or bucket to test a switch. The matching Chat checkout includes a setup guide at `public/_documentation/cloud/provider-supabase.md`.
