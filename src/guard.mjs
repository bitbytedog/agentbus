/* Guard rules: which shell commands require which resource lease.
 * Shared by the MCP server and the hooks, so agents can be shown the canonical
 * resource namespace instead of having to guess it and get blocked.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BUS_HOME } from './db.mjs';

export const GUARD_PATH = join(BUS_HOME, 'guard.json');

/* Global flags may sit between a binary and its subcommand, so a rule that
 * demands they be adjacent is trivially bypassed:
 *   terraform apply                  -> blocked
 *   terraform -chdir=/some/dir apply -> slipped through, unguarded
 * FLAGS absorbs that gap. Every rule matching a subcommand must include it.
 * The optional trailing value covers flags written with a space (-i key). */
export const FLAGS = '(?:\\s+-\\S+(?:\\s+[^-\\s]\\S*)?)*';

export const DEFAULT_GUARD = {
  _comment:
    'Bash commands matching `pattern` require an agentbus lease on `resource` before they run. ' +
    '{1},{2}.. interpolate regex capture groups. Patterns are JS regex, case-insensitive, and are ' +
    'matched against the executable part of the command line (heredoc bodies and echo/printf ' +
    'payloads are excluded). Keep the (?:\\s+-\\S+...)* fragment between a binary and its ' +
    'subcommand, or a global flag will bypass the rule. Run `agentbus doctor` to audit for that. ' +
    'Set enabled:false to disable a rule without deleting it.',
  rules: [
    { pattern: `\\bterraform\\b${FLAGS}\\s+(apply|destroy|import|taint|untaint|state|force-unlock|refresh)\\b`,
      resource: 'infra/terraform', enabled: true },
    { pattern: `\\bkubectl\\b[^\\n]*(?:\\s-n\\s*=?\\s*|\\s--namespace\\s*=?\\s*)['"]?(prod|production|staging)\\b`,
      resource: 'k8s/{1}', enabled: true },
    { pattern: `\\bhelm\\b${FLAGS}\\s+(?:install|upgrade|uninstall|rollback)\\b`,
      resource: 'k8s/helm', enabled: true },
    { pattern: `\\bssh\\b${FLAGS}\\s+['"]?(?:[\\w.-]+@)?(lab[\\w.-]*|bench[\\w.-]*)`,
      resource: 'lab/{1}', enabled: true },
    { pattern: `\\bdocker\\b${FLAGS}\\s+compose\\b[^\\n]*\\b(up|down)\\b`,
      resource: 'docker/compose', enabled: true },
    { pattern: `\\b(?:alembic|flyway|liquibase)\\b|\\bmigrate\\b${FLAGS}\\s+(?:up|down)\\b|\\b(?:rails|php artisan)\\s+(?:db:)?migrate\\b`,
      resource: 'db/migrations', enabled: true },
    { pattern: `\\baz\\b${FLAGS}\\s+pipelines\\s+run\\b|\\bgh\\b${FLAGS}\\s+workflow\\s+run\\b`,
      resource: 'ci/pipeline', enabled: true },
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

/* ---------- what part of a command line is actually executable ----------
 * Guard patterns are matched against the whole command line, so writing a file
 * that merely mentions "terraform apply" used to trip the terraform guard.
 *
 * Two things are provably not invocations and are removed before matching:
 *   - heredoc bodies, which are a data channel, unless fed to something that
 *     executes its stdin (bash, ssh, python, ...);
 *   - the arguments of echo and printf, which never execute their arguments,
 *     unless piped onward into something that might.
 *
 * Quoted content is deliberately NOT removed. It looks like the same class of
 * problem but it is not: `kubectl -n "prod" get pods` is a real invocation whose
 * guarded value sits inside the quotes, so stripping quotes would silently
 * unguard it. A spurious block is a nuisance; an unguarded prod change is the
 * thing this tool exists to prevent, so the asymmetry decides it.
 */

// Commands that may execute text handed to them on stdin or as arguments.
const EXECUTES_INPUT = new Set([
  'sh', 'bash', 'zsh', 'ksh', 'dash', 'ash', 'csh', 'tcsh', 'fish',
  'ssh', 'sudo', 'doas', 'env', 'nohup', 'time', 'timeout', 'xargs', 'eval', 'source', '.',
  'python', 'python2', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua',
  'psql', 'mysql', 'sqlite3', 'mongo', 'mongosh', 'redis-cli',
  'kubectl', 'docker', 'podman', 'ansible', 'ansible-playbook', 'make', 'just', 'task',
]);

const SEPARATORS = [';', '&&', '||', '|', '&'];

/** Split a command line into simple-command segments, respecting quotes. */
function splitSegments(line) {
  const segs = [];
  let start = 0, q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '\\') { i++; continue; }
    const sep = SEPARATORS.find((s) => line.startsWith(s, i));
    if (sep) {
      segs.push({ text: line.slice(start, i), sep });
      i += sep.length - 1;
      start = i + 1;
    }
  }
  segs.push({ text: line.slice(start), sep: '' });
  return segs;
}

