/* Guard rules: which shell commands require which resource lease.
 * Shared by the MCP server and the hooks, so agents can be shown the canonical
 * resource namespace instead of having to guess it and get blocked.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BUS_HOME } from './db.mjs';

export const GUARD_PATH = join(BUS_HOME, 'guard.json');

export const DEFAULT_GUARD = {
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

export function loadGuard() {
  try {
    if (existsSync(GUARD_PATH)) return JSON.parse(readFileSync(GUARD_PATH, 'utf8'));
  } catch (e) { process.stderr.write(`[agentbus] guard.json unreadable (${e.message}), using defaults\n`); }
  return DEFAULT_GUARD;
}

export function matchGuard(command) {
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


/* ---------- describing the namespace ---------- */

/** Capture-group bodies of a regex, in order, skipping non-capturing groups. */
function captureBodies(pattern) {
  const out = [];
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') { i++; continue; }
    if (pattern[i] !== '(') continue;
    if (pattern[i + 1] === '?') continue; // (?: (?= (?! (?<
    let depth = 1, j = i + 1, body = '';
    for (; j < pattern.length && depth > 0; j++) {
      const c = pattern[j];
      if (c === '\\') { body += c + (pattern[j + 1] || ''); j++; continue; }
      if (c === '(') depth++;
      if (c === ')') { depth--; if (!depth) break; }
      body += c;
    }
    out.push(body);
  }
  return out;
}

/** "k8s/{1}" with capture (prod|staging) becomes "k8s/<prod|staging>". */
export function describeResource(rule) {
  const bodies = captureBodies(rule.pattern);
  return String(rule.resource).replace(/\{(\d+)\}/g, (_, n) => {
    const body = bodies[Number(n) - 1];
    return body && /^[\w|.\- ]+$/.test(body) ? `<${body}>` : '<name>';
  });
}

/** The canonical resource namespace, as declared by the guard rules. */
export function guardedResources() {
  return (loadGuard().rules || [])
    .filter((r) => r.enabled !== false)
    .map((r) => ({
      resource: describeResource(r),
      literal: String(r.resource).replace(/\{\d+\}/g, '').replace(/\/+$/, ''),
      pattern: r.pattern,
    }));
}

/** The resource template as a matcher, so "k8s/staging" is recognised as valid. */
function templateToRegex(rule) {
  const bodies = captureBodies(rule.pattern);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '';
  for (const part of String(rule.resource).split(/(\{\d+\})/)) {
    const m = part.match(/^\{(\d+)\}$/);
    if (!m) { out += esc(part); continue; }
    const body = bodies[Number(m[1]) - 1];
    out += body && /^[\w|.\- ]+$/.test(body) ? `(?:${body})` : '[\\w.-]+';
  }
  // A sub-path of a guarded resource is legitimate: holding a parent locks the subtree.
  return new RegExp(`^${out}(?:/[\\w.-]+)*$`, 'i');
}

/** Is this already a valid name under the guarded namespace? */
export function isGuardedName(name) {
  const n = String(name || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!n) return false;
  return (loadGuard().rules || [])
    .filter((r) => r.enabled !== false)
    .some((r) => templateToRegex(r).test(n));
}

/* ---------- suggesting the name an agent meant ---------- */

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

const sim = (a, b) => (a === b ? 1 : 1 - levenshtein(a, b) / Math.max(a.length, b.length));

/**
 * Given a resource name an agent invented, find the guarded name it probably
 * meant. Matching the trailing segment matters most: "azure/terraform" and
 * "infra/terraform" differ only in a namespace the agent had no way to know.
 */
