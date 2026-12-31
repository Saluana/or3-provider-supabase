# OR3 Connect on local PostgreSQL

This provider implements Chat's server-side `ConnectStore` for the `postgresql` workspace backend. Chat supplies the authenticated workspace session, rate limits, encrypted envelopes, hashes, relay and lifecycle worker. Keep the database URL and Connect configuration on the server. The storage adapter does not provision a relay or enable Connect by itself.

## Integration

- Migration 2 applies the Connect schema after the workspace schema. The existing migrator handles checksums, schema privileges and row-level security.
- The PostgreSQL Nitro plugin calls `registerConnect(db)` with the workspace store’s lazy pool. This also works with replication disabled. Only select this store when PostgreSQL owns the users and workspaces.
- Use Chat's [Connect guide](https://github.com/Saluana/or3-chat/blob/or3-cloud/public/_documentation/cloud/or3-connect.md) for relay configuration. Keep Connect disabled on installations without a configured relay. Switching provider IDs does not copy pairing or relay state.

## Guarantees and limits

Both approval paths lock the account before counting provisioning, active and revoking computers. The default limit spans workspaces. A unique phrase lookup prevents two live requests from being approved with the same code. Membership is checked against the internal user ID and a live workspace. Chat grants Connect operations to roles with workspace read access. Computers are private to the approving account within that workspace.

A poll that starts delivery records the activation claim and a fixed redelivery deadline in one transaction. Replays never extend it. The maximum window is five minutes, and Chat requests one minute. Revocation clears access and pending delivery before relay cleanup. The control hash remains available for idempotent revocation until retention removes the row. Rotation requires the expected old ciphertext and an eligible state.

The worker claims due rows with `FOR UPDATE SKIP LOCKED`. Writes require the current unexpired claim and matching status. The worker can resume partial relay changes, retire unclaimed activations and reconcile computers whose membership was removed or workspace retired. External relay cleanup is asynchronous and depends on the worker running. Losing workspace access does not invalidate an already issued bearer credential at a remote host instantaneously.

Retention uses Chat's cutoffs and deletes at most 500 rows per table per call. It also removes unpolled requests after their expiry plus the retention interval. A retained computer survives deletion of its old authorization. All times are epoch milliseconds.

## Verification

Run `../or3-chat/node_modules/.bin/vitest run --maxWorkers=1 test/connect.test.ts` from the provider directory for the offline registration, validation and database error checks. These exercise startup and failure paths that the healthy disposable pool skips.

The disposable PostgreSQL journey calls `verifyConnect(db)` from `test/connect-checks.ts` after migration. Use a fresh isolated fixture with no concurrent lifecycle worker. The checks race approvals, claims, delivery and removal, exercise credential rotation, verify scope and membership loss, and check retention. They use synthetic metadata and opaque test strings. They do not verify a real relay, device client, hosted PostgreSQL or production deployment.
