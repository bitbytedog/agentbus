# agentbus

A coordination bus for the Claude Code sessions running on your machine — a
D-Bus for agents.

If you run many Claude instances at once, each on its own ticket, they will
eventually collide: two sessions flashing the same lab bench, two `terraform
apply`s racing, two agents editing the same module, or four agents
independently rediscovering that staging is down.

`agentbus` gives them a shared place to see each other, take advisory leases on
shared infrastructure, claim the files they are editing, and leave findings for
the rest of the fleet.

**Zero dependencies.** One SQLite file, `node:sqlite` from the standard library,
and a hand-rolled MCP stdio server. Nothing to install, nothing to compile, no
daemon to supervise.

```
$ agentbus status
AGENTS
 a6744 AB-1423 (feature/AB-1423-auth) idle 2m - refactoring token refresh
 a9f01 AB-1501 (fix/lab-harness)      idle 12s - reflashing bench 3
 a221c AB-1388 (main)                 idle 41m STALE - waiting on review

LEASES
 lab/bench-3   [exclusive] AB-1501 exp 18m - reflashing after firmware bump
 k8s/staging   [exclusive] AB-1423 exp 4m  - smoke testing token refresh
 db/replica    [shared]    AB-1388 exp 1.2h

PATH CLAIMS
 src/auth/**   AB-1423 exp 1.4h
 tools/lab/**  AB-1501 exp 40m

FINDINGS
!!#31 staging redis is OOMing  [staging redis] 22m ago (AB-1501)
    Restart is queued with infra. Test failures against staging are not your bug.
! #29 flaky: TestTokenRotation fails 1-in-5 on CI  [ci flaky-test] 1.4h ago
```

## How it works

Each Claude session spawns its own copy of the MCP server over stdio. They share
state through one SQLite file at `~/.claude/agentbus/bus.db` in WAL mode, which
is exactly the workload WAL is for: many short writes from independent processes
on one box.

There is no daemon and no background reaper. **Every lease carries a TTL and
expiry is evaluated lazily on read**, so a crashed agent's lock evaporates on its
own. That property matters more than anything else here — when you have a dozen
sessions dying at random, a lock that outlives its holder is the failure that
actually hurts.

Identity needs no configuration. The MCP server runs as a direct child of its
Claude session, so its parent pid *is* the session. Hooks resolve the same
identity by walking up the process tree. No env vars, no session-id plumbing, no
collisions when two sessions share a working directory.

## Install

Requires Node 22.5+ (for `node:sqlite`); Node 24+ recommended.

```bash
git clone https://github.com/bitbytedog/agentbus.git
cd agentbus
./bin/agentbus install          # patches ~/.claude/settings.json, backs it up first
./bin/agentbus doctor           # confirm
```

Then restart your Claude sessions.

**Upgrading an existing install:** run `agentbus rules --upgrade` after pulling.
Your `guard.json` keeps the patterns it was written with, so fixes to the shipped
rules — including security fixes — do not reach it otherwise. `agentbus doctor`
tells you if anything is stale. To see what it would write without touching
anything: `./bin/agentbus install --print`. To reverse it: `./bin/agentbus uninstall`.

Finally, append [`AGENTS.md`](AGENTS.md) to your `CLAUDE.md` so each session
knows the protocol.

## The tools agents get

| Tool | Purpose |
|---|---|
| `announce` | Register this session: ticket, branch, one-line summary |
| `status` | Roster, leases, path claims and blocker findings in one call |
| `roster` | Who else is running and what they are on |
| `acquire` | Take an advisory lease on a shared resource |
| `renew` / `release` | Extend a lease, or hand it back |
| `claim_paths` | Claim the files you are about to edit, with overlap warnings |
| `unclaim` | Give those paths back early, so others can edit them |
| `post_finding` | Tell the fleet something it needs to know, optionally superseding older ones |
| `retract_finding` | Withdraw a finding that is no longer true |
| `amend_finding` | Correct or downgrade one in place, keeping its id |
| `resources` | The canonical names of guarded resources, before you guess one |
| `propose_guard_rule` | Suggest a new guard rule for a human to review |
| `findings` | Read what others have learned |

Plus a `whose` CLI command for asking which session a piece of text is really about.

### Findings have a lifecycle

A stale warning is worse than no warning, because severity sorts it above the
correction that fixed it — a reader scanning the list hits the obsolete version
first. So a finding can be withdrawn or corrected, not just left to expire:

- **`retract_finding`** withdraws it. The row is kept and marked, not deleted, so
  `findings --include-retired` still shows it for the record.
