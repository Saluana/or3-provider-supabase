import { randomUUID } from 'node:crypto';
import { createError } from 'h3';
import type { TransactionSql } from 'postgres';
import type {
    AuthWorkspaceStore, InviteAcceptanceFailureReason, InviteProvisionResult,
    InviteValidationResult, SignupInviteSummary, SignupProvisionResult, WorkspaceInviteRecord,
} from '~~/server/auth/store/types';
import { query, transaction, type Database } from './database';

export const workspaceSchema = `
CREATE TABLE or3.users (
    id text PRIMARY KEY,
    provider text NOT NULL,
    provider_user_id text NOT NULL,
    email text,
    display_name text,
    active_workspace_id text,
    created_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now())),
    UNIQUE (provider, provider_user_id)
);
CREATE INDEX users_email ON or3.users (email);
CREATE TABLE or3.workspaces (
    id text PRIMARY KEY,
    name text NOT NULL,
    description text,
    owner_user_id text NOT NULL REFERENCES or3.users(id),
    created_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now())),
    deleted_at bigint,
    history text NOT NULL DEFAULT gen_random_uuid()::text,
    head bigint NOT NULL DEFAULT 0 CHECK (head BETWEEN 0 AND 9007199254740991)
);
ALTER TABLE or3.users ADD FOREIGN KEY (active_workspace_id) REFERENCES or3.workspaces(id);
CREATE TABLE or3.members (
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    user_id text NOT NULL REFERENCES or3.users(id),
    role text NOT NULL CHECK (role IN ('owner','editor','viewer')),
    created_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now())),
    PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX membership_order ON or3.members (user_id, created_at, workspace_id);

-- Team invitations use epoch seconds. Signup invitations use epoch milliseconds.
CREATE TABLE or3.team_invites (
    id text PRIMARY KEY,
    workspace_id text NOT NULL REFERENCES or3.workspaces(id),
    invited_by text NOT NULL REFERENCES or3.users(id),
    email text NOT NULL,
    role text NOT NULL CHECK (role IN ('owner','editor','viewer')),
    token_hash text NOT NULL UNIQUE,
    created_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now())),
    expires_at bigint NOT NULL,
    revoked_at bigint,
    accepted_at bigint,
    accepted_user_id text REFERENCES or3.users(id),
    CHECK (revoked_at IS NULL OR accepted_at IS NULL)
);
CREATE INDEX team_invitation_order ON or3.team_invites (workspace_id, created_at DESC, id DESC);
CREATE TABLE or3.signup_invites (
    id text PRIMARY KEY,
    email text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    created_by_admin text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    revoked_at bigint,
    accepted_at bigint,
    user_id text REFERENCES or3.users(id),
    workspace_id text REFERENCES or3.workspaces(id),
    CHECK (revoked_at IS NULL OR accepted_at IS NULL)
);
CREATE INDEX signup_invitation_order ON or3.signup_invites (created_at DESC, id DESC);
`;

type Identity = Parameters<AuthWorkspaceStore['getOrCreateUser']>[0];
type TeamInput = Parameters<NonNullable<AuthWorkspaceStore['acceptInviteAndProvisionUser']>>[0];
type Role = WorkspaceInviteRecord['role'];
type Proof = {
    id: string; email: string; expires_at: string;
    revoked_at: string | null; accepted_at: string | null;
};
type TeamInvite = Proof & { role: Role };
type SignupInvite = Proof & { token_hash: string; user_id: string | null; workspace_id: string | null };

const seconds = () => Math.floor(Date.now() / 1000);
const normalize = (email: string) => email.trim().toLowerCase();
const forbidden = () => createError({ statusCode: 403, statusMessage: 'Forbidden' });

async function provision(tx: TransactionSql, input: Identity, signupOnly = false) {
    const email = input.email ? normalize(input.email) : null;
    if (email) {
        // Serialize signup-only uniqueness checks with ordinary provisioning. Email is
        // never used to select a user or link an identity across providers.
        await tx`SELECT pg_advisory_xact_lock(hashtext('or3:email'), hashtext(${email}))`;
        if (signupOnly && (await tx`SELECT 1 FROM or3.users WHERE email = ${email} LIMIT 1`).length) return null;
    }
    const userId = randomUUID();
    const inserted = await tx`
        INSERT INTO or3.users (id, provider, provider_user_id, email, display_name)
        VALUES (${userId}, ${input.provider}, ${input.providerUserId}, ${email}, ${input.displayName ?? null})
        ON CONFLICT (provider, provider_user_id) DO NOTHING RETURNING id`;
    if (inserted.length) return { userId, createdUser: true };
    if (signupOnly) return null;
    const [existing] = await tx<{ id: string }[]>`SELECT id FROM or3.users
        WHERE provider = ${input.provider} AND provider_user_id = ${input.providerUserId} FOR UPDATE`;
    if (!existing) throw forbidden();
    return { userId: existing.id, createdUser: false };
}

