# PostgreSQL webhooks

When webhooks are enabled, the PostgreSQL workspace provider registers OR3's server-side `WebhookStore` under `postgresql`. It uses the same private schema and connection pool as the workspace store. Registration is independent of the sync transfer switch. The host starts the dispatcher only when SSR auth and webhooks are enabled and an encryption key is configured. See the [OR3 webhook guide](https://github.com/Saluana/or3-chat/blob/or3-cloud/public/_documentation/cloud/webhooks.md) for host settings, event types and delivery policy.

## Persistence and dispatch

- The host validates destinations, encrypts signing secrets and checks current user membership before enqueue and delivery. PostgreSQL stores the ciphertext, registration filters, request JSON and delivery results. Treat the database and its backups as sensitive. Request bodies and response excerpts can contain workspace data.
- The `atomic-v1` registration check serializes creation per user and workspace. Admin registrations share one quota across all workspace filters. Disabled registrations still count. Changing a URL resets health. Deleting a registration cascades to its delivery rows.
- With an active runtime, sync push reads prior record existence under the workspace lock. It emits OR3 system hooks in batch order after commit for newly applied changes only. Replays, losing revisions, rejected writes and rolled-back transactions produce no hooks. The host bridge handles subscription matching, private notification filtering and payload formatting.
- Each poll uses `FOR UPDATE SKIP LOCKED` to claim due rows in a single statement. A stale claim can return to pending. Cancellation and terminal outcomes prevent late retries from reopening a delivery. Cleanup uses the original creation time even after retries.

The sync commit and host enqueue are separate operations. An interruption between them can lose an event. After enqueue, a crash after a receiver accepts a request but before settlement can cause a repeat. Receivers should deduplicate by event ID. The host update contract carries a log ID without a claim token, so a worker that resumes after its lease expires can race the replacement until the row settles.

## Local verification

The [disposable database journey](test/postgres.test.ts) calls [verifyWebhooks](test/webhook-checks.ts) after applying the webhook migration. This check uses synthetic registrations and observes the hook boundary with an in-process listener. It never sends HTTP requests. Run the provider's [local checks](README.md) against a fresh disposable project only.

These checks exercise simultaneous registration attempts, scoped routing, independent claims while another transaction locks the oldest row, stale recovery, explicit nulls, terminal state, retention and cascade deletion. A separate connection reads the committed sync head during the hook callback. Mock stores cannot expose PostgreSQL lock contention or uncommitted visibility. This fixture does not qualify outbound delivery, live receivers or restart timing.
