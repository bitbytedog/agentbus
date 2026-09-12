import { fmtDur } from './core.mjs';

/* Terse, line-oriented output. Every one of these lands in some agent's
 * context window, so density matters more than prettiness. */

export function fmtRoster(rows, meId) {
  if (!rows.length) return 'No other agents registered.';
  return rows
    .map((r) => {
      const me = r.id === meId ? '*' : ' ';
      const bits = [`${me}${r.id}`, r.label];
      if (r.branch && r.branch !== r.label) bits.push(`(${r.branch})`);
      bits.push(`idle ${fmtDur(r.idle)}`);
      if (r.stale) bits.push('STALE');
      if (r.summary) bits.push(`- ${r.summary}`);
      return bits.join(' ');
    })
    .join('\n');
}

export function fmtLeases(rows, meId, labelOf) {
  if (!rows.length) return 'No active leases.';
  const t = Math.floor(Date.now() / 1000);
  return rows
    .map((l) => {
      const me = l.agent_id === meId ? '*' : ' ';
      return `${me}${l.resource} [${l.mode}] ${labelOf(l.agent_id)} exp ${fmtDur(l.expires_at - t)}` +
             (l.purpose ? ` - ${l.purpose}` : '');
    })
    .join('\n');
}

export function fmtAcquire(r) {
  if (r.granted) {
    return `GRANTED ${r.resource} [${r.mode}] for ${fmtDur(r.expires_in)}` +
      (r.renewed ? ' (renewed)' : '') +
      `\nRelease it with agentbus release when you are done, or renew before it expires.`;
  }
  const lines = [`QUEUED - ${r.resource} is held by someone else. You do NOT have it.`];
  for (const b of r.blockers) {
    lines.push(`  ${b.resource} [${b.mode}] held by ${b.holder_label} (${b.holder}), frees in ~${fmtDur(b.expires_in)}` +
      (b.purpose ? ` - ${b.purpose}` : ''));
  }
  if (r.also_waiting) lines.push(`  ${r.also_waiting} other agent(s) also waiting.`);
  lines.push('Do NOT proceed with work needing this resource. Go do something else and call acquire again later.');
  return lines.join('\n');
}

export function fmtFindings(rows) {
  if (!rows.length) return 'No findings match.';
  return rows
    .map((f) => {
      const sev = f.retired_at ? '--' : f.severity === 'blocker' ? '!!' : f.severity === 'warn' ? '! ' : '  ';
      const marks = [
        f.retired_at && (f.superseded_by ? `SUPERSEDED by #${f.superseded_by}` : 'RETRACTED'),
        f.supersedes && `replaces ${f.supersedes.split(' ').map((n) => '#' + n).join(' ')}`,
        f.amended_at && 'amended',
      ].filter(Boolean);
      const by = f.author_label || f.ticket;
      const head = `${sev}#${f.id} ${f.title}  [${f.tags || '-'}] ${fmtDur(f.age)} ago` +
        (by ? ` (${by})` : '') +
        (marks.length ? `  <${marks.join('; ')}>` : '');
      return f.body ? `${head}\n    ${String(f.body).replace(/\n/g, '\n    ')}` : head;
    })
    .join('\n');
}
