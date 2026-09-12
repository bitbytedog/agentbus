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
[ "$N" = "14" ] && ok "tools/list returns all 14 tools" || bad "tool count" "got $N"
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

echo; echo "== guard matching: text vs actual invocations =="
node --input-type=module -e '
import { matchGuards } from "./src/guard.mjs";
const t = (label, cmd, want) => {
  const got = matchGuards(cmd).map((h) => h.resource).sort();
  const ok = JSON.stringify(got) === JSON.stringify([...want].sort());
  console.log(`  ${ok ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} ${label}` + (ok ? "" : `  got [${got}] want [${want}]`));
  return ok ? 0 : 1;
};
let bad = 0;
// Writing a file that merely mentions a guarded command is not an invocation.
bad += t("heredoc fixture mentioning terraform", "cat > t.sh <<\x27EOF\x27\nterraform plan\nterraform apply\nEOF", []);
bad += t("heredoc via tee containing kubectl prod", "tee m.yaml <<EOF\nkubectl -n prod get pods\nEOF", []);
bad += t("indented heredoc <<-", "cat > f <<-EOF\n\tterraform apply\n\tEOF", []);
bad += t("echo mentioning terraform", "echo terraform apply is what I would run", []);
bad += t("printf redirected to a file", "printf \x27terraform destroy\\n\x27 > notes.txt", []);
// ...but anything that could actually execute the text still counts.
bad += t("plain terraform apply", "terraform apply -auto-approve", ["infra/terraform"]);
bad += t("heredoc fed to bash", "bash <<\x27EOF\x27\nterraform apply\nEOF", ["infra/terraform"]);
bad += t("heredoc fed to sudo bash", "sudo bash <<EOF\nterraform destroy\nEOF", ["infra/terraform"]);
bad += t("heredoc fed to python", "python3 - <<\x27EOF\x27\nterraform apply\nEOF", ["infra/terraform"]);
bad += t("echo piped into bash", "echo terraform apply | bash", ["infra/terraform"]);
bad += t("command on a line after a heredoc", "cat > f <<\x27EOF\x27\nhi\nEOF\nterraform apply", ["infra/terraform"]);
bad += t("command after an echo separator", "echo hi; terraform apply", ["infra/terraform"]);
bad += t("unterminated heredoc strips nothing", "cat > f <<\x27EOF\x27\nterraform apply", ["infra/terraform"]);
bad += t("<< inside quotes is not a heredoc", "echo \x27a << b\x27; terraform apply", ["infra/terraform"]);
// Quoted values must stay guarded - stripping quotes would unguard prod.
bad += t("single-quoted guarded value", "kubectl -n \x27prod\x27 get pods", ["k8s/prod"]);
bad += t("double-quoted guarded value", "kubectl --namespace=\"staging\" get po", ["k8s/staging"]);
bad += t("unquoted guarded value", "kubectl -n prod get pods", ["k8s/prod"]);
// A command touching two guarded resources needs both leases.
bad += t("two resources in one command", "ssh lab-1 ./x.sh && terraform apply", ["infra/terraform", "lab/lab-1"]);
bad += t("ssh heredoc runs remotely", "ssh lab-1 <<\x27EOF\x27\nterraform apply\nEOF", ["infra/terraform", "lab/lab-1"]);
process.exit(bad ? 1 : 0);
' && PASS=$((PASS+19)) || FAIL=$((FAIL+1))

