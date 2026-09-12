import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const BUS_HOME =
  process.env.AGENTBUS_HOME || join(homedir(), '.claude', 'agentbus');

export const DB_PATH = process.env.AGENTBUS_DB || join(BUS_HOME, 'bus.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id          TEXT PRIMARY KEY,
  pid         INTEGER,
  label       TEXT,
  ticket      TEXT,
  branch      TEXT,
  workdir     TEXT,
  summary     TEXT,
  status      TEXT,
  started_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  ended_at    INTEGER
);
CREATE INDEX IF NOT EXISTS agents_pid ON agents(pid);

CREATE TABLE IF NOT EXISTS leases (
  resource    TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'exclusive',
  purpose     TEXT,
  acquired_at INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  PRIMARY KEY (resource, agent_id)
);
CREATE INDEX IF NOT EXISTS leases_exp ON leases(expires_at);

CREATE TABLE IF NOT EXISTS waiters (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  resource   TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  mode       TEXT NOT NULL DEFAULT 'exclusive',
  purpose    TEXT,
  queued_at  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (resource, agent_id)
);

CREATE TABLE IF NOT EXISTS claims (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL,
  glob       TEXT NOT NULL,
  purpose    TEXT,
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (agent_id, glob)
);

CREATE TABLE IF NOT EXISTS findings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT,
  ticket     TEXT,
  title      TEXT NOT NULL,
  body       TEXT,
  tags       TEXT NOT NULL DEFAULT '',
  severity   TEXT NOT NULL DEFAULT 'info',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_exp ON findings(expires_at);

CREATE TABLE IF NOT EXISTS guard_proposals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id        TEXT,
  ticket          TEXT,
  pattern         TEXT NOT NULL,
  resource        TEXT NOT NULL,
  rationale       TEXT,
  example_command TEXT,
  created_at      INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  reviewed_at     INTEGER,
  reviewed_reason TEXT
);

CREATE TABLE IF NOT EXISTS nudges (
  agent_id       TEXT NOT NULL,
  about_agent_id TEXT NOT NULL,
  at             INTEGER NOT NULL,
  PRIMARY KEY (agent_id, about_agent_id)
);

CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  agent_id  TEXT,
  kind      TEXT NOT NULL,
  detail    TEXT
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
`;

/* Additive migrations, so a bus already running on a VM upgrades in place. */
function ensureColumns(d, table, cols) {
  const have = new Set(d.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
  for (const [name, decl] of Object.entries(cols)) {
    if (!have.has(name)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  }
}

function migrate(d) {
  // Whether the label was set deliberately by the agent, or derived from a ticket
  // or branch. Without this, a reconnect cannot tell a chosen label from a guess
  // and overwrites it.
  ensureColumns(d, 'agents', { label_explicit: 'INTEGER NOT NULL DEFAULT 0' });
  ensureColumns(d, 'findings', {
    retired_at: 'INTEGER',
    retired_by: 'TEXT',
    retired_reason: 'TEXT',
    superseded_by: 'INTEGER',
    supersedes: 'TEXT',
    amended_at: 'INTEGER',
    // Captured at post time. Resolving the author from the live agents row made
    // an old finding render with whatever that session's label had since become.
    author_label: 'TEXT',
    actor: 'TEXT',
  });
}

let _db = null;

export function db() {
  if (_db) return _db;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const d = new DatabaseSync(DB_PATH);
  // WAL is what makes a dozen independent writer processes on one box safe.
  d.exec('PRAGMA journal_mode = WAL');
  d.exec('PRAGMA busy_timeout = 5000');
  d.exec('PRAGMA synchronous = NORMAL');
  d.exec('PRAGMA foreign_keys = ON');
  d.exec(SCHEMA);
  migrate(d);
  _db = d;
  return d;
}

export const now = () => Math.floor(Date.now() / 1000);
