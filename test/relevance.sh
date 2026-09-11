#!/usr/bin/env bash
# Tests the "wrong session?" detector against a fleet doing DELIBERATELY SIMILAR
# work, because that is when misdirected prompts actually happen and when naive
# keyword matching produces constant false positives.
set -uo pipefail
cd "$(dirname "$0")/.."
export AGENTBUS_HOME="$(mktemp -d)/bus"
PASS=0; FAIL=0
ok()  { printf '  \033[32mok\033[0m   %s\n' "$1"; PASS=$((PASS+1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n     %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }

init='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
mcp() { AGENTBUS_AGENT_ID="$1" AGENTBUS_CWD="$PWD" node bin/agentbus serve 2>/dev/null >/dev/null; }
call(){ printf '{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}\n' "$1" "$2" "$3"; }

setup() { # id, announce-args, then extra tool calls
  local id="$1"; shift
  { printf '%s\n' "$init"; for c in "$@"; do printf '%s\n' "$c"; done; } | mcp "$id"
}

echo
echo "Fleet (note how similar alice and carol are - both auth work):"
setup alice \
  "$(call 1 announce '{"ticket":"AB-1423","branch":"feature/AB-1423-token-refresh","summary":"refactoring token refresh in the auth service"}')" \
  "$(call 2 claim_paths '{"globs":["src/auth/token/**"],"purpose":"token refresh rewrite"}')"
setup carol \
  "$(call 1 announce '{"ticket":"AB-1388","branch":"feature/AB-1388-oauth-login","summary":"adding oauth login to the auth service"}')" \
  "$(call 2 claim_paths '{"globs":["src/auth/oauth/**"],"purpose":"oauth callback handling"}')"
setup bob \
  "$(call 1 announce '{"ticket":"AB-1501","branch":"fix/AB-1501-lab-harness","summary":"reflashing bench 3 after the firmware bump"}')" \
  "$(call 2 acquire '{"resource":"lab/bench-3","ttl":"1h","purpose":"firmware bringup"}')"
setup dave \
  "$(call 1 announce '{"ticket":"AB-1602","branch":"chore/AB-1602-ci-speedup","summary":"speeding up the CI pipeline"}')" \
  "$(call 2 acquire '{"resource":"ci/pipeline","ttl":"1h","purpose":"benchmarking runners"}')"
AGENTBUS_HOME="$AGENTBUS_HOME" ./bin/agentbus roster | sed 's/^/  /'

# whose(asking-agent, prompt) -> the agent it points to, or "none"
whose() {
  AGENTBUS_AGENT_ID="$1" node --input-type=module -e '
    import { whoseTask } from "./src/relevance.mjs";
    const hit = whoseTask(process.argv[1], process.env.AGENTBUS_AGENT_ID);
    console.log(hit ? hit.agent.id : "none");
  ' "$2" 2>/dev/null
}
expect() { # asker, prompt, want
  local got; got=$(whose "$1" "$2")
  if [ "$got" = "$3" ]; then ok "[$1] \"$2\" -> $got"
  else bad "[$1] \"$2\"" "got $got, want $3"; fi
}

echo
echo "== should redirect: prompt clearly belongs to another session =="
expect alice "did the bench 3 reflash finish?"                        bob
expect alice "is AB-1388 still failing in review?"                    carol
expect alice "can you look at src/auth/oauth/callback.ts"             carol
expect alice "how much faster is the CI pipeline now?"                dave
expect bob   "did the token refresh refactor land yet?"               alice
expect dave  "what did the firmware bringup on the bench turn up?"    bob
expect carol "are we done with the token refresh rewrite?"            alice

echo
echo "== should stay quiet: prompt belongs to the session you typed into =="
expect alice "how is the token refresh going?"                        none
expect alice "add a test for the refresh path"                        none
expect bob   "did the reflash work on bench 3?"                       none
expect carol "wire up the oauth callback next"                        none
expect dave  "is the pipeline green?"                                 none

echo
echo "== should stay quiet: generic or contentless prompts =="
expect alice "did that work?"                                         none
expect alice "what is the status?"                                    none
expect alice "run the tests again"                                    none
expect alice "ok thanks"                                              none
expect alice "commit that and push"                                   none

echo
echo "== the hard case: shared vocabulary must NOT trigger =="
# alice and carol are both deep in "the auth service", so those words carry
# almost no weight once IDF is applied across the fleet.
expect alice "the auth service is slow to start"                      none
expect alice "is the auth service test suite passing?"                none
expect carol "refactor the auth service error handling"               none
expect alice "add logging to the auth service"                        none

echo
echo "== near-duplicate sessions: ambiguity must produce SILENCE, not a coin-flip =="
# erin is deliberately almost indistinguishable from alice. When a prompt fits
# two sessions nearly equally, naming one of them would be worse than saying
# nothing - the user's choice of terminal is the only real signal left.
setup erin \
  "$(call 1 announce '{"ticket":"AB-1700","branch":"feature/AB-1700-token-refresh-v2","summary":"second attempt at token refresh caching"}')"
expect bob   "how is the token refresh work going?"                   none
expect dave  "any progress on token refresh?"                         none
expect bob   "is AB-1700 ready?"                                      erin
expect bob   "did the token refresh caching attempt help?"            erin

echo
echo "== pasted noise must not trigger =="
LOG='"Traceback (most recent call last): File app.py line 42 in handler raise ValueError(bad input) ValueError: bad input during retry loop at 10:32:01 pid 8891"'
RES=$(whose alice "$(node -e 'console.log(JSON.parse(process.argv[1]))' "$LOG")")
[ "$RES" = "none" ] && ok "pasted stack trace does not trigger a redirect" || bad "stack trace" "got $RES"

echo
echo "== nudge is delivered once, then goes quiet =="
hookp() { printf '{"prompt":%s,"cwd":"%s"}' "$1" "$PWD" | node bin/agentbus hook user-prompt 2>/dev/null; }
./bin/agentbus hook session-start <<<"{\"cwd\":\"$PWD\"}" >/dev/null 2>&1
ME=$(./bin/agentbus doctor | sed -n 's/.*-> agent //p')
OUT=$(hookp '"did the bench 3 reflash finish?"')
grep -q "may have been meant for a different" <<<"$OUT" && ok "first matching prompt is nudged" || bad "first nudge" "got: $OUT"
grep -q "ask the user in ONE short sentence" <<<"$OUT" && ok "instructs Claude to ask, not refuse" || bad "ask instruction"
grep -q "firmware" <<<"$OUT" && ok "names what the other session is doing" || bad "context" "got: $OUT"
OUT2=$(hookp '"and is bench 3 back online?"')
[ -z "$OUT2" ] && ok "second matching prompt is silent (cooldown)" || bad "cooldown" "got: $OUT2"
./bin/agentbus nudges --clear >/dev/null
OUT3=$(hookp '"is bench 3 free yet?"')
grep -q "may have been meant" <<<"$OUT3" && ok "nudges --clear re-arms it" || bad "clear" "got: $OUT3"

echo
echo "== hook safety =="
RC=$(printf '{"prompt":"anything","cwd":"/nope"}' | node bin/agentbus hook user-prompt >/dev/null 2>&1; echo $?)
[ "$RC" = "0" ] && ok "hook always exits 0 (never blocks a prompt)" || bad "exit code" "got $RC"
RC=$(printf 'not json' | node bin/agentbus hook user-prompt >/dev/null 2>&1; echo $?)
[ "$RC" = "0" ] && ok "malformed hook input is survivable" || bad "malformed input" "rc=$RC"
OUT=$(printf '{"prompt":"did the bench 3 reflash finish?","cwd":"%s"}' "$PWD" | AGENTBUS_NUDGE_OFF=1 node bin/agentbus hook user-prompt 2>/dev/null)
node -e '
  const fs=require("fs"),p=process.env.AGENTBUS_HOME+"/guard.json";
  const g=JSON.parse(fs.readFileSync(p,"utf8")); g.nudge.enabled=false;
  fs.writeFileSync(p,JSON.stringify(g,null,2));' 2>/dev/null || \
  node -e '
  const fs=require("fs"),p=process.env.AGENTBUS_HOME+"/guard.json";
  fs.mkdirSync(process.env.AGENTBUS_HOME,{recursive:true});
  fs.writeFileSync(p,JSON.stringify({rules:[],nudge:{enabled:false}},null,2));'
./bin/agentbus nudges --clear >/dev/null
OUT=$(hookp '"did the bench 3 reflash finish?"')
[ -z "$OUT" ] && ok "nudge.enabled=false disables it entirely" || bad "disable switch" "got: $OUT"

echo
printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
rm -rf "$(dirname "$AGENTBUS_HOME")"
[ "$FAIL" -eq 0 ]
