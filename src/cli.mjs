import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import * as core from './core.mjs';
import { db, now, BUS_HOME, DB_PATH } from './db.mjs';
import { fmtRoster, fmtLeases, fmtFindings } from './fmt.mjs';
import { whoseTask, explainReasons } from './relevance.mjs';

const out = (s) => process.stdout.write(s + '\n');
const die = (s, code = 1) => { process.stderr.write(s + '\n'); process.exit(code); };

/* ---------- guard rules ---------- */

const GUARD_PATH = join(BUS_HOME, 'guard.json');

const DEFAULT_GUARD = {
  _comment:
    'Bash commands matching `pattern` require an agentbus lease on `resource` before they run. ' +
    '{1},{2}.. interpolate regex capture groups. Patterns are JS regex, case-insensitive. ' +
    'Set enabled:false to disable a rule without deleting it.',
  rules: [
    { pattern: 'terraform\\s+(apply|destroy)', resource: 'infra/terraform', enabled: true },
    { pattern: '\\bkubectl\\b[^\\n]*(?:\\s-n|\\s--namespace)[=\\s]+(prod|production|staging)\\b', resource: 'k8s/{1}', enabled: true },
    { pattern: '\\bhelm\\s+(?:install|upgrade|uninstall|rollback)\\b', resource: 'k8s/helm', enabled: true },
    { pattern: '\\bssh\\s+(?:[\\w.-]+@)?(lab[\\w.-]*|bench[\\w.-]*)', resource: 'lab/{1}', enabled: true },
    { pattern: '\\bdocker\\s+compose\\b[^\\n]*\\b(up|down)\\b', resource: 'docker/compose', enabled: true },
    { pattern: '\\b(?:alembic|flyway|liquibase)\\b|\\bmigrate\\s+(?:up|down)\\b|\\b(?:rails|php artisan)\\s+(?:db:)?migrate\\b', resource: 'db/migrations', enabled: true },
    { pattern: '\\baz\\s+pipelines\\s+run\\b|\\bgh\\s+workflow\\s+run\\b', resource: 'ci/pipeline', enabled: true },
  ],
  nudge: {
    _comment:
      'Warn when a prompt looks like it was meant for a different Claude session. ' +
      'minScore: absolute floor. ratio: how much better the other session must score than this one. ' +
      'cooldown: seconds before re-warning about the same agent.',
    enabled: true,
    minScore: 4,
    ratio: 2.0,
    cooldown: 1800,
  },
};

function loadGuard() {
  try {
    if (existsSync(GUARD_PATH)) return JSON.parse(readFileSync(GUARD_PATH, 'utf8'));
  } catch (e) { process.stderr.write(`[agentbus] guard.json unreadable (${e.message}), using defaults\n`); }
  return DEFAULT_GUARD;
}

function matchGuard(command) {
  for (const r of loadGuard().rules || []) {
    if (r.enabled === false) continue;
    let re;
    try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
    const m = command.match(re);
    if (m) {
      const resource = String(r.resource).replace(/\{(\d+)\}/g, (_, i) => (m[+i] || 'unknown').toLowerCase());
      return { resource, rule: r };
    }
  }
  return null;
}

/* ---------- identity for hooks ---------- */

function psInfo(pid) {
  try {
    const s = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const sp = s.indexOf(' ');
    return sp < 0 ? null : { ppid: parseInt(s.slice(0, sp), 10) || 0, comm: s.slice(sp + 1).trim() };
  } catch { return null; }
}

/** Nearest ancestor process that is the Claude session itself. */
function findSessionPid() {
  let pid = process.ppid;
  for (let i = 0; i < 14 && pid > 1; i++) {
    const info = psInfo(pid);
    if (!info) break;
    if (/(^|\/)claude$/i.test(info.comm) || /claude/i.test(info.comm)) return pid;
    pid = info.ppid;
  }
  return 0;
}