/** First real word of a simple command, skipping env assignments and redirects. */
function commandWord(segment) {
  for (const t of String(segment).trim().split(/\s+/).filter(Boolean)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
    if (/^[<>]/.test(t) || /^\d*[<>]/.test(t)) continue;
    return t.replace(/^.*\//, '').replace(/^['"]|['"]$/g, '').toLowerCase();
  }
  return '';
}

/** Blank out the arguments of echo/printf that cannot reach an interpreter. */
function blankDataEmitters(line) {
  const segs = splitSegments(line);
  return segs.map((seg, i) => {
    const word = commandWord(seg.text);
    if (word !== 'echo' && word !== 'printf') return seg.text + seg.sep;
    // Piped onward, it could be executed by whatever receives it.
    if (seg.sep === '|') return seg.text + seg.sep;
    const at = seg.text.toLowerCase().indexOf(word);
    const head = seg.text.slice(0, at + word.length);
    const args = seg.text.slice(at + word.length);
    // Keep redirections so the shape of the command survives; blank the payload.
    return head + args.replace(/[^\s<>]/g, ' ') + seg.sep;
  }).join('');
}

/** Heredoc operators opened on a line, with the command that will receive them. */
function heredocOps(line) {
  const ops = [];
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '\\') { i++; continue; }
    if (c !== '<' || line[i + 1] !== '<') continue;
    if (line[i + 2] === '<') { i += 2; continue; } // <<< herestring, not a heredoc
    const m = line.slice(i + 2).match(/^(-?)\s*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|([A-Za-z_]\w*))/);
    if (!m) continue;
    const seg = splitSegments(line.slice(0, i)).pop();
    ops.push({
      delim: m[2] || m[3] || m[4],
      indented: m[1] === '-',
      receiver: commandWord(seg ? seg.text : ''),
    });
    i += 1 + m[0].length;
  }
  return ops;
}

/**
 * The part of a command line that could actually invoke something.
 * Errs towards keeping text: anything unparseable is returned untouched.
 */
export function executableText(command) {
  const src = String(command ?? '');
  const lines = src.split('\n');
  const keep = lines.map(() => true);
  let i = 0;
  while (i < lines.length) {
    const ops = heredocOps(lines[i]);
    i++;
    for (const op of ops) {
      const isTerm = (l) => (op.indented ? l.trimStart() : l) === op.delim;
      let j = i;
      while (j < lines.length && !isTerm(lines[j])) j++;
      // No terminator found: we have misread the line, so strip nothing at all.
      if (j >= lines.length) return src;
      if (!EXECUTES_INPUT.has(op.receiver)) for (let k = i; k < j; k++) keep[k] = false;
      i = j + 1;
    }
  }
  return lines.filter((_, k) => keep[k]).map(blankDataEmitters).join('\n');
}

