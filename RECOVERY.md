# Recover a local PostgreSQL workspace store

Run from the prepared provider **source checkout** beside the matching Chat checkout, using Node 24.22.1. The commands use the provider's installed PostgreSQL driver and the shared local endpoint and migration contracts. This is an offline, local operator tool for the four current OR3 migrations. The managed Cloud restore command still targets SQLite.

## Decide whether this backup is sufficient

- Stop writers and workers, including Storage uploads, and keep the source intact. Use a trusted local host, private archive directory on encrypted storage and separate protected record of the printed SHA-256. The archive contains readable private data, permissions and invitation hashes. The digest detects changes only when obtained independently. Never use an untrusted archive or regenerate a missing digest from it.
- Back up the identity authority separately. Preserve the original provider and subject IDs. Supabase Auth accounts, passwords, Basic Auth data, secrets and sessions are outside this backup. Restore verifies every Supabase subject through the local Auth admin API, including email confirmation. A different ID for the same email fails. For Basic Auth, independently confirm the matching authority and append `--basic-auth-preserved` to restore. This flag is an operator assertion. Unknown identity providers fail.
- Only completed jobs with committed or superseded history can transfer. The export strips dispatch credentials. Active or blocked jobs, unsettled generation receipts, pending or claimed webhook deliveries, active Connect resources and pending inbox requests block backup. Settled webhook history transfers with its registration disabled. Preserve the encryption key separately and review each endpoint before reactivation. Connect credentials, MCP grants and conversations, plugin connections and rate windows are omitted. Reauthorize those integrations separately. Do not clear these stores to bypass the guard. Keep a separate complete backup if you use those features.
- Use `--supabase` for private originals. The tool requires a dedicated private bucket without client policies. It archives consumed Supabase originals, including retained Trash, deleted workspaces and unpublished receipts. It verifies the workspace namespace, SHA-256, size up to 50 MiB and published size markers. A consumed but unpublished original stays private without a marker, unless another receipt already published the same object. A charge recorded before a failed PUT can lack bytes. The manifest records the count and digest of these unpublished omissions. It also binds the number of archived originals. Missing published bytes or markers fail the backup. The tool separately indexes and verifies private `or3-template/` media up to 25 MiB per file. Keep the corresponding publication records. Unconsumed uploads, the direct-transfer staging prefix and unrelated bucket contents are outside the archive. Mixed or other consumed storage backends fail. Use `--database-only` only when there are no consumed originals.
- Retain any external systems separately. The tool restores the OR3 schema's application data only. It does not restore PostgreSQL roles, unrelated schemas, Storage policies, Supabase Auth or the entire Supabase project.

## Back up

Use the source's server-side environment. Set `OR3_POSTGRES_DATABASE_URL` to the direct local URL with an explicit user, port and database. For Storage, set `OR3_SUPABASE_URL`, `OR3_SUPABASE_SERVICE_ROLE_KEY` and `OR3_SUPABASE_BUCKET`. Use literal `127.0.0.1` endpoints without query parameters or fragments. Keep credentials out of command arguments and logs. Supply a **new** output path whose parent already exists.

```sh
node scripts/recovery.mjs backup --supabase "$NEW_ARCHIVE"
```

The tool streams PostgreSQL COPY text from one repeatable-read snapshot. It preserves memberships, identifiers, invitations, settings, grants, canonical records, ordered change receipts and remaining bodies, unavailable-record evidence and held writes, replay fingerprints, tombstones, terminal generation receipts, cancellation records and quota reservations. It writes the manifest last and prints its digest on success. A partial directory without a successful receipt is unusable. Start again at a different new path.

## Restore and verify

1. Prepare a separate fresh local PostgreSQL database with the same provider's migrations applied and **no OR3 rows except migration receipts**. The fixture below uses `createDatabase(url).ready()` before running restore. Keep the application and all workers stopped. Verify the target database, matching identity authority and a **new, unused** bucket name. Set the same environment variables for the target. Supabase identities require the target local API URL and service key even in database-only mode.
2. Use the original mode and the independently saved digest. For a Basic Auth store add the assertion flag described above.

```sh
node scripts/recovery.mjs restore --supabase "$ARCHIVE" "$SAVED_SHA256"
```

3. Check the restored users, memberships, settings, workspace heads, live records, Trash, exact downloads and quotas before allowing client connections. Confirm current access rights and invitations independently, since later revocations may be absent from a historical backup. Every workspace gets a new history UUID. Device cursors, snapshots and continuation tokens are excluded. Old clients must bootstrap again. Preserve pending edits and resolve any recovery prompts before reconnecting.
4. On failure, keep the original database and archive. PostgreSQL writes are enclosed in one transaction with exclusive locks, and no existing bucket is reused. Storage and PostgreSQL have no shared transaction. A failure may leave a new private bucket or an uncertain commit. Quarantine that target, inspect it offline, and retry only with another fresh database and bucket. No automatic compensation deletes or overwrites data. To roll back before accepting writes, reconnect to the untouched source and its original authority and bucket.

## Automatic housekeeping

With PostgreSQL sync or PostgreSQL rate limits selected, the registration starts an hourly non-overlapping pass and drains it on shutdown. Validation mode skips it. A pass locks at most 32 expired snapshots, 256 expired unconsumed reservations and 4,096 expired limiter windows, skipping busy rows. Snapshot items expire with their parent. Consumed charges, unpublished receipts, history, tombstones, device cursors and physical objects remain intact. Explicit history compaction and private staging expiry have separate policies.

## Reproduce the local proof

Use Docker Desktop and the local Supabase CLI 3.8 JSONC format. From this directory leave ports 58671–58680 free and run the following command. Set `SUPABASE_CLI` to the absolute executable path if needed.

```sh
node ../or3-chat/scripts/compute/heavy-lock.mjs -- node scripts/recovery-check.mjs
```

The runner starts its own short, random project, creates four empty databases and uses synthetic identities and originals. It exercises a migration-2 archive import, both storage modes, damaged data, refusal of occupied targets, bounded expiry, stale clients, replay, live and retained bytes, and unpublished originals. The fixture uses a simulated Basic Auth subject and creates a confirmed synthetic user in local Supabase Auth. After database restore it signs in through that same local authority and verifies the original OR3 identity and workspace. A separate fixture checks missing and unconfirmed IDs. The runner stops only its disposable project and checks for remaining labelled containers, volumes and networks. On interruption inspect only the printed project ID.
