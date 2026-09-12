/* Minimal MCP stdio server: newline-delimited JSON-RPC 2.0, zero dependencies.
 * Nothing may ever write to stdout except protocol frames — logs go to stderr. */

import { execFileSync } from 'node:child_process';
import * as core from './core.mjs';
import { fmtRoster, fmtLeases, fmtAcquire, fmtFindings } from './fmt.mjs';
import { guardedResources, suggestResource, validateProposal } from './guard.mjs';

const VERSION = '0.1.0';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

const log = (...a) => process.stderr.write('[agentbus] ' + a.join(' ') + '\n');

/* ---------- session identity ---------- */

const self = core.selfIdFromServer();
const cwd = process.env.AGENTBUS_CWD || process.cwd();

function gitInfo(dir) {
  const run = (args) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch { return ''; }
  };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  return { branch: branch && branch !== 'HEAD' ? branch : '' };
}

/** Guess a ticket id from a branch name: feature/ABC-123-thing -> ABC-123 */
function ticketFromBranch(b) {
  const m = String(b || '').match(/([A-Z][A-Z0-9]+-\d+|\b\d{4,6}\b)/);
  return m ? m[1] : '';
}

function ensureRegistered() {
  const { branch } = gitInfo(cwd);
  return core.announce({
    id: self.id, pid: self.pid, branch: branch || undefined,
    ticket: ticketFromBranch(branch) || undefined, workdir: cwd,
  });
}

const me = () => { core.heartbeat(self.id); return self.id; };

/* ---------- tools ---------- */

const S = (props, required = []) => ({ type: 'object', properties: props, required });
const str = (description) => ({ type: 'string', description });

