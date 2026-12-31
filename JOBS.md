# PostgreSQL background jobs

Enable SSR authentication and PostgreSQL sync as described in the [provider setup](README.md). Select the same database for background execution.

```dotenv
OR3_BACKGROUND_STREAMING_ENABLED=true
OR3_BACKGROUND_STREAMING_PROVIDER=postgresql
```

Supply a separate random server-only `OR3_BACKGROUND_ENCRYPTION_KEY` of at least 32 characters. Keep it stable across restarts and workers. The host encrypts the model credential before admission. Job rows still contain private prompts, checkpoints, tool output and generated content. Keep the database private. Follow the [recovery guide](RECOVERY.md) for restrictions on transferring terminal rows and removing dispatch credentials.

## What survives a restart

- The database serializes creation, scoped admission cancellation and capacity checks across pools. A Stop that arrives first leaves a ten-minute marker. A live worker can still save its buffered text as aborted.
- The worker can claim a chat only after its canonical admission. Expired leases can be reclaimed. Stale owners cannot append text, checkpoint or publish a terminal result. A started model request keeps its dispatch marker so the host can report an unknown outcome without repeating a potentially billable request.
- The worker saves the terminal response and pending history phase together. The host retries delivery separately. Ordinary sync and generation writes lock the same workspace and use the same contiguous version log. Delivery preserves newer assistant revisions and tombstones. Receipts survive cleanup, including superseded generations.
- The history reader checks current workspace access and resolves legacy project membership. Server execution requires an ordinary non-project thread. Tool output uses call-bound workspace KV chunks. Missing or corrupt chunks fail verification. Replays cannot restore deleted chunks.

The host controls inactivity and completed-job retention. Only terminal rows with committed or superseded history are eligible for removal. Pending delivery blocks graceful drain. Permanently blocked rows and generation receipts remain for review and can accumulate. History delivery cannot commit a record larger than the sync payload limit. Project ownership checks scan legacy project memberships in batches, which can be costly for large workspaces.

## Browser tools and media

A worker can park a tool checkpoint for the browser. Parking clears its lease and prevents another worker from dispatching the model. A browser claim binds the user, workspace, job, thread, assistant, call, arguments and reviewed definition. Only the live claim can settle once. Settlement and the next runnable checkpoint commit together. A restarted server can reload the parked call. The originating browser must still execute the tool. A parked call continues to count toward capacity, inactivity timeout and graceful shutdown.

Background media uses Chat's admitted package bindings, credential fingerprint, storage provider and history incarnation. Admission checks the provider account against the internal user. Checkpoints preserve the original media identity. The host rechecks the account, model policy, package, workspace and storage before dispatch or file publication. Enable a compatible storage provider and the relevant media tools in Chat. No model or media request is included in the fixture.

Browser-managed delegation can use the browser tool path when Chat offers it. Durable server-owned parent/child delegation remains disabled. Project-bound execution requires the browser because Chat does not expose server-side project settings. Workflow state can be saved and polled, but a workflow does not resume after process exit. The provider does not start a separate worker service.

## Verification

From a prepared source checkout, run `../or3-chat/node_modules/.bin/vitest run --no-cache --maxWorkers=1 test/jobs.test.ts` for registration and validation checks. Run `node scripts/local-check.mjs --database-only` on a disposable local Supabase fixture for the PostgreSQL checks. The fixture uses synthetic identities and terminal snapshots with the real host history reconciler. It exercises contention, authorization, lease recovery, cancellation, ordered delivery, tool artifacts, concurrent browser claims and settlement, media identity changes, rollback and receipt replay after cleanup. It does not contact a model or test browser streaming.
