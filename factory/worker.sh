#!/bin/bash
# Works on one GitHub issue with a coding agent, in the work job of .github/workflows/factory-worker.yml: Codex with
# gpt-oss-120b on Azure, through the shim. Leaves its results in $OUT for the publish job: patch.diff (the agent's
# changes), summary.md (its last message), record.json (the run, as recorded in Log Analytics), checks.txt, and the
# agent's and the shim's logs.
#
# The agent runs as a separate user, without sudo and without the job's environment, so it can't read the job's
# tokens or ask GitHub for new ones. The shim runs as the job's user and signs the requests to Azure itself. Nothing
# the agent wrote runs as the job's user: the checks run as the agent too.
#
# If the checks fail, the agent gets their output and goes on, for ROUNDS rounds at most.
#
# Needs ISSUE, GH_TOKEN (to read the issue), AZURE_CLIENT_ID, AZURE_TENANT_ID and FACTORY_OPENAI_BASE_URL, and for
# the run's record FACTORY_INGEST_ENDPOINT and FACTORY_RULE_ID. The job needs the id-token: write permission.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
REPO=$PWD
OUT=${OUT:-${RUNNER_TEMP:-/tmp}/factory}
TIMEOUT=${TIMEOUT:-1800}     # seconds the agent may work, in all its rounds
ROUNDS=${ROUNDS:-6}          # how often it may work on the issue: once, and again each time that the checks fail
MAX_CALLS=${MAX_CALLS:-200}  # model calls the shim lets through
TOKEN_COMMAND=${TOKEN_COMMAND:-$REPO/factory/bin/github-token}  # prints an Entra token for the resource it's given
AGENT_HOME=${AGENT_HOME:-/home/agent}
SHIM_PORT=${SHIM_PORT:-8090}
export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright  # where install-tools.sh puts Chromium
: "${ISSUE:?}" "${GITHUB_REPOSITORY:?}" "${FACTORY_OPENAI_BASE_URL:?}"
mkdir -p "$OUT"
log() { echo "[$(date -u +%T)] $*"; }

started=$(date +%s) title="#$ISSUE" agent=codex-cli outcome=error checks="the run stopped before the checks" cmds=0
usage='{"input":0,"cached":0,"output":0,"reasoning":0}'
run_url="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-0}"

finish() { # records the run however it ended, and reports it to the workflow
  local secs=$(($(date +%s) - started)) changed=false shim_log=
  [ -s "$OUT/patch.diff" ] && changed=true
  [ -s "$OUT/shim.log" ] && shim_log=$OUT/shim.log
  jq -n --arg id "worker-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}" --arg repo "$GITHUB_REPOSITORY" --arg task "$ISSUE" \
    --arg title "$title" --arg agent "$agent" --arg outcome "$outcome" --arg checks "$checks" \
    --argjson secs "$secs" --argjson cmds "$cmds" --argjson u "$usage" --arg url "$run_url" \
    '{RunId: $id, Source: "worker", Repo: $repo, Task: $task, Title: $title, Agent: $agent, Model: "gpt-oss-120b",
      Outcome: $outcome, Checks: $checks, DurationSec: $secs, Commands: $cmds, Url: $url,
      InputTokens: $u.input, CachedTokens: $u.cached, OutputTokens: $u.output, ReasoningTokens: $u.reasoning}' >"$OUT/run.json"
  # The record with the totals from the shim's log, for the pull request and the job summary; then send it.
  FACTORY_INGEST_ENDPOINT='' python3 factory/telemetry.py "$OUT/run.json" $shim_log | head -1 >"$OUT/record.json"
  if [ -n "${FACTORY_INGEST_ENDPOINT:-}" ]; then
    FACTORY_TOKEN_COMMAND="$TOKEN_COMMAND https://monitor.azure.com" \
      python3 factory/telemetry.py "$OUT/run.json" $shim_log
  fi
  echo "changed=$changed" >>"${GITHUB_OUTPUT:-/dev/null}"
  jq -r '"### Issue #\(.Task): \(.Outcome)\n\n| | |\n|---|---|\n| Checks | \(.Checks) |\n| Time | \(.DurationSec / 60 * 10 | round / 10) min |\n| Commands | \(.Commands) |\n| Model calls | \(.ModelCalls), in \(.Tries) tries; \(.EmptyReplies) empty |\n| Tokens | \(.InputTokens) in, \(.OutputTokens) out |\n| Cost | $\(.CostUsd * 1000 | round / 1000) |"' \
    "$OUT/record.json" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  kill $(jobs -p) 2>/dev/null
}
trap finish EXIT

