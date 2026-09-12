# agentbus protocol

Append this to your `CLAUDE.md` so every session knows the convention.

---

## Coordinating with other Claude sessions

Several Claude Code sessions run on this machine at once, each on a different
ticket. They share lab hardware, deploy targets, CI and databases. The
`agentbus` MCP server is how you avoid colliding with them.

**At the start of a task**
- Call `announce` with your ticket and a one-line summary of what you are doing.
- Call `status` to see who else is running, what they hold, and any blocker findings.

**Before using anything shared** — lab benches, staging, prod, migrations, CI:
- Call `resources` first if you are unsure of the name. Names are a convention;
  a lease on a name nobody else uses protects nothing. Do not guess a namespace.
- Call `acquire` with the smallest honest TTL and a one-line purpose.
- If it comes back `QUEUED` you do **not** have the resource. Do not proceed and
  do not work around it. Switch to something else and retry later.
- Call `release` the moment you are done. Do not sit on a lease during unrelated work.
- Call `renew` if the work is running long, before the lease expires.

**Before editing code**
- Call `claim_paths` with the globs you are about to modify.
- If it reports an overlap, coordinate rather than editing over someone.
- Call `unclaim` as soon as those edits are done, so others can work on the
  files. Do not hold a claim while you wait on a build, a review, or the user.
  `unclaim "*"` gives back everything you hold.

**Before debugging shared infrastructure**
- Call `findings` first. Someone may already have diagnosed it and you would be
  repeating their work.

**When you learn something the fleet needs**
- Call `post_finding`. Use severity `blocker` for anything that will actively
  waste another agent's time — broken staging, a misleading test failure, a
  required workaround. Set a TTL that matches how long it stays true.

**When something you posted stops being true**
- `retract_finding` if it no longer holds at all. Do this as soon as the thing is
  fixed: a stale warning sorts above the correction and readers hit it first.
- `amend_finding` to downgrade severity, or to fix wording that has gone stale —
  including a promise to keep watching that you are no longer keeping.
- `post_finding` with `supersedes` when you are replacing an older finding, so
  the correction retires it instead of competing with it.
- You may retract another agent's finding if you have verified it no longer
  holds. Say so in the reason.

**If a shared resource has no guard rule**
- You may `propose_guard_rule`, but it is a suggestion for a human to review and
  it enforces nothing. Never propose a rule as a way around being blocked.
- Meanwhile, acquire the resource by convention and `post_finding` so other
  agents use the same name.

**If you are told a prompt may have been meant for another session**
- Ask the user in one short sentence which session they meant. Do not refuse and
  do not lecture. If they tell you to carry on, answer normally and drop it.
- It is a guess, not a verdict — but the other session may have uncommitted work
  in flight that you cannot see, so it is worth the one question.

**If you find a guarded command that runs unblocked**
- Report it with `post_finding` at severity `blocker` immediately, so nobody reads
  the absence of a block as permission. Do not use the gap.
- `agentbus check '<command>'` confirms whether a rule really covers it.

**If a guard blocks a command that does not actually invoke the resource**
- It can happen: a rule matches text your command merely contains — a fixture, a
  string in a file you are writing, a comment. The block message names exactly
  what matched, and `agentbus check '<command>'` confirms it.
- Do NOT disguise the text to get past the guard, and do NOT take a lease you
  have no honest use for. Report it with `post_finding` so the pattern can be
  tightened, and say plainly what you did instead.

Some of this is enforced: commands touching guarded resources are blocked until
you hold the lease, and edits inside another agent's claimed paths are blocked.
A block is information, not an obstacle to route around.
