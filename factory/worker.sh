#!/bin/bash
# Works on one GitHub issue with a coding agent, in the work job of .github/workflows/factory-worker.yml: Codex with
# gpt-oss-120b on Azure, through the shim. Leaves its results in $OUT for the publish job: patch.diff (the agent's
# changes), summary.md (its last message), record.json (the run, as recorded in Log Analytics), checks.txt, and the
# agent's and the shim's logs.
#
# Every $EVERY seconds, it sends the run as it stands to Log Analytics, with each step that the agent took since the last
# time, so that the owner can follow it on the dashboard.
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
EVERY=${EVERY:-30}  # seconds from one record of the run to the next, while the agent works
export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright  # where install-tools.sh puts Chromium
: "${ISSUE:?}" "${GITHUB_REPOSITORY:?}" "${FACTORY_OPENAI_BASE_URL:?}"
mkdir -p "$OUT"
exec 3>&1  # the job's log, where GitHub masks the secrets, as it doesn't in $OUT
log() { echo "[$(date -u +%T)] $*"; }

started=$(date +%s) title="#$ISSUE" agent=codex-cli outcome=error checks="the run stopped before the checks"
run_url="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-0}"
agent_env=(HOME="$AGENT_HOME")  # and more, once the agent's user is there
as_agent() { sudo -u agent env -i "${agent_env[@]}" bash -c "cd ~/work && $1"; }

note() { # adds a step of the worker's own to the run's log: note KIND TEXT [FILE_WITH_OUTPUT EXIT_CODE MILLISECONDS]
  jq -n -c --arg kind "$1" --arg text "$2" --rawfile output "${3:-/dev/null}" --argjson exit "${4:-null}" --argjson ms "${5:-0}" \
    '{time: now, kind: $kind, text: $text, output: $output, exit: $exit, ms: $ms}' >>"$OUT/notes.jsonl"
}
stage() { # starts a stage of the run, which the dashboard shows until the next one
  doing=$1
  log "== $1"
  note stage "$1"
}

record() { # records the run as it stands, with its model calls and the steps so far: record OUTCOME CHECKS
  # The agent could have put anything there, such as a link to a file of the job's user. So it's the agent who reads it.
  as_agent "timeout 20 cat ~/.codex/sessions/*/*/*/*.jsonl" 2>/dev/null </dev/null | head -c 50000000 >"$OUT/sessions.jsonl"
  python3 factory/steps.py "$OUT/sessions.jsonl" "$OUT/notes.jsonl" >"$OUT/steps.jsonl"
  jq -n --arg id "worker-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}" --arg repo "$GITHUB_REPOSITORY" --arg task "$ISSUE" \
    --arg title "$title" --arg agent "$agent" --arg outcome "$1" --arg checks "$2" --arg url "$run_url" \
    --argjson secs $(($(date +%s) - started)) \
    '{RunId: $id, Source: "worker", Repo: $repo, Task: $task, Title: $title, Agent: $agent, Model: "gpt-oss-120b",
      Outcome: $outcome, Checks: $checks, DurationSec: $secs, Url: $url}' >"$OUT/run.json"
  if [ -n "${FACTORY_INGEST_ENDPOINT:-}" ]; then
    FACTORY_TOKEN_COMMAND="$TOKEN_COMMAND https://monitor.azure.com" \
      python3 factory/telemetry.py "$OUT/run.json" "$OUT/shim.log" "$OUT/steps.jsonl"
  fi
}

recording() { # runs a command, and records the run every $EVERY seconds until it ends
  "$@" &
  local command=$!
  until timeout "$EVERY" tail -s 0.2 --pid=$command -f /dev/null; do record running "$doing" >/dev/null 2>&3; done
  wait $command
}

finish() { # records the run however it ended, and reports it to the workflow
  local changed=false
  [ -s "$OUT/patch.diff" ] && changed=true
  record "$outcome" "$checks"
  # The record with the totals from the model calls, for the pull request and the job summary
  FACTORY_INGEST_ENDPOINT='' python3 factory/telemetry.py "$OUT/run.json" "$OUT/shim.log" "$OUT/steps.jsonl" |
    sed -n 1p >"$OUT/record.json"
  echo "changed=$changed" >>"${GITHUB_OUTPUT:-/dev/null}"
  jq -r '"### Issue #\(.Task): \(.Outcome)\n\n| | |\n|---|---|\n| Checks | \(.Checks) |\n| Time | \(.DurationSec / 60 * 10 | round / 10) min |\n| Commands | \(.Commands) |\n| Model calls | \(.ModelCalls), in \(.Tries) tries; \(.EmptyReplies) empty |\n| Tokens | \(.InputTokens) in, \(.OutputTokens) out |\n| Cost | $\(.CostUsd * 1000 | round / 1000) |"' \
    "$OUT/record.json" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  kill $(jobs -p) 2>/dev/null
}
trap finish EXIT

