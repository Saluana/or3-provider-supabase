// Both records have independent retention periods. Link by immutable IDs,
// without a cascading delete from a short-lived authorization to a computer.
export const connectSchema = `
CREATE TABLE or3.connect_authorizations (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    device_code_hash text NOT NULL UNIQUE,
    user_code_hash text UNIQUE,
    host jsonb NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN
        ('pending','provisioning','approved','delivering','denied','expired','consumed')),
    approved_user_id text REFERENCES or3.users(id),
    approved_workspace_id text REFERENCES or3.workspaces(id),
    environment_id text UNIQUE,
    credential_ciphertext text,
    redeliver_until bigint,
    expires_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CHECK (status NOT IN ('provisioning','approved','delivering','consumed') OR
        (environment_id IS NOT NULL AND approved_user_id IS NOT NULL AND approved_workspace_id IS NOT NULL)),
    CHECK ((status IN ('approved','delivering')) = (credential_ciphertext IS NOT NULL)),
    CHECK (status <> 'delivering' OR redeliver_until IS NOT NULL)
);
CREATE INDEX connect_authorization_retention ON or3.connect_authorizations (updated_at, id);

CREATE TABLE or3.connect_environments (
    id text PRIMARY KEY,
    authorization_id text NOT NULL UNIQUE,
    user_id text NOT NULL REFERENCES or3.users(id),
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    name text NOT NULL,
    platform text NOT NULL,
    architecture text NOT NULL,
    driver text,
    runtime text,
    base_path text,
    host_id text,
    signing_public_key text,
    noise_public_key text,
    hostname text NOT NULL,
    tunnel_id text NOT NULL,
    dns_record_id text NOT NULL,
    relay_authenticator text,
    control_token_hash text NOT NULL UNIQUE,
    access_credential_ciphertext text NOT NULL,
    tunnel_secret_ciphertext text,
    status text NOT NULL CHECK (status IN ('provisioning','active','revoking','revoked')),
    lifecycle_attempts integer NOT NULL DEFAULT 0,
    lifecycle_next_attempt_at bigint NOT NULL DEFAULT 0,
    lifecycle_claim_token text,
    lifecycle_claimed_until bigint,
    lifecycle_error text,
    provisioning_deadline_at bigint,
    activation_deadline_at bigint,
    activation_claimed_at bigint,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    CHECK ((lifecycle_claim_token IS NULL) = (lifecycle_claimed_until IS NULL)),
    CHECK ((status = 'provisioning') = (tunnel_secret_ciphertext IS NOT NULL)),
    CHECK (status NOT IN ('revoking','revoked') OR access_credential_ciphertext = '')
);
CREATE INDEX connect_computers ON or3.connect_environments (user_id, workspace_id, updated_at DESC, id)
    WHERE status <> 'revoked';
CREATE INDEX connect_lifecycle ON or3.connect_environments (lifecycle_next_attempt_at, created_at, id)
    WHERE status IN ('provisioning','revoking');
CREATE INDEX connect_revoked_retention ON or3.connect_environments (updated_at, id)
    WHERE status = 'revoked';
`;
