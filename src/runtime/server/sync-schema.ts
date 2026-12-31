// The version log is also the receipt ledger. A snapshot pins immutable version
// numbers, not a copy of every document. Do not prune the log without a
// retention contract covering both receipts and active snapshot references.
export const syncSchema = `
CREATE TABLE or3.changes (
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    op_id text NOT NULL,
    fingerprint text NOT NULL,
    body text NOT NULL,
    body_bytes integer GENERATED ALWAYS AS (octet_length(body)) STORED,
    owner_id text,
    created_at bigint NOT NULL,
    PRIMARY KEY (workspace_id, version),
    UNIQUE (workspace_id, op_id)
);
CREATE TABLE or3.records (
    workspace_id text NOT NULL,
    table_name text NOT NULL,
    pk text NOT NULL,
    key_digest bytea NOT NULL,
    version bigint NOT NULL,
    payload_version bigint,
    revision jsonb NOT NULL,
    payload jsonb,
    deleted boolean NOT NULL,
    updated_at bigint NOT NULL,
    owner_id text,
    PRIMARY KEY (workspace_id, table_name, key_digest),
    FOREIGN KEY (workspace_id, version) REFERENCES or3.changes,
    FOREIGN KEY (workspace_id, payload_version) REFERENCES or3.changes,
    CHECK ((table_name = 'notifications') = (owner_id IS NOT NULL))
);
CREATE TABLE or3.device_cursors (
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    user_id text NOT NULL,
    device_id text NOT NULL,
    history text NOT NULL,
    version bigint NOT NULL,
    PRIMARY KEY (workspace_id, user_id, device_id)
);
CREATE TABLE or3.snapshots (
    id uuid PRIMARY KEY,
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    user_id text NOT NULL,
    history text NOT NULL,
    watermark bigint NOT NULL,
    item_count bigint NOT NULL DEFAULT 0,
    selection text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour'
);
CREATE INDEX snapshots_expiry ON or3.snapshots (expires_at);
CREATE TABLE or3.snapshot_items (
    snapshot_id uuid NOT NULL REFERENCES or3.snapshots(id) ON DELETE CASCADE,
    position bigint NOT NULL,
    token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    version bigint NOT NULL,
    retained_version bigint,
    PRIMARY KEY (snapshot_id, position)
);
`;