const TOOLS = [
  {
    name: 'announce',
    description:
      'Register or update this Claude session on the shared bus: what ticket and branch it is on, and a one-line summary of current work. Call once at the start of a task and again whenever the focus changes. Returns other live agents plus any blocker findings.',
    inputSchema: S({
      ticket: str('Ticket / work item id, e.g. "AB-1423".'),
      summary: str('One line: what you are doing right now.'),
      branch: str('Git branch, if not auto-detected.'),
      label: str('Short display name for this agent.'),
    }),
    run(a) {
      core.announce({
        id: self.id, pid: self.pid, workdir: cwd,
        ticket: a.ticket, summary: a.summary, branch: a.branch, label: a.label,
      });
      const others = core.roster().filter((r) => r.id !== self.id);
      const blockers = core.findings({ severity: 'blocker', limit: 5 });
      const out = [`Registered as ${self.id}.`, '', 'Other agents:', fmtRoster(others, self.id)];
      if (blockers.length) out.push('', 'Active blocker findings:', fmtFindings(blockers));
      const overlap = others.filter((o) => a.ticket && o.ticket === a.ticket);
      if (overlap.length) {
        out.push('', `WARNING: ${overlap.map((o) => o.id).join(', ')} already on ticket ${a.ticket}. Coordinate before editing.`);
      }
      return out.join('\n');
    },
  },
  {
    name: 'roster',
    description:
      'List the other Claude sessions currently running on this machine, what each is working on, and how long each has been idle. Use before starting work that might overlap with someone else.',
    inputSchema: S({}),
    run() {
      const rows = core.roster();
      const leases = core.liveLeases();
      return [
        fmtRoster(rows, self.id),
        '',
        'Leases:',
        fmtLeases(leases, self.id, core.labelOf),
      ].join('\n');
    },
  },
  {
    name: 'acquire',
    description:
      'Take an advisory lease on a shared resource before using it — lab hardware, a deploy target, a shared database, a CI pipeline. Resources are hierarchical paths like "lab/bench-3", "k8s/staging", "db/migrations"; holding a parent locks the whole subtree. NEVER BLOCKS: if another agent holds it you are told who and for how long, and you must go do something else and retry later. Always release when done.',
    inputSchema: S({
      resource: str('Hierarchical resource path, e.g. "lab/bench-3" or "k8s/staging".'),
      ttl: str('How long you need it, e.g. "20m", "2h". Default 30m. Ask for the smallest honest window.'),
      mode: { type: 'string', enum: ['exclusive', 'shared'], description: 'exclusive (default) blocks everyone; shared allows other shared holders (e.g. read-only use).' },
      purpose: str('One line: why you need it. Other agents see this.'),
    }, ['resource']),
    run(a) {
      const agentId = me();
      const res = core.normResource(a.resource);
      const text = fmtAcquire(core.acquire({ agentId, resource: res, ttl: a.ttl, mode: a.mode || 'exclusive', purpose: a.purpose }));
      // A lease on an invented name protects nothing, and the agent would only
      // find out when a guard rule blocked the command it was preparing to run.
      const hint = suggestResource(res, core.knownResources());
      if (!hint) return text;
      return text + `\n\nNOTE: no guarded resource is called "${res}". The fleet uses ` +
        `"${hint.name}" (${hint.source}) — a lease on the wrong name protects nothing. ` +
        `Acquire "${hint.name}" instead, and release "${res}". Call "resources" to see the full namespace.`;
    },
  },
  {
    name: 'release',
    description:
      'Release a lease on a shared resource so waiting agents can proceed. Pass "*" to release everything. Call this as soon as you are finished with the resource — do not sit on a lease while you do unrelated work. For file paths you claimed with claim_paths, use "unclaim" instead.',
    inputSchema: S({ resource: str('Resource path, or "*" for all of yours.') }, ['resource']),
    run(a) {
      const r = core.release({ agentId: me(), resource: a.resource });
      if (!r.length) return 'You held no matching lease.';
      const waiting = r.flatMap((res) => core.waitersFor(res)).filter((w) => w.agent_id !== self.id);
      const claims = core.claimsOf(self.id);
      return `Released: ${r.join(', ')}` +
        (waiting.length ? `\nHanded off to waiting agent(s): ${[...new Set(waiting.map((w) => core.labelOf(w.agent_id)))].join(', ')}` : '') +
        (claims.length ? `\nYou still hold path claims on ${claims.map((c) => c.glob).join(', ')} — call "unclaim" if you are done editing them.` : '');
    },
  },
  {
    name: 'renew',
    description: 'Extend a lease you already hold. Use when work is taking longer than the TTL you asked for, before it expires.',
    inputSchema: S({ resource: str('Resource path.'), ttl: str('Additional time, e.g. "30m".') }, ['resource']),
    run(a) { return fmtAcquire(core.acquire({ agentId: me(), resource: a.resource, ttl: a.ttl, purpose: a.purpose })); },
  },
  {
    name: 'resources',
    description:
      'List the canonical names of the shared resources this machine guards, before you try to acquire one. Resource names are conventions, not free text: a lease on a name nobody else uses protects nothing, and commands are blocked by name. Call this rather than guessing a namespace.',
    inputSchema: S({}),
    run() {
      me();
      const guarded = guardedResources();
      const held = core.liveLeases();
      const heldSet = new Set(held.map((l) => l.resource));
      const seen = core.knownResources().filter((r) => !heldSet.has(r));
      const lines = ['GUARDED — a command matching these needs the lease first:'];
      for (const g of guarded) lines.push(`  ${g.resource}`);
      lines.push('', 'HELD RIGHT NOW:');
      lines.push(held.length ? fmtLeases(held, self.id, core.labelOf) : '  Nothing.');
      if (seen.length) {
        lines.push('', 'ALSO USED BY THE FLEET RECENTLY (not guarded, but the established name):');
        for (const r of seen.slice(0, 20)) lines.push(`  ${r}`);
      }
      const pending = core.proposals({ status: 'pending' });
      if (pending.length) {
        lines.push('', 'PROPOSED BUT NOT ENFORCED (awaiting human review — do not rely on these):');
        for (const p of pending.slice(0, 10)) lines.push(`  #${p.id} ${p.resource} <- /${p.pattern}/`);
      }
      lines.push('', 'Names are hierarchical; holding a parent locks the subtree. ' +
        '<angle brackets> mark the part you fill in, so "k8s/<prod|production|staging>" means you ' +
        'acquire "k8s/prod". When proposing a rule, that same placeholder is written "{1}" (a reference ' +
        'to the first capture group of your pattern); the <angle> form is accepted there too. ' +
        'Resources not listed here are free to invent, but prefer an existing namespace so other ' +
        'agents recognise it.');
      return lines.join('\n');
    },
  },
  {
    name: 'claim_paths',
    description:
      'Claim the files or directories you are about to edit, as globs (e.g. "src/auth/**"). Warns you if another agent has already claimed overlapping paths. This is how you avoid two sessions editing the same code and clobbering each other. Call "unclaim" as soon as you are done with those files rather than letting the claim expire.',
    inputSchema: S({
      globs: { type: 'array', items: { type: 'string' }, description: 'Repo-relative globs, e.g. ["src/auth/**","docs/auth.md"].' },
      ttl: str('How long, e.g. "2h". Default 2h.'),
      purpose: str('One line: what change you are making.'),
    }, ['globs']),
    run(a) {
      const r = core.claimPaths({ agentId: me(), globs: a.globs, ttl: a.ttl, purpose: a.purpose });
      const out = [`Claimed ${r.claimed.join(', ')} for ${core.fmtDur(r.expires_in)}.`];
      if (r.conflicts.length) {
        out.push('', 'OVERLAP with existing claims — coordinate before editing:');
        for (const c of r.conflicts) out.push(`  ${c.glob} overlaps ${c.their_glob} held by ${c.holder_label} (frees in ~${core.fmtDur(c.expires_in)})`);
      }
      return out.join('\n');
    },
  },
  {
    name: 'unclaim',
    description:
      'Give back path claims as soon as you have finished editing those files, so other agents are free to work on them. Pass "*" to release all of your claims. Do this the moment the edits are done — do not hold claims until they expire, and do not hold them while you wait on a build, a review or the user. For shared resources like lab hardware or deploy targets, use "release" instead.',
    inputSchema: S({
      globs: {
        oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
        description: 'The globs to give back, exactly as you claimed them, or "*" for all of yours.',
      },
    }, ['globs']),
    run(a) {
      const agentId = me();
      const r = core.unclaim({ agentId, globs: a.globs });
      const lines = [];
      if (r.released.length) {
        lines.push(`Released claim on ${r.released.join(', ')}. Other agents may now edit those paths.`);
      }
      for (const c of r.covered) {
        lines.push(`Not released: you claimed ${c.held.join(', ')}, which is broader than ${c.asked}. ` +
                   `Unclaim the whole glob if you are done with it, or leave it if you are still editing elsewhere under it.`);
      }
      if (r.notHeld.length) {
        // An agent asking to unclaim a resource name has confused the two concepts.
        const asLease = core.liveLeases().filter(
          (l) => l.agent_id === agentId && r.notHeld.some((g) => core.resourceConflicts(core.normResource(g), l.resource))
        );
        if (asLease.length) {
          lines.push(`You hold no such path claim, but you do hold a lease on ${asLease.map((l) => l.resource).join(', ')}. ` +
                     `Use "release" for shared resources; "unclaim" is only for file paths.`);
        } else {
          lines.push(`You held no claim on ${r.notHeld.join(', ')}.`);
        }
      }
      const left = core.claimsOf(agentId);
      lines.push(left.length ? `Still claimed by you: ${left.map((c) => c.glob).join(', ')}` : 'You now hold no path claims.');
      return lines.join('\n');
    },
  },
  {
    name: 'post_finding',
    description:
      'Share something the whole fleet needs to know — broken shared infrastructure, a misleading test failure, a workaround, a gotcha. Use severity "blocker" for things that will waste other agents\' time (e.g. "staging redis is OOMing, test failures there are not your bug"). Findings expire; keep the TTL honest.',
    inputSchema: S({
      title: str('One line, specific and actionable.'),
      body: str('Optional detail: symptoms, workaround, how to verify.'),
      tags: { type: 'array', items: { type: 'string' }, description: 'e.g. ["staging","redis","flaky-test"].' },
      severity: { type: 'string', enum: ['info', 'warn', 'blocker'], description: 'blocker = will waste other agents\' time right now.' },
      ttl: str('How long it stays true, e.g. "2h", "24h". Default 6h.'),
      supersedes: {
        oneOf: [{ type: 'array', items: { type: 'integer' } }, { type: 'integer' }],
        description: 'Finding id(s) this replaces. They are retired automatically, so readers do not hit the stale version first. Use this instead of leaving a correction to compete with what it corrects.',
      },
    }, ['title']),
    run(a) {
      const agent = core.roster().find((r) => r.id === self.id);
      const r = core.postFinding({
        agentId: me(), ticket: agent?.ticket, title: a.title, body: a.body,
        tags: a.tags, severity: a.severity, ttl: a.ttl, supersedes: a.supersedes,
      });
      let text = `Posted finding #${r.id} [${r.severity}] visible to the fleet for ${core.fmtDur(r.expires_in)}.`;
      if (r.superseded.length) text += ` Retired ${r.superseded.map((n) => '#' + n).join(', ')}.`;
      const missed = r.requested.filter((n) => !r.superseded.includes(n));
      if (missed.length) text += ` Could not retire ${missed.map((n) => '#' + n).join(', ')} (not found, or already retired).`;
      return text;
    },
  },
  {
    name: 'findings',
    description:
      'Read what other agents have shared. Call this BEFORE debugging shared infrastructure or chasing a confusing failure — someone else may already have diagnosed it. Filter by tag or free-text query. Retracted findings are hidden; pass include_retired to see them.',
    inputSchema: S({
      tags: { type: 'array', items: { type: 'string' }, description: 'Only findings with any of these tags.' },
      query: str('Free-text match on title/body/tags.'),
      severity: { type: 'string', enum: ['info', 'warn', 'blocker'] },
      since: str('Only findings newer than this, e.g. "2h".'),
      limit: { type: 'integer', description: 'Max results, default 10.' },
      include_retired: { type: 'boolean', description: 'Also show withdrawn and superseded findings.' },
    }),
    run(a) { me(); return fmtFindings(core.findings({ ...a, includeRetired: a.include_retired })); },
  },
  {
    name: 'propose_guard_rule',
    description:
      'Propose that a command pattern should require a resource lease, when you have found shared infrastructure the guard rules do not cover yet. This is a SUGGESTION ONLY: it is queued for a human to review and has no effect on what is enforced, so do not rely on it taking effect and do not propose a rule as a way around being blocked. Propose only from experience - a real collision or near miss you actually hit.',
    inputSchema: S({
      example_command: str('A real command this should catch, e.g. "ssh vm-7 ./run.sh". Required, and the pattern must match it.'),
      pattern: str('JS regex, case-insensitive, matched against the whole command line. Make it specific: it must not match ordinary commands like "git status" or "terraform plan".'),
      resource: str('The resource name to require, e.g. "lab/vm". For a name that varies, use a placeholder referring to a capture group in your pattern: either "lab/{1}" or the angle form "lab/<name>" that the resources tool displays — both are accepted. Prefer an existing namespace; call "resources" first.'),
      rationale: str('One or two lines: what collision or near miss you hit that this would have prevented.'),
    }, ['example_command', 'pattern', 'resource']),
    run(a) {
      const agentId = me();
      const v = validateProposal(a);
      if (v.covered) {
        return `No proposal needed: ${JSON.stringify(v.normalized.example_command)} is already guarded as ` +
               `"${v.covered.resource}". Acquire that resource instead.`;
      }
      if (!v.ok) {
        return `Proposal rejected, nothing was queued:\n` + v.errors.map((e) => `  - ${e}`).join('\n') +
               `\nFix the pattern and try again, or post a finding describing the gap instead.`;
      }
      const agent = core.roster().find((r) => r.id === self.id);
      const r = core.addProposal({
        agentId, ticket: agent?.ticket, rationale: a.rationale, ...v.normalized,
      });
      return (r.duplicate
        ? `An identical proposal is already queued as #${r.id}.`
        : `Queued proposal #${r.id}: "${v.normalized.resource}" for /${v.normalized.pattern}/.`) +
        `\nIt is NOT enforced. A human must review it ("agentbus proposals"). ` +
        `Meanwhile, acquire "${v.normalized.resource}" by convention and tell other agents via post_finding, ` +
        `so the fleet coordinates on it before the rule exists.`;
    },
  },
  {
    name: 'retract_finding',
    description:
      'Withdraw a finding that is no longer true, so nobody acts on it. Do this as soon as the thing you reported is fixed, or as soon as you realise you were wrong — a stale warning is worse than no warning, because it sorts above the correction and readers hit it first. You may retract another agent\'s finding if you have verified it no longer holds; say so in the reason.',
    inputSchema: S({
      id: { type: 'integer', description: 'The finding id, as shown in the findings list.' },
      reason: str('One line: why it no longer holds. Other agents see this in the audit log.'),
    }, ['id']),
    run(a) {
      const agentId = me();
      const r = core.retractFinding({ agentId, id: a.id, reason: a.reason });
      if (!r.ok) return `Could not retract #${a.id}: ${r.why}.`;
      const whose = r.wasMine ? ''
        : r.sameActor ? ' It was posted by you in an earlier session.'
        : ` Note: that finding was posted by ${core.labelOf(r.row.agent_id)} (${r.row.agent_id}), not you.`;
      return `Retracted #${a.id} ("${r.row.title}").${whose}` +
        ' It no longer appears in the findings list.';
    },
  },
  {
    name: 'amend_finding',
    description:
      'Correct a finding in place, keeping its id. Use this to downgrade severity once something stops being urgent, to fix wording that has gone stale (a promise to keep watching that you are no longer keeping), or to extend or shorten how long it stays true. Prefer amending over posting a second finding that competes with the first.',
    inputSchema: S({
      id: { type: 'integer', description: 'The finding id.' },
      title: str('Replacement title.'),
      body: str('Replacement body. Pass an empty string to clear it.'),
      tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tags.' },
      severity: { type: 'string', enum: ['info', 'warn', 'blocker'], description: 'New severity — downgrade once it stops being urgent.' },
      ttl: str('New lifetime from now, e.g. "30m".'),
    }, ['id']),
    run(a) {
      const agentId = me();
      const r = core.amendFinding({ agentId, id: a.id, title: a.title, body: a.body, tags: a.tags, severity: a.severity, ttl: a.ttl });
      if (!r.ok) return `Could not amend #${a.id}: ${r.why}.`;
      const bits = [];
      if (r.before.severity !== r.after.severity) bits.push(`severity ${r.before.severity} -> ${r.after.severity}`);
      if (r.before.title !== r.after.title) bits.push('title');
      if (r.before.body !== r.after.body) bits.push('body');
      if (r.before.tags !== r.after.tags) bits.push('tags');
      if (r.before.expires_at !== r.after.expires_at) bits.push(`expiry now ${core.fmtDur(r.after.expires_at - Math.floor(Date.now() / 1000))} away`);
      const whose = r.wasMine ? ''
        : r.sameActor ? ' It was posted by you in an earlier session.'
        : ` Note: that finding was posted by ${core.labelOf(r.before.agent_id)} (${r.before.agent_id}), not you.`;
      return `Amended #${a.id}${bits.length ? ': ' + bits.join(', ') : ' (no change)'}.${whose}`;
    },
  },
  {
    name: 'status',
    description: 'Everything at once: the fleet roster, all active leases and path claims, and current blocker findings. Good first call when picking up a task or resuming after a break.',
    inputSchema: S({}),
    run() {
      me();
      const t = Math.floor(Date.now() / 1000);
      const claims = core.liveClaims();
      return [
        'AGENTS', fmtRoster(core.roster(), self.id),
        '', 'LEASES', fmtLeases(core.liveLeases(), self.id, core.labelOf),
        '', 'PATH CLAIMS',
        claims.length
          ? claims.map((c) => `${c.agent_id === self.id ? '*' : ' '}${c.glob} ${core.labelOf(c.agent_id)} exp ${core.fmtDur(c.expires_at - t)}`).join('\n')
          : 'None.',
        '', 'GUARDED RESOURCE NAMES', guardedResources().map((g) => `  ${g.resource}`).join('\n'),
        '', 'FINDINGS', fmtFindings(core.findings({ limit: 8 })),
      ].join('\n');
    },
  },
];

const BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

/* ---------- JSON-RPC plumbing ---------- */

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
const err = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      ensureRegistered();
      return ok(id, {
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agentbus', version: VERSION },
        instructions:
          'Shared coordination bus for the Claude sessions running on this machine. ' +
          'Call status or roster before starting work that touches shared infrastructure; ' +
          'acquire before using shared resources and release when done; ' +
          'check findings before debugging shared infra, and post_finding when you learn something the fleet needs.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return;
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = BY_NAME[params?.name];
      if (!tool) return err(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const text = tool.run(params.arguments || {}) ?? '';
        return ok(id, { content: [{ type: 'text', text: String(text) }] });
      } catch (e) {
        log('tool error', params?.name, e.message);
        return ok(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    // Declared unsupported, but answer politely rather than erroring.
    case 'resources/list': return ok(id, { resources: [] });
    case 'prompts/list':   return ok(id, { prompts: [] });
    default:
      if (isNotification) return;
      return err(id, -32601, `Method not found: ${method}`);
  }
}

export function main() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log('bad JSON frame'); continue; }
      try { handle(msg); } catch (e) {
        log('handler crashed:', e.stack || e.message);
        if (msg?.id != null) err(msg.id, -32603, e.message);
      }
    }
  });

  // Stdin closing means the Claude session that owns us is gone, so drop its
  // leases. But if the id was supplied explicitly the caller owns this agent's
  // lifecycle and our process exiting says nothing about it.
  const ownsLifecycle = self.pid !== null;
  const bye = () => {
    if (ownsLifecycle) { try { core.endAgent(self.id, 'session closed'); } catch {} }
    process.exit(0);
  };
  process.stdin.on('end', bye);
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
  log(`ready as ${self.id} (session pid ${self.pid}) cwd=${cwd}`);
}
