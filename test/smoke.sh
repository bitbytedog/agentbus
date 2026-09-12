#!/usr/bin/env bash
# End-to-end test: drives the real MCP protocol over stdio and the real hook
# entrypoints, with two simulated agents contending over shared state.
set -uo pipefail
cd "$(dirname "$0")/.."

export AGENTBUS_HOME="$(mktemp -d)/bus"
BIN="./bin/agentbus"
PASS=0; FAIL=0
ok()   { printf '  \033[32mok\033[0m   %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
has()  { if grep -qF -- "$2" <<<"$1"; then ok "$3"; else bad "$3" "expected to find: $2 | got: $(tr '\n' '|' <<<"$1" | cut -c1-220)"; fi; }
hasnt(){ if grep -qF -- "$2" <<<"$1"; then bad "$3" "should NOT contain: $2"; else ok "$3"; fi; }

# Drive the MCP server: $1 = agent id, remaining lines on stdin = JSON-RPC frames.
mcp() { AGENTBUS_AGENT_ID="$1" AGENTBUS_CWD="$PWD" node bin/agentbus serve 2>/dev/null; }
init='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
call() { printf '{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}\n' "$1" "$2" "$3"; }
text() { node -e 'let b="";process.stdin.on("data",d=>b+=d).on("end",()=>{for(const l of b.split("\n")){if(!l.trim())continue;let m;try{m=JSON.parse(l)}catch{continue};if(m.id===+process.argv[1]&&m.result?.content)console.log(m.result.content[0].text)}})' "$1"; }

echo; echo "== MCP protocol =="
OUT=$(printf '%s\n' "$init" | mcp alice)
has "$OUT" '"protocolVersion":"2025-06-18"' "initialize echoes the client's protocol version"
has "$OUT" '"serverInfo"' "initialize returns serverInfo"
OUT=$(printf '%s\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' "$init" | mcp alice)
has "$OUT" '"acquire"' "tools/list advertises acquire"
N=$(node -e 'let b="";process.stdin.on("data",d=>b+=d).on("end",()=>{for(const l of b.split("\n")){if(!l.trim())continue;const m=JSON.parse(l);if(m.id===1)console.log(m.result.tools.length)}})' <<<"$OUT")
[ "$N" = "10" ] && ok "tools/list returns all 10 tools" || bad "tool count" "got $N"
OUT=$(printf '%s\n{"jsonrpc":"2.0","id":9,"method":"nope/nope"}\n' "$init" | mcp alice)
has "$OUT" '"code":-32601' "unknown method returns JSON-RPC error, does not crash"
OUT=$(printf '%s\n{"jsonrpc":"2.0","id":8,"method":"ping"}\n' "$init" | mcp alice)
has "$OUT" '"id":8,"result":{}' "ping answered"
OUT=$(printf '%s\nnot json at all\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n' "$init" | mcp alice)
has "$OUT" '"id":7' "malformed frame is skipped, stream survives"

echo; echo "== registration and roster =="
{ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-100","summary":"refactor auth"}'; } | mcp alice >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-200","summary":"fix lab harness"}'; } | mcp bob | text 1)
has "$OUT" "Registered as bob" "second agent registers"
has "$OUT" "AB-100" "new agent sees the other agent's ticket"
OUT=$({ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-100","summary":"also auth"}'; } | mcp carol | text 1)
has "$OUT" "WARNING" "same-ticket collision is flagged"

echo; echo "== lease contention =="
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-3","ttl":"30m","purpose":"flashing firmware"}'; } | mcp alice | text 1)
has "$OUT" "GRANTED lab/bench-3" "first acquire is granted"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-3","ttl":"10m"}'; } | mcp bob | text 1)
has "$OUT" "QUEUED" "second agent is queued, not granted"
has "$OUT" "flashing firmware" "queued agent is told why the holder has it"
has "$OUT" "Do NOT proceed" "queued agent is told not to proceed"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab","ttl":"10m"}'; } | mcp bob | text 1)
has "$OUT" "QUEUED" "parent resource blocked by held child (subtree locking)"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-4","ttl":"10m"}'; } | mcp bob | text 1)
has "$OUT" "GRANTED" "sibling resource is unaffected"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-3","ttl":"1h"}'; } | mcp alice | text 1)
has "$OUT" "renewed" "holder re-acquiring is a renewal, not a conflict"

echo; echo "== shared mode =="
{ printf '%s\n' "$init"; call 1 acquire '{"resource":"db/replica","mode":"shared"}'; } | mcp alice >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"db/replica","mode":"shared"}'; } | mcp bob | text 1)
has "$OUT" "GRANTED" "shared + shared coexist"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"db/replica","mode":"exclusive"}'; } | mcp carol | text 1)
has "$OUT" "QUEUED" "exclusive blocked by shared holders"

echo; echo "== release and handoff =="
OUT=$({ printf '%s\n' "$init"; call 1 release '{"resource":"lab/bench-3"}'; } | mcp alice | text 1)
has "$OUT" "Released: lab/bench-3" "release succeeds"
has "$OUT" "Handed off" "release names the waiting agent"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-3","ttl":"5m"}'; } | mcp bob | text 1)
has "$OUT" "GRANTED" "waiter can now acquire"

echo; echo "== ttl expiry =="
{ printf '%s\n' "$init"; call 1 acquire '{"resource":"ci/short","ttl":2}'; } | mcp alice >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"ci/short"}'; } | mcp bob | text 1)
has "$OUT" "QUEUED" "short lease blocks while alive"
sleep 3
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"ci/short"}'; } | mcp bob | text 1)
has "$OUT" "GRANTED" "expired lease auto-frees with no reaper process"