- **`amend_finding`** corrects it in place, keeping its id — downgrade severity
  once something stops being urgent, or fix wording that has gone stale (a
  promise to keep watching that is no longer being kept).
- **`post_finding` with `supersedes`** retires what it replaces automatically, so
  the correction never has to compete with the thing it corrects.

An agent may retract another agent's finding once it has verified the thing no
longer holds; the response says whose it was, and the audit log records who did
it. These are cooperating agents, not adversaries.

### Resources are hierarchical

`lab/bench-3`, `k8s/staging`, `db/migrations`, `ci/pipeline`. Holding a parent
locks the whole subtree, so a lease on `lab` blocks `lab/bench-3`, while
`lab/bench-3` and `lab/bench-4` are independent. `shared` mode lets read-only
users coexist; `exclusive` (the default) excludes everyone.

### Authorship is recorded, not recomputed

The author of a finding is captured when it is posted. Resolving it later from the
live session record meant an old finding rendered with whatever that session's
label had since become — so a finding posted by `terraform-agents` could show up
attributed to `main`, and to a different agent's work twice over once "not you"
was added on top. The findings list now shows the recorded author too.

### Attribution is per-worker, not per-session

An agent id is per-session, so restarting produces a new one. For attribution
that is wrong: retracting your own finding after a restart used to read as
touching someone else's, and the audit log misattributed it. Behind the session
ids there is an **actor** — the same work, in the same place, across restarts —
keyed on working directory plus ticket. Retract and amend report "posted by you in
an earlier session" when the actor matches, and still flag a genuinely different
worker.

### Two kinds of hold, two ways to give them back

`release` hands back a **lease** on a shared resource; `unclaim` hands back a
**path claim** on files. Agents conflate them constantly, so each one detects the
mistake and points at the other: `unclaim lab/bench-3` tells you to use `release`,
and `release` reminds you if you still hold path claims. Both accept `"*"`.

Neither is required — everything expires on its TTL and `SessionEnd` releases the
lot — but giving things back early is the difference between a fleet that flows
and one that waits on timeouts. The tool descriptions say so explicitly: release
the moment you are done, not when you happen to remember, and never hold across
a build, a review, or a wait on the user.

`unclaim` is deliberately forgiving, because agents get their own globs slightly
wrong. Trailing slashes are ignored. Asking to unclaim one file inside a broader
glob you hold does **not** silently release the wider claim — it tells you which
glob covers it and leaves the decision to you.

### Names are discoverable, not guessable

Resource names are a convention, and a lease on a name nobody else uses protects
nothing. `status` only ever showed *currently held* leases, so the only way to
discover that the real name was `infra/terraform` and not `azure/terraform` was
to have a command blocked — learning the namespace from a failure.

Now the namespace itself is visible. `resources` (and a section in `status`)
lists the canonical names the guard rules declare, rendering templated ones
readably:

```
GUARDED — a command matching these needs the lease first:
  infra/terraform
  k8s/<prod|production|staging>
  k8s/helm
  lab/<name>
  docker/compose
  db/migrations
  ci/pipeline
```

And `acquire` catches an invented name at the point of asking rather than at the
point of being blocked:

```
GRANTED azure/terraform [exclusive] for 5m

NOTE: no guarded resource is called "azure/terraform". The fleet uses
"infra/terraform" (guard rule) — a lease on the wrong name protects nothing.
Acquire "infra/terraform" instead, and release "azure/terraform".
```

Suggestions weight the trailing segment most, since that is usually the part the
agent got right. Guard rules outrank names merely seen in history, and a name
only enters the suggestion pool if it is itself valid — otherwise one agent's bad
guess becomes the advice handed to the next.

### `acquire` never blocks

A blocking wait parks an agent that is burning context doing nothing. A
contended `acquire` returns immediately, naming the holder, their stated
purpose, and when the lease expires — so the agent can go do something else and
come back. The queue is advisory: it tells a holder that others are waiting, but
it does not impose FIFO ordering. Barging is allowed by design, because strict
fairness lets one idle queued agent starve everyone behind it.

## "Did you mean to ask me?"

A different failure, and a quieter one: you have six sessions open, you type a
follow-up about *this* ticket into the window handling *that* one, and the agent
helpfully answers — from context it does not have, about work in progress it
cannot see.

A `UserPromptSubmit` hook checks each prompt against what every other live
session is doing. When another session is clearly the better fit, it injects a
note telling Claude to ask you first:

```
[agentbus] This prompt may have been meant for a different Claude session.
Another session, AB-1501, is actively working on this: reflashing bench 3 after
the firmware bump. It is on branch fix/AB-1501-lab-harness in ~/projects/lab.
Matched on a resource they hold (lab/bench-3); wording specific to their task
(reflash, bench, firmware).
Before answering, ask the user in ONE short sentence whether they meant this
session or that one. If they say to carry on, answer normally.
```

It **never blocks** the prompt. A false positive costs you one short question; a
false negative costs an agent confidently answering about work it cannot see.
And it names the other session's branch and working directory, which is usually
what you need to go find the right window.

### Why it does not just match keywords

The sessions most likely to be confused are the ones doing the most similar
work — so they share nearly all of their vocabulary, and naive overlap fires
constantly. Two things fix that.

**Terms are weighted by inverse document frequency across the live fleet.** A
word that appears in every agent's summary (`auth`, `test`, `refactor`)
contributes nothing; a word unique to one agent carries full weight. The more
similar your fleet's work becomes, the more aggressively the shared vocabulary
cancels itself out, leaving only what actually distinguishes the sessions.

**The judgement is relative, never absolute.** Another session has to score
clearly higher than the one you actually typed into. If a prompt fits both, your
choice of terminal is the tiebreak and the hook stays silent. If it fits two
*other* sessions near-equally, it also stays silent — naming one of them would
be worse than saying nothing.

On top of that: explicit ticket ids, claimed file paths and held resource names
are matched exactly and weighted heavily, since those are unambiguous; and a
given session is warned about a given other session at most once per cooldown
(30 minutes by default), because an agent that nags gets ignored. Reset with
`agentbus nudges --clear`.

You can inspect the heuristic directly rather than trusting it:

```bash
$ agentbus whose "did the bench 3 reflash finish?"
Looks like AB-1501 (a9f01) - reflashing bench 3 after the firmware bump
  score 8.4 vs this session 0
  matched on a resource they hold (lab/bench-3); wording specific to their task (reflash, bench, firmware)
```

Tune or disable it in the `nudge` block of `~/.claude/agentbus/guard.json`
(`enabled`, `minScore`, `ratio`, `cooldown`).

## Enforcement

Agents follow a voluntary protocol for about twenty minutes and then get absorbed
in the task. So the operations that can actually cause damage are enforced by
hooks, which the harness runs whether or not Claude remembers to:

- **`SessionStart`** — registers the session and injects the current fleet state
  into its context, so it starts out knowing who else is running.
- **`PreToolUse` on `Bash`** — commands matching a guard rule are blocked unless
  the session holds the matching lease. The denial text tells Claude exactly
  which resource to `acquire`, which is what teaches it the protocol.
- **`PreToolUse` on `Edit`/`Write`** — blocked if the file falls inside another
  agent's claimed paths.
- **`UserPromptSubmit`** — flags a prompt that looks like it was meant for a
  different session (above).
- **`SessionEnd`** — releases everything the session held.

### A rule that can be stepped around is worse than no rule

Guard patterns that require a binary and its subcommand to be adjacent are
trivially bypassed by a global flag:

```
terraform apply                    -> blocked
terraform -chdir=/some/dir apply   -> ran, unguarded, no lease shown in the fleet view
```

That is the failure mode to fear here, because it produces false confidence:
everything looks coordinated and isn't. When this was reported, **eight of nine**
shipped rules had the same hole — `ssh -i key lab-bench-3`,
`helm --kube-context=c upgrade`, `docker --context=r compose up`,
`az --subscription s pipelines run`, and `kubectl -nprod` (attached shorthand) all
walked straight through.

All shipped rules now absorb that gap with a shared `FLAGS` fragment, and the
terraform rule covers `import`, `state`, `taint`, `untaint`, `force-unlock` and
`refresh` as well as `apply` and `destroy`.

Three things keep the class from recurring:

- **`propose_guard_rule` refuses a bypassable pattern.** It probes each proposal
  with variants of the agent's own example — a global flag inserted, a long flag
  with a separate value, stacked flags, extra whitespace — and rejects the rule if
  any escape, naming which and how.
- **`agentbus doctor` audits existing rules** and marks the weak ones.
- **`agentbus rules --upgrade`** replaces outdated copies of shipped rules in your
  `guard.json`, backing it up first and leaving custom rules alone. This matters:
  `guard.json` on disk keeps whatever patterns it was written with, so a fix to
  the built-in rules does **not** reach an existing install by itself.