async function newWorkspace(tx: TransactionSql, userId: string, name: string, description?: string | null) {
    const workspaceId = randomUUID();
    await tx`INSERT INTO or3.workspaces (id, name, description, owner_user_id)
        VALUES (${workspaceId}, ${name}, ${description ?? null}, ${userId})`;
    await tx`INSERT INTO or3.members (workspace_id, user_id, role) VALUES (${workspaceId}, ${userId}, 'owner')`;
    return { workspaceId, workspaceName: name };
}

export async function retireWorkspace(tx: TransactionSql, workspaceId: string, deletedAt: number) {
    await tx`UPDATE or3.workspaces SET deleted_at = ${deletedAt} WHERE id = ${workspaceId}`;
    await tx`UPDATE or3.users u SET active_workspace_id = (
        SELECT m.workspace_id FROM or3.members m JOIN or3.workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = u.id AND w.deleted_at IS NULL ORDER BY m.created_at, m.workspace_id LIMIT 1
    ) WHERE u.active_workspace_id = ${workspaceId}`;
}

async function selectWorkspace(tx: TransactionSql, userId: string, workspaceId: string) {
    await tx`UPDATE or3.users SET active_workspace_id = ${workspaceId} WHERE id = ${userId}`;
}

async function personalWorkspace(tx: TransactionSql, userId: string) {
    const result = await newWorkspace(tx, userId, 'My Workspace');
    await selectWorkspace(tx, userId, result.workspaceId);
    return result;
}

async function requireRole(tx: TransactionSql, userId: string, workspaceId: string, roles: Role[]) {
    const [workspace] = await tx`SELECT 1 FROM or3.workspaces
        WHERE id = ${workspaceId} AND deleted_at IS NULL FOR UPDATE`;
    const [member] = await tx<{role: Role}[]>`SELECT role FROM or3.members
        WHERE workspace_id = ${workspaceId} AND user_id = ${userId} FOR SHARE`;
    if (!workspace || !member || !roles.includes(member.role)) throw forbidden();
}

function failure(invite: Proof | undefined, email: string, now: number): InviteAcceptanceFailureReason | undefined {
    if (!invite) return 'not_found';
    if (!email.trim() || invite.email !== normalize(email)) return 'email_mismatch';
    if (invite.revoked_at !== null) return 'revoked';
    if (invite.accepted_at !== null) return 'already_used';
    if (Number(invite.expires_at) <= now) return 'expired';
}

async function teamProof(tx: TransactionSql, workspaceId: string, tokenHash: string) {
    const [workspace] = await tx`SELECT 1 FROM or3.workspaces WHERE id = ${workspaceId} AND deleted_at IS NULL FOR UPDATE`;
    if (!workspace) return;
    const [invite] = await tx<TeamInvite[]>`SELECT id, email, expires_at, revoked_at, accepted_at, role
        FROM or3.team_invites WHERE workspace_id = ${workspaceId} AND token_hash = ${tokenHash} FOR UPDATE`;
    return invite;
}

async function joinTeam(tx: TransactionSql, invite: TeamInvite, workspaceId: string, userId: string) {
    // A lower-role invitation must never demote an existing owner.
    const [member] = await tx<{role: Role}[]>`INSERT INTO or3.members AS m (workspace_id, user_id, role)
        VALUES (${workspaceId}, ${userId}, ${invite.role})
        ON CONFLICT (workspace_id, user_id) DO UPDATE
        SET role = CASE WHEN m.role = 'owner' THEN 'owner' ELSE excluded.role END RETURNING role`;
    if (!member) throw forbidden();
    await tx`UPDATE or3.team_invites SET accepted_at = ${seconds()}, accepted_user_id = ${userId}
        WHERE id = ${invite.id}`;
    return member.role;
}

async function signupProof(tx: TransactionSql, id: string) {
    const [invite] = await tx<SignupInvite[]>`SELECT * FROM or3.signup_invites WHERE id = ${id} FOR UPDATE`;
    return invite;
}