/** Resolve this hook invocation to an agent id, registering if needed. */
function hookAgent(input, { register = false } = {}) {
  const pid = findSessionPid();
  if (pid) {
    const id = core.idForPid(pid);
    const row = db().prepare('SELECT * FROM agents WHERE id=?').get(id);
    if (row || register) {
      const cwd = input.cwd || process.cwd();
      let branch = '';
      try {
        branch = execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {}
      if (branch === 'HEAD') branch = '';
      if (register) {
        const tm = branch.match(/([A-Z][A-Z0-9]+-\d+)/);
        core.announce({ id, pid, workdir: cwd, branch, ticket: tm ? tm[1] : undefined });
      } else core.heartbeat(id);
      return { id, pid, cwd, row: db().prepare('SELECT * FROM agents WHERE id=?').get(id) };
    }
  }
  const row = core.resolveAgentByAncestry();
  return row ? { id: row.id, pid: row.pid, cwd: input.cwd || row.workdir, row } : null;
}

function readStdin() {
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

/* ---------- hooks ---------- */

/* PreToolUse blocks with exit code 2; stderr is fed back to Claude as the reason. */
const BLOCK = (msg) => { process.stderr.write(msg + '\n'); process.exit(2); };

function hookSessionStart() {
  const input = readStdin();
  const a = hookAgent(input, { register: true });
  if (!a) process.exit(0);

  const others = core.roster().filter((r) => r.id !== a.id);
  const blockers = core.findings({ severity: 'blocker', limit: 5 });
  if (!others.length && !blockers.length) process.exit(0);

  // SessionStart stdout is injected into the session's context.
  const lines = [`[agentbus] You are agent ${a.id}. Other Claude sessions running on this machine:`, fmtRoster(others, a.id)];
  const leases = core.liveLeases();
  if (leases.length) lines.push('', 'Shared resources currently leased:', fmtLeases(leases, a.id, core.labelOf));
  if (blockers.length) lines.push('', 'Active blocker findings from other agents:', fmtFindings(blockers));
  lines.push('', 'Use the agentbus tools to coordinate: status, acquire/release, claim_paths, findings, post_finding.');
  out(lines.join('\n'));
}

function hookPreTool() {
  const input = readStdin();
  const tool = input.tool_name || '';
  const ti = input.tool_input || {};
  const a = hookAgent(input);
  if (!a) process.exit(0); // unregistered session: never block

  if (tool === 'Bash') {
    const cmd = String(ti.command || '');
    const hit = matchGuard(cmd);
    if (!hit) process.exit(0);

    const held = core.liveLeases().some(
      (l) => l.agent_id === a.id && core.resourceConflicts(hit.resource, l.resource)
    );
    if (held) process.exit(0);

    const blockers = core.blockedBy(a.id, hit.resource);
    if (blockers.length) {
      const who = blockers
        .map((b) => `  ${b.resource} held by ${b.holder_label} (${b.agent_id}), frees in ~${core.fmtDur(b.expires_in)}${b.purpose ? ` - ${b.purpose}` : ''}`)
        .join('\n');
      BLOCK(
        `[agentbus] BLOCKED: this command needs the shared resource "${hit.resource}", which another agent is using:\n${who}\n` +
        `Do not run this now and do not try to work around it. Either work on something else and retry later, ` +
        `or call the agentbus "acquire" tool to join the queue.`
      );
    }
    BLOCK(
      `[agentbus] BLOCKED: this command touches the shared resource "${hit.resource}" and you do not hold a lease on it.\n` +
      `It is currently free. Call the agentbus "acquire" tool with resource="${hit.resource}" ` +
      `(a short ttl and a one-line purpose), then run the command again. Call "release" when you are done.`
    );
  }

  if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
    const fp = ti.file_path || ti.notebook_path;
    if (!fp) process.exit(0);
    const base = a.row?.workdir || a.cwd || process.cwd();
    const rel = isAbsolute(fp) ? relative(base, fp) : fp;
    if (rel.startsWith('..')) process.exit(0); // outside the repo: not our business
    const owners = core.claimOwners(a.id, rel);
    if (owners.length) {
      const who = owners
        .map((o) => `  ${o.glob} claimed by ${o.holder_label} (${o.agent_id}) for ~${core.fmtDur(o.expires_in)}${o.purpose ? ` - ${o.purpose}` : ''}`)
        .join('\n');
      BLOCK(
        `[agentbus] BLOCKED: ${rel} is inside a path another agent has claimed:\n${who}\n` +
        `Editing it risks clobbering their work. Pick different files, or coordinate first ` +
        `(agentbus "roster" shows what they are doing).`
      );
    }
  }
  process.exit(0);
}

/* Did this prompt land in the wrong session? Never blocks - it adds context
 * telling Claude to check with the user first. A false positive costs one short
 * question; a false negative costs an agent confidently answering about work it
 * cannot see. */
function hookUserPrompt() {
  const input = readStdin();
  const cfg = loadGuard().nudge || {};
  if (cfg.enabled === false) process.exit(0);

  const a = hookAgent(input);
  if (!a) process.exit(0);

  let hit;
  try {
    hit = whoseTask(input.prompt || '', a.id, {
      minScore: cfg.minScore ?? 4,
      ratio: cfg.ratio ?? 2.0,
    });
  } catch { process.exit(0); }
  if (!hit) process.exit(0);
  if (!core.shouldNudge(a.id, hit.agent.id, cfg.cooldown ?? 1800)) process.exit(0);
  core.recordNudge(a.id, hit.agent.id);

  const o = hit.agent;
  const where = [o.branch && `branch ${o.branch}`, o.workdir && `in ${o.workdir}`]
    .filter(Boolean).join(' ');

  // UserPromptSubmit stdout is injected into the session's context.
  out(
    `[agentbus] This prompt may have been meant for a different Claude session.\n` +
    `Another session, ${o.label}${o.ticket && o.ticket !== o.label ? ` (${o.ticket})` : ''}, ` +
    `is actively working on this${o.summary ? `: ${o.summary}` : ''}.` +
    `${where ? ` It is on ${where}.` : ''}\n` +
    `Matched on ${explainReasons(hit.reasons)}.\n` +
    `That session has context on this work that you do not, and it may have ` +
    `uncommitted changes in flight.\n` +
    `Before answering, ask the user in ONE short sentence whether they meant this ` +
    `session or that one. If they say to carry on, answer normally - and do not ` +
    `raise this again for the rest of the session. Do not refuse, and do not ` +
    `restate this notice.`
  );
  core.logEvent(a.id, 'nudge', `-> ${o.id} (${hit.score} vs self ${hit.selfScore})`);
  process.exit(0);
}

function hookSessionEnd() {
  const input = readStdin();
  const a = hookAgent(input);
  if (a) core.endAgent(a.id, 'session ended');
  process.exit(0);
}

/* ---------- human commands ---------- */

function argMap(args) {
  const flags = {}, pos = [];
  for (let i = 0; i < args.length; i++) {
    const s = args[i];
    if (s.startsWith('--')) {
      const eq = s.indexOf('=');
      if (eq > 0) flags[s.slice(2, eq)] = s.slice(eq + 1);
      else if (args[i + 1] && !args[i + 1].startsWith('--')) flags[s.slice(2)] = args[++i];
      else flags[s.slice(2)] = true;
    } else pos.push(s);
  }
  return { flags, pos };
}

function cmdStatus() {
  const t = now();
  const claims = core.liveClaims();
  out('AGENTS');
  out(fmtRoster(core.roster(), null));
  out('\nLEASES');
  out(fmtLeases(core.liveLeases(), null, core.labelOf));
  out('\nPATH CLAIMS');
  out(claims.length
    ? claims.map((c) => ` ${c.glob} ${core.labelOf(c.agent_id)} exp ${core.fmtDur(c.expires_at - t)}`).join('\n')
    : 'None.');
  out('\nFINDINGS');
  out(fmtFindings(core.findings({ limit: 10 })));
}

function cmdWatch(interval) {
  const tick = () => {
    process.stdout.write('\x1b[2J\x1b[H');
    out(`agentbus — ${new Date().toLocaleTimeString()}   (${DB_PATH})\n`);
    cmdStatus();
  };
  tick();
  setInterval(tick, Math.max(1000, interval * 1000));
}

function cmdGc() {
  const d = db(), t = now();
  const r1 = d.prepare('DELETE FROM leases WHERE expires_at <= ?').run(t).changes;
  const r2 = d.prepare('DELETE FROM waiters WHERE expires_at <= ?').run(t).changes;
  const r3 = d.prepare('DELETE FROM claims WHERE expires_at <= ?').run(t).changes;
  const r4 = d.prepare('DELETE FROM findings WHERE expires_at <= ?').run(t).changes;
  const r5 = d.prepare('DELETE FROM events WHERE at < ?').run(t - 7 * 86400).changes;
  let gone = 0;
  for (const a of d.prepare('SELECT * FROM agents WHERE ended_at IS NULL').all()) {
    if (a.pid && !core.pidAlive(a.pid)) { core.endAgent(a.id, 'process gone'); gone++; }
  }
  d.exec('VACUUM');
  out(`Reaped: ${r1} leases, ${r2} waiters, ${r3} claims, ${r4} findings, ${r5} events, ${gone} dead agents.`);
}

function cmdDoctor() {
  out(`bus home   ${BUS_HOME}`);
  out(`database   ${DB_PATH}${existsSync(DB_PATH) ? '' : '  (will be created on first use)'}`);
  out(`guard      ${existsSync(GUARD_PATH) ? GUARD_PATH : 'defaults (no guard.json yet)'}`);
  out(`node       ${process.version}`);
  const d = db();
  out(`journal    ${d.prepare('PRAGMA journal_mode').get().journal_mode}`);
  const sess = findSessionPid();
  out(`session    ${sess ? `pid ${sess} -> agent ${core.idForPid(sess)}` : 'no claude ancestor found (fine outside a session)'}`);
  out(`agents     ${core.roster().length} live`);
  const rules = (loadGuard().rules || []).filter((r) => r.enabled !== false);
  out(`guard rules ${rules.length} enabled:`);
  for (const r of rules) out(`  ${r.resource}  <-  /${r.pattern}/i`);
}

const settingsBlock = (binPath) => ({
  mcpServers: { agentbus: { command: binPath, args: ['serve'] } },
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: `${binPath} hook session-start` }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${binPath} hook user-prompt` }] }],
    PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `${binPath} hook pre-tool` }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: `${binPath} hook session-end` }] }],
  },
});

function cmdInstall(flags) {
  const binPath = join(import.meta.dirname, '..', 'bin', 'agentbus');
  const block = settingsBlock(binPath);
  if (flags.print) return out(JSON.stringify(block, null, 2));

  mkdirSync(BUS_HOME, { recursive: true });
  if (!existsSync(GUARD_PATH)) {
    writeFileSync(GUARD_PATH, JSON.stringify(DEFAULT_GUARD, null, 2));
    out(`Wrote default guard rules -> ${GUARD_PATH}`);
  }

  const sp = flags.settings || join(homedir(), '.claude', 'settings.json');
  let cfg = {};
  if (existsSync(sp)) {
    cfg = JSON.parse(readFileSync(sp, 'utf8'));
    const bak = `${sp}.agentbus-backup-${Date.now()}`;
    copyFileSync(sp, bak);
    out(`Backed up ${sp} -> ${bak}`);
  }

  cfg.mcpServers = { ...(cfg.mcpServers || {}), ...block.mcpServers };
  cfg.hooks = cfg.hooks || {};
  for (const [evt, entries] of Object.entries(block.hooks)) {
    const existing = (cfg.hooks[evt] || []).filter(
      (e) => !JSON.stringify(e).includes('agentbus')
    );
    cfg.hooks[evt] = [...existing, ...entries];
  }
  writeFileSync(sp, JSON.stringify(cfg, null, 2));
  out(`Installed agentbus into ${sp}`);
  out('Restart your Claude Code sessions to pick it up.');
}

function cmdUninstall(flags) {
  const sp = flags.settings || join(homedir(), '.claude', 'settings.json');
  if (!existsSync(sp)) return out('Nothing to do.');
  const cfg = JSON.parse(readFileSync(sp, 'utf8'));
  copyFileSync(sp, `${sp}.agentbus-backup-${Date.now()}`);
  if (cfg.mcpServers) delete cfg.mcpServers.agentbus;
  for (const evt of Object.keys(cfg.hooks || {})) {
    cfg.hooks[evt] = (cfg.hooks[evt] || []).filter((e) => !JSON.stringify(e).includes('agentbus'));
    if (!cfg.hooks[evt].length) delete cfg.hooks[evt];
  }
  writeFileSync(sp, JSON.stringify(cfg, null, 2));
  out(`Removed agentbus from ${sp}`);
}

const USAGE = `agentbus - a coordination bus for concurrent Claude Code sessions

  agentbus serve                     run the MCP server (stdio; Claude launches this)
  agentbus status                    fleet roster, leases, claims, findings
  agentbus watch [--interval 2]      live-refreshing status
  agentbus roster
  agentbus leases
  agentbus findings [--tags a,b] [--query s] [--severity blocker] [--limit 10]
  agentbus acquire <resource> [--ttl 30m] [--purpose "..."] [--mode exclusive|shared]
  agentbus release <resource|*>       give back a shared-resource lease
  agentbus claims                    path claims held across the fleet
  agentbus unclaim <glob|*>          give back a path claim early
  agentbus post <title> [--body "..."] [--tags a,b] [--severity info|warn|blocker] [--ttl 6h]
  agentbus drop <finding-id>
  agentbus nudges --clear            reset "wrong session?" warnings for this session
  agentbus events [--limit 20]
  agentbus whose "<text>"            which session is this prompt really about?
  agentbus hook <session-start|user-prompt|pre-tool|session-end>  (hook JSON on stdin)
  agentbus install [--print] [--settings PATH]
  agentbus uninstall [--settings PATH]
  agentbus doctor
  agentbus gc

Resources are hierarchical: "lab/bench-3", "k8s/staging". Holding a parent locks the subtree.
`;

export function main(argv) {
  const [cmd, ...rest] = argv;
  const { flags, pos } = argMap(rest);

  // CLI acts as whichever agent invoked it, or as "human" from a plain terminal.
  const agentId = () => {
    const pid = findSessionPid();
    if (pid) {
      const id = core.idForPid(pid);
      if (db().prepare('SELECT 1 FROM agents WHERE id=?').get(id)) return id;
    }
    return core.resolveAgentByAncestry()?.id || 'human';
  };

  switch (cmd) {
    case 'serve': return import('./mcp.mjs').then((m) => m.main());
    case 'hook':
      if (pos[0] === 'session-start') return hookSessionStart();
      if (pos[0] === 'pre-tool') return hookPreTool();
      if (pos[0] === 'user-prompt') return hookUserPrompt();
      if (pos[0] === 'session-end') return hookSessionEnd();
      process.exit(0); break;
    case 'status': return cmdStatus();
    case 'watch': return cmdWatch(parseFloat(flags.interval) || 2);
    case 'roster': return out(fmtRoster(core.roster(), null));
    case 'leases': return out(fmtLeases(core.liveLeases(), null, core.labelOf));
    case 'findings':
      return out(fmtFindings(core.findings({
        tags: flags.tags, query: flags.query, severity: flags.severity,
        since: flags.since, limit: parseInt(flags.limit, 10) || 10,
      })));
    case 'acquire': {
      if (!pos[0]) die('usage: agentbus acquire <resource> [--ttl 30m] [--purpose "..."]');
      const r = core.acquire({ agentId: agentId(), resource: pos[0], ttl: flags.ttl, mode: flags.mode || 'exclusive', purpose: flags.purpose });
      if (!r.granted) {
        out(`QUEUED - ${r.resource} is held:`);
        for (const b of r.blockers) out(`  ${b.resource} by ${b.holder_label} (${b.holder}), ~${core.fmtDur(b.expires_in)} left`);
        process.exit(1);
      }
      return out(`GRANTED ${r.resource} [${r.mode}] for ${core.fmtDur(r.expires_in)}`);
    }
    case 'release': {
      const r = core.release({ agentId: agentId(), resource: pos[0] || '*' });
      return out(r.length ? `Released: ${r.join(', ')}` : 'No matching lease held.');
    }
    case 'claims': {
      const t = now();
      const rows = core.liveClaims();
      return out(rows.length
        ? rows.map((c) => ` ${c.glob}  ${core.labelOf(c.agent_id)}  exp ${core.fmtDur(c.expires_at - t)}` +
            (c.purpose ? `  - ${c.purpose}` : '')).join('\n')
        : 'No path claims.');
    }
    case 'unclaim': {
      if (!pos.length) die('usage: agentbus unclaim <glob|*>');
      const r = core.unclaim({ agentId: agentId(), globs: pos.length === 1 ? pos[0] : pos });
      if (r.released.length) out(`Released claim on ${r.released.join(', ')}`);
      for (const c of r.covered) out(`Not released: you hold the broader ${c.held.join(', ')} covering ${c.asked}`);
      if (r.notHeld.length) out(`No claim held on ${r.notHeld.join(', ')}`);
      if (!r.released.length && !r.covered.length && !r.notHeld.length) out('You hold no path claims.');
      return;
    }
    case 'post': {
      if (!pos[0]) die('usage: agentbus post <title> [--body "..."] [--tags a,b] [--severity blocker]');
      const r = core.postFinding({
        agentId: agentId(), title: pos.join(' '), body: flags.body,
        tags: flags.tags, severity: flags.severity || 'info', ttl: flags.ttl,
      });
      return out(`Posted finding #${r.id} [${r.severity}] for ${core.fmtDur(r.expires_in)}`);
    }
    case 'whose': {
      if (!pos.length) die('usage: agentbus whose "<some text from your prompt>"');
      const me = agentId();
      const hit = whoseTask(pos.join(' '), me, {
        minScore: parseFloat(flags.minScore) || undefined,
        ratio: parseFloat(flags.ratio) || undefined,
      });
      if (!hit) return out(`No other session is a clearly better fit${me !== 'human' ? ' than this one' : ''}.`);
      return out(
        `Looks like ${hit.agent.label} (${hit.agent.id})` +
        `${hit.agent.summary ? ` - ${hit.agent.summary}` : ''}\n` +
        `  score ${hit.score} vs this session ${hit.selfScore}\n` +
        `  matched on ${explainReasons(hit.reasons)}` +
        (hit.runnerUp ? `\n  runner-up ${hit.runnerUp.agent.label} at ${Math.round(hit.runnerUp.score * 10) / 10}` : '')
      );
    }
    case 'nudges':
      if (flags.clear) { core.clearNudges(agentId()); return out('Cleared.'); }
      return out('Use --clear to reset warnings for this session.');
    case 'drop': return out(core.dropFinding(parseInt(pos[0], 10)) ? 'Dropped.' : 'Not found.');
    case 'events':
      return out(core.recentEvents(parseInt(flags.limit, 10) || 20)
        .map((e) => `${new Date(e.at * 1000).toLocaleTimeString()} ${core.labelOf(e.agent_id)} ${e.kind} ${e.detail || ''}`)
        .join('\n') || 'No events.');
    case 'install': return cmdInstall(flags);
    case 'uninstall': return cmdUninstall(flags);
    case 'doctor': return cmdDoctor();
    case 'gc': return cmdGc();
    case 'help': case '--help': case '-h': case undefined: return out(USAGE);
    default: die(`Unknown command: ${cmd}\n\n${USAGE}`);
  }
}