/** Every guarded resource this command line touches, not just the first. */
export function matchGuards(command) {
  const text = executableText(command);
  const hits = [];
  for (const r of loadGuard().rules || []) {
    if (r.enabled === false) continue;
    let re;
    try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
    const m = text.match(re);
    if (!m) continue;
    const resource = String(r.resource).replace(/\{(\d+)\}/g, (_, i) => (m[+i] || 'unknown').toLowerCase());
    if (!hits.some((h) => h.resource === resource)) hits.push({ resource, rule: r, matched: m[0].trim() });
  }
  return hits;
}

export function matchGuard(command) {
  return matchGuards(command)[0] || null;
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

/**
 * `resources` displays placeholders as <name> and <prod|staging>, so agents
 * naturally write that form. Internally a placeholder is a capture-group
 * reference, {1}. Accept either and normalise, rather than rejecting the only
 * notation the tool ever showed them.
 */
export function normalizeResourceTemplate(resource) {
  let n = 0;
  return String(resource || '').trim().toLowerCase()
    .replace(/<[^<>]*>/g, () => `{${++n}}`);
}

/* ---------- bypass probing ----------
 * A guard rule that can be stepped around is worse than no rule, because it
 * produces false confidence: the fleet view shows no lease held and the command
 * runs anyway. These checks exist so the flag-adjacency class cannot recur.
 */

/** Variants of a command that a correct rule must still catch. */
export function bypassVariants(example) {
  const t = String(example || '').trim();
  const m = t.match(/^(\S+)\s+(.+)$/);
  if (!m) return [];
  const [, bin, rest] = m;
  return [
    { how: 'a global flag between the command and its subcommand', cmd: `${bin} -chdir=/tmp ${rest}` },
    { how: 'a long flag with a separate value', cmd: `${bin} --profile zzz ${rest}` },
    { how: 'two stacked global flags', cmd: `${bin} -no-color -chdir=/tmp ${rest}` },
    { how: 'extra whitespace', cmd: `${bin}    ${rest}` },
  ];
}

/** Which variants of `example` escape `pattern`. Precise: needs a real example. */
export function probeBypass(pattern, example) {
  let re;
  try { re = new RegExp(pattern, 'i'); } catch { return []; }
  if (!re.test(example)) return [];
  return bypassVariants(example).filter((v) => !re.test(v.cmd));
}

/** Heuristic audit of a rule we have no example for. */
export function auditRule(rule) {
  const p = String(rule.pattern || '');
  const absorbsFlags = p.includes('-\\S+') || p.includes('[^\\n]*') || p.includes('.*');
  const demandsAdjacency = p.includes('\\s+(');
  const warnings = [];
  if (demandsAdjacency && !absorbsFlags) {
    warnings.push('a global flag between the binary and its subcommand would bypass this ' +
                  `(insert ${FLAGS} after the binary)`);
  }
  return warnings;
}

export function validateProposal({ pattern, resource, example_command }) {
  const errors = [];
  const pat = String(pattern || '').trim();
  const res = normalizeResourceTemplate(resource);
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
    errors.push('resource must be a hierarchical name like "lab/bench-3", or with a placeholder ' +
                'as "k8s/{1}" or "k8s/<prod|staging>" — {1} refers to the first capture group of your pattern');
  }
  const holes = (res.match(/\{(\d+)\}/g) || []).map((h) => Number(h.slice(1, -1)));
  if (holes.length) {
    const groups = re ? captureBodies(pat).length : 0;
    const over = holes.filter((h) => h > groups);
    if (over.length) {
      errors.push(`resource refers to ${over.map((h) => `{${h}}`).join(', ')} but your pattern has ` +
                  `${groups} capture group${groups === 1 ? '' : 's'} — add a (group) to the pattern or use a fixed name`);
    }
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

  // A rule that a global flag walks straight past is not a guard.
  if (re && example && re.test(example)) {
    const escapes = probeBypass(pat, example);
    if (escapes.length) {
      errors.push(
        `pattern is bypassable — it matches ${JSON.stringify(example)} but NOT ` +
        escapes.map((v) => `${JSON.stringify(v.cmd)} (${v.how})`).join(', ') +
        `. A rule that can be stepped around is worse than no rule. Insert ${FLAGS} ` +
        `between the binary and its subcommand.`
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