```
$ agentbus doctor
  infra/terraform  <-  /terraform\s+(apply|destroy)/i
      WEAK a global flag between the binary and its subcommand would bypass this
1 rule(s) look bypassable. A rule that can be stepped around is worse than
no rule: the command runs and the fleet view shows no lease held.
Some are outdated copies of shipped rules: run "agentbus rules --upgrade".
```

### Guards match invocations, not text

A guard pattern is matched against the command line, so writing a file that
merely *mentions* a guarded command used to trip the guard — a heredoc whose test
fixtures contained the strings `terraform plan` and `terraform apply` was blocked
as "touches the shared resource infra/terraform", having run no terraform at all.

Two things are provably not invocations and are removed before matching:

- **heredoc bodies**, which are a data channel — unless fed to something that
  executes its stdin (`bash`, `ssh`, `sudo`, `python`, `kubectl`…), in which case
  the body is kept and still guarded;
- **the arguments of `echo` and `printf`**, which never execute their arguments —
  unless piped onward into something that might.

Anything unparseable is left untouched: an unterminated heredoc strips nothing.

**Quoted content is deliberately not removed.** It looks like the same class of
problem, but `kubectl -n "prod" get pods` is a real invocation whose guarded value
sits *inside* the quotes. Stripping quotes would silently unguard it. A spurious
block is a nuisance; an unguarded prod change is the thing this tool exists to
prevent, and that asymmetry decides every judgement call here.

A rule can still fire on text it shouldn't, so the block **names what matched** —
which is what makes a false positive obvious rather than mysterious — and
`agentbus check` lets you test a command without running it:

```bash
$ agentbus check 'cat > t.sh <<EOF
terraform apply
EOF'
Executable part considered (heredoc bodies and echo/printf payloads removed):
  | cat > t.sh <<EOF
  | EOF

No guard rule matches. This command would not be blocked.
```

A command touching two guarded resources requires **both** leases; previously
only the first rule to match was enforced, so the second resource went unguarded.

What a blocked agent sees:

```
[agentbus] BLOCKED. This command needs shared resource(s) another agent is using:
  "lab/bench-3" — matched "ssh lab-bench-3"
  lab/bench-3 held by AB-1501 (a9f01), frees in ~18m - reflashing after firmware bump
Do not run this now and do not try to work around it. Either work on something
else and retry later, or call the agentbus "acquire" tool to join the queue.
```

When nobody holds it, the message adds that if the matched text is not an actual
invocation the agent should neither disguise it nor take a lease it has no use
for, but report it so the pattern can be tightened.

### Can agents extend the guard rules?

They can **propose**, and only a human promotes. `propose_guard_rule` queues a
suggestion that has no effect on enforcement until you run
`agentbus proposals --accept <id>`.

The asymmetry is the reason. A missing rule costs one collision. A bad rule is a
regex applied to every Bash command in the fleet, so it can wedge a dozen
sessions at once and keep doing it. And a blocked agent has a direct incentive to
edit the thing blocking it — letting the constrained edit the constraint is not a
boundary at all.

Placeholders use the same notation `resources` displays: write `lab/<name>` or
`lab/{1}` — both are accepted and normalise to the same rule, since `{1}` refers
to the first capture group of your pattern. A placeholder with no matching group
is rejected with that explanation rather than a bare syntax complaint.

Proposals are validated before they reach your queue, and rejected outright if
the pattern does not compile, does not match the agent's own worked example,
matches the empty string, or matches any ordinary command from a benign corpus
(`git status`, `terraform plan`, `npm test`, `ls`…). If the example is already
guarded, the agent is told which resource to acquire instead of proposing
anything. Agents can see the pending queue via `resources`, clearly marked as not
enforced, so they coordinate on the name by convention while it waits.

```bash
$ agentbus proposals
#3 [pending] lab/vm
     pattern  /\bssh\s+vm-\d+/i
     example  ssh vm-7 ./run.sh
     from     AB-1501 (AB-1501), 12m ago
     why      collided with another agent on vm-7

Accept with: agentbus proposals --accept 3     Reject with: --reject 3 [--reason "..."]
```

Accepting backs up `guard.json`, appends the rule with its provenance, and takes
effect on the next guarded command with no restart.

Guard rules live in `~/.claude/agentbus/guard.json` and are yours to edit:

```json
{ "pattern": "terraform\\s+(apply|destroy)", "resource": "infra/terraform" },
{ "pattern": "\\bkubectl\\b[^\\n]*(?:\\s-n|\\s--namespace)[=\\s]+(prod|staging)\\b",
  "resource": "k8s/{1}" }
```

