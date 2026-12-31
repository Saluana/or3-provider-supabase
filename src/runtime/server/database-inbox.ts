import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { Alert, Grant, InboxStore, IssuerRecord } from '~~/server/mcp/store';
import type { CloudTurn } from '~~/shared/mcp/cloud-agents';
import type { Database } from './database';

type Tx = TransactionSql;
type Row = {
    request: string; client: string; question: string | null; position: number; changed: number; created: number;
    read_at: number | null; state: CloudTurn['state']; stopped: number | null; due: number | null; attempt: number;
    answer: string | null; answered: number; receipt: string; alert: CloudTurn['alert']; calls: string | null;
};
type TurnRow = { item: Row };
type GrantRow = { item: Grant };
class InboxError extends Error {}
function fail(code: string): never { throw new InboxError(code); }
function turn(r: Row): CloudTurn {
    return {
        requestId: r.request, clientId: r.client, text: r.question ?? fail('missing'), order: r.position,
        createdAt: r.created, alert: r.alert, state: r.state,
        ...(r.read_at !== null && { readAt: r.read_at }),
        ...(r.answer !== null && { reply: { text: r.answer, at: r.answered, late: r.stopped !== null } }),
    };
}

// Each transition locks its grant first. The same lock serializes cursor
// updates, tool decisions, setup cancellation and the membership trigger.
async function grant(tx: Tx, id: string) {
    const [row] = await tx<GrantRow[]>`SELECT to_jsonb(g) - 'tools' - 'digest' AS item
        FROM or3.mcp_grants g WHERE id = ${id} FOR UPDATE`;
    return row?.item ?? fail('missing');
}
function live(g: Grant) {
    if (g.expires <= Date.now()) fail('expired');
    if (g.status !== 'testing' && g.status !== 'active') fail('denied');
}
async function next(tx: Tx, id: string) {
    const [row] = await tx`UPDATE or3.mcp_grants SET sequence=sequence+1 WHERE id=${id} RETURNING sequence`;
    return Number(row!.sequence);
}
async function insert(tx: Tx, g: Grant, client: string, text: string) {
    const n = await next(tx, g.id);
    const now = Date.now();
    const [row] = await tx<TurnRow[]>`INSERT INTO or3.mcp_turns AS t
        (request,agent,client,question,created,position,changed,alert,due)
        VALUES (${randomUUID()},${g.id},${client},${text},${now},${n},${n},
            ${g.ready === 1 ? 'waiting' : 'none'},${g.ready === 1 ? now : null}) RETURNING to_json(t) AS item`;
    return turn(row!.item);
}
async function requestRow(tx: Tx, id: string, request: string) {
    const [row] = await tx<TurnRow[]>`SELECT to_json(t) AS item FROM or3.mcp_turns t
        WHERE agent=${id} AND request=${request} AND question IS NOT NULL`;
    return row?.item ?? fail('missing');
}
async function pending(tx: Tx, a: Alert) {
    return !!(await tx`SELECT 1 FROM or3.mcp_turns WHERE agent=${a.id} AND request=${a.request}
        AND state='queued' AND alert='uncertain' AND attempt=${a.attempt}`).length;
}
async function revoke(tx: Tx, id: string) {
    await tx`UPDATE or3.mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL
        WHERE id=${id} AND status<>'revoked'`;
    return grant(tx, id);
}

const unreadInterval = 3 * 60_000;
const replyInterval = 5 * 60_000;
const maxRecoveries = 2;

