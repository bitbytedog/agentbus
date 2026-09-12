/* Minimal MCP stdio server: newline-delimited JSON-RPC 2.0, zero dependencies.
 * Nothing may ever write to stdout except protocol frames — logs go to stderr. */

import { execFileSync } from 'node:child_process';
import * as core from './core.mjs';
import { fmtRoster, fmtLeases, fmtAcquire, fmtFindings } from './fmt.mjs';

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
    id: self.id, pid: self.pid, branch,
    ticket: ticketFromBranch(branch), workdir: cwd,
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
      return fmtAcquire(core.acquire({ agentId: me(), resource: a.resource, ttl: a.ttl, mode: a.mode || 'exclusive', purpose: a.purpose }));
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
    }, ['title']),
    run(a) {
      const agent = core.roster().find((r) => r.id === self.id);
      const r = core.postFinding({ agentId: me(), ticket: agent?.ticket, title: a.title, body: a.body, tags: a.tags, severity: a.severity, ttl: a.ttl });
      return `Posted finding #${r.id} [${r.severity}] visible to the fleet for ${core.fmtDur(r.expires_in)}.`;
    },
  },
  {
    name: 'findings',
    description:
      'Read what other agents have shared. Call this BEFORE debugging shared infrastructure or chasing a confusing failure — someone else may already have diagnosed it. Filter by tag or free-text query.',
    inputSchema: S({
      tags: { type: 'array', items: { type: 'string' }, description: 'Only findings with any of these tags.' },
      query: str('Free-text match on title/body/tags.'),
      severity: { type: 'string', enum: ['info', 'warn', 'blocker'] },
      since: str('Only findings newer than this, e.g. "2h".'),
      limit: { type: 'integer', description: 'Max results, default 10.' },
    }),
    run(a) { me(); return fmtFindings(core.findings(a)); },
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