echo; echo "== guard rules must not be bypassable by a global flag =="
node --input-type=module -e '
import { matchGuards, auditRule, probeBypass, loadGuard, bypassVariants } from "./src/guard.mjs";
let bad = 0;
const pair = (label, plain, variant) => {
  const a = matchGuards(plain).map((h) => h.resource);
  const b = matchGuards(variant).map((h) => h.resource);
  const ok = a.length > 0 && JSON.stringify(a) === JSON.stringify(b);
  console.log(`  ${ok ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} ${label}` + (ok ? "" : `  [${a}] vs [${b}]`));
  if (!ok) bad++;
};
// The reported case, and the same class across every shipped rule.
pair("terraform -chdir=DIR apply",   "terraform apply", "terraform -chdir=/some/dir apply");
pair("terraform -no-color destroy",  "terraform destroy", "terraform -no-color destroy");
pair("helm with --kube-context",     "helm upgrade api ./c", "helm --kube-context=c upgrade api ./c");
pair("ssh with -i identity",         "ssh lab-bench-3 ./f.sh", "ssh -i ~/.ssh/id lab-bench-3 ./f.sh");
pair("docker with --context",        "docker compose up -d", "docker --context=r compose up -d");
pair("migrate with -database",       "migrate up", "migrate -database postgres://x up");
pair("az with --subscription",       "az pipelines run --id 5", "az --subscription s pipelines run --id 5");
pair("kubectl -nprod shorthand",     "kubectl -n prod get pods", "kubectl -nprod get pods");
pair("kubectl --namespace prod",     "kubectl -n prod get pods", "kubectl --namespace prod get po");
// Newly guarded terraform subcommands that mutate shared state.
for (const sub of ["import", "state", "taint", "untaint", "force-unlock", "refresh"]) {
  const got = matchGuards(`terraform ${sub} foo`).map((h) => h.resource);
  const ok = got.includes("infra/terraform");
  console.log(`  ${ok ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} terraform ${sub} is guarded`);
  if (!ok) bad++;
}
// No shipped rule may look bypassable, and the auditor must still detect one.
for (const r of loadGuard().rules) {
  const w = auditRule(r);
  if (w.length) { console.log(`  \x1b[31mFAIL\x1b[0m shipped rule is weak: ${r.resource} — ${w[0]}`); bad++; }
}
const weak = auditRule({ pattern: "terraform\\s+(apply|destroy)", resource: "x" });
console.log(`  ${weak.length ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} the auditor flags an adjacency-only rule`);
if (!weak.length) bad++;
const escapes = probeBypass("\\bpulumi\\s+(up)\\b", "pulumi up --yes");
console.log(`  ${escapes.length ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} probeBypass finds the escaping variant`);
if (!escapes.length) bad++;
const none = probeBypass("\\bpulumi\\b[^\\n]*\\s(up)\\b", "pulumi up --yes");
console.log(`  ${none.length === 0 ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} a flag-absorbing rule probes clean`);
if (none.length) bad++;
console.log(`  ${bypassVariants("terraform apply").length === 4 ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} variants are generated for probing`);
process.exit(bad ? 1 : 0);
' && PASS=$((PASS+20)) || FAIL=$((FAIL+1))

OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"pulumi up --yes","pattern":"\\bpulumi\\s+(up|destroy)\\b","resource":"infra/pulumi"}'; } | mcp alice | text 1)
has "$OUT" "bypassable" "a bypassable proposal is refused"
has "$OUT" "worse than no rule" "the refusal explains why that matters"
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"pulumi up --yes","pattern":"\\bpulumi\\b[^\\n]*\\s(up|destroy)\\b","resource":"infra/pulumi"}'; } | mcp alice | text 1)
has "$OUT" "Queued proposal" "the flag-absorbing version is accepted"
has "$($BIN doctor)" "guard rules" "doctor still renders with the audit in place"

echo; echo "== an existing guard.json gets the fix too =="
# A guard.json on disk keeps its old patterns, so the security fix must be
# explicitly pullable rather than silently missing on every existing install.
node -e '
const fs = require("fs");
fs.mkdirSync(process.env.AGENTBUS_HOME, { recursive: true });
fs.writeFileSync(process.env.AGENTBUS_HOME + "/guard.json", JSON.stringify({ rules: [
  { pattern: "terraform\\s+(apply|destroy)", resource: "infra/terraform", enabled: true },
  { pattern: "\\bmyown\\b[^\\n]*\\sthing", resource: "custom/mine", enabled: true },
]}, null, 2));'
has "$($BIN check 'terraform -chdir=/x apply')" "No guard rule matches" "precondition: the stale rule is bypassable"
OUT=$($BIN doctor)
has "$OUT" "WEAK" "doctor flags the stale rule"
has "$OUT" "rules --upgrade" "and points at the fix"
OUT=$($BIN rules)
has "$OUT" "differ from the current version" "rules reports the drift"
hasnt "$OUT" "Upgraded" "and changes nothing without --upgrade"
OUT=$($BIN rules --upgrade)
has "$OUT" "Upgraded 1 rule" "upgrade replaces the stale shipped rule"
has "$OUT" "Backed up" "after backing the file up"
has "$($BIN check 'terraform -chdir=/x apply')" "infra/terraform" "the bypass is closed afterwards"
has "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.env.AGENTBUS_HOME+"/guard.json","utf8")).rules.map(r=>r.resource).join(" "))')" \
    "custom/mine" "a custom rule is left untouched"