// Independent signal polls must return the same marker until a real pickup.
// Never restart a fetched request after it entered the tool approval path.
async function signal(tx: Tx, id: string, now: number) {
    const [row] = await tx<TurnRow[]>`SELECT to_json(t) AS item FROM or3.mcp_turns t
        JOIN or3.mcp_grants g ON g.id=t.agent WHERE t.agent=${id} AND t.state IN ('queued','fetched')
        AND g.status='active' AND g.expires>${now} AND g.binding LIKE 'muse:%' AND t.calls IS NULL`;
    if (!row) return;
    const r = row.item;
    const requestId = r.request;
    if (r.state === 'queued') {
        const start = r.alert === 'none' && r.due !== null ? r.due : r.created;
        const round = Math.max(0, Math.min(maxRecoveries, Math.floor((now - start) / unreadInterval)));
        const backup = start === r.created ? requestId : `${requestId}:retry:${start}`;
        return { requestId, delayedAt: start + unreadInterval, retryAt: start + (maxRecoveries + 1) * unreadInterval,
            primary: round ? `${backup}:queued:${round}` : backup, backup };
    }
    const due = r.due ?? (r.read_at ?? r.created) + replyInterval;
    const available = r.due === null || r.attempt < maxRecoveries;
    const marker = available && now >= due ? `${requestId}:fetched:${due}` : undefined;
    return { requestId, delayedAt: due, retryAt: available ? due + unreadInterval : due, primary: marker, backup: marker };
}

async function saveIssuer(tx: Tx, r: IssuerRecord) {
    await tx`INSERT INTO or3.mcp_issuer (kind,id,uid,binding,owner,payload,expires)
        VALUES (${r.kind},${r.id},${r.uid},${r.binding},${r.owner},${r.payload},${r.expires})
        ON CONFLICT (kind,id) DO UPDATE SET payload=excluded.payload, expires=excluded.expires,
            binding=excluded.binding, owner=excluded.owner, uid=excluded.uid`;
}

