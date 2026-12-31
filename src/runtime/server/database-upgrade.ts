// Appended to migration 3. Existing receipts and snapshot pointers stay valid.
export const databaseUpgradeSchema = `
CREATE TABLE or3.plugin_connections (
    id text PRIMARY KEY,
    owner_id text NOT NULL,
    workspace_id text NOT NULL,
    plugin_id text NOT NULL,
    revision bigint NOT NULL,
    document json NOT NULL,
    evidence json,
    checked_at bigint,
    FOREIGN KEY (workspace_id, owner_id) REFERENCES or3.members ON DELETE CASCADE
);
CREATE INDEX plugin_connections_owner ON or3.plugin_connections (owner_id, workspace_id, plugin_id);
CREATE TABLE or3.rate_limits (
    digest bytea PRIMARY KEY,
    hits bigint NOT NULL,
    expires bigint NOT NULL
);
CREATE INDEX rate_limits_expiry ON or3.rate_limits (expires);

CREATE TABLE or3.mcp_grants (
    id text PRIMARY KEY, owner text NOT NULL REFERENCES or3.users(id),
    workspace text NOT NULL REFERENCES or3.workspaces(id), name text NOT NULL,
    generation bigint NOT NULL, status text NOT NULL DEFAULT 'pending',
    digest text UNIQUE, binding text UNIQUE, challenge text, created bigint NOT NULL,
    expires bigint NOT NULL, ready integer NOT NULL DEFAULT 0,
    sequence bigint NOT NULL DEFAULT 0, epoch bigint NOT NULL DEFAULT 0,
    tools text NOT NULL DEFAULT '[]'
);
CREATE INDEX mcp_owner ON or3.mcp_grants (owner, workspace);
CREATE TABLE or3.mcp_turns (
    request text PRIMARY KEY, agent text NOT NULL REFERENCES or3.mcp_grants ON DELETE CASCADE,
    client text NOT NULL, question text, created bigint NOT NULL, position bigint NOT NULL,
    changed bigint NOT NULL, state text NOT NULL DEFAULT 'queued', stopped bigint, read_at bigint,
    answer text, answered bigint, receipt text, alert text NOT NULL, due bigint,
    attempt integer NOT NULL DEFAULT 0, calls text, UNIQUE (agent, client)
);
CREATE UNIQUE INDEX mcp_pending ON or3.mcp_turns (agent) WHERE state IN ('queued','fetched');
CREATE INDEX mcp_changes ON or3.mcp_turns (agent, changed);
CREATE INDEX mcp_history ON or3.mcp_turns (agent, position);
CREATE INDEX mcp_due ON or3.mcp_turns (due) WHERE alert = 'waiting';
CREATE TABLE or3.mcp_issuer (
    kind text NOT NULL, id text NOT NULL, uid text, binding text, owner text,
    payload text NOT NULL, expires bigint NOT NULL, consumed bigint, PRIMARY KEY (kind, id)
);
CREATE INDEX mcp_uid ON or3.mcp_issuer (kind, uid);
CREATE INDEX mcp_binding ON or3.mcp_issuer (binding);
CREATE INDEX mcp_expiry ON or3.mcp_issuer (expires);
CREATE FUNCTION or3.revoke_member_grants() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    UPDATE or3.mcp_grants SET status='revoked', sequence=sequence+1, digest=NULL, challenge=NULL
      WHERE owner=OLD.user_id AND workspace=OLD.workspace_id AND status<>'revoked';
    RETURN OLD;
END $$;
CREATE TRIGGER mcp_member_delete AFTER DELETE ON or3.members
    FOR EACH ROW EXECUTE FUNCTION or3.revoke_member_grants();
CREATE FUNCTION or3.revoke_workspace_grants() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    UPDATE or3.mcp_grants SET status='revoked', sequence=sequence+1, digest=NULL, challenge=NULL
      WHERE workspace=OLD.id AND status<>'revoked';
    RETURN NEW;
END $$;
CREATE TRIGGER mcp_workspace_delete AFTER UPDATE OF deleted_at ON or3.workspaces
    FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION or3.revoke_workspace_grants();
CREATE FUNCTION or3.invalidate_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    DELETE FROM or3.mcp_issuer WHERE binding=OLD.binding;
    UPDATE or3.mcp_turns SET state='stopped', stopped=floor(extract(epoch FROM now())*1000),
        changed=NEW.sequence, alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END, due=NULL
        WHERE agent=OLD.id AND state IN ('queued','fetched');
    RETURN NEW;
END $$;
CREATE TRIGGER mcp_revoke AFTER UPDATE OF status ON or3.mcp_grants
    FOR EACH ROW WHEN (NEW.status='revoked') EXECUTE FUNCTION or3.invalidate_grant();

-- NULL marks a compacted receipt. Identity metadata is written independently
-- of JSON so a defective or oversized body need never be parsed to locate it.
ALTER TABLE or3.changes ALTER COLUMN body DROP NOT NULL,
    ADD COLUMN table_name text, ADD COLUMN pk text, ADD COLUMN operation text,
    ADD COLUMN body_digest bytea;
CREATE INDEX changes_compacted ON or3.changes (workspace_id, version) WHERE body IS NULL;
CREATE INDEX records_version ON or3.records (workspace_id, version);
CREATE INDEX records_payload_version ON or3.records (workspace_id, payload_version);
CREATE INDEX snapshot_versions ON or3.snapshot_items (version, snapshot_id);
CREATE INDEX snapshot_retained ON or3.snapshot_items (retained_version, snapshot_id) WHERE retained_version IS NOT NULL;
CREATE TABLE or3.sync_evidence (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id text NOT NULL, history text NOT NULL,
    version bigint NOT NULL, owner_id text, table_name text NOT NULL, pk text NOT NULL,
    operation text NOT NULL, op_id text NOT NULL, fingerprint text NOT NULL,
    body text NOT NULL, digest bytea NOT NULL, reason text NOT NULL,
    captured_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,
    UNIQUE (workspace_id, history, version, digest, reason)
);
`;