has "$($BIN rules)" "up to date" "a second run reports nothing to do"
rm -f "$AGENTBUS_HOME/guard.json" "$AGENTBUS_HOME"/guard.json.backup-*

echo; echo "== finding authorship is captured at post time =="
{ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-7000","label":"terraform-agents","summary":"tf"}'; } | mcp oldsess >/dev/null
AID=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"unblocked -chdir apply is not permission","severity":"blocker","tags":["tf"]}'; } | mcp oldsess | text 1 | sed -n 's/.*finding #\([0-9]*\).*/\1/p')
has "$($BIN findings --tags tf)" "terraform-agents" "the findings list shows the label the author announced"
# Relabel that session the way a reconnect once did, then check the old finding.
node --input-type=module -e '
import * as core from "./src/core.mjs";
core.announce({ id: "oldsess", pid: null, workdir: process.cwd(), label: "main" });
' 
has "$($BIN findings --tags tf)" "terraform-agents" "and keeps showing it after the session is relabelled"
OUT=$({ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-8000","label":"someone-else"}'; } | mcp otherguy | text 1)
OUT=$({ printf '%s\n' "$init"; call 1 retract_finding "{\"id\":$AID,\"reason\":\"x\"}"; } | mcp otherguy | text 1)
has "$OUT" "terraform-agents" "attribution names the label recorded at post time"
hasnt "$OUT" "posted by main" "not whatever the session record says now"

echo; echo "== resource-name validity and suggestions =="
node --input-type=module -e '
import { writeFileSync, mkdirSync } from "node:fs";
mkdirSync(process.env.AGENTBUS_HOME, { recursive: true });
writeFileSync(process.env.AGENTBUS_HOME + "/guard.json", JSON.stringify({ rules: [
  { pattern: "terraform\\s+(apply|destroy)", resource: "infra/terraform" },
  { pattern: "kubectl[^\\n]*\\s-n[=\\s]+(prod|staging)", resource: "k8s/{1}" },
  { pattern: "ssh\\s+(lab[\\w-]*)", resource: "lab/{1}" },
  { pattern: "psql[^\\n]*\\s-d[=\\s]+(prod|staging)", resource: "db/{1}" },
]}));
const { isGuardedName, suggestResource } = await import("./src/guard.mjs?fresh=" + Date.now());
const history = ["azure/terraform", "k8s/staging", "db/staging", "made/up/name"];
const cases = [
  // name,              valid?, expected suggestion
  ["infra/terraform",     true,  null],
  ["k8s/staging",         true,  null],              // valid, and must NOT be offered db/staging
  ["db/staging",          true,  null],              // the same, in the other direction
  ["k8s/prod",            true,  null],
  ["k8s/dev",             false, null],              // not an allowed alternative
  ["lab/lab-bench-3",     true,  null],
  ["infra/terraform/vpc", true,  null],              // sub-path of a guarded name
  ["azure/terraform",     false, "infra/terraform"], // the reported case
  ["terraform",           false, "infra/terraform"],
  ["kubernetes/staging",  false, "k8s/staging"],     // only because k8s/staging is itself valid
  ["azure/terraform-x",   false, "infra/terraform"], // lenient on near-misses by design
  ["totally/unrelated",   false, null],
];
let bad = 0;
for (const [name, wantValid, wantSuggest] of cases) {
  const valid = isGuardedName(name);
  const got = suggestResource(name, history);
  const gotName = got ? got.name : null;
  const pass = valid === wantValid && gotName === wantSuggest;
  console.log(`  ${pass ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} ${name.padEnd(22)} valid=${valid} suggest=${gotName}` +
    (pass ? "" : `  WANT valid=${wantValid} suggest=${wantSuggest}`));
  if (!pass) bad++;
}
// A bad guess in history must never become the next agent"s suggestion.
if (suggestResource("azure/terraform", history)?.name === "azure/terraform") { console.log("  \x1b[31mFAIL\x1b[0m history echoed a bad name back"); bad++; }
process.exit(bad ? 1 : 0);
' && PASS=$((PASS+12)) || FAIL=$((FAIL+1))
rm -f "$AGENTBUS_HOME/guard.json"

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

echo; echo "== findings lifecycle: retract, amend, supersede =="
# The reported scenario: a warn-level finding is fixed by a later info-level one,
# but sorts above it, so readers hit the stale warning first.
ID5=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"VM-5 unproven, arrives enabled, may pick up your queued job","severity":"warn","tags":["vm"],"body":"I am watching provisioning to completion"}'; } | mcp alice | text 1 | sed -n 's/.*finding #\([0-9]*\).*/\1/p')
[ -n "$ID5" ] && ok "posted the stale warning (#$ID5)" || bad "post" "no id returned"
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["vm"]}'; } | mcp bob | text 1)
has "$OUT" "! #$ID5" "precondition: the stale warning is visible and outranks info"
OUT=$({ printf '%s\n' "$init"; call 1 post_finding "{\"title\":\"VM-5 provisioning completed and is healthy\",\"severity\":\"info\",\"tags\":[\"vm\"],\"supersedes\":$ID5}"; } | mcp alice | text 1)
has "$OUT" "Retired #$ID5" "a superseding finding retires the one it replaces"
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["vm"]}'; } | mcp bob | text 1)
hasnt "$OUT" "unproven" "the stale warning is gone from the default list"
has "$OUT" "provisioning completed" "the correction is what readers now see"
has "$OUT" "replaces #$ID5" "the correction records what it replaced"
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["vm"],"include_retired":true}'; } | mcp bob | text 1)
has "$OUT" "SUPERSEDED by" "include_retired shows it, marked, for the record"

