# Private Supabase Storage

Select `NUXT_PUBLIC_STORAGE_PROVIDER=supabase` with authentication, cloud storage and a compatible active sync gateway. Supply `OR3_SUPABASE_URL`, `OR3_SUPABASE_BUCKET` and the server-only `OR3_SUPABASE_SERVICE_ROLE_KEY` as described in the README. Use a dedicated private bucket with no client read, write, list, overwrite or delete policies. The adapter checks the bucket's private flag. Operators must check the policies separately.

## Choose a transfer mode

`OR3_SUPABASE_STORAGE_TRANSFERS=standard` is the default. The browser uses the authenticated OR3 gateway. Grants bind the account, workspace, operation, storage identity, sync backend, expiry and configured bucket. Standard downloads recheck live metadata and membership after verifying the content. Keep this mode when links must stop working as soon as membership changes.

Set `OR3_SUPABASE_STORAGE_TRANSFERS=direct` on the server to opt into signed transfers. Restart the server after a change. The browser must be able to reach the configured Storage API. Permit its origin in the application's connection policy and configure CORS for GET, PUT, Content-Type and X-Upsert. Do not send application cookies, service credentials or referrers to the signed URL. Keep signed URLs, query strings, grants and intent IDs out of logs.

- A direct upload needs a sync gateway with reservations, an explicit bucket `file_size_limit` between 1 and 52,428,800 bytes, and no configured hard workspace quota. Otherwise the gateway handles the PUT. The bucket must accept octet-stream uploads. Use a bucket limit no larger than the maximum scratch file you can tolerate.
- The client PUTs to a random key under `or3-staging/`. A native signed upload URL can outlive the OR3 grant. Budget for the Supabase upload token lifetime independently of the five-minute default OR3 commit deadline, which is capped at 15 minutes. A holder can submit arbitrary bytes up to the bucket limit to that staging key. Only verified bytes can be published. Staging costs can exceed the declared file size.
- Commit authenticates the original writer, checks the signed intent, streams the staged bytes through exact length and SHA-256 checks, consumes the reservation, and writes the verified bytes under a workspace-specific digest without overwriting an existing object. It verifies the stored original before publication. PostgreSQL also requires a matching published receipt before accepting linked metadata. The server still transfers bytes to and from Storage during promotion. Direct upload moves the browser PUT off the application server and can increase internal Storage traffic.
- A direct attachment GET requires a commit marker, exact live storage identity and current access. The bearer URL is usable by anyone holding it until expiration, at most 60 seconds after signing, even if membership is revoked. The transfer queue verifies the downloaded hash before use. Inline responses, fresh content proofs, chat reads and backups stay on the server. Backups can include retained Trash.

For both modes the host file policy, 50 MiB provider limit and bucket limit apply. OR3 checks an explicit bucket size limit before reserving quota and again before writing the original. Four simultaneous verification operations are admitted per server process. Proof-only reads hash and discard chunks. Uploads and verified reads over 1 MiB use a private, immediately unlinked temporary file. Provide writable local temporary space and a filesystem that supports unlinking open files. Reserve space for slow downloads still being served. The host's template and workspace artwork store uses separate random IDs under `or3-template/`, verifies SHA-256 on read and buffers up to 25 MiB per asset. The host selects assets to retire.

## Observe and recover

Use **Admin → System → Storage usage** as an owner. The read-only observation covers active metadata, retained metadata, unexpired reservations and up to 10,000 objects under the selected workspace's canonical prefix, including publication markers. Look for incomplete results in the report. Concurrent changes can affect pagination. This excludes staging and template assets and cannot determine billed capacity, quota headroom or eligibility for deletion. Refresh provider status to check private bucket access.

If the private bucket lookup fails or an object request reports a missing bucket, OR3 reports storage as unavailable (503) so downloads can retry. When an object returns an ambiguous 404, OR3 checks the private bucket again before reporting a missing file. Check the configured bucket if this persists.

Retry an uncertain commit with the same intent, exact metadata and original account before expiry. After expiry, keep the original locally and obtain a fresh grant. Existing bytes must match before replay can succeed. On a mismatch, preserve the bucket and database and investigate before restoring from a verified backup. Never overwrite the object or clear a receipt to force publication. See [recovery](RECOVERY.md) for archive scope. Staging objects are temporary and cannot establish a published original. Preserve template assets with their matching publication records when moving a deployment.

Direct mode scans up to 10,000 staged objects (250 per page) every 15 minutes. Only correctly named scratch objects whose issue time and Storage creation time are both older than 24 hours qualify. This is best effort and can lag under load. It stops when direct mode is disabled. Reverting to standard mode leaves canonical keys unchanged and does not revoke existing bearer links.

Canonical originals, publication markers and consumed quota charges are retained. There is no qualified immutable generation coordinator or atomic deletion barrier for this pair. Generation restores, physical cleanup of workspace originals and destructive GC remain disabled. No schema migration is required for transfer mode changes.

## Focused checks

Run `bun run test test/storage.test.ts` in the provider directory. The synthetic fixture exercises the real gateway handlers with simulated Storage responses. Run `bun run test app/core/storage/__tests__/transfer-queue.test.ts` from Chat to check cookie and redirect handling. Use the README's disposable local CLI journey to verify the actual Storage HTTP contract before enabling direct mode.
