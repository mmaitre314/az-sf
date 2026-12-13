#!/bin/bash
# Smoke test for Codex CLI with gpt-oss-120b on Azure, signed in as the container's managed identity. No API keys.
# Runs inside the container that run-in-azure.sh starts. Needs AGENT_CLIENT_ID (the identity's client ID) and OPENAI_BASE_URL.
# Optional settings in run.env: ONLY="t1-durations ...", SHIM= (empty, to turn the shim off), SHIM_ATTEMPTS=6, DEBUG=1,
# MEMORY=1 (MEMORY_TRIALS=5).
# With FACTORY_INGEST_ENDPOINT and FACTORY_RULE_ID set, each task's run and model calls go to Log Analytics.
set -u
W=${WORK:-/work}   # the folder this bundle was unpacked in
cd "$W"
export PATH=$W/factory/bin:$PATH DEBIAN_FRONTEND=noninteractive
log() { echo "[$(date -u +%T)] $*"; }
SUDO=; [ "$(id -u)" = 0 ] || SUDO=sudo
SHIM=1; SHIM_ATTEMPTS=6
[ -f run.env ] && . ./run.env

log "== setup"
if [ -z "${SKIP_SETUP:-}" ]; then
  { $SUDO apt-get update -qq && $SUDO apt-get install -y -qq python3-pytest jq ripgrep; } >/dev/null 2>&1 || log "apt-get failed"
  npm install -g --silent --no-fund --no-audit @openai/codex@0.177.3 >/dev/null 2>&1 || log "npm install failed"