# Retract and amend as separate verbs.
ID=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"CI runner disk nearly full","severity":"blocker","tags":["ci"]}'; } | mcp alice | text 1 | sed -n 's/.*finding #\([0-9]*\).*/\1/p')
OUT=$({ printf '%s\n' "$init"; call 1 amend_finding "{\"id\":$ID,\"severity\":\"info\",\"title\":\"CI runner disk reclaimed\",\"body\":\"\"}"; } | mcp alice | text 1)
has "$OUT" "severity blocker -> info" "amend downgrades severity in place"
OUT=$({ printf '%s\n' "$init"; call 1 findings '{"tags":["ci"]}'; } | mcp bob | text 1)
has "$OUT" "CI runner disk reclaimed" "amended title is what the fleet reads"
has "$OUT" "amended" "amended findings are marked as such"
hasnt "$OUT" "!!" "downgraded finding no longer shows as a blocker"
OUT=$({ printf '%s\n' "$init"; call 1 retract_finding "{\"id\":$ID,\"reason\":\"resolved\"}"; } | mcp bob | text 1)
has "$OUT" "Retracted #$ID" "another agent can retract after verifying"
has "$OUT" "posted by" "retracting someone else's finding says whose it was"
OUT=$({ printf '%s\n' "$init"; call 1 retract_finding "{\"id\":$ID}"; } | mcp bob | text 1)
has "$OUT" "already retired" "double retraction is refused cleanly"
OUT=$({ printf '%s\n' "$init"; call 1 amend_finding '{"id":99999,"severity":"info"}'; } | mcp bob | text 1)
has "$OUT" "no such finding" "amending a missing finding fails cleanly"
OUT=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"x","supersedes":99999}'; } | mcp alice | text 1)
has "$OUT" "Could not retire #99999" "superseding a missing id is reported, not silent"
has "$($BIN findings --include-retired --limit 40)" "RETRACTED" "cli can audit retracted findings"

