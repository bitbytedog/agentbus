/* Deciding whether a prompt was typed into the wrong session.
 *
 * The naive approach - keyword overlap with each agent's summary - is useless
 * here, because the sessions most likely to be confused are the ones working on
 * the most similar things, so they share almost all of their vocabulary.
 *
 * So we score against what *differentiates* the agents instead. Terms are
 * weighted by inverse document frequency across the live agent set: a word every
 * agent's summary contains ("auth", "test", "refactor") contributes nothing,
 * while a word unique to one agent carries full weight. As the fleet's work gets
 * more similar, the shared vocabulary automatically falls out of the scoring.
 *
 * And the judgement is relative, never absolute. We only speak up when another
 * agent scores clearly higher than the session you actually typed into - if a
 * prompt is equally about both, your choice of terminal is the tiebreak and we
 * stay quiet.
 */

import { roster, liveLeases, liveClaims, globToRegex, findings } from './core.mjs';

const STOP = new Set(`the a an and or but if then than that this these those is are was were be been being
do does did done doing have has had having will would shall should can could may might must
i you he she it we they me him her us them my your his its our their
for to of in on at by with from into over under after before while when where what which who whom how why
not no yes so just now also very really please thanks thank ok okay
it's dont don't cant can't im i'm ive i've lets let's
about get got make made take took go going come came see saw look looking
one two three first last next more most some any all each other another same
up down out off again still even only ever never
fix fixed fixing work working works issue problem question thing stuff
run running ran use used using try trying need needs`.split(/\s+/).filter(Boolean));

const TICKET_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;
const PATHISH_RE = /\b[\w.@-]*\/[\w./@-]+/g;

export function tokenize(text) {
  const keep = (t) => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t);
  const out = [];
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9_-]+/)) {
    const t = raw.replace(/^-+|-+$/g, '');
    if (!t) continue;
    if (keep(t)) out.push(t);
    // Branch names carry more identifying signal than anything else an agent
    // reports, so "feature/AB-1423-token-refresh" must also yield "token" and
    // "refresh" - not just one opaque compound nobody will ever type.
    if (t.includes('-')) for (const part of t.split('-')) if (keep(part)) out.push(part);
  }
  return out;
}

/** The text that characterises what an agent is working on. */
function agentDoc(a, extras) {
  return {
    strong: [a.ticket, a.branch, a.label].filter(Boolean).join(' '),
    body: [a.summary, ...(extras.claims.get(a.id) || []), ...(extras.leases.get(a.id) || []),
           ...(extras.findings.get(a.id) || [])].filter(Boolean).join(' '),
  };
}

function collectExtras(agents) {
  const claims = new Map(), leases = new Map(), find = new Map();
  const push = (m, k, v) => m.set(k, [...(m.get(k) || []), v]);
  for (const c of liveClaims()) push(claims, c.agent_id, `${c.glob} ${c.purpose || ''}`);
  for (const l of liveLeases()) push(leases, l.agent_id, `${l.resource.replace(/[/-]/g, ' ')} ${l.purpose || ''}`);
  for (const f of findings({ limit: 40 })) if (f.agent_id) push(find, f.agent_id, f.title);
  return { claims, leases, findings: find };
}

/**
 * Which live agent does this prompt look like it is about?
 * Returns null when there is nothing worth saying.
 */
export function whoseTask(prompt, selfId, opts = {}) {
  const { minScore = 4, ratio = 2.0, maxChars = 2000 } = opts;
  const agents = roster();
  if (agents.length < 2) return null;

  const text = String(prompt || '').slice(0, maxChars);
  const lower = text.toLowerCase();
  const flat = lower.replace(/[^a-z0-9]+/g, ' ');
  const promptTokens = new Set(tokenize(text));
  if (!promptTokens.size) return null;

  const extras = collectExtras(agents);
  const docs = agents.map((a) => ({ a, ...agentDoc(a, extras) }));

  // Document frequency across the live fleet, so shared vocabulary self-cancels.
  const tokensOf = new Map();
  const df = new Map();
  for (const d of docs) {
    const set = new Set([...tokenize(d.strong), ...tokenize(d.body)]);
    tokensOf.set(d.a.id, set);
    for (const t of set) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = docs.length;
  const idf = (t) => Math.max(0, Math.log(N / (df.get(t) || N)));

  // Explicit, high-precision signals.
  const promptTickets = new Set((text.match(TICKET_RE) || []).map((s) => s.toUpperCase()));
  const promptPaths = text.match(PATHISH_RE) || [];

  const scored = docs.map((d) => {
    const reasons = [];
    let score = 0;

    if (d.a.ticket && promptTickets.has(d.a.ticket.toUpperCase())) {
      score += 10; reasons.push({ kind: 'ticket', detail: d.a.ticket });
    }

    for (const c of liveClaims().filter((c) => c.agent_id === d.a.id)) {
      const re = globToRegex(c.glob);
      const hit = promptPaths.find((p) => re.test(p.replace(/^\.?\//, '')) || p.includes(c.glob.split('*')[0].replace(/\/$/, '')));
      if (hit) { score += 6; reasons.push({ kind: 'path', detail: `${hit} is inside ${c.glob}` }); break; }
    }

    for (const l of liveLeases().filter((l) => l.agent_id === d.a.id)) {
      const full = l.resource.replace(/[/-]/g, ' ');
      const tail = l.resource.split('/').pop().replace(/-/g, ' ');
      if (flat.includes(` ${full} `) || (tail.length >= 4 && flat.includes(` ${tail} `))) {
        score += 5; reasons.push({ kind: 'resource', detail: l.resource }); break;
      }
    }

    const tok = tokensOf.get(d.a.id);
    const strongTok = new Set(tokenize(d.strong));
    const topical = [];
    for (const t of promptTokens) {
      if (!tok.has(t)) continue;
      const w = idf(t) * (strongTok.has(t) ? 3 : 1);
      if (w > 0) { score += w; topical.push({ t, w }); }
    }
    topical.sort((x, y) => y.w - x.w);
    if (topical.length) {
      reasons.push({ kind: 'topic', detail: topical.slice(0, 4).map((x) => x.t).join(', ') });
    }
    return { agent: d.a, score, reasons, mine: d.a.id === selfId };
  });

  const self = scored.find((s) => s.mine);
  const others = scored.filter((s) => !s.mine).sort((x, y) => y.score - x.score);
  if (!others.length) return null;

  const best = others[0];
  const selfScore = self ? self.score : 0;

  // Relative test: another session must be clearly the better fit, not merely a fit.
  if (best.score < minScore) return null;
  if (best.score < selfScore * ratio) return null;

  // A tie among several other agents is not actionable - it means the prompt is
  // generic, not that it belongs somewhere specific.
  if (others[1] && others[1].score > best.score * 0.85) return null;

  return {
    agent: best.agent,
    score: Math.round(best.score * 10) / 10,
    selfScore: Math.round(selfScore * 10) / 10,
    reasons: best.reasons,
    runnerUp: others[1] ? { agent: others[1].agent, score: others[1].score } : null,
  };
}

export function explainReasons(reasons) {
  const parts = [];
  for (const r of reasons) {
    if (r.kind === 'ticket') parts.push(`the ticket ${r.detail}`);
    else if (r.kind === 'path') parts.push(`a path they have claimed (${r.detail})`);
    else if (r.kind === 'resource') parts.push(`a resource they hold (${r.detail})`);
    else if (r.kind === 'topic') parts.push(`wording specific to their task (${r.detail})`);
  }
  return parts.join('; ');
}
