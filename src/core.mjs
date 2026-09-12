import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { db, now } from './db.mjs';

/* ---------- small helpers ---------- */

export function parseDuration(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'number') return Math.max(1, Math.floor(v));
  const m = String(v).trim().match(/^(\d+)\s*([smhd])?$/i);
  if (!m) return dflt;
  const n = parseInt(m[1], 10);
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()];
  return Math.max(1, n * mult);
}

export function fmtDur(s) {
  if (s === null || s === undefined) return '-';
  if (s < 0) s = 0;
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${Math.round(s / 86400)}d`;
}

const shortHash = (s) =>
  createHash('sha256').update(s).digest('hex').slice(0, 4);

/* ---------- identity ----------
 * An agent is one Claude Code session. The MCP server runs as a direct child
 * of that session, so its ppid IS the session. Hooks also run underneath the
 * session, so they resolve identity by walking up the process tree until they
 * hit a pid that has a registered agent row. No env vars, no cwd collisions.
 */

function ppidOf(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseInt(out.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function idForPid(pid) {
  return 'a' + shortHash(`${hostname()}:${pid}`);
}

/** Identity for the MCP server: our parent is the Claude session.
 *  AGENTBUS_AGENT_ID overrides it, for tests and for running the bus from a script. */
export function selfIdFromServer() {
  const pid = process.ppid;
  // When the id is supplied explicitly the caller owns this agent's lifecycle,
  // so we store no pid and liveness reaping does not apply to it.
  if (process.env.AGENTBUS_AGENT_ID) return { id: process.env.AGENTBUS_AGENT_ID, pid: null };
  return { id: idForPid(pid), pid };
}

/** Identity for a hook: walk ancestors until one is a registered agent. */
export function resolveAgentByAncestry(maxDepth = 12) {
  const d = db();
  const stmt = d.prepare('SELECT * FROM agents WHERE pid = ? AND ended_at IS NULL');
  let pid = process.ppid;
  for (let i = 0; i < maxDepth && pid > 1; i++) {
    const row = stmt.get(pid);
    if (row) return row;
    pid = ppidOf(pid);
  }
  return null;
}

/* ---------- actor identity ----------
 * An agent id is per-session, so a restart produces a new one. For attribution
 * that is wrong: retracting your own finding after a restart should not read as
 * touching someone else's. The actor is the stable thing behind the sessions -
 * the same work, in the same place, across restarts.
 */

export function actorKey({ workdir, ticket, branch, label }) {
  const what = ticket || branch || label || '';
  return 'k' + shortHash(`${hostname()}:${workdir || ''}:${String(what).toLowerCase()}`);
}

export function actorOf(agentId) {
  const a = db().prepare('SELECT workdir, ticket, branch, label FROM agents WHERE id=?').get(agentId);
  return a ? actorKey(a) : null;
}

/** Same logical worker, even across a session restart? */
export function sameActor(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const ka = actorOf(a), kb = actorOf(b);
  return !!ka && ka === kb;
}

/** The author of a finding as recorded when it was posted, not as it reads now. */
export function findingAuthor(row) {
  return {
    label: row.author_label || labelOf(row.agent_id),
    actor: row.actor || actorOf(row.agent_id),
    agent_id: row.agent_id,
  };
}

/** Was this finding posted by the same worker as `agentId`, across restarts? */
export function findingIsMine(row, agentId) {
  if (row.agent_id === agentId) return { mine: true, sameActor: true };
  const stored = row.actor || actorOf(row.agent_id);
  const mine = actorOf(agentId);
  return { mine: false, sameActor: !!stored && !!mine && stored === mine };
}

/* ---------- agents ---------- */

export function announce({ id, pid, ticket, branch, workdir, summary, label }) {
  const d = db();
  const t = now();
  const existing = d.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  // An empty value means "not supplied", not "clear it". The server re-registers
  // on every connection with whatever it can autodetect, and must never wipe the
  // ticket or summary an agent set with announce.
  const blank = (v) => v === undefined || v === null || v === '';
  const keep = (v, prev) => (blank(v) ? prev : v);

  const fTicket = keep(ticket, existing && existing.ticket);
  const fBranch = keep(branch, existing && existing.branch);
  // Precedence: a label the agent chose, then one it chose earlier, then the
  // ticket, then whatever we had guessed before, then the branch. Without the
  // second step a reconnect overwrites a deliberate label with the ticket.
  const chosen = keep(label, null);
  const priorChosen = existing && existing.label_explicit ? existing.label : null;
  const lbl = chosen || priorChosen || fTicket || (existing && existing.label) || fBranch ||
              (workdir || '').split('/').pop() || id;
  const explicit = chosen ? 1 : (existing && existing.label_explicit) || 0;

  if (existing) {
    d.prepare(
      `UPDATE agents SET pid=?, label=?, label_explicit=?, ticket=?, branch=?, workdir=?, summary=?,
         status='active', last_seen=?, ended_at=NULL WHERE id=?`
    ).run(pid ?? existing.pid, lbl, explicit, fTicket ?? null, fBranch ?? null,
          keep(workdir, existing.workdir), keep(summary, existing.summary), t, id);
  } else {
    d.prepare(
      `INSERT INTO agents (id,pid,label,label_explicit,ticket,branch,workdir,summary,status,started_at,last_seen)
       VALUES (?,?,?,?,?,?,?,?,'active',?,?)`
    ).run(id, pid ?? null, lbl, explicit, fTicket ?? null, fBranch ?? null, keep(workdir, null),
          keep(summary, null), t, t);
    logEvent(id, 'announce', ticket || branch || '');
  }
  return d.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

export function heartbeat(id, status) {
  const d = db();
  if (status) d.prepare('UPDATE agents SET last_seen=?, status=? WHERE id=?').run(now(), status, id);
  else d.prepare('UPDATE agents SET last_seen=? WHERE id=?').run(now(), id);
}

/** Agents are "live" if seen recently AND their process still exists. */
export function roster({ staleAfter = 900 } = {}) {
  const d = db();
  const t = now();
  const rows = d.prepare('SELECT * FROM agents WHERE ended_at IS NULL ORDER BY started_at').all();
  const live = [];
  for (const r of rows) {
    // A running session is never reaped for idleness - it may simply be waiting
    // on a human. Only a dead process, or an unattributed agent gone quiet for a
    // long time, gets its leases released.
    if (r.pid) {
      if (!pidAlive(r.pid)) { endAgent(r.id, 'process gone'); continue; }
    } else if (t - r.last_seen > staleAfter * 4) {
      endAgent(r.id, 'stale'); continue;
    }
    live.push({ ...r, idle: t - r.last_seen, stale: t - r.last_seen > staleAfter });
  }
  return live;
}

export function endAgent(id, reason = 'ended') {
  const d = db();
  d.prepare('UPDATE agents SET ended_at=?, status=? WHERE id=?').run(now(), reason, id);
  const released = d.prepare('SELECT resource FROM leases WHERE agent_id=?').all(id).map(r => r.resource);
  d.prepare('DELETE FROM leases WHERE agent_id=?').run(id);
  d.prepare('DELETE FROM waiters WHERE agent_id=?').run(id);
  d.prepare('DELETE FROM claims WHERE agent_id=?').run(id);
  d.prepare('DELETE FROM nudges WHERE agent_id=? OR about_agent_id=?').run(id, id);
  if (released.length) logEvent(id, 'auto-release', released.join(' '));
  return released;
}

/* ---------- resources & leases ----------
 * Resources are hierarchical paths: "lab/bench-3", "k8s/staging", "db/migrations".
 * Holding a parent locks the whole subtree — "lab" blocks "lab/bench-3".
 */

export function normResource(r) {
  return String(r || '').trim().replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').toLowerCase();
}

export function resourceConflicts(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function liveLeases() {
  return db().prepare('SELECT * FROM leases WHERE expires_at > ? ORDER BY acquired_at').all(now());
}

export function acquire({ agentId, resource, ttl, mode = 'exclusive', purpose }) {
  const d = db();
  const t = now();
  const res = normResource(resource);
  if (!res) throw new Error('resource is required');
  if (!['exclusive', 'shared'].includes(mode)) throw new Error(`mode must be exclusive|shared`);

  const blockers = liveLeases().filter(
    (l) =>
      l.agent_id !== agentId &&
      resourceConflicts(res, l.resource) &&
      !(mode === 'shared' && l.mode === 'shared')
  );

  if (blockers.length) {
    d.prepare(
      `INSERT INTO waiters (resource,agent_id,mode,purpose,queued_at,expires_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(resource,agent_id) DO UPDATE SET expires_at=excluded.expires_at, mode=excluded.mode`
    ).run(res, agentId, mode, purpose ?? null, t, t + 900);

    return {
      granted: false,
      resource: res,
      blockers: blockers.map((b) => ({
        resource: b.resource,
        holder: b.agent_id,
        holder_label: labelOf(b.agent_id),
        mode: b.mode,
        purpose: b.purpose,
        expires_in: b.expires_at - t,
      })),
      also_waiting: waitersFor(res).filter((w) => w.agent_id !== agentId).length,
    };
  }

  const secs = parseDuration(ttl, 1800);
  d.prepare('DELETE FROM waiters WHERE agent_id=? AND resource=?').run(agentId, res);
  const prior = d.prepare('SELECT 1 FROM leases WHERE resource=? AND agent_id=?').get(res, agentId);
  d.prepare(
    `INSERT INTO leases (resource,agent_id,mode,purpose,acquired_at,expires_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(resource,agent_id) DO UPDATE SET
       mode=excluded.mode, purpose=excluded.purpose, expires_at=excluded.expires_at`
  ).run(res, agentId, mode, purpose ?? null, t, t + secs);

  if (!prior) logEvent(agentId, 'acquire', `${res} ${mode} ${fmtDur(secs)}`);
  return { granted: true, resource: res, mode, expires_in: secs, renewed: !!prior };
}

export function release({ agentId, resource }) {
  const d = db();
  if (resource === '*' || resource === undefined || resource === null) {
    const all = d.prepare('SELECT resource FROM leases WHERE agent_id=?').all(agentId).map(r => r.resource);
    d.prepare('DELETE FROM leases WHERE agent_id=?').run(agentId);
    if (all.length) logEvent(agentId, 'release', all.join(' '));
    return all;
  }
  const res = normResource(resource);
  const had = d.prepare('SELECT 1 FROM leases WHERE resource=? AND agent_id=?').get(res, agentId);
  d.prepare('DELETE FROM leases WHERE resource=? AND agent_id=?').run(res, agentId);
  if (had) logEvent(agentId, 'release', res);
  return had ? [res] : [];
}

export function waitersFor(res) {
  const t = now();
  return db()
    .prepare('SELECT * FROM waiters WHERE expires_at > ? ORDER BY queued_at').all(t)
    .filter((w) => resourceConflicts(res, w.resource));
}

/** Who, if anyone, blocks this agent from touching `resource`. */
export function blockedBy(agentId, resource) {
  const res = normResource(resource);
  const t = now();
  return liveLeases()
    .filter((l) => l.agent_id !== agentId && resourceConflicts(res, l.resource))
    .map((l) => ({ ...l, expires_in: l.expires_at - t, holder_label: labelOf(l.agent_id) }));
}

export function labelOf(agentId) {
  const r = db().prepare('SELECT label, ticket FROM agents WHERE id=?').get(agentId);
  return r ? r.label || r.ticket || agentId : agentId;
}

/** Resource names the fleet has actually used, for suggesting the real name. */
export function knownResources() {
  const d = db();
  const set = new Set(d.prepare('SELECT DISTINCT resource FROM leases').all().map((r) => r.resource));
  const rows = d.prepare(
    `SELECT detail FROM events WHERE kind IN ('acquire','release','auto-release')
       AND detail IS NOT NULL ORDER BY id DESC LIMIT 500`
  ).all();
  for (const e of rows) {
    for (const tok of String(e.detail).split(/\s+/)) {
      if (/^[a-z0-9][\w.-]*(?:\/[\w.-]+)+$/i.test(tok)) set.add(tok.toLowerCase());
    }
  }
  return [...set];
}

/* ---------- path claims ---------- */

export function globToRegex(glob) {
  let re = '';
  const g = String(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        // "**/" matches zero or more path segments
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

const literalPrefix = (glob) => String(glob).split(/[*?]/)[0].replace(/[^/]*$/, '');
const hasWildcard = (g) => /[*?]/.test(String(g));

/**
 * Do two path claims contend? Exact glob-vs-glob overlap is undecidable in
 * general, so this is deliberately approximate - but it must not flag two
 * distinct concrete files just because they sit in the same directory, which is
 * the common case of one agent editing src/x.ts while another edits src/y.ts.
 * Directory-prefix containment therefore only counts between wildcard globs.
 */
export function claimsOverlap(g1, g2) {
  const a = String(g1 || '').trim().replace(/\/+$/, '');
  const b = String(g2 || '').trim().replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  if (hasWildcard(b) && globToRegex(b).test(a)) return true;
  if (hasWildcard(a) && globToRegex(a).test(b)) return true;
  if (hasWildcard(a) && hasWildcard(b)) {
    const pa = literalPrefix(a), pb = literalPrefix(b);
    if (pa && pb && pa !== pb && (pa.startsWith(pb) || pb.startsWith(pa))) return true;
  }
  return false;
}

export function liveClaims() {
  return db().prepare('SELECT * FROM claims WHERE expires_at > ?').all(now());
}

export function claimPaths({ agentId, globs, ttl, purpose }) {
  const d = db();
  const t = now();
  const secs = parseDuration(ttl, 7200);
  const list = (Array.isArray(globs) ? globs : [globs]).map((g) => String(g).trim()).filter(Boolean);
  if (!list.length) throw new Error('globs is required');

  const others = liveClaims().filter((c) => c.agent_id !== agentId);
  const conflicts = [];
  for (const g of list) {
    for (const o of others) {
      if (claimsOverlap(g, o.glob)) {
        conflicts.push({ glob: g, their_glob: o.glob, holder: o.agent_id, holder_label: labelOf(o.agent_id), expires_in: o.expires_at - t });
      }
    }
  }

  for (const g of list) {
    d.prepare(
      `INSERT INTO claims (agent_id,glob,purpose,claimed_at,expires_at) VALUES (?,?,?,?,?)
       ON CONFLICT(agent_id,glob) DO UPDATE SET expires_at=excluded.expires_at, purpose=excluded.purpose`
    ).run(agentId, g, purpose ?? null, t, t + secs);
  }
  logEvent(agentId, 'claim', list.join(' '));
  return { claimed: list, expires_in: secs, conflicts };
}

const normGlob = (g) => String(g || '').trim().replace(/\/+$/, '');

/**
 * Give back path claims early. Accepts '*' for all of them.
 * Agents get the glob slightly wrong constantly, so this is forgiving about
 * trailing slashes, and when asked to unclaim a concrete file it reports the
 * broader glob that covers it rather than silently releasing more than asked.
 */
export function unclaim({ agentId, globs }) {
  const d = db();
  const mine = d.prepare('SELECT * FROM claims WHERE agent_id=? AND expires_at > ?').all(agentId, now());

  if (globs === '*' || globs === undefined || globs === null ||
      (Array.isArray(globs) && globs.length === 1 && globs[0] === '*')) {
    d.prepare('DELETE FROM claims WHERE agent_id=?').run(agentId);
    const all = mine.map((c) => c.glob);
    if (all.length) logEvent(agentId, 'unclaim', all.join(' '));
    return { released: all, notHeld: [], covered: [] };
  }

  const asked = (Array.isArray(globs) ? globs : [globs]).map(normGlob).filter(Boolean);
  if (!asked.length) throw new Error('globs is required (or "*" for all)');

  const released = [], notHeld = [], covered = [];
  for (const g of asked) {
    const hit = mine.find((c) => normGlob(c.glob) === g);
    if (hit) {
      d.prepare('DELETE FROM claims WHERE agent_id=? AND glob=?').run(agentId, hit.glob);
      released.push(hit.glob);
      continue;
    }
    // Asked to unclaim something inside a broader glob they hold: say so rather
    // than release the wider claim they did not ask about.
    const wider = mine.filter((c) => globToRegex(c.glob).test(g)).map((c) => c.glob);
    if (wider.length) covered.push({ asked: g, held: wider });
    else notHeld.push(g);
  }
  if (released.length) logEvent(agentId, 'unclaim', released.join(' '));
  return { released, notHeld, covered };
}

/** Path claims currently held by one agent. */
export function claimsOf(agentId) {
  return db().prepare('SELECT * FROM claims WHERE agent_id=? AND expires_at > ? ORDER BY claimed_at')
    .all(agentId, now());
}

/** Which live claim (if any) held by someone else covers this concrete path. */
export function claimOwners(agentId, relPath) {
  const t = now();
  return liveClaims()
    .filter((c) => c.agent_id !== agentId && globToRegex(c.glob).test(relPath))
    .map((c) => ({ ...c, holder_label: labelOf(c.agent_id), expires_in: c.expires_at - t }));
}

/* ---------- findings ---------- */

export function postFinding({ agentId, ticket, title, body, tags, severity = 'info', ttl, supersedes }) {
  if (!title) throw new Error('title is required');
  if (!['info', 'warn', 'blocker'].includes(severity)) throw new Error('severity must be info|warn|blocker');
  const secs = parseDuration(ttl, 21600); // 6h — stale infra findings are worse than none
  const tagStr = (Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/))
    .map((s) => String(s).trim().toLowerCase()).filter(Boolean).join(' ');
  const t = now();
  // Snapshot who posted this, rather than resolving it later from a session
  // record that may have been relabelled or ended by then.
  const who = db().prepare('SELECT label, workdir, ticket, branch FROM agents WHERE id=?').get(agentId);
  const r = db().prepare(
    `INSERT INTO findings (agent_id,ticket,title,body,tags,severity,created_at,expires_at,author_label,actor)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(agentId ?? null, ticket ?? null, title, body ?? null, tagStr, severity, t, t + secs,
        who ? (who.label || null) : null, who ? actorKey(who) : null);
  const id = Number(r.lastInsertRowid);

  // Retiring what this replaces is the whole point of superseding: a stale
  // warning left in the list outranks the correction that fixed it.
  const retired = [];
  const ids = (Array.isArray(supersedes) ? supersedes : supersedes === undefined || supersedes === null ? [] : [supersedes])
    .map((v) => parseInt(v, 10)).filter((v) => Number.isInteger(v) && v !== id);
  for (const old of ids) {
    const row = db().prepare('SELECT * FROM findings WHERE id=? AND retired_at IS NULL').get(old);
    if (!row) continue;
    db().prepare('UPDATE findings SET retired_at=?, retired_by=?, retired_reason=?, superseded_by=? WHERE id=?')
      .run(t, agentId ?? null, `superseded by #${id}`, id, old);
    retired.push(old);
  }
  if (retired.length) {
    db().prepare('UPDATE findings SET supersedes=? WHERE id=?').run(retired.join(' '), id);
  }
  logEvent(agentId, 'finding', `#${id} ${title}${retired.length ? ` (supersedes ${retired.map((n) => '#' + n).join(' ')})` : ''}`);
  return { id, tags: tagStr, severity, expires_in: secs, superseded: retired, requested: ids };
}

/** Withdraw a finding that is no longer true. Kept, not deleted, for the record. */
export function retractFinding({ agentId, id, reason }) {
  const d = db();
  const row = d.prepare('SELECT * FROM findings WHERE id=?').get(id);
  if (!row) return { ok: false, why: 'no such finding' };
  if (row.retired_at) return { ok: false, why: 'already retired', row };
  d.prepare('UPDATE findings SET retired_at=?, retired_by=?, retired_reason=? WHERE id=?')
    .run(now(), agentId ?? null, reason ?? null, id);
  logEvent(agentId, 'retract', `#${id} ${reason || ''}`);
  const who = findingIsMine(row, agentId);
  return { ok: true, row, author: findingAuthor(row), wasMine: who.mine, sameActor: who.sameActor };
}

/** Correct a finding in place - downgrade its severity, fix stale wording, retime it. */
export function amendFinding({ agentId, id, title, body, tags, severity, ttl }) {
  const d = db();
  const row = d.prepare('SELECT * FROM findings WHERE id=?').get(id);
  if (!row) return { ok: false, why: 'no such finding' };
  if (row.retired_at) return { ok: false, why: 'already retired', row };
  if (severity && !['info', 'warn', 'blocker'].includes(severity)) throw new Error('severity must be info|warn|blocker');
  const t = now();
  const tagStr = tags === undefined ? row.tags
    : (Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/))
        .map((x) => String(x).trim().toLowerCase()).filter(Boolean).join(' ');
  const expires = ttl === undefined ? row.expires_at : t + parseDuration(ttl, 21600);
  d.prepare(`UPDATE findings SET title=?, body=?, tags=?, severity=?, expires_at=?, amended_at=? WHERE id=?`)
    .run(title ?? row.title, body === undefined ? row.body : body, tagStr,
         severity ?? row.severity, expires, t, id);
  logEvent(agentId, 'amend', `#${id}${severity && severity !== row.severity ? ` ${row.severity}->${severity}` : ''}`);
  const who = findingIsMine(row, agentId);
  return { ok: true, before: row, after: d.prepare('SELECT * FROM findings WHERE id=?').get(id),
           author: findingAuthor(row), wasMine: who.mine, sameActor: who.sameActor };
}

export function findings({ tags, query, severity, since, limit = 10, includeRetired = false } = {}) {
  const t = now();
  let rows = db().prepare(
    `SELECT * FROM findings WHERE expires_at > ?${includeRetired ? '' : ' AND retired_at IS NULL'}
     ORDER BY created_at DESC`
  ).all(t);
  const want = (Array.isArray(tags) ? tags : String(tags || '').split(/[\s,]+/))
    .map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (want.length) rows = rows.filter((r) => want.some((w) => r.tags.split(' ').includes(w)));
  if (severity) rows = rows.filter((r) => r.severity === severity);
  if (since) { const cut = t - parseDuration(since, 86400); rows = rows.filter((r) => r.created_at >= cut); }
  if (query) {
    const q = String(query).toLowerCase();
    rows = rows.filter((r) => (r.title + ' ' + (r.body || '') + ' ' + r.tags).toLowerCase().includes(q));
  }
  const order = { blocker: 0, warn: 1, info: 2 };
  rows.sort((a, b) => (order[a.severity] - order[b.severity]) || (b.created_at - a.created_at));
  return rows.slice(0, Math.max(1, Math.min(50, limit))).map((r) => ({ ...r, age: t - r.created_at }));
}

export function dropFinding(id) {
  return db().prepare('DELETE FROM findings WHERE id=?').run(id).changes > 0;
}

/* ---------- guard rule proposals ----------
 * Agents can propose rules; proposals never affect enforcement until a human
 * promotes one. The thing being constrained does not get to edit the constraint.
 */

export function addProposal({ agentId, ticket, pattern, resource, rationale, example_command }) {
  const d = db();
  const dup = d.prepare(
    `SELECT * FROM guard_proposals WHERE status='pending' AND pattern=? AND resource=?`
  ).get(pattern, resource);
  if (dup) return { id: dup.id, duplicate: true };
  const r = d.prepare(
    `INSERT INTO guard_proposals (agent_id,ticket,pattern,resource,rationale,example_command,created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(agentId ?? null, ticket ?? null, pattern, resource, rationale ?? null, example_command ?? null, now());
  logEvent(agentId, 'propose-rule', `${resource} <- /${pattern}/`);
  return { id: Number(r.lastInsertRowid), duplicate: false };
}

export function proposals({ status = 'pending' } = {}) {
  const d = db();
  return status === 'all'
    ? d.prepare('SELECT * FROM guard_proposals ORDER BY id DESC').all()
    : d.prepare('SELECT * FROM guard_proposals WHERE status=? ORDER BY id DESC').all(status);
}

export function reviewProposal({ id, status, reason }) {
  const d = db();
  const row = d.prepare('SELECT * FROM guard_proposals WHERE id=?').get(id);
  if (!row) return { ok: false, why: 'no such proposal' };
  if (row.status !== 'pending') return { ok: false, why: `already ${row.status}`, row };
  d.prepare('UPDATE guard_proposals SET status=?, reviewed_at=?, reviewed_reason=? WHERE id=?')
    .run(status, now(), reason ?? null, id);
  return { ok: true, row };
}

/* ---------- nudge cooldown ----------
 * Warning once is helpful; warning on every prompt is nagging, and an agent
 * that nags gets ignored. One nudge per (session, other agent) per cooldown.
 */

export function shouldNudge(agentId, aboutId, cooldown = 1800) {
  const row = db().prepare('SELECT at FROM nudges WHERE agent_id=? AND about_agent_id=?').get(agentId, aboutId);
  return !row || now() - row.at > cooldown;
}

export function recordNudge(agentId, aboutId) {
  db().prepare(
    `INSERT INTO nudges (agent_id,about_agent_id,at) VALUES (?,?,?)
     ON CONFLICT(agent_id,about_agent_id) DO UPDATE SET at=excluded.at`
  ).run(agentId, aboutId, now());
}

export function clearNudges(agentId) {
  db().prepare('DELETE FROM nudges WHERE agent_id=?').run(agentId);
}

/* ---------- events ---------- */

export function logEvent(agentId, kind, detail) {
  try {
    db().prepare('INSERT INTO events (at,agent_id,kind,detail) VALUES (?,?,?,?)')
      .run(now(), agentId ?? null, kind, detail ?? null);
  } catch { /* never let the audit trail break a real operation */ }
}

export function recentEvents(limit = 20) {
  return db().prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(Math.min(200, limit));
}