echo; echo "== resource namespace discovery =="
OUT=$({ printf '%s\n' "$init"; call 1 resources '{}'; } | mcp alice | text 1)
has "$OUT" "infra/terraform" "resources lists the guarded namespace"
has "$OUT" "k8s/<prod|production|staging>" "templated resources show their alternatives"
has "$OUT" "lab/<name>" "free-form capture groups render as a placeholder"
OUT=$({ printf '%s\n' "$init"; call 1 status '{}'; } | mcp alice | text 1)
has "$OUT" "GUARDED RESOURCE NAMES" "status now includes the namespace"
has "$OUT" "infra/terraform" "status names the canonical resources"

# The reported rough edge: guessing azure/terraform and only learning at block time.
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"azure/terraform","ttl":"5m","purpose":"guessing"}'; } | mcp alice | text 1)
has "$OUT" "GRANTED" "an invented name still grants (leases are advisory)"
has "$OUT" 'no guarded resource is called "azure/terraform"' "but the wrong name is called out at acquire time"
has "$OUT" "infra/terraform" "and the real name is suggested"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"infra/terraform","ttl":"5m"}'; } | mcp bob | text 1)
hasnt "$OUT" "NOTE: no guarded resource" "a correct name produces no nag"
OUT=$({ printf '%s\n' "$init"; call 1 acquire '{"resource":"k8s/staging","ttl":"5m"}'; } | mcp bob | text 1)
hasnt "$OUT" "NOTE: no guarded resource" "a name from a templated rule is recognised"
{ printf '%s\n' "$init"; call 1 release '{"resource":"*"}'; } | mcp alice >/dev/null
{ printf '%s\n' "$init"; call 1 release '{"resource":"*"}'; } | mcp bob >/dev/null
has "$($BIN resources)" "GUARDED" "cli resources works"

echo; echo "== guard-rule proposals: agents propose, humans promote =="
./bin/agentbus hook session-start <<<"{\"cwd\":\"$PWD\"}" >/dev/null 2>&1
GUARDED_BEFORE=$($BIN resources)
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"ssh vm-7 ./run.sh","pattern":"\\bssh\\b[^\\n]*\\svm-\\d+","resource":"lab/vm","rationale":"collided with another agent on vm-7"}'; } | mcp alice | text 1)
has "$OUT" "Queued proposal" "a well-formed proposal is queued"
has "$OUT" "NOT enforced" "the agent is told it is not enforced"
has "$OUT" "acquire" "the agent is told to coordinate by convention meanwhile"
PID=$(sed -n 's/.*Queued proposal #\([0-9]*\).*/\1/p' <<<"$OUT")

printf '{"tool_name":"Bash","tool_input":{"command":"ssh vm-7 ./run.sh"},"cwd":"%s"}' "$PWD" | node bin/agentbus hook pre-tool >/dev/null 2>&1
RC=$?; [ "$RC" = "0" ] && ok "a pending proposal does NOT enforce anything" || bad "pending enforcement" "rc=$RC"

OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"git status","pattern":"git","resource":"repo/git"}'; } | mcp alice | text 1)
has "$OUT" "rejected" "a rule that would block ordinary commands is refused"
has "$OUT" "git status" "the refusal names the benign command it would have blocked"
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"ls","pattern":".*","resource":"x/y"}'; } | mcp alice | text 1)
has "$OUT" "rejected" "a catastrophically broad pattern is refused"
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"terraform apply -auto-approve","pattern":"terraform\\s+apply","resource":"infra/tf"}'; } | mcp alice | text 1)
has "$OUT" "already guarded" "a proposal for something already guarded is redirected"
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"foo","pattern":"bar","resource":"a/b"}'; } | mcp alice | text 1)
has "$OUT" "does not match your own example" "a pattern must match its own example"

OUT=$({ printf '%s\n' "$init"; call 1 resources '{}'; } | mcp bob | text 1)
has "$OUT" "PROPOSED BUT NOT ENFORCED" "other agents can see the pending queue"
has "$OUT" "lab/vm" "pending proposals are listed by resource"
hasnt "$GUARDED_BEFORE" "lab/vm" "pending proposals are absent from the enforced namespace"

OUT=$($BIN proposals)
has "$OUT" "#$PID" "cli lists the pending proposal for review"
has "$OUT" "collided with another agent" "review shows the rationale"
has "$OUT" "ssh vm-7" "review shows the example command"