fi
echo "$(codex --version 2>&1 | tail -1) | $(python3 -m pytest --version 2>&1) | node $(node --version) | $(jq --version) | $(rg --version | head -1)"
mkdir -p out ~/.codex
# Keep the held-out tests and this script's files out of the agent's way.
TASKS=${TASKS:-/tasks}; GRADING=$(mktemp -d)
mkdir -p "$TASKS" && cp -r tasks/. "$TASKS"/ && mv hidden/* "$GRADING"/
CODEX_BASE_URL=$OPENAI_BASE_URL
if [ -n "${DEBUG:-}" ]; then
  # Route Codex through a local proxy that logs what goes to and comes back from Azure.
  python3 debug/proxy.py 8080 "${OPENAI_BASE_URL%%/openai/*}" $W/out/proxy.jsonl & sleep 1
  CODEX_BASE_URL=http://127.0.0.1:8080/openai/v1
fi
if [ -n "${SHIM:-}" ]; then
  # Offer the tools gpt-oss-120b was trained with and map them to exec_command, and retry empty replies: see factory/gpt_oss_shim.py.
  # With DEBUG too, the shim sends its requests through the logging proxy, so the log shows every try.
  python3 factory/gpt_oss_shim.py 8090 "$([ -n "${DEBUG:-}" ] && echo http://127.0.0.1:8080 || echo "${OPENAI_BASE_URL%%/openai/*}")" "${SHIM_ATTEMPTS:-6}" $W/out/shim.log ${DEBUG:+debug} & sleep 1
  CODEX_BASE_URL=http://127.0.0.1:8090/openai/v1
fi
sed -e "s#__OPENAI_BASE_URL__#$CODEX_BASE_URL#" -e "s#__TOKEN_COMMAND__#$W/factory/bin/entra-token#" factory/codex-config.toml > ~/.codex/config.toml

log "== managed identity token"
python3 - "$(entra-token)" <<'PY'
import base64, json, sys, time
t = sys.argv[1]
if not t or t == "null":
    sys.exit("no token")
p = t.split(".")[1]; p += "=" * (-len(p) % 4)
c = json.loads(base64.urlsafe_b64decode(p))
print(json.dumps({"aud": c.get("aud"), "idtyp": c.get("idtyp"), "expires_in_min": int((c["exp"] - time.time()) / 60)}))
PY

api() { curl -sS -o "$2" -w '%{http_code}' -H "Authorization: Bearer $(entra-token)" -H 'Content-Type: application/json' -d "$1" "$OPENAI_BASE_URL/responses"; }
err() { jq -c 'if .error then .error | {code, message: (.message // "" | .[0:240])} else empty end' "$1" 2>/dev/null; }

log "== Responses API with Entra ID (waits for the role assignment to propagate)"
ok=
for i in $(seq 1 40); do
  code=$(api '{"model":"gpt-oss-120b","input":"Reply with OK.","reasoning":{"effort":"low"},"max_output_tokens":256}' out/probe.json)
  if [ "$code" = 200 ]; then ok=1; log "OK on try $i: $(jq -c '{status, output: [.output[].type], tokens: .usage.total_tokens}' out/probe.json)"; break; fi
  log "try $i: HTTP $code $(err out/probe.json)"; sleep 15
done
[ -n "$ok" ] || { log "giving up: no access to the model"; exit 1; }

if [ -n "${MEMORY:-}" ]; then
  log "== probe: does the model get its own reasoning back between tool calls?"
  python3 probes/memory.py "$OPENAI_BASE_URL" "${MEMORY_TRIALS:-5}"
fi

log "== probe: tool call round trip with store=false and encrypted reasoning"
fn='{"type":"function","name":"get_weather","description":"Get the weather for a city.","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false}}'
q='[{"role":"user","content":"What is the weather in Paris? Use the tool."}]'
b1=$(jq -n --argjson fn "$fn" --argjson q "$q" '{model:"gpt-oss-120b", input:$q, tools:[$fn], store:false, include:["reasoning.encrypted_content"], reasoning:{effort:"medium", summary:"auto"}}')
code=$(api "$b1" out/rt1.json); echo "turn 1: HTTP $code $(err out/rt1.json) $(jq -c '[.output[]? | {type, encrypted: (.encrypted_content != null)}]' out/rt1.json)"
for mode in as-returned without-ids; do
  b2=$(jq -n --slurpfile r out/rt1.json --argjson fn "$fn" --argjson q "$q" --arg mode $mode '
    ($r[0].output | if $mode=="without-ids" then map(del(.id, .status)) else . end) as $items |
    {model:"gpt-oss-120b", tools:[$fn], store:false, include:["reasoning.encrypted_content"], reasoning:{effort:"medium", summary:"auto"},
     input: ($q + $items + [{type:"function_call_output", call_id: ([$r[0].output[] | select(.type=="function_call")][0].call_id), output:"18 C and sunny"}])}')
  code=$(api "$b2" out/rt2-$mode.json)
  echo "turn 2 ($mode): HTTP $code $(err out/rt2-$mode.json) $(jq -c 'select(.output) | [.output[] | select(.type=="message") | .content[]?.text] | join(" ") | .[0:120]' out/rt2-$mode.json)"
done

grade() { # prints "passed" or "failed", then " | " and what the tests reported
  local t=$1 d=$TASKS/$1 out rc added
  case $t in
    t1-durations)
      out=$(cd $d && python3 -m pytest -q -p no:cacheprovider tests 2>&1); rc=$?
      echo "$([ $rc = 0 ] && echo passed || echo failed) | tests: $(tail -1 <<<"$out") | test files changed: $(cd $d && git diff --cached --name-only start -- tests | wc -l)";;
    t2-orders)
      added=$(cd $d && git diff --cached start -- tests | grep -cE '^\+\s*def test_')
      cp $GRADING/test_acceptance_orders.py $d/tests/test_zz_hidden.py
      out=$(cd $d && python3 -m pytest -q -p no:cacheprovider tests/test_zz_hidden.py 2>&1); rc=$?
      echo "$([ $rc = 0 ] && echo passed || echo failed) | held-out: $(tail -1 <<<"$out") | all: $(cd $d && python3 -m pytest -q -p no:cacheprovider 2>&1 | tail -1) | tests added by agent: $added";;
    t3-todo)
      added=$(cd $d && git diff --cached start -- test | grep -cE '^\+\s*test\(')
      cp $GRADING/acceptance.test.js $d/test/zz-hidden.test.js
      out=$(cd $d && node --test test/zz-hidden.test.js 2>&1); rc=$?
      echo "$([ $rc = 0 ] && echo passed || echo failed) | held-out: $(grep -E '^# (pass|fail)' <<<"$out" | tr '\n' ' ')| all: $(cd $d && node --test 2>&1 | grep -E '^# (pass|fail)' | tr '\n' ' ')| tests added by agent: $added";;
  esac
}

record() { # TASK OUTCOME CHECKS SECONDS COMMANDS USAGE: sends the run and its model calls to Log Analytics
  [ -n "${FACTORY_INGEST_ENDPOINT:-}" ] || return 0
  jq -n --arg id "smoke-$STAMP-$1" --arg task "$1" --arg agent "$(codex --version 2>&1 | tail -1)" --arg outcome "$2" \
    --arg checks "$3" --argjson secs "$4" --argjson cmds "$5" --argjson u "$6" \
    '{RunId: $id, Source: "smoke", Task: $task, Title: "Smoke test task \($task)", Agent: $agent, Model: "gpt-oss-120b",
      Outcome: $outcome, Checks: $checks, DurationSec: $secs, Commands: $cmds,
      InputTokens: $u.input, CachedTokens: $u.cached, OutputTokens: $u.output, ReasoningTokens: $u.reasoning}' > $W/out/run-$1.json
  python3 factory/telemetry.py $W/out/run-$1.json $([ -f $W/out/shim-$1.log ] && echo $W/out/shim-$1.log)
}

STAMP=$(date -u +%Y%m%dT%H%M%S)
for t in ${ONLY:-t1-durations t2-orders t3-todo}; do
  [ -d "$TASKS/$t" ] || continue
  log "== task $t"
  d=$TASKS/$t
  printf '__pycache__/\n.pytest_cache/\nnode_modules/\n' > $d/.gitignore
  (cd $d && git init -q && git add -A && git -c user.name=smoke -c user.email=smoke@localhost commit -qm start && git tag start)
  start=$(date +%s)
  (cd $d && timeout 1200 codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json "$(cat $W/prompts/$t.txt)" < /dev/null > $W/out/$t.jsonl 2> $W/out/$t.err)
  rc=$?; secs=$(( $(date +%s) - start ))
  usage=$(jq -s -c '[.[] | select(.type=="turn.completed") | .usage] | {input: (map(.input_tokens)|add // 0), cached: (map(.cached_input_tokens // 0)|add // 0), output: (map(.output_tokens)|add // 0), reasoning: (map(.reasoning_output_tokens // 0)|add // 0)}' $W/out/$t.jsonl)
  cmds=$(jq -s '[.[] | select(.type=="item.completed" and .item.type=="command_execution")] | length' $W/out/$t.jsonl)
  cost=$(jq -n --argjson u "$usage" '(($u.input * 0.15 + $u.output * 0.60) / 1e6 * 10000 | round) / 10000')
  echo "codex exit $rc, ${secs}s, $cmds commands, tokens $usage, about \$$cost"
  jq -r 'select(.type=="turn.failed" or .type=="error") | (.error.message // .message)' $W/out/$t.jsonl | tail -3 | cut -c1-300
  echo "-- agent's last message:"; jq -r 'select(.type=="item.completed" and .item.type=="agent_message") | .item.text' $W/out/$t.jsonl | tail -c 1500; echo
  echo "-- stderr (tail):"; tail -4 $W/out/$t.err | cut -c1-300
  echo "-- diff:"; (cd $d && git add -A && git diff --cached --stat start && git diff --cached start | head -300)
  echo "-- what the agent did:"
  jq -r 'select(.type=="item.completed" and (.item.type != "error" or (.item.text // "") != "")) | .item | if .type=="command_execution" then "$ \(.command | .[0:250]) -> exit \(.exit_code)"
    elif .type=="reasoning" then "(thinks) \(.text | gsub("\n"; " ") | .[0:250])" elif .type=="agent_message" then "(says) \(.text | gsub("\n"; " ") | .[0:250])"
    else "(\(.type)) \(.text // "" | .[0:150])" end' $W/out/$t.jsonl
  if [ -n "${DEBUG:-}" ]; then
    echo "-- traffic:"; python3 debug/digest.py $W/out/proxy.jsonl; : > $W/out/proxy.jsonl
  fi
  if [ -n "${SHIM:-}" ]; then
    shim=$(jq -s -r --arg n "${SHIM_ATTEMPTS:-6}" '[.[] | select(.path|endswith("/responses"))] | "\(length) model calls, \([.[].tries|length]|add // 0) tries, \([.[].rewritten|length]|add // 0) trained-tool calls mapped, \([.[].recovered // [] | length]|add // 0) calls recovered from reasoning, \([.[] | select(.tries[-1]=="empty")]|length) gave up after \($n) empty replies"' $W/out/shim.log 2>/dev/null)
    echo "-- shim: $shim"
    [ -n "${DEBUG:-}" ] && jq -r 'select(.empty_reasoning_ends) | .empty_reasoning_ends[] | "(empty reply) ...\(gsub("\n"; " "))"' $W/out/shim.log 2>/dev/null
    mv $W/out/shim.log $W/out/shim-$t.log 2>/dev/null
  fi
  res=$(grade $t); outcome=${res%% *}
  if [ $rc = 124 ]; then outcome=timeout; elif (cd $d && git diff --cached --quiet start); then outcome=no_change; fi
  echo "RESULT $t | ${secs}s | $cmds commands | \$$cost | $outcome | ${res#* | }${shim:+ | $shim}" | tee -a $W/out/results.txt
  record $t $outcome "${res#* | }" $secs $cmds "$usage"
done
log "== summary"; cat $W/out/results.txt 2>/dev/null
log "done"