function signupFailure(invite: SignupInvite | undefined, input: { email: string; token_hash: string }) {
    if (invite && invite.token_hash !== input.token_hash) return 'token_mismatch';
    return failure(invite, input.email, Date.now());
}

function parseCursor(cursor: string) {
    try {
        const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (typeof value?.id === 'string' && Number.isSafeInteger(value.created_at)) {
            return { id: value.id as string, createdAt: Number(value.created_at) };
        }
    } catch { /* reject malformed continuations below */ }
    throw createError({ statusCode: 400, statusMessage: 'Invalid invite cursor' });
}

export function createWorkspaceStore(db: Database): AuthWorkspaceStore {
    const acceptTeam = (input: TeamInput, personal: boolean) => transaction<InviteProvisionResult>(db, async tx => {
        const invite = await teamProof(tx, input.workspaceId, input.tokenHash);
        const reason = failure(invite, input.email, seconds());
        if (!invite || reason) return { ok: false, reason: reason ?? 'not_found' };
        const identity = await provision(tx, input);
        if (!identity) throw forbidden();
        const { userId } = identity;
        let personalDefault;
        if (personal) {
            const [current] = await tx`SELECT 1 FROM or3.users u
                JOIN or3.workspaces w ON w.id = u.active_workspace_id AND w.deleted_at IS NULL
                JOIN or3.members m ON m.workspace_id = w.id AND m.user_id = u.id
                WHERE u.id = ${userId}`;
            if (!current) personalDefault = await personalWorkspace(tx, userId);
        } else {
            await selectWorkspace(tx, userId, input.workspaceId);
        }
        const role = await joinTeam(tx, invite, input.workspaceId, userId);
        return { ok: true, ...identity, role, ...(personalDefault && { personalWorkspace: personalDefault }) };
    });

    return {
        getUser: input => query(db, async sql => {
            const [row] = await sql<{ id: string; email: string | null; display_name: string | null }[]>`
                SELECT id, email, display_name FROM or3.users
                WHERE provider = ${input.provider} AND provider_user_id = ${input.providerUserId}`;
            return row ? { userId: row.id, email: row.email ?? undefined, displayName: row.display_name ?? undefined } : null;
        }),
        getOrCreateUser: input => transaction(db, async tx => {
            const identity = await provision(tx, input);
            if (!identity) throw forbidden();
            if (!identity.createdUser) return identity;
            return { ...identity, firstWorkspace: await personalWorkspace(tx, identity.userId) };
        }),
        getOrCreateDefaultWorkspace: userId => transaction(db, async tx => {
            // Serialize fallback creation with other tabs and active-workspace changes.
            const [user] = await tx<{ active_workspace_id: string | null }[]>`
                SELECT active_workspace_id FROM or3.users WHERE id = ${userId} FOR UPDATE`;
            if (!user) throw forbidden();
            const [current] = await tx<{ id: string; name: string }[]>`
                SELECT w.id, w.name FROM or3.members m JOIN or3.workspaces w ON w.id = m.workspace_id
                WHERE m.user_id = ${userId} AND w.deleted_at IS NULL
                ORDER BY (w.id = ${user.active_workspace_id}) DESC NULLS LAST, m.created_at, w.id LIMIT 1`;
            if (!current) return { ...await personalWorkspace(tx, userId), created: true };
            if (user.active_workspace_id !== current.id) await selectWorkspace(tx, userId, current.id);
            return { workspaceId: current.id, workspaceName: current.name, created: false };
        }),
        getWorkspaceRole: ({ userId, workspaceId }) => query(db, async sql => {
            const [row] = await sql<{ role: Role }[]>`SELECT m.role FROM or3.members m
                JOIN or3.workspaces w ON w.id = m.workspace_id
                WHERE m.user_id = ${userId} AND w.id = ${workspaceId} AND w.deleted_at IS NULL`;
            return row?.role ?? null;
        }),
        listUserWorkspaces: (userId, workspaceId) => query(db, async sql => {
            type Membership = Awaited<ReturnType<AuthWorkspaceStore['listUserWorkspaces']>>[number];
            return await sql<Membership[]>`SELECT w.id, w.name, w.description, m.role,
                w.created_at::float8 AS "createdAt", (u.active_workspace_id IS NOT DISTINCT FROM w.id) AS "isActive"
                FROM or3.users u JOIN or3.members m ON m.user_id = u.id
                JOIN or3.workspaces w ON w.id = m.workspace_id
                WHERE u.id = ${userId} AND w.deleted_at IS NULL
                ${workspaceId === undefined ? sql`` : sql`AND w.id = ${workspaceId}`}
                ORDER BY m.created_at, w.id`;
        }),
        createWorkspace: input => transaction(db, async tx => {
            const { workspaceId } = await newWorkspace(tx, input.userId, input.name, input.description);
            return { workspaceId };
        }),
        updateWorkspace: input => transaction(db, async tx => {
            await requireRole(tx, input.userId, input.workspaceId, ['owner', 'editor']);
            await tx`UPDATE or3.workspaces SET name = ${input.name}, description = ${input.description ?? null}
                WHERE id = ${input.workspaceId}`;
        }),
        removeWorkspace: ({ userId, workspaceId }) => transaction(db, async tx => {
            await requireRole(tx, userId, workspaceId, ['owner']);
            await retireWorkspace(tx, workspaceId, Date.now());
        }),
        setActiveWorkspace: ({ userId, workspaceId }) => transaction(db, async tx => {
            await requireRole(tx, userId, workspaceId, ['owner', 'editor', 'viewer']);
            await selectWorkspace(tx, userId, workspaceId);
        }),

        createInvite: input => transaction(db, async tx => {
            const inviteId = randomUUID();
            // The admin API authorizes both workspace owners and deployment admins.
            const [workspace] = await tx`SELECT 1 FROM or3.workspaces
                WHERE id = ${input.workspaceId} AND deleted_at IS NULL FOR SHARE`;
            if (!workspace) throw forbidden();
            await tx`INSERT INTO or3.team_invites (id, workspace_id, invited_by, email, role, token_hash, expires_at)
                VALUES (${inviteId}, ${input.workspaceId}, ${input.invitedByUserId}, ${normalize(input.email)},
                        ${input.role}, ${input.tokenHash}, ${input.expiresAt})`;
            return { inviteId };
        }),
        listInvites: input => query(db, async sql => {
            const limit = Math.max(1, Math.min(500, input.limit ?? 100));
            return await sql<WorkspaceInviteRecord[]>`
                WITH history AS (SELECT id, workspace_id AS "workspaceId", email, role,
                    CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN accepted_at IS NOT NULL THEN 'accepted'
                         WHEN expires_at <= ${seconds()} THEN 'expired' ELSE 'pending' END AS status,
                    invited_by AS "invitedByUserId", expires_at::float8 AS "expiresAt", token_hash AS "tokenHash",
                    accepted_at::float8 AS "acceptedAt", accepted_user_id AS "acceptedUserId",
                    revoked_at::float8 AS "revokedAt", created_at::float8 AS "createdAt",
                    coalesce(revoked_at, accepted_at, created_at)::float8 AS "updatedAt"
                    FROM or3.team_invites WHERE workspace_id = ${input.workspaceId})
                SELECT * FROM history ${input.status ? sql`WHERE status = ${input.status}` : sql``}
                ORDER BY "createdAt" DESC, id DESC LIMIT ${limit}`;
        }),
        revokeInvite: ({ workspaceId, inviteId }) => transaction(db, async tx => {
            const [invite] = await tx`SELECT accepted_at, revoked_at FROM or3.team_invites
                WHERE workspace_id = ${workspaceId} AND id = ${inviteId} FOR UPDATE`;
            if (!invite) throw createError({ statusCode: 404, statusMessage: 'Invite not found' });
            if (invite.accepted_at === null && invite.revoked_at === null) {
                await tx`UPDATE or3.team_invites SET revoked_at = ${seconds()} WHERE id = ${inviteId}`;
            }
        }),
        validateInvite: input => transaction<InviteValidationResult>(db, async tx => {
            const invite = await teamProof(tx, input.workspaceId, input.tokenHash);
            const reason = failure(invite, input.email, seconds());
            if (!invite || reason) return { ok: false, reason: reason ?? 'not_found' };
            return { ok: true, role: invite.role };
        }),
        acceptInviteAndProvisionUser: input => acceptTeam(input, false),
        acceptInviteWithPersonalWorkspace: input => acceptTeam(input, true),
        consumeInvite: input => transaction<InviteValidationResult>(db, async tx => {
            const invite = await teamProof(tx, input.workspaceId, input.tokenHash);
            const reason = failure(invite, input.email, seconds());
            if (!invite || reason) return { ok: false, reason: reason ?? 'not_found' };
            const [user] = await tx`SELECT 1 FROM or3.users
                WHERE id = ${input.acceptedUserId} AND email = ${invite.email} FOR UPDATE`;
            if (!user) return { ok: false, reason: 'email_mismatch' };
            const role = await joinTeam(tx, invite, input.workspaceId, input.acceptedUserId);
            await selectWorkspace(tx, input.acceptedUserId, input.workspaceId);
            return { ok: true, role };
        }),

        createSignupInvite: input => query(db, async sql => {
            await sql`INSERT INTO or3.signup_invites (id, email, token_hash, expires_at, created_by_admin, created_at)
                VALUES (${input.id}, ${normalize(input.email)}, ${input.token_hash}, ${input.expires_at},
                        ${input.created_by_admin}, ${Date.now()})`;
            return { id: input.id };
        }),
        findSignupInviteByTokenHash: input => query(db, async sql => {
            const [invite] = await sql<Pick<SignupInviteSummary, 'id' | 'email' | 'expires_at'>[]>`
                SELECT id, email, expires_at::float8 FROM or3.signup_invites
                WHERE token_hash = ${input.token_hash} AND revoked_at IS NULL AND accepted_at IS NULL`;
            return invite ?? null;
        }),
        listSignupInvites: ({ limit, cursor }) => query(db, async sql => {
            const size = Math.max(1, Math.min(100, Math.trunc(limit)));
            const after = cursor ? parseCursor(cursor) : null;
            const page = await sql<SignupInviteSummary[]>`SELECT id, email, created_by_admin,
                created_at::float8, expires_at::float8, revoked_at::float8, accepted_at::float8, user_id, workspace_id,
                CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN accepted_at IS NOT NULL THEN 'accepted'
                     WHEN expires_at <= ${Date.now()} THEN 'expired' ELSE 'pending' END AS status
                FROM or3.signup_invites
                ${after ? sql`WHERE (created_at, id) < (${after.createdAt}, ${after.id})` : sql``}
                ORDER BY created_at DESC, id DESC LIMIT ${size + 1}`;
            const invites = page.slice(0, size);
            const last = invites.at(-1);
            const next = last && page.length > size
                ? Buffer.from(JSON.stringify({ id: last.id, created_at: last.created_at })).toString('base64url')
                : null;
            return { invites, next_cursor: next };
        }),
        revokeSignupInvite: ({ id }) => transaction(db, async tx => {
            const invite = await signupProof(tx, id);
            if (!invite) return { ok: false, reason: 'not_found' } as const;
            if (invite.accepted_at !== null || invite.revoked_at !== null || Number(invite.expires_at) <= Date.now()) {
                return { ok: false, reason: 'already_used' } as const;
            }
            await tx`UPDATE or3.signup_invites SET revoked_at = ${Date.now()} WHERE id = ${id}`;
            return { ok: true } as const;
        }),
        validateSignupInvite: input => transaction(db, async tx => {
            const reason = signupFailure(await signupProof(tx, input.id), input);
            return reason ? { ok: false, reason } as const : { ok: true } as const;
        }),
        acceptSignupInviteAndProvisionUser: input => transaction<SignupProvisionResult>(db, async tx => {
            const invite = await signupProof(tx, input.invite_id);
            const reason = signupFailure(invite, input);
            if (reason === 'already_used' && invite?.user_id && invite.workspace_id) {
                // Return only the original identity's receipt. Never restore a membership or
                // change the active workspace as a side effect of retrying a signup.
                const [match] = await tx`SELECT 1 FROM or3.users WHERE id = ${invite.user_id}
                    AND provider = ${input.provider} AND provider_user_id = ${input.provider_user_id}`;
                if (match) return { ok: true, user_id: invite.user_id, workspace_id: invite.workspace_id,
                    workspace_name: 'My Workspace', created: false };
            }
            if (reason) return { ok: false, reason };
            const identity = await provision(tx, {
                provider: input.provider, providerUserId: input.provider_user_id,
                email: input.email, displayName: input.display_name,
            }, true);
            if (!identity) return { ok: false, reason: 'account_exists' };
            const { workspaceId, workspaceName } = await personalWorkspace(tx, identity.userId);
            await tx`UPDATE or3.signup_invites SET accepted_at = ${Date.now()}, user_id = ${identity.userId},
                workspace_id = ${workspaceId} WHERE id = ${input.invite_id}`;
            return { ok: true, user_id: identity.userId, workspace_id: workspaceId,
                workspace_name: workspaceName, created: true };
        }),
    };
}