OUT=$($BIN proposals --accept "$PID")
has "$OUT" "Accepted #$PID" "a human can promote a proposal"
has "$($BIN resources)" "lab/vm" "the promoted rule is now in the enforced namespace"
printf '{"tool_name":"Bash","tool_input":{"command":"ssh vm-9 ./run.sh"},"cwd":"%s"}' "$PWD" | node bin/agentbus hook pre-tool >/dev/null 2>&1
RC=$?; [ "$RC" = "2" ] && ok "the promoted rule now actually blocks" || bad "post-accept enforcement" "rc=$RC"
OUT=$($BIN proposals)
hasnt "$OUT" "#$PID [pending]" "the accepted proposal leaves the pending queue"
OUT=$($BIN proposals --accept "$PID" 2>&1 || true)
has "$OUT" "already accepted" "a proposal cannot be accepted twice"
$BIN acquire lab/vm --ttl 5m >/dev/null
printf '{"tool_name":"Bash","tool_input":{"command":"ssh vm-9 ./run.sh"},"cwd":"%s"}' "$PWD" | node bin/agentbus hook pre-tool >/dev/null 2>&1
RC=$?; [ "$RC" = "0" ] && ok "holding the promoted resource unblocks the command" || bad "lease honours new rule" "rc=$RC"
$BIN release lab/vm >/dev/null

echo; echo "== proposal notation: the displayed form is accepted =="
propose_res() {
  { printf '%s\n' "$init"; call 1 propose_guard_rule "{\"example_command\":\"ssh node-7 ./run.sh\",\"pattern\":\"\\\\bssh\\\\b[^\\\\n]*\\\\s(node-[0-9]+)\",\"resource\":\"$1\",\"rationale\":\"notation check\"}"; } | mcp erin | text 1
}
OUT=$(propose_res 'lab/<name>')
has "$OUT" "Queued proposal" "the angle form shown by 'resources' is accepted when proposing"
OUT=$(propose_res 'lab/{1}')
has "$OUT" "already queued" "the {1} form normalises to the same rule, so it dedupes"
OUT=$(propose_res 'lab/fixed')
has "$OUT" "Queued proposal" "a fixed name with no placeholder is accepted too"
OUT=$({ printf '%s\n' "$init"; call 1 propose_guard_rule '{"example_command":"ssh node-8 ./run.sh","pattern":"\\bssh\\b[^\\n]*\\snode-[0-9]+","resource":"lab/{1}"}'; } | mcp erin | text 1)
has "$OUT" "capture group" "a placeholder with no matching capture group is explained, not just refused"
OUT=$({ printf '%s\n' "$init"; call 1 resources '{}'; } | mcp erin | text 1)
has "$OUT" 'written "{1}"' "the resources tool documents the proposal notation"

echo; echo "== re-registration must not wipe what an agent told us =="
node --input-type=module -e '
import * as core from "./src/core.mjs";
core.announce({ id: "re1", pid: null, workdir: "/w", branch: "main" });
core.announce({ id: "re1", pid: null, workdir: "/w", ticket: "AB-42", summary: "doing the thing" });
// What the server re-sends on reconnect: autodetected branch, nothing else known.
core.announce({ id: "re1", pid: null, workdir: "/w", branch: "main", ticket: "", summary: "" });
const r = core.roster().find((a) => a.id === "re1");
let bad = 0;
const check = (label, got, want) => {
  const ok = got === want;
  console.log(`  ${ok ? "\x1b[32mok\x1b[0m  " : "\x1b[31mFAIL\x1b[0m"} ${label} (${got})`);
  if (!ok) bad++;
};
check("ticket survives re-registration", r.ticket, "AB-42");
check("summary survives re-registration", r.summary, "doing the thing");
check("derived label follows the ticket", r.label, "AB-42");
core.announce({ id: "re2", pid: null, workdir: "/w", branch: "main" });
core.announce({ id: "re2", pid: null, workdir: "/w", ticket: "AB-42", label: "terraform-agents" });
core.announce({ id: "re2", pid: null, workdir: "/w", branch: "main", ticket: "", summary: "" });
const r2 = core.roster().find((a) => a.id === "re2");
check("a chosen label survives re-registration", r2.label, "terraform-agents");
check("and the ticket is still kept alongside it", r2.ticket, "AB-42");
check("actor is stable across sessions", core.actorKey({ workdir: "/w", ticket: "AB-42" }), core.actorOf("re1"));
process.exit(bad ? 1 : 0);
' && PASS=$((PASS+6)) || FAIL=$((FAIL+1))