echo; echo "== path claims =="
OUT=$({ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/auth/**"],"purpose":"rewriting login"}'; } | mcp alice | text 1)
has "$OUT" "Claimed src/auth/**" "claim granted"
OUT=$({ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/auth/login.ts"]}'; } | mcp bob | text 1)
has "$OUT" "OVERLAP" "overlapping claim is flagged"
OUT=$({ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/billing/**"]}'; } | mcp bob | text 1)
hasnt "$OUT" "OVERLAP" "disjoint claim is clean"

echo; echo "== unclaim: giving claims back early =="
{ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/reports/**","docs/reports.md"],"purpose":"report rewrite"}'; } | mcp erin >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/reports/pdf.ts"]}'; } | mcp frank | text 1)
has "$OUT" "OVERLAP" "precondition: another agent's claim blocks the path"
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["src/reports/**"]}'; } | mcp erin | text 1)
has "$OUT" "Released claim on src/reports/**" "unclaim releases the claim"
has "$OUT" "Still claimed by you: docs/reports.md" "unclaim reports what is still held"
OUT=$({ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/reports/csv.ts"]}'; } | mcp gina | text 1)
hasnt "$OUT" "OVERLAP" "path covered only by the released glob is now free"

OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["src/nothing/**"]}'; } | mcp erin | text 1)
has "$OUT" "You held no claim on src/nothing/**" "unclaiming something you never held says so"
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["docs/reports.md/"]}'; } | mcp erin | text 1)
has "$OUT" "Released claim on docs/reports.md" "forgiving about a trailing slash"
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["*"]}'; } | mcp erin | text 1)
has "$OUT" "no path claims" "unclaim * empties the agent's claims"

{ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/wide/**"]}'; } | mcp erin >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["src/wide/inner/file.ts"]}'; } | mcp erin | text 1)
has "$OUT" "Not released" "unclaiming one file inside a broader glob does not silently widen"
has "$OUT" "broader than" "explains the broader glob it holds instead"
has "$($BIN claims)" "src/wide/**" "the broader claim is genuinely still held"

# Agents conflate leases and claims; each tool should redirect to the other.
{ printf '%s\n' "$init"; call 1 acquire '{"resource":"lab/bench-9","ttl":"10m"}'; } | mcp erin >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":["lab/bench-9"]}'; } | mcp erin | text 1)
has "$OUT" 'Use "release"' "unclaiming a leased resource redirects to release"
OUT=$({ printf '%s\n' "$init"; call 1 release '{"resource":"lab/bench-9"}'; } | mcp erin | text 1)
has "$OUT" 'call "unclaim"' "release reminds you of leftover path claims"
{ printf '%s\n' "$init"; call 1 unclaim '{"globs":"*"}'; } | mcp erin >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 unclaim '{"globs":"*"}'; } | mcp erin | text 1)
has "$OUT" "You now hold no path claims" "unclaim is idempotent and accepts a bare string"

OUT=$({ printf '%s\n' "$init"; printf '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'; } | mcp erin)
has "$OUT" '"unclaim"' "unclaim is advertised in tools/list"

echo; echo "== claim overlap logic =="
node --input-type=module -e '
import { claimsOverlap as o } from "./src/core.mjs";
const cases = [
  ["src/reports/csv.ts","src/reports/pdf.ts",false,"sibling files in one directory"],
  ["src/reports/csv.ts","src/reports/csv.ts",true, "the same file"],
  ["src/auth/login.ts","src/auth/**",        true, "file inside a claimed subtree"],
  ["src/auth/**","src/auth/token/**",        true, "nested wildcard globs"],
  ["src/auth/token/**","src/auth/oauth/**",  false,"sibling wildcard globs"],
  ["src/**","src/anything/deep.ts",          true, "broad glob covers a deep file"],
  ["docs/a.md","src/a.md",                   false,"same filename, different dirs"],
  ["src/auth/**","src/billing/**",           false,"unrelated subtrees"],
];
let bad = 0;
for (const [x, y, want, label] of cases) {
  const got = o(x, y), sym = o(y, x);
  const pass = got === want && sym === want;
  console.log(`  ${pass ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} overlap: ${label}${sym !== got ? " (ASYMMETRIC)" : ""}`);
  if (!pass) bad++;
}
process.exit(bad ? 1 : 0);
' && PASS=$((PASS+8)) || FAIL=$((FAIL+1))

echo; echo "== findings =="
{ printf '%s\n' "$init"; call 1 post_finding '{"title":"staging redis is OOMing","body":"restart pending","tags":["staging","redis"],"severity":"blocker","ttl":"2h"}'; } | mcp alice >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["redis"]}'; } | mcp bob | text 1)
has "$OUT" "staging redis is OOMing" "finding is visible to other agents"
has "$OUT" "!!" "blocker severity is marked"
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["nonexistent"]}'; } | mcp bob | text 1)
has "$OUT" "No findings match" "tag filter excludes non-matches"
OUT=$({ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-300"}'; } | mcp dave | text 1)
has "$OUT" "staging redis is OOMing" "blocker findings surface on announce"

echo; echo "== hooks: real enforcement =="
# Hooks resolve identity by walking the process tree to the Claude session, so
# these run against the genuine ancestry path, not a stub.
hook() { printf '%s' "$2" | node bin/agentbus hook "$1" 2>&1; printf 'rc=%s' "$?"; }
BASH_TOOL() { printf '{"tool_name":"Bash","tool_input":{"command":%s},"cwd":"%s"}' "$1" "$PWD"; }

OUT=$(hook session-start "{\"cwd\":\"$PWD\",\"session_id\":\"test\"}")
has "$OUT" "rc=0" "session-start hook registers without error"
ME=$($BIN doctor | sed -n 's/.*-> agent //p')
[ -n "$ME" ] && ok "hook registered an agent id ($ME)" || bad "hook registration" "no agent id"

OUT=$(hook pre-tool "$(BASH_TOOL '"ls -la"')")
has "$OUT" "rc=0" "benign command passes through"

OUT=$(hook pre-tool "$(BASH_TOOL '"terraform apply -auto-approve"')")
has "$OUT" "rc=2" "guarded command with no lease is BLOCKED"
has "$OUT" "you do not hold a lease" "block message says why"
has "$OUT" "infra/terraform" "block message names the resource to acquire"

$BIN acquire infra/terraform --ttl 10m --purpose "test" >/dev/null
OUT=$(hook pre-tool "$(BASH_TOOL '"terraform apply -auto-approve"')")
has "$OUT" "rc=0" "same command passes once the lease is held"

$BIN release infra/terraform >/dev/null
{ printf '%s\n' "$init"; call 1 acquire '{"resource":"infra/terraform","ttl":"30m","purpose":"prod rollout"}'; } | mcp mallory >/dev/null
OUT=$(hook pre-tool "$(BASH_TOOL '"terraform apply -auto-approve"')")
has "$OUT" "rc=2" "blocked when another agent holds the resource"
has "$OUT" "prod rollout" "block message shows the holder's purpose"
has "$OUT" "mallory" "block message names the holder"

{ printf '%s\n' "$init"; call 1 claim_paths '{"globs":["src/payments/**"],"purpose":"refactor"}'; } | mcp mallory >/dev/null
OUT=$(hook pre-tool "$(printf '{"tool_name":"Edit","tool_input":{"file_path":"%s/src/payments/charge.ts"},"cwd":"%s"}' "$PWD" "$PWD")")
has "$OUT" "rc=2" "edit inside another agent's claimed path is BLOCKED"
has "$OUT" "clobbering" "edit block explains the risk"
OUT=$(hook pre-tool "$(printf '{"tool_name":"Edit","tool_input":{"file_path":"%s/src/unrelated.ts"},"cwd":"%s"}' "$PWD" "$PWD")")
has "$OUT" "rc=0" "edit outside claimed paths passes"
OUT=$(hook pre-tool "$(printf '{"tool_name":"Edit","tool_input":{"file_path":"/etc/hosts"},"cwd":"%s"}' "$PWD")")
has "$OUT" "rc=0" "edit outside the repo is not our business"

{ printf '%s\n' "$init"; call 1 unclaim '{"globs":["src/payments/**"]}'; } | mcp mallory >/dev/null
OUT=$(hook pre-tool "$(printf '{"tool_name":"Edit","tool_input":{"file_path":"%s/src/payments/charge.ts"},"cwd":"%s"}' "$PWD" "$PWD")")
has "$OUT" "rc=0" "after unclaim, the same edit is no longer blocked"

OUT=$(hook session-end "{\"cwd\":\"$PWD\"}")
has "$OUT" "rc=0" "session-end hook runs clean"
$BIN acquire infra/terraform --ttl 5m >/dev/null 2>&1
OUT=$($BIN leases)
hasnt "$OUT" "$ME" "session-end released the ended agent's leases"
$BIN release '*' >/dev/null 2>&1

echo; echo "== guard rule matching =="
node --input-type=module -e '
import { readFileSync } from "node:fs";
const src = readFileSync("src/cli.mjs","utf8");
const m = src.match(/const DEFAULT_GUARD = (\{[\s\S]*?\n\});/);
const guard = eval("(" + m[1] + ")");
const match = (cmd) => {
  for (const r of guard.rules) { const mm = cmd.match(new RegExp(r.pattern,"i"));
    if (mm) return String(r.resource).replace(/\{(\d+)\}/g,(_,i)=>(mm[+i]||"?").toLowerCase()); }
  return null;
};
const cases = [
  ["terraform apply -auto-approve","infra/terraform"],
  ["kubectl -n staging rollout restart deploy/api","k8s/staging"],
  ["kubectl --namespace=prod get pods","k8s/prod"],
  ["kubectl -n dev get pods",null],
  ["ssh lab-bench-3 ./flash.sh","lab/lab-bench-3"],
  ["helm upgrade api ./chart","k8s/helm"],
  ["docker compose up -d","docker/compose"],
  ["alembic upgrade head","db/migrations"],
  ["ls -la",null],
  ["git status",null],
  ["echo terraform apply is what I would run","infra/terraform"],
];
let f=0;
for (const [cmd,want] of cases) { const got = match(cmd);
  if (got===want) console.log(`  \x1b[32mok\x1b[0m   guard: ${JSON.stringify(cmd)} -> ${got}`);
  else { console.log(`  \x1b[31mFAIL\x1b[0m guard: ${JSON.stringify(cmd)} -> ${got}, want ${want}`); f++; } }
process.exit(f?1:0);
' && PASS=$((PASS+11)) || FAIL=$((FAIL+1))

echo; echo "== concurrent writers (WAL) =="
for i in $(seq 1 12); do
  ( { printf '%s\n' "$init"; call 1 acquire "{\"resource\":\"stress/r$i\",\"ttl\":\"5m\"}"; } | mcp "stress$i" >/dev/null 2>&1 ) &
done
wait
N=$(AGENTBUS_HOME="$AGENTBUS_HOME" $BIN leases | grep -c 'stress/')
[ "$N" = "12" ] && ok "12 concurrent server processes all wrote cleanly ($N/12 leases)" || bad "concurrent writes" "only $N/12 landed"

echo; echo "== cli =="
has "$($BIN status)" "AGENTS" "cli status renders"
has "$($BIN doctor)" "journal    wal" "WAL is active"
has "$($BIN events --limit 5)" "acquire" "event log records actions"
$BIN gc >/dev/null && ok "gc runs clean" || bad "gc"

echo
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
rm -rf "$(dirname "$AGENTBUS_HOME")"
[ "$FAIL" -eq 0 ]
