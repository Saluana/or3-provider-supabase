// The recovery payload is JSON, not JSONB. Reordering provider request fields
// can invalidate the host's captured prefix, and chunks can split a surrogate.
export const jobsSchema = `
CREATE TABLE or3.jobs (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES or3.users(id),
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    admission_key text,
    kind text NOT NULL CHECK (kind IN ('chat','workflow')),
    started_at bigint NOT NULL,
    activity_at bigint NOT NULL,
    completed_at bigint,
    status text NOT NULL CHECK (status IN ('streaming','complete','error','aborted')),
    phase text NOT NULL CHECK (phase IN ('admission_pending','ready','finalization_pending','committed','superseded','blocked')),
    lease_until bigint,
    retry_at bigint,
    retries integer NOT NULL DEFAULT 0,
    revision bigint NOT NULL DEFAULT 0,
    job json NOT NULL,
    UNIQUE (user_id, admission_key),
    CHECK ((status = 'streaming') = (completed_at IS NULL))
);
CREATE INDEX jobs_running ON or3.jobs (started_at, id) WHERE status = 'streaming';
CREATE INDEX jobs_pending ON or3.jobs (coalesce(retry_at, started_at), started_at, id)
    WHERE phase IN ('admission_pending','finalization_pending');
CREATE TABLE or3.job_cancellations (
    user_id text NOT NULL REFERENCES or3.users(id),
    admission_key text NOT NULL,
    expires_at bigint NOT NULL,
    PRIMARY KEY (user_id, admission_key)
);
CREATE INDEX job_cancellations_expiry ON or3.job_cancellations (expires_at);

-- Receipts outlive worker retention. The placeholder version identifies the
-- exact materialized winner even if an edit preserves the generation ID.
CREATE TABLE or3.chat_generations (
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    user_id text NOT NULL REFERENCES or3.users(id),
    admission_id text NOT NULL,
    generation_id text NOT NULL,
    thread_id text NOT NULL,
    message_id text NOT NULL,
    fingerprint text NOT NULL,
    admitted_version bigint NOT NULL,
    terminal_fingerprint text,
    outcome jsonb,
    PRIMARY KEY (workspace_id, user_id, admission_id),
    UNIQUE (workspace_id, generation_id),
    FOREIGN KEY (workspace_id, admitted_version) REFERENCES or3.changes
);
`;