export function suggestResource(name, extraKnown = []) {
  const want = String(name || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!want) return null;
  // Already a legitimate name - nothing to suggest, and nagging here would be wrong.
  if (isGuardedName(want)) return null;
  const tail = want.split('/').pop();

  const score = (candidate) => {
    const cTail = candidate.split('/').pop();
    // A shared trailing segment is the strong signal; whole-string similarity breaks ties.
    return (cTail === tail ? 1.0 : sim(cTail, tail) * 0.8) * 0.7 + sim(candidate, want) * 0.3;
  };
  const pick = (names, source) => {
    let best = null;
    for (const n of new Set(names.filter((n) => n && n !== want))) {
      const sc = score(n);
      if (!best || sc > best.score) best = { name: n, source, score: sc };
    }
    return best && best.score >= 0.55 ? best : null;
  };

  // Guard rules are authoritative. Names merely seen in history are a fallback,
  // and only if they are themselves valid - otherwise one agent's bad guess
  // becomes the suggestion handed to the next agent.
  return pick(guardedResources().map((g) => g.literal), 'guard rule')
      || pick(extraKnown.filter(isGuardedName), 'in use by the fleet');
}

/* ---------- validating proposed rules ----------
 * Guard rules are an enforcement boundary applied to every Bash command in the
 * fleet, so a bad one blocks everybody. Agents may propose; only a human
 * promotes. Everything here is a pre-filter to keep obvious mistakes out of the
 * review queue - it is not a substitute for the review.
 */

// A rule that matches any of these is too broad to be a resource guard.
export const BENIGN_COMMANDS = [
  'ls', 'ls -la', 'pwd', 'cd src', 'echo hello', 'cat README.md', 'head -20 file.txt',
  'git status', 'git diff', 'git log --oneline', 'git add -A', 'git commit -m "x"',
  'npm test', 'npm run build', 'npm ci', 'node --version', 'python -V',
  'grep -rn foo src/', 'find . -name "*.ts"', 'make', 'cargo build', 'go test ./...',
  'kubectl get pods', 'kubectl -n dev logs api', 'docker ps', 'terraform plan',
  'terraform fmt', 'helm list', 'ssh --help', 'which node', 'mkdir -p build',
];

export function validateProposal({ pattern, resource, example_command }) {
  const errors = [];
  const pat = String(pattern || '').trim();
  const res = String(resource || '').trim().toLowerCase();
  const example = String(example_command || '').trim();

  if (!pat) errors.push('pattern is required');
  if (!res) errors.push('resource is required');
  if (!example) errors.push('example_command is required: give a real command this rule should catch');

  let re = null;
  if (pat) {
    try { re = new RegExp(pat, 'i'); }
    catch (e) { errors.push(`pattern is not a valid regex: ${e.message}`); }
  }
  if (res && !/^[a-z0-9][\w.-]*(?:\/[\w.{}-]+)*$/i.test(res)) {
    errors.push('resource must be a hierarchical name like "lab/bench-3" or "k8s/{1}"');
  }
  if (re && example && !re.test(example)) {
    errors.push(`pattern does not match your own example_command (${JSON.stringify(example)})`);
  }
  if (re && re.test('')) errors.push('pattern matches the empty string, so it would match every command');

  if (re) {
    const caught = BENIGN_COMMANDS.filter((c) => re.test(c));
    if (caught.length) {
      errors.push(
        `pattern is too broad: it also matches ordinary commands that must never be blocked ` +
        `(${caught.slice(0, 4).map((c) => JSON.stringify(c)).join(', ')}${caught.length > 4 ? ', ...' : ''})`
      );
    }
  }

  // Already covered? Then no new rule is needed.
  let covered = null;
  if (example) {
    const hit = matchGuard(example);
    if (hit) covered = hit;
  }
  return { ok: errors.length === 0, errors, covered, normalized: { pattern: pat, resource: res, example_command: example } };
}

/** Append an approved rule to guard.json, creating it from defaults if absent. */
export function appendRule({ pattern, resource, proposed_by, rationale }) {
  const cfg = existsSync(GUARD_PATH) ? JSON.parse(readFileSync(GUARD_PATH, 'utf8')) : { ...DEFAULT_GUARD };
  cfg.rules = cfg.rules || [];
  cfg.rules.push({ pattern, resource, enabled: true, proposed_by: proposed_by || null, rationale: rationale || null });
  return cfg;
}