`{1}` interpolates a capture group, so one rule covers `k8s/prod` and
`k8s/staging` separately. Ships with defaults for terraform, kubectl, helm,
`ssh lab-*`, docker compose, database migrations and CI triggers. Run
`agentbus doctor` to see the active set.

Hooks **fail open**: an unregistered session, a missing database or an
unparseable `guard.json` never blocks a command. A coordination tool that can
wedge your whole fleet is worse than no coordination tool.

## CLI

The same bus from your own terminal, outside any session:

```bash
agentbus status                 # snapshot
agentbus watch                  # live-refreshing dashboard
agentbus leases
agentbus findings --severity blocker
agentbus acquire lab/bench-3 --ttl 45m --purpose "firmware bringup"
agentbus release lab/bench-3    # give back a lease
agentbus claims                 # path claims across the fleet
agentbus unclaim 'src/auth/**'  # give back a path claim early
agentbus post "staging redis OOMing" --severity blocker --tags staging,redis --ttl 2h
agentbus retract 31             # withdraw a finding that is no longer true
agentbus amend 29 --severity info --title "flaky test now quarantined"
agentbus resources              # canonical guarded names
agentbus check 'terraform apply' # would this be blocked, and why?
agentbus rules --upgrade         # pull fixes to the shipped guard rules
agentbus proposals              # rules agents have suggested, awaiting your review
agentbus events                 # audit trail of who took what, when
agentbus gc                     # reap expired rows and dead agents
```

Run from a plain terminal you act as `human`, which is useful when you need to
take a bench away from the fleet for a while.

## Deliberate non-goals

No consensus, no priority inheritance, no deadlock detection, no cross-machine
support. One machine, one file, advisory locks, TTLs everywhere. Coordinating
agents across machines is a genuinely different system with a real database
behind it, and pretending otherwise here would buy complexity with no payoff.

Leases are **advisory**. An agent that ignores the protocol and is not covered by
a guard rule will do whatever it likes. The hooks exist precisely because
advisory locks alone are not enough for the operations that hurt.

## Testing

```bash
npm test
```

263 assertions across two suites, driving the real JSON-RPC protocol over stdio
and the real hook entrypoints.

`test/smoke.sh` (229) covers multiple simulated agents contending over leases,
subtree locking, shared mode, TTL expiry, path-claim overlap, guard-rule
matching, hook blocking, claim/unclaim round-trips, and twelve concurrent server
processes writing at once. It also pins down claim-overlap semantics directly:
two agents editing different files in the same directory must not be reported as
conflicting, while a file inside a claimed subtree must be. Resource-name
validity is pinned the same way, including that two namespaces sharing a value
(`k8s/staging` and `db/staging`) must never be suggested for one another, and
that a bad guess in the history cannot become the next agent's suggestion. The
proposal path asserts that a pending rule enforces nothing, that promoting it
then genuinely blocks, and that holding the resource unblocks it again. Guard
matching is pinned in both directions at once: nineteen cases covering heredocs,
`echo`/`printf`, pipes into interpreters, quoted guarded values and multi-resource
commands, where a false negative would mean an unguarded production change.

Every shipped rule is asserted to catch its flag-inserted variant, so the bypass
class cannot come back quietly.

Every behaviour above is mutation-checked — emptying the `FLAGS` fragment,
disabling the bypass probe, the heredoc handling, the interpreter exception,
multi-resource matching, the notation normalisation, the actor identity, the
author snapshot, or either re-registration guard each fails the suite.

`test/relevance.sh` (34) is mostly about *not* firing. It stands up a fleet of
deliberately similar sessions — two of them on near-identical `token-refresh`
branches — and asserts silence for prompts that belong to the session you typed
into, for generic follow-ups ("did that work?", "commit that"), for shared
vocabulary ("is the auth service test suite passing?"), for pasted stack
traces, and for genuinely ambiguous prompts where two other sessions fit
equally well.

## Layout

```
bin/agentbus     CLI entrypoint and MCP launcher
src/db.mjs       schema, WAL setup
src/core.mjs     leases, claims, findings, identity
src/mcp.mjs      MCP stdio server (JSON-RPC, no deps)
src/cli.mjs      commands, hook handlers, installer
src/guard.mjs    guard rules, resource namespace, proposal validation
src/relevance.mjs  IDF scoring for "was this prompt meant for someone else?"
src/fmt.mjs      terse output — every line lands in some agent's context
test/smoke.sh    end-to-end suite
```

## License

MIT
