# PostgreSQL backend

Follow the [setup guide](README.md) to select PostgreSQL as the SSR workspace and sync provider. Keep the database URL private. The application role owns the private `or3` schema. Do not expose it through the Supabase Data API. Migrations are append-only, run under a transaction lock and check their recorded digests. Back up an existing database before an upgrade.

## Shared services

- Set `OR3_LIMITS_STORAGE_PROVIDER=postgresql` to share the host's provider-backed fixed windows across workers. The key is hashed. PostgreSQL time determines the window and a single upsert checks and records a request. Stats are read-only. A database failure propagates to the caller. Routes using a separate in-process limiter keep their own policy.
- Set a stable server-only `OR3_PLUGIN_CONNECTION_SECRET` according to the Chat connection guide. The host encrypts plugin credentials and authorizes their use. PostgreSQL stores the sealed record against the internal user, workspace and plugin, rejects stale rotations and invalidates prior test evidence. Membership removal cascades to that member's connections.
- The asynchronous MCP inbox uses the same provider. Chat still requires the instance agents switch, a secret store, an HTTPS issuer and the relevant MCP provider settings. Invitations, test challenges, message ordering, tool decisions, alert claims and issuer compare-and-swap updates use database transactions. A claimed alert becomes uncertain before network dispatch. Membership removal or workspace deletion revokes its grants. Inbox messages and tool outputs are private application data. The offline transfer omits these grants, messages, plugin connections and limiter windows. Reconnect after replacement.
- Document previews recheck live workspace membership and the principal, use one bounded current post and omit Trash, nested nodes and attachments. Only direct heading and paragraph text is returned, up to 900 characters.
- See [Background jobs](JOBS.md) for restart and browser handoff behavior.

## Version changes

Each server opens a dedicated LISTEN session on demand while subscribers are present. Successful writes send a best-effort notification **after commit** on `or3_sync_v1`. Its payload is a workspace digest. Other database users with LISTEN access may observe activity. A hint only wakes the regular query, which verifies live membership and reads the committed history and head. Each viewer has its own authorization and last delivered version. Polling continues every three seconds if notifications are lost, unsupported or disabled. Closing the last subscription releases the listener.

Use a session connection for notifications. Port 6543 uses polling only. Set `OR3_POSTGRESQL_LISTEN=false` on all workers for other transaction poolers, or to disable publication and listening.

## History retention

The authenticated workspace owner can request a bounded pass through Chat's existing change-log GC endpoint. Use a retention window between one hour and 365 days. This is explicit maintenance. The host's automatic SQLite history scheduler does not run for PostgreSQL.

Each pass clears up to 1,000 superseded change bodies strictly older than the requested age and below the minimum acknowledged version for the current history. With no acknowledgements, it uses the workspace head. Dormant cursors can delay cleanup. Operation IDs, versions, fingerprints and the contiguous receipt ledger stay intact, including lost-ACK retries. Current winners, tombstones, retained file versions, active snapshot pointers, unverifiable bodies and pre-upgrade entries without independent digests remain pinned. Tombstone pruning is not supported. A pull behind a compacted body returns `requiresSnapshot` and the retained floor without advancing the cursor. Install a full snapshot and resume from its watermark.

## Unavailable records

New change rows record an independent identity and body digest. Pull and snapshot reads bound body allocation in SQL. A content fault with a trustworthy identity yields an unavailable marker only after PostgreSQL retains the original bytes in `or3.sync_evidence`. Healthy entries and markers share the page budget. Repeated reads of the same defect reuse its evidence UUID. The Chat gateway requires a matching `unavailable-v1` reader. Backup snapshots fail on a defect so that a partial export cannot appear complete.

Uncertain identity, revision coverage, notification ownership, missing source bodies or unverifiable legacy defects fail closed. If a winning change exceeds the read limit or its digest no longer matches, a push with `stored-record-v1` retains the rejected intent in `or3.push_holds` and returns `STORED_RECORD_UNAVAILABLE` with its evidence reference. A duplicate retry keeps the same hold. Healthy changes can still commit. Older writers receive an upgrade requirement. Repair never runs the held operation automatically. Review pending edits after repairing the winner. PostgreSQL text keys still cannot contain NUL. JSON payload values can contain escaped NUL.

### Operator review

Use only an authorized private operator session. Filter by the reported UUID, workspace and history. Inspect metadata before exporting any content. The following psql examples use operator-supplied variables and return no raw payload.

```sql
SELECT e.id, e.version, e.table_name, e.operation, e.reason, e.captured_at,
       e.resolved_at, octet_length(e.body) AS bytes, r.version AS winner,
       e.digest = sha256(convert_to(e.body,'UTF8')) AS evidence_intact,
       e.digest = sha256(convert_to(c.body,'UTF8')) AS same_source
FROM or3.sync_evidence e
JOIN or3.changes c ON c.workspace_id=e.workspace_id AND c.version=e.version
LEFT JOIN or3.records r ON r.workspace_id=e.workspace_id AND r.table_name=e.table_name AND r.pk=e.pk
WHERE e.workspace_id=:'workspace' AND e.history=:'history' AND e.id=:'reference';
```

For an authorized export, run this query through psql with output directed to an access-restricted local file. PostgreSQL COPY text escapes control characters. Protect that file like a database backup.

```sql
COPY (SELECT * FROM or3.sync_evidence
      WHERE workspace_id=:'workspace' AND history=:'history' AND id=:'reference')
TO STDOUT;
```

Revalidate the exported body against the matched host's `incomingRecordDefect('pull', record)`, its recorded digest and the current winner. Confirm the intended content independently. The source-only server helper `repairUnavailableRecord(db, event, evidenceRef, reviewedBatch)` in `src/runtime/server/sync-repair.ts` requires an authenticated workspace owner and one reviewed operation for the same history and key. Supply a fresh operation UUID and a strictly higher valid clock. It rechecks the source, uses the normal transactional writer and marks the evidence resolved together. If the revision already lost, it marks it superseded without overwriting the winner. A changed history, untrusted revision or failed write stops repair. There is no public repair endpoint or automatic replay. Keep the evidence for audit, including after snapshot expiry or history replacement.

## Verification

From a prepared source checkout run `node scripts/local-check.mjs --database-only` against the disposable fixture described in the setup guide. It exercises concurrent connections, frozen snapshots, retention, repair, membership checks, limiter contention and inbox transitions on synthetic records. It does not qualify an external MCP connector, hosted database or paid generation.
