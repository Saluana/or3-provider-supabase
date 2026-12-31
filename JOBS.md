# Local PostgreSQL background jobs

Enable SSR authentication and PostgreSQL sync as described in the [provider setup](README.md). For ordinary text chat and server tools, select the same database for background execution.

```dotenv
OR3_BACKGROUND_STREAMING_ENABLED=true
OR3_BACKGROUND_STREAMING_PROVIDER=postgresql
```

Supply a separate random server-only `OR3_BACKGROUND_ENCRYPTION_KEY` of at least 32 characters. Keep it stable across restarts and workers. The host encrypts the model credential before admission. Job rows still contain private prompts, checkpoints, tool output and generated content. Keep the database private and exclude worker rows from transfers or restores.

## What survives a restart

- The database serializes creation, scoped admission cancellation and capacity checks across pools. A Stop that arrives first leaves a ten-minute marker. A live worker can still save its buffered text as aborted.
- The worker can claim a chat only after its canonical admission. Expired leases can be reclaimed. Stale owners cannot append text, checkpoint or publish a terminal result. A started model request keeps its dispatch marker so the host can report an unknown outcome without repeating a potentially billable request.
- The worker saves the terminal response and pending history phase together. The host retries delivery separately. Ordinary sync and generation writes lock the same workspace and use the same contiguous version log. Delivery preserves newer assistant revisions and tombstones. Receipts survive cleanup, including superseded generations.
- The history reader checks current workspace access and resolves legacy project membership. Server execution requires an ordinary non-project thread. Tool output uses call-bound workspace KV chunks. Missing or corrupt chunks fail verification. Replays cannot restore deleted chunks.

The host controls inactivity and completed-job retention. Only terminal rows with committed or superseded history are eligible for removal. Pending delivery blocks graceful drain. Permanently blocked rows and generation receipts remain for review and can accumulate. History delivery cannot commit a record larger than the sync payload limit. Project ownership checks scan legacy project memberships in batches, which can be costly for large workspaces.

Workflow state can be saved and polled, but workflow execution does not resume after a process exit. Browser tool handoff, background media and durable delegation are unavailable. The host uses its foreground path for requests that need browser-only tools. This provider supplies persistence and recovery hooks. It does not start a second worker service.

## Verification

From a prepared source checkout, run `../or3-chat/node_modules/.bin/vitest run --no-cache --maxWorkers=1 test/jobs.test.ts` for registration and validation checks. Run `node scripts/local-check.mjs --database-only` on a disposable local Supabase fixture for the PostgreSQL checks. The fixture uses synthetic identities and terminal snapshots with the real host history reconciler. It exercises contention, authorization, lease recovery, cancellation, ordered delivery, tool artifacts, rollback and receipt replay after cleanup. It does not contact a model or test browser streaming.