export function createInbox(db: Database): InboxStore {
    async function atomic<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
        try {
            const sql = await db.ready();
            return await (sql.begin(run) as Promise<T>);
        } catch (error) {
            // Preserve the host's domain codes without disclosing driver errors.
            if (error instanceof InboxError) throw error;
            throw Error('unavailable');
        }
    }
    function locked<T>(id: string, run: (tx: Tx, g: Grant) => Promise<T>) {
        return atomic(async tx => run(tx, await grant(tx, id)));
    }
    function read(id: string, mode: 'normal' | 'queued' | 'automatic') {
        return locked(id, async (tx, g) => {
            live(g);
            if (g.ready !== 1) return;
            const now = Date.now();
            const muse = g.binding?.startsWith('muse:');
            const marker = muse && (await signal(tx, id, now))?.primary;
            if (mode === 'automatic' && !marker) return;
            const [row] = await tx<TurnRow[]>`SELECT to_json(t) AS item FROM or3.mcp_turns t
                WHERE agent=${id} AND state IN ('queued','fetched')`;
            if (!row || (mode === 'queued' && row.item.state !== 'queued')) return;
            const r = row.item;
            if (r.state === 'queued') {
                await tx`UPDATE or3.mcp_turns SET state='fetched', read_at=${now}, changed=${await next(tx, id)},
                    due=${muse ? now + replyInterval : null}, attempt=${muse ? 0 : r.attempt},
                    alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END WHERE request=${r.request}`;
            } else if (marker) {
                await tx`UPDATE or3.mcp_turns SET attempt=${r.due === null ? 1 : r.attempt + 1},
                    due=${now + replyInterval}, changed=${await next(tx, id)} WHERE request=${r.request}`;
            }
            return turn(await requestRow(tx, id, r.request));
        });
    }
    function replyOnce(id: string, request: string, text: string) {
        return locked(id, async (tx, g) => {
            live(g);
            const r = await requestRow(tx, id, request);
            if (r.answer !== null) return r.answer === text ? { receipt: r.receipt, fresh: false } : fail('conflict');
            if (r.state !== 'fetched' && r.state !== 'stopped') fail('denied');
            if (g.status === 'testing') {
                if (g.challenge !== text || r.question !== text) fail('denied');
                await tx`UPDATE or3.mcp_grants SET status='active',challenge=NULL WHERE id=${id}`;
            }
            const receipt = randomUUID();
            await tx`UPDATE or3.mcp_turns SET state='replied', answer=${text}, answered=${Date.now()},
                receipt=${receipt}, changed=${await next(tx, id)} WHERE request=${request}`;
            return { receipt, fresh: r.stopped === null };
        });
    }
    return {
        version: 1,
        get: id => atomic(async tx => (await tx<GrantRow[]>`SELECT to_jsonb(g)-'tools'-'digest' AS item
            FROM or3.mcp_grants g WHERE id=${id}`)[0]?.item),
        bound: binding => atomic(async tx => (await tx<GrantRow[]>`SELECT to_jsonb(g)-'tools'-'digest' AS item
            FROM or3.mcp_grants g WHERE binding=${binding}`)[0]?.item),
        list: ({ owner, workspace }) => atomic(async tx => (await tx<GrantRow[]>`
            SELECT to_jsonb(g)-'tools'-'digest' AS item FROM or3.mcp_grants g
            WHERE owner=${owner} AND workspace=${workspace} ORDER BY created DESC, id`).map(r => r.item)),
        invite: ({ owner, workspace }, name, digest, generation) => atomic(async tx => {
            const id = randomUUID();
            const now = Date.now();
            const [member] = await tx`SELECT 1 FROM or3.members m JOIN or3.workspaces w ON w.id=m.workspace_id
                WHERE m.user_id=${owner} AND m.workspace_id=${workspace} AND w.deleted_at IS NULL FOR SHARE`;
            if (!member) fail('denied');
            await tx`INSERT INTO or3.mcp_grants(id,owner,workspace,name,digest,generation,created,expires)
                VALUES (${id},${owner},${workspace},${name},${digest},${generation},${now},${now + 600_000})`;
            return grant(tx, id);
        }),
        pair: ({ owner, workspace }, digest, binding, challenge, generation) => atomic(async tx => {
            const [g] = await tx`SELECT id,expires FROM or3.mcp_grants WHERE owner=${owner} AND workspace=${workspace}
                AND generation=${generation} AND digest=${digest} AND status='pending' FOR UPDATE`;
            if (!g) fail('invalid');
            if (Number(g.expires) <= Date.now()) fail('expired');
            await tx`UPDATE or3.mcp_grants SET status='confirm',digest=NULL,binding=${binding},challenge=${challenge}
                WHERE id=${g.id}`;
            return grant(tx, g.id);
        }),
        confirm: (id, challenge) => locked(id, async (tx, g) => {
            if (g.expires <= Date.now()) fail('expired');
            if (g.status !== 'confirm' || g.challenge !== challenge) fail('denied');
            const expires = g.created + (g.binding?.startsWith('muse:') ? 30 : 1) * 86_400_000;
            await tx`UPDATE or3.mcp_grants SET status='testing',expires=${expires} WHERE id=${id}`;
            await insert(tx, g, randomUUID(), challenge);
            return grant(tx, id);
        }),
        reserveRoutine: id => locked(id, async (tx, g) => {
            live(g);
            await tx`UPDATE or3.mcp_grants SET ready=2 WHERE id=${id} AND ready=0`;
        }),
        routine: id => locked(id, async (tx, g) => {
            live(g);
            await tx`UPDATE or3.mcp_grants SET ready=1 WHERE id=${id}`;
            const updated = await tx`UPDATE or3.mcp_turns SET alert='waiting', due=${Date.now()}, changed=${g.sequence + 1},
                attempt=CASE WHEN alert='failed' THEN 0 ELSE attempt END WHERE agent=${id} AND state='queued'
                AND (alert='none' OR (${g.status === 'testing'} AND alert='failed'))`;
            if (updated.count) await next(tx, id);
            return grant(tx, id);
        }),
        cancelSetup: (id, hasVaultRoutine) => locked(id, async (tx, g) => {
            if (!['pending', 'confirm', 'testing'].includes(g.status)) fail('conflict');
            await revoke(tx, id);
            if (!hasVaultRoutine) await tx`DELETE FROM or3.mcp_grants WHERE id=${id}`;
        }),
        revoke: id => atomic(tx => revoke(tx, id)),
        erase: id => locked(id, async (tx, g) => {
            if (g.status === 'testing') fail('denied');
            if (g.status === 'revoked') {
                if (g.ready) fail('conflict');
                await tx`DELETE FROM or3.mcp_grants WHERE id=${id}`;
                return;
            }
            await tx`UPDATE or3.mcp_turns SET question=NULL, answer=NULL, calls=NULL, receipt=NULL,
                state='stopped', alert='none', due=NULL WHERE agent=${id}`;
            await tx`UPDATE or3.mcp_grants SET epoch=epoch+1 WHERE id=${id}`;
        }),
        send: (id, client, text) => locked(id, async (tx, g) => {
            live(g);
            if (g.status !== 'active' || g.ready !== 1) fail('denied');
            const [old] = await tx<TurnRow[]>`SELECT to_json(t) AS item FROM or3.mcp_turns t
                WHERE agent=${id} AND client=${client}`;
            if (old) return old.item.question === text ? turn(old.item) : fail('conflict');
            if ((await tx`SELECT 1 FROM or3.mcp_turns WHERE agent=${id} AND state IN ('queued','fetched')`).length) fail('waiting');
            return insert(tx, g, client, text);
        }),
        status: (id, client) => atomic(async tx => {
            const [row] = await tx<TurnRow[]>`SELECT to_json(t) AS item FROM or3.mcp_turns t
                WHERE agent=${id} AND client=${client} AND question IS NOT NULL`;
            return row && turn(row.item);
        }),
        read: (id, queuedOnly) => read(id, queuedOnly ? 'queued' : 'normal'),
        replyOnce,
        reply: async (id, request, text) => (await replyOnce(id, request, text)).receipt,
        stop: (id, request) => locked(id, async (tx, g) => {
            if (g.status !== 'active') fail('denied');
            await tx`UPDATE or3.mcp_turns SET state='stopped',stopped=${Date.now()},changed=${await next(tx, id)},
                due=NULL,alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END
                WHERE agent=${id} AND request=${request} AND state IN ('queued','fetched')`;
            return turn(await requestRow(tx, id, request));
        }),
        page: (id, after, before) => locked(id, async (tx, g) => {
            const cursor = (n: number) => Buffer.from([id, g.epoch, n].join(':')).toString('base64url');
            const [agent, epoch, pos] = Buffer.from(after ?? before ?? '', 'base64url').toString().split(':');
            const n = Number(pos);
            if ((after || before) && (agent !== id || Number(epoch) !== g.epoch || !Number.isSafeInteger(n) ||
                n < 0 || n > g.sequence)) return { turns: [], reset: true, more: false, cursor: cursor(g.sequence) };
            const rows = await tx<TurnRow[]>`SELECT to_jsonb(t)-'calls' AS item FROM or3.mcp_turns t
                WHERE agent=${id} AND question IS NOT NULL AND ${after ? tx`changed>${n} ORDER BY changed`
                    : tx`position<${before ? n : g.sequence + 1} ORDER BY position DESC`} LIMIT 26`;
            const more = rows.length > 25;
            if (more) rows.pop();
            if (!after) rows.reverse();
            return { turns: rows.map(r => turn(r.item)), more: !!after && more,
                cursor: cursor(after && more ? rows.at(-1)!.item.changed : g.sequence),
                ...(!after && more && { older: cursor(rows[0]!.item.position) }) };
        }),
        claim: () => atomic(async tx => {
            const [a] = await tx<Alert[]>`SELECT g.id,t.request,t.attempt+1 AS attempt FROM or3.mcp_turns t
                JOIN or3.mcp_grants g ON g.id=t.agent WHERE t.alert='waiting' AND t.due<=${Date.now()}
                AND t.state='queued' AND g.expires>${Date.now()} AND g.status IN ('testing','active')
                ORDER BY t.due LIMIT 1 FOR UPDATE OF g SKIP LOCKED`;
            if (!a) return;
            const won = await tx`UPDATE or3.mcp_turns SET alert='uncertain',due=NULL,attempt=${a.attempt},
                changed=${await next(tx, a.id)} WHERE request=${a.request} AND state='queued' AND alert='waiting'
                AND attempt=${a.attempt - 1} AND due<=${Date.now()}`;
            return won.count ? a : undefined;
        }),
        pending: a => atomic(tx => pending(tx, a)),
        finish: (a, outcome) => locked(a.id, async (tx, g) => {
            if (!await pending(tx, a)) return;
            live(g);
            const now = Date.now();
            const retry = outcome === 'failed' && a.attempt < 3;
            const resumed = outcome === 'deferred' && !!(await tx`SELECT 1 FROM or3.mcp_issuer
                WHERE kind='DotEvent' AND id=${a.id} AND expires>${now}`).length;
            const alert = retry || resumed ? 'waiting' : outcome === 'deferred' ? 'none' : outcome;
            await tx`UPDATE or3.mcp_turns SET alert=${alert}, due=${retry ? now + 10000 * a.attempt : resumed ? now : null},
                changed=${await next(tx, a.id)} WHERE request=${a.request}`;
        }),
        agentTools: (id, request, update) => locked(id, async (tx, g) => {
            live(g);
            if (g.status !== 'active') fail('denied');
            const [access] = await tx`SELECT tools FROM or3.mcp_grants g
                JOIN or3.members m ON m.user_id=g.owner AND m.workspace_id=g.workspace
                JOIN or3.workspaces w ON w.id=g.workspace AND w.deleted_at IS NULL
                WHERE g.id=${id} AND m.role IN ('owner','editor') FOR SHARE OF m,w`;
            if (!access) fail('denied');
            const row = request === null ? undefined : await requestRow(tx, id, request);
            if (row && row.state !== 'fetched') fail('denied');
            let change;
            try { change = update(access.tools, row?.calls ?? '[]'); }
            catch (error) {
                const code = error instanceof Error ? error.message : '';
                fail(['invalid', 'conflict', 'denied', 'limited', 'waiting', 'too_long'].includes(code) ? code : 'denied');
            }
            if (change.grants !== undefined) {
                if (request !== null && change.calls === undefined) fail('denied');
                await tx`UPDATE or3.mcp_grants SET tools=${change.grants} WHERE id=${id}`;
                if (request === null) await tx`UPDATE or3.mcp_turns SET changed=${await next(tx, id)}
                    WHERE agent=${id} AND state='fetched'`;
            }
            if (change.calls !== undefined) {
                if (!row) fail('denied');
                await tx`UPDATE or3.mcp_turns SET calls=${change.calls}, changed=${await next(tx, id)}
                    WHERE request=${row.request}`;
            }
            return change.value;
        }),
        queuedMuse: id => atomic(async tx => (await tx<{ request: string }[]>`SELECT request
            FROM or3.mcp_turns WHERE agent=${id} AND state='queued'`)[0]?.request),
        claimMuse: id => read(id, 'automatic'),
        museSignal: (id, backup) => atomic(async tx => {
            const s = await signal(tx, id, Date.now());
            return backup ? s?.backup : s?.primary;
        }),
        museRecovery: id => atomic(async tx => {
            const now = Date.now();
            const s = await signal(tx, id, now);
            if (s && now >= s.delayedAt) return { requestId: s.requestId, stalled: now >= s.retryAt };
        }),
        retryMuse: (id, request) => locked(id, async (tx, g) => {
            live(g);
            if (g.status !== 'active' || !g.binding?.startsWith('muse:')) fail('denied');
            const now = Date.now();
            const s = await signal(tx, id, now);
            if (!s || s.requestId !== request || now < s.retryAt) fail('conflict');
            await tx`UPDATE or3.mcp_turns SET changed=${await next(tx, id)},due=${now},alert='none',
                attempt=CASE WHEN state='queued' OR due IS NULL THEN 0 ELSE least(attempt,${maxRecoveries - 1}) END
                WHERE request=${request} AND agent=${id}`;
        }),
        renewMuse: (binding, owner, expires, key, payload) => atomic(async tx => {
            const now = Date.now();
            if (!binding.startsWith('muse:') || expires <= now) fail('denied');
            const updated = await tx`UPDATE or3.mcp_grants SET expires=${expires} WHERE binding=${binding}
                AND owner=${owner} AND expires>${now} AND status IN ('testing','active')`;
            if (!updated.count) fail('denied');
            const issued = await tx`UPDATE or3.mcp_issuer SET expires=${expires},payload=${payload}
                WHERE kind='Grant' AND id=${key} AND binding=${binding} AND owner=${owner} AND expires>${now}`;
            if (!issued.count) fail('denied');
            await tx`UPDATE or3.mcp_issuer SET expires=${expires} WHERE kind='MuseSignal'
                AND binding=${binding} AND owner=${owner} AND expires>${now}`;
        }),
        saveIssuer: record => atomic(async tx => {
            if (record.binding) {
                const [g] = await tx`SELECT status,expires FROM or3.mcp_grants WHERE binding=${record.binding} FOR UPDATE`;
                if (g && (g.status === 'revoked' || Number(g.expires) <= Date.now())) fail('denied');
            }
            await saveIssuer(tx, record);
        }),
        compareIssuer: (expected, record) => atomic(async tx => {
            const { owner, binding, kind, id } = record;
            const [g] = await tx`SELECT expires FROM or3.mcp_grants WHERE binding=${binding} AND owner=${owner}
                AND status IN ('testing','active') FOR UPDATE`;
            if (!g || Number(g.expires) <= Date.now() || record.expires <= Date.now()) return false;
            const [previous] = await tx`SELECT payload,expires,binding,owner FROM or3.mcp_issuer
                WHERE kind=${kind} AND id=${id} FOR UPDATE`;
            if (previous && (previous.binding !== binding || previous.owner !== owner)) return false;
            if ((previous && Number(previous.expires) > Date.now() ? previous.payload : null) !== expected) return false;
            await saveIssuer(tx, record);
            return true;
        }),
        findIssuer: (kind, id, byUid) => atomic(async tx => {
            const [row] = await tx`SELECT payload, consumed FROM or3.mcp_issuer WHERE kind=${kind}
                AND ${byUid ? tx`uid` : tx`id`}=${id} AND expires>${Date.now()} LIMIT 1`;
            if (row) return { payload: String(row.payload), consumed: row.consumed === null ? null : Number(row.consumed) };
        }),
        removeIssuer: (kind, id, expected) => atomic(async tx => {
            await tx`DELETE FROM or3.mcp_issuer WHERE kind=${kind} AND id=${id}
                ${expected === undefined ? tx`` : tx`AND payload=${expected}`}`;
        }),
        consumeIssuer: (kind, id) => atomic(async tx => {
            if (!(await tx`UPDATE or3.mcp_issuer SET consumed=${Math.floor(Date.now() / 1000)}
                WHERE kind=${kind} AND id=${id} AND consumed IS NULL AND expires>${Date.now()}`).count) fail('conflict');
        }),
        invalidate: binding => atomic(async tx => {
            await tx`UPDATE or3.mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL
                WHERE binding=${binding}`;
            await tx`DELETE FROM or3.mcp_issuer WHERE binding=${binding}`;
        }),
        maintain: (generation, cutoff) => atomic(async tx => {
            await tx`UPDATE or3.mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL
                WHERE status<>'revoked' AND ((status<>'pending' AND expires<=${Date.now()}) OR generation<>${generation})`;
            await tx`DELETE FROM or3.mcp_issuer WHERE expires<=${Date.now()}`;
            if (cutoff !== undefined) {
                const ids = await tx<{ id: string }[]>`SELECT id FROM or3.mcp_grants WHERE id IN
                    (SELECT agent FROM or3.mcp_turns WHERE created<${cutoff} AND state IN ('replied','stopped'))
                    ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`;
                if (ids.length) {
                    const agents = ids.map(g => g.id);
                    await tx`UPDATE or3.mcp_grants SET epoch=epoch+1 WHERE id IN ${tx(agents)}`;
                    await tx`DELETE FROM or3.mcp_turns WHERE agent IN ${tx(agents)} AND created<${cutoff}
                        AND state IN ('replied','stopped')`;
                }
            }
            return (await tx<GrantRow[]>`SELECT to_jsonb(g)-'tools'-'digest' AS item FROM or3.mcp_grants g
                WHERE status='revoked' AND ready<>0 LIMIT 25`).map(r => r.item);
        }),
        cleaned: id => atomic(async tx => {
            await tx`UPDATE or3.mcp_grants SET ready=0 WHERE id=${id} AND status='revoked'`;
        }),
        restore: () => atomic(async tx => {
            await tx`UPDATE or3.mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL`;
            await tx`DELETE FROM or3.mcp_issuer`;
        }),
    };
}