stage "Setting up"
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
record running "$doing"

if [ -z "${SKIP_SETUP:-}" ] && ! factory/install-tools.sh; then  # set it to test with the tools already installed
  checks="didn't start: a tool didn't install, see the log"
  exit 1
fi
agent=$(codex --version 2>/dev/null | tail -1)
agent_path="$(dirname "$(command -v codex)"):$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin"

log "agent's user"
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

log "shim"
if ! $TOKEN_COMMAND https://cognitiveservices.azure.com >/dev/null; then
  checks="no Azure token: check the federated credential and the repository's secrets"
  exit 1
fi
SHIM_TOKEN_COMMAND="$TOKEN_COMMAND https://cognitiveservices.azure.com" SHIM_MAX_CALLS=$MAX_CALLS \
  python3 factory/gpt_oss_shim.py "$SHIM_PORT" "${FACTORY_OPENAI_BASE_URL%%/openai/*}" 6 "$OUT/shim.log" &
sleep 1

deadline=$((SECONDS + TIMEOUT)) round=1 resume=
stage "Writing the change"
while :; do
  recording as_agent "timeout $((deadline - SECONDS)) codex exec $resume --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json \"\$(cat ~/prompt.md)\" </dev/null" \
    >>"$OUT/codex.jsonl" 2>>"$OUT/codex.err"
  rc=$?
  log "codex exited with $rc"
  log "checks, round $round"
  checked=$(date +%s%3N)
  recording as_agent "timeout 600 bash ~/checks.sh" >"$OUT/checks.txt" 2>&1
  checks_rc=$?
  cat "$OUT/checks.txt"
  failing=$(grep '^FAIL' "$OUT/checks.txt" | cut -c6- | paste -sd, - | sed 's/,/, /g')
  skipped=$(grep '^skip' "$OUT/checks.txt" | sed 's/^skip //; s/:.*//' | paste -sd, - | sed 's/,/, /g')
  checks=$([ $checks_rc = 0 ] && echo "all $(grep -c '^ok' "$OUT/checks.txt") passed" || echo "failed: ${failing:-see the log}")
  checks+=${skipped:+; skipped: $skipped}
  note checks "$checks" "$OUT/checks.txt" $checks_rc $(($(date +%s%3N) - checked))
  if [ $checks_rc = 0 ] || [ $rc != 0 ] || [ $round -ge "$ROUNDS" ] || [ $((deadline - SECONDS)) -lt 60 ]; then break; fi
  # Did it change anything? This leaves git's index alone, so that `git diff` still shows the agent all it changed.
  as_agent "git diff --quiet $base && test -z \"\$(git ls-files --others --exclude-standard)\"" && break
  # The model sometimes ends without running the checks, sure that it did. So it gets to see what they found. It has also
  # made one guess after another at the same failure, without running the test again.
  { printf 'factory/checks.sh fails with your change:\n\n'; tail -c 16000 "$OUT/checks.txt"
    printf '\nFix that, and run what failed again before you end: you can run commands. If it still fails the same way, stop guessing: print the values that it compares, and find the cause. Once factory/checks.sh passes, end with the summary for the pull request again, for the whole change.\n'; } |
    sudo tee "$AGENT_HOME/prompt.md" >/dev/null
  resume="resume --last" round=$((round + 1))
  stage "Fixing what the checks found"
done
[ $round = 1 ] || checks+=", in round $round"

jq -s -r '[.[] | select(.type=="item.completed" and .item.type=="agent_message") | .item.text] | last // ""' "$OUT/codex.jsonl" >"$OUT/summary.md" 2>/dev/null
tail -5 "$OUT/codex.err"
as_agent "git add -A && git diff --cached --binary $base" >"$OUT/patch.diff"
if [ $rc = 124 ]; then outcome=timeout
elif [ ! -s "$OUT/patch.diff" ]; then outcome=$([ $rc = 0 ] && echo no_change || echo error)
elif [ $checks_rc = 0 ]; then outcome=passed
else outcome=failed
fi
log "== $outcome: $(as_agent "git diff --cached --stat $base | tail -1")"