log "== setup"
if [ -z "${SKIP_SETUP:-}" ] && ! factory/install-tools.sh; then  # set it to test with the tools already installed
  checks="didn't start: a tool didn't install, see the log"
  exit 1
fi
agent=$(codex --version 2>/dev/null | tail -1)
agent_path="$(dirname "$(command -v codex)"):$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin"

log "== issue #$ISSUE"
gh api "repos/$GITHUB_REPOSITORY/issues/$ISSUE" >"$OUT/issue.json" || exit 1
# Whoever wrote an issue can change it at any time, even after the owner has read it and started this run. So the agent
# only gets issues that the owner wrote.
if [ "$(jq -r .user.login "$OUT/issue.json")" != "${GITHUB_REPOSITORY%%/*}" ]; then
  checks="didn't start: someone else wrote the issue, and the worker only takes the owner's"
  log "$checks"
  exit 1
fi
title=$(jq -r .title "$OUT/issue.json")
{ printf 'Resolve issue #%s of this repository: %s\n\n' "$ISSUE" "$title"; jq -r '.body // ""' "$OUT/issue.json"
  printf '\n\n'; cat factory/prompts/worker.md; } >"$OUT/prompt.md"

log "== agent user"
base=$(git rev-parse HEAD)
# With an empty home: the machine's template for new ones may be big, and the agent needs nothing from it.
sudo useradd --create-home --skel "$(mktemp -d)" --shell /bin/bash agent || exit 1
sudo cp -a "$REPO" "$AGENT_HOME/work" && sudo cp "$OUT/prompt.md" "$AGENT_HOME/prompt.md" &&
  sudo mkdir -p "$AGENT_HOME/.codex" "$AGENT_HOME/bin" || exit 1
# Codex asks this command for a token; the shim replaces it with a real one on the way to Azure.
printf '#!/bin/sh\necho signed-by-the-shim\n' | sudo tee "$AGENT_HOME/bin/token" >/dev/null
sed -e "s#__OPENAI_BASE_URL__#http://127.0.0.1:$SHIM_PORT/openai/v1#" -e "s#__TOKEN_COMMAND__#$AGENT_HOME/bin/token#" \
  factory/codex-config.toml | sudo tee "$AGENT_HOME/.codex/config.toml" >/dev/null