echo; echo "== attribution survives a session restart =="
# Same workdir and ticket, new session id: that is the same worker, not a stranger.
{ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-9001","summary":"tf work"}'; } | mcp sess-one >/dev/null
FID=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"tf state lock stuck","severity":"warn","tags":["tf"]}'; } | mcp sess-one | text 1 | sed -n 's/.*finding #\([0-9]*\).*/\1/p')
{ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-9001","summary":"tf work, after restart"}'; } | mcp sess-two >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 retract_finding "{\"id\":$FID,\"reason\":\"lock cleared\"}"; } | mcp sess-two | text 1)
has "$OUT" "earlier session" "retracting your own finding after a restart is attributed to you"
hasnt "$OUT" "not you" "it no longer reads as touching someone else's finding"
FID2=$({ printf '%s\n' "$init"; call 1 post_finding '{"title":"another tf note","tags":["tf"]}'; } | mcp sess-one | text 1 | sed -n 's/.*finding #\([0-9]*\).*/\1/p')
{ printf '%s\n' "$init"; call 1 announce '{"ticket":"AB-9999","summary":"unrelated"}'; } | mcp stranger >/dev/null
OUT=$({ printf '%s\n' "$init"; call 1 retract_finding "{\"id\":$FID2,\"reason\":\"verified\"}"; } | mcp stranger | text 1)
has "$OUT" "not you" "a genuinely different worker is still flagged as such"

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

OUT=$(hook pre-tool "$(BASH_TOOL '"cat > fixture.sh <<EOF\nterraform apply\nEOF"')")
has "$OUT" "rc=0" "writing a heredoc that mentions terraform is not blocked"
$BIN release infra/terraform >/dev/null
OUT=$(hook pre-tool "$(BASH_TOOL '"terraform apply"')")
has "$OUT" 'matched "terraform apply"' "the block names the text that matched"
has "$OUT" "false positive" "the block tells you what to do if the match is incidental"
has "$OUT" "NOT disguise" "and explicitly rules out working around it"
OUT=$(hook pre-tool "$(BASH_TOOL '"ssh lab-7 ./x.sh \u0026\u0026 terraform apply"')")
has "$OUT" "rc=2" "a command touching two guarded resources is blocked"
has "$OUT" "lab/lab-7" "both resources are named"
has "$OUT" "infra/terraform" "including the second one"
$BIN acquire infra/terraform --ttl 5m >/dev/null
OUT=$(hook pre-tool "$(BASH_TOOL '"ssh lab-7 ./x.sh \u0026\u0026 terraform apply"')")
has "$OUT" "rc=2" "holding only one of two required leases still blocks"
hasnt "$OUT" 'matched "terraform apply"' "the lease it already holds is not listed as missing"
$BIN acquire lab/lab-7 --ttl 5m >/dev/null
OUT=$(hook pre-tool "$(BASH_TOOL '"ssh lab-7 ./x.sh \u0026\u0026 terraform apply"')")
has "$OUT" "rc=0" "holding both leases allows it"
$BIN release '*' >/dev/null
$BIN acquire infra/terraform --ttl 10m --purpose "test" >/dev/null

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
import { matchGuard } from "./src/guard.mjs";
const match = (cmd) => { const hit = matchGuard(cmd); return hit ? hit.resource : null; };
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
  ["echo terraform apply is what I would run",null],  // text, not an invocation
];
let f=0;
for (const [cmd,want] of cases) { const got = match(cmd);
  if (got===want) console.log(`  \x1b[32mok\x1b[0m   guard: ${JSON.stringify(cmd)} -> ${got}`);
  else { console.log(`  \x1b[31mFAIL\x1b[0m guard: ${JSON.stringify(cmd)} -> ${got}, want ${want}`); f++; } }
process.exit(f?1:0);
' && PASS=$((PASS+12)) || FAIL=$((FAIL+1))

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