sudo cp factory/checks.sh "$AGENT_HOME/checks.sh"  # main's checks, which the agent can't change
sudo chmod 755 "$AGENT_HOME/bin/token" "$AGENT_HOME/checks.sh" && sudo chown -R agent:agent "$AGENT_HOME" || exit 1
# The agent's whole environment. NODE_PATH and the browser's folder let the dashboard's test find Playwright.
agent_env=(HOME="$AGENT_HOME" PATH="$agent_path" LANG=C.UTF-8 TERM=dumb NODE_PATH="$(npm root -g)"
  PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH")
as_agent() { sudo -u agent env -i "${agent_env[@]}" bash -c "cd ~/work && $1"; }

log "== shim"
if ! $TOKEN_COMMAND https://cognitiveservices.azure.com >/dev/null; then
  checks="no Azure token: check the federated credential and the repository's secrets"
  exit 1
fi
SHIM_TOKEN_COMMAND="$TOKEN_COMMAND https://cognitiveservices.azure.com" SHIM_MAX_CALLS=$MAX_CALLS \
  python3 factory/gpt_oss_shim.py "$SHIM_PORT" "${FACTORY_OPENAI_BASE_URL%%/openai/*}" 6 "$OUT/shim.log" &
sleep 1

deadline=$((SECONDS + TIMEOUT)) round=1 resume=
while :; do
  log "== agent, round $round"
  as_agent "timeout $((deadline - SECONDS)) codex exec $resume --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json \"\$(cat ~/prompt.md)\" </dev/null" \
    >>"$OUT/codex.jsonl" 2>>"$OUT/codex.err"
  rc=$?
  log "codex exited with $rc"
  log "== checks"
  as_agent "timeout 600 bash ~/checks.sh" >"$OUT/checks.txt" 2>&1
  checks_rc=$?
  cat "$OUT/checks.txt"
  if [ $checks_rc = 0 ] || [ $rc != 0 ] || [ $round -ge "$ROUNDS" ] || [ $((deadline - SECONDS)) -lt 60 ]; then break; fi
  # Did it change anything? This leaves git's index alone, so that `git diff` still shows the agent all it changed.
  as_agent "git diff --quiet $base && test -z \"\$(git ls-files --others --exclude-standard)\"" && break
  # The model sometimes ends without running the checks, sure that it did. So it gets to see what they found. It has also
  # made one guess after another at the same failure, without running the test again.
  { printf 'factory/checks.sh fails with your change:\n\n'; tail -c 16000 "$OUT/checks.txt"
    printf '\nFix that, and run what failed again before you end: you can run commands. If it still fails the same way, stop guessing: print the values that it compares, and find the cause. Once factory/checks.sh passes, end with the summary for the pull request again, for the whole change.\n'; } |
    sudo tee "$AGENT_HOME/prompt.md" >/dev/null
  resume="resume --last" round=$((round + 1))
done

cmds=$(jq -s '[.[] | select(.type=="item.completed" and .item.type=="command_execution")] | length' "$OUT/codex.jsonl" 2>/dev/null || echo 0)
usage=$(jq -s -c '[.[] | select(.type=="turn.completed") | .usage] | {input: (map(.input_tokens)|add // 0), cached: (map(.cached_input_tokens // 0)|add // 0), output: (map(.output_tokens)|add // 0), reasoning: (map(.reasoning_output_tokens // 0)|add // 0)}' "$OUT/codex.jsonl" 2>/dev/null || echo "$usage")
jq -s -r '[.[] | select(.type=="item.completed" and .item.type=="agent_message") | .item.text] | last // ""' "$OUT/codex.jsonl" >"$OUT/summary.md" 2>/dev/null
tail -5 "$OUT/codex.err"
failing=$(grep '^FAIL' "$OUT/checks.txt" | cut -c6- | paste -sd, - | sed 's/,/, /g')
skipped=$(grep '^skip' "$OUT/checks.txt" | sed 's/^skip //; s/:.*//' | paste -sd, - | sed 's/,/, /g')
checks=$([ $checks_rc = 0 ] && echo "all $(grep -c '^ok' "$OUT/checks.txt") passed" || echo "failed: ${failing:-see the log}")
checks+=${skipped:+; skipped: $skipped}
[ $round = 1 ] || checks+=", in round $round"

as_agent "git add -A && git diff --cached --binary $base" >"$OUT/patch.diff"
if [ $rc = 124 ]; then outcome=timeout
elif [ ! -s "$OUT/patch.diff" ]; then outcome=$([ $rc = 0 ] && echo no_change || echo error)
elif [ $checks_rc = 0 ]; then outcome=passed
else outcome=failed
fi
log "== $outcome: $(as_agent "git diff --cached --stat $base | tail -1")"
