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
# It only starts if the checks pass on main. If they fail with the agent's change, the agent gets their output and goes on, for
# ROUNDS rounds at most. If they still fail, a fresh agent tries. Then several models review the change (review.py), and for
# each problem that they find, a fresh agent proves or refutes it, and fixes it if it's real. A single agent for all of them
# lost track of the list, and hid what still failed. A fix only goes into the change if the checks pass with it. So if they
# fail without it, nobody tries: each agent would chase that failure instead of its own problem. The pull request says what
# came of each problem.
#
# Any of these agents may change an older test until it fits, and then the checks pass. So at the end, the models look at the
# older tests once more, and the factory itself puts back what the issue doesn't ask for, if the checks pass with that.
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
FIX_TIMEOUT=${FIX_TIMEOUT:-2400}  # seconds for the agents after it, all together
FIX_EACH=${FIX_EACH:-480}          # seconds for each of them, and model calls. Twice that to get the checks to pass.
FIX_MAX_CALLS=${FIX_MAX_CALLS:-40}
PUT_BACK_WITHIN=${PUT_BACK_WITHIN:-300}  # seconds to put older tests back, after which it starts with no other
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
branch="factory/issue-$ISSUE-${GITHUB_RUN_ID:-0}"
agent_env=(HOME="$AGENT_HOME")  # and more, once the agent's user is there
as_agent() { sudo -u agent env -i "${agent_env[@]}" bash -c "cd ~/work && $1"; }

note() { # adds a step of the worker's own to the run's log: note KIND TEXT [FILE_WITH_OUTPUT EXIT_CODE MILLISECONDS]
  jq -n -c --arg kind "$1" --arg text "$2" --rawfile output "${3:-/dev/null}" --argjson exit "${4:-null}" --argjson ms "${5:-0}" \
    '{time: now, kind: $kind, text: $text, output: $output, exit: $exit, ms: $ms}' >>"$OUT/notes.jsonl"
}

# Functions to track the high‑level stages of a run.
begin() { # start a stage: set its State to "running" and record its Start time
  local name=$1
  jq --arg name "$name" '
    map(if .Name == $name then .State = "running" | .Start = (now | todate) else . end)
  ' "$OUT/stages.json" >"$OUT/stages.tmp" && mv "$OUT/stages.tmp" "$OUT/stages.json"
}

end() { # finish a running stage: set its State, End time and Result. Args: STATE RESULT
  local state=$1 result=$2
  jq --arg state "$state" --arg result "$result" '
    map(if .State == "running" then .State = $state | .End = (now | todate) | .Result = $result else . end)
  ' "$OUT/stages.json" >"$OUT/stages.tmp" && mv "$OUT/stages.tmp" "$OUT/stages.json"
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
    --slurpfile stages "$OUT/stages.json" \
    '{RunId: $id, Source: "worker", Repo: $repo, Task: $task, Title: $title, Agent: $agent, Model: "gpt-oss-120b",
      Outcome: $outcome, Checks: $checks, DurationSec: $secs, Url: $url, Stages: $stages}' >"$OUT/run.json"
  if [ -n "${FACTORY_INGEST_ENDPOINT:-}" ]; then
    FACTORY_TOKEN_COMMAND="$TOKEN_COMMAND https://monitor.azure.com" \
      python3 factory/telemetry.py "$OUT/run.json" "$OUT/shim.log" "$OUT/steps.jsonl"
  fi
}

recording() { # runs a command, and records the run every $EVERY seconds until it ends
  "$@" &
  local command=$!
  until timeout "$EVERY" tail -s 0.05 --pid=$command -f /dev/null; do record running "$doing" >/dev/null 2>&3; done
  wait $command
}

finish() { # records the run however it ended, and reports it to the workflow
  # If the run stops mid-stage, mark it as failed.
  end failed "$checks"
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

# Initialise the run's stages. Each line is a JSON object; jq's --slurpfile will read them as an array.
cat >"$OUT/stages.json" <<EOF
{"Name":"Set up","State":"todo"}
{"Name":"Write the change","State":"todo"}
{"Name":"Review it","State":"todo"}
{"Name":"Settle the findings","State":"todo"}
{"Name":"Open a pull request","State":"todo","Branch":"$branch","Until":"opened"}
{"Name":"Merge it","State":"todo","Branch":"$branch","Until":"merged"}
EOF

begin "Set up"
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
# The agent's whole environment. NODE_PATH and the browser's folder let the dashboard's test find Playwright. All the tools
# are there, so a check that finds none of them fails: an agent has broken Playwright, and the test would have been skipped.
agent_env=(HOME="$AGENT_HOME" PATH="$agent_path" LANG=C.UTF-8 TERM=dumb NODE_PATH="$(npm root -g)"
  PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" NO_SKIP=1)

shim() { # starts the shim, or starts it over with a budget for the next agent: shim MODEL_CALLS SECONDS
  if [ -n "${shim_pid:-}" ]; then kill "$shim_pid"; wait "$shim_pid"; fi 2>/dev/null
  SHIM_TOKEN_COMMAND="$TOKEN_COMMAND https://cognitiveservices.azure.com" SHIM_MAX_CALLS=$1 SHIM_SECONDS=$2 \
    python3 factory/gpt_oss_shim.py "$SHIM_PORT" "${FACTORY_OPENAI_BASE_URL%%/openai/*}" 6 "$OUT/shim.log" &
  shim_pid=$!
  timeout 10 bash -c "until (: </dev/tcp/127.0.0.1/$SHIM_PORT) 2>/dev/null; do sleep 0.05; done"  # until it answers
}
log "shim"
if ! $TOKEN_COMMAND https://cognitiveservices.azure.com >/dev/null; then
  checks="no Azure token: check the federated credential and the repository's secrets"
  exit 1
fi

unchanged() { # is everything as in that commit? Leaves git's index alone, so that `git diff` still shows the agent all it changed.
  as_agent "git diff --quiet $1 && test -z \"\$(git ls-files --others --exclude-standard)\""
}

run_checks() { # runs main's checks on the agent's clone as it is, and sets checks_rc, and checks to how they ended
  local from failing skipped
  as_agent "git clean -fdXq"  # what git ignores isn't in the pull request, such as packages that the agent installed
  from=$(date +%s%3N)
  recording as_agent "timeout 600 bash ~/checks.sh" >"$OUT/checks.txt" 2>&1
  checks_rc=$?
  cat "$OUT/checks.txt"
  failing=$(grep '^FAIL' "$OUT/checks.txt" | cut -c6- | paste -sd, - | sed 's/,/, /g')
  skipped=$(grep '^skip' "$OUT/checks.txt" | sed 's/^skip //; s/:.*//' | paste -sd, - | sed 's/,/, /g')
  checks=$([ $checks_rc = 0 ] && echo "all $(grep -c '^ok' "$OUT/checks.txt") passed" || echo "failed: ${failing:-see the log}")
  checks+=${skipped:+; skipped: $skipped}
  note checks "$checks" "$OUT/checks.txt" $checks_rc $(($(date +%s%3N) - from))
}

work() { # has an agent do what ~/prompt.md says, until the checks pass: work SECONDS FROM_COMMIT [ALL_OR_NOTHING]
  # Sets rc, said (the agent's last message), round, checks_rc and checks. With ALL_OR_NOTHING, what an agent leaves half done
  # when its time is up goes away, so nobody checks it.
  local deadline=$((SECONDS + $1)) resume= before
  before=$(cat "$OUT/codex.jsonl" 2>/dev/null | wc -l)
  round=1
  while :; do
    recording as_agent "timeout $((deadline - SECONDS)) codex exec $resume --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --json \"\$(cat ~/prompt.md)\" </dev/null" \
      >>"$OUT/codex.jsonl" 2>>"$OUT/codex.err"
    rc=$?
    log "codex exited with $rc"
    [ $rc = 0 ] || sudo pkill -KILL -u agent  # what a Codex that was cut off left running
    # With nothing changed, the checks would end as they did. If they failed and the agent says that they pass, let's see.
    if [ $checks_rc = 0 ] && unchanged "$2"; then break; fi
    if [ $rc != 0 ] && [ -n "${3:-}" ]; then break; fi
    log "checks, round $round"
    run_checks
    if [ $checks_rc = 0 ] || [ $rc != 0 ] || [ $round -ge "$ROUNDS" ] || [ $((deadline - SECONDS)) -lt 60 ] || unchanged "$2"; then break; fi
    # The model sometimes ends without running the checks, sure that it did. So it gets to see what they found. It has
    # also made one guess after another at the same failure, without running the test again.
    { printf 'factory/checks.sh fails with your change:\n\n'; tail -c 16000 "$OUT/checks.txt"
      printf '\nFix that, and run what failed again before you end: you can run commands. If it still fails the same way, stop guessing: print the values that it compares, and find the cause. Once factory/checks.sh passes, end with the message that you were asked to end with, for all that you changed.\n'; } |
      sudo tee "$AGENT_HOME/prompt.md" >/dev/null
    resume="resume --last" round=$((round + 1))
    stage "Fixing what the checks found"
  done
  [ $rc = 0 ] || tail -5 "$OUT/codex.err"
  said=$(tail -n +$((before + 1)) "$OUT/codex.jsonl" |
    jq -s -r '[.[] | select(.type=="item.completed" and .item.type=="agent_message") | .item.text] | last // ""' 2>/dev/null)
}

commit() { # puts all that the agents changed into one commit in their clone, whether they committed or not, and prints its ID
  # None of the hooks run that the agents could have put there.
  as_agent "git reset -q --soft $base && git add -A && ! git diff --cached --quiet && git -c core.hooksPath=/dev/null -c user.name=worker -c user.email=worker@localhost commit -q -m 'The change' && git rev-parse HEAD"
}

settled() { # says what came of a problem, in the job's log, the run's log and the pull request: settled STAGE PROBLEM WHAT HOW
  local how=${4//$'\n'/ }
  log "${3,}: $how"
  note review "$1: ${3,}" <(printf '%s' "$how") $([ "$3" = Open ] && echo 1 || echo 0)
  jq -n -c --arg stage "$1" --arg problem "$2" --arg what "$3" --arg how "${how:0:600}" \
    '{stage: $stage, problem: $problem, what: $what, how: $how}' >>"$OUT/settled.jsonl"
}

left=$FIX_TIMEOUT
settle() { # has a fresh agent settle one problem with the change: settle STAGE TASK PROBLEM IN_SHORT
  # If it fixes it and the checks pass, its version becomes the $good one. Otherwise, all stays as it was.
  local limit=$((left < FIX_EACH ? left : FIX_EACH)) from=$SECONDS was=$checks_rc checks_were=$checks diff new what= how= edited=yes
  local ending='(Fixed|No problem|Open)[*_]*:[*_`]*[[:space:]]*([^[:space:]].*)'
  if [ $limit -lt 60 ]; then settled "$1" "$4" Open "nobody got to this one before the time was up."; return; fi
  stage "$1"
  cp "$OUT/checks.txt" "$OUT/checks.was"
  diff=$(as_agent "git show --format= $good")
  [ ${#diff} -lt 50000 ] || diff='It is long: `git show` prints it.'
  { printf '%s the change for issue #%s of this repository: %s\n\nYou have %s minutes and %s commands for it. Your fix only goes in if factory/checks.sh passes with it.\n\n' \
      "$2" "$ISSUE" "$title" $((limit / 60)) "$FIX_MAX_CALLS"
    printf '# The problem\n\n%s\n\n# The issue\n\n%s\n\n# The change, as it is now\n\n%s\n\n' \
      "$3" "$(jq -r '.body // ""' "$OUT/issue.json")" "$diff"
    cat factory/prompts/fixer.md; } | tee -a "$OUT/fixer-prompts.md" | sudo tee "$AGENT_HOME/prompt.md" >/dev/null
  shim "$FIX_MAX_CALLS" $limit
  work $limit "$good" $([ $was = 0 ] && echo all-or-nothing)  # if the checks failed and now pass, that counts anyway
  left=$((left - (SECONDS - from)))
  [[ $said =~ $ending ]] && what=${BASH_REMATCH[1]} how=${BASH_REMATCH[2]}
  how=${how:-$said}
  unchanged "$good" && edited=
  if [ $was != 0 ] && [ $checks_rc = 0 ]; then what=Fixed how=${how:-they pass now.}  # that was the problem, whatever the agent says
  elif [ $rc != 0 ]; then what=Open how="the agent didn't get done with it."
  elif [ -n "$edited" ] && [ $checks_rc != 0 ]; then what=Open how="the checks fail with the agent's fix, so it isn't in the change."
  elif [ -z "$edited" ] && [ "$what" = Fixed ]; then what=Open how="the agent changed nothing, but says that it fixed this: $how"
  # Some agents say "No problem" about what they've just fixed.
  elif [ -n "$edited" ] && [ "$what" != Open ]; then what=Fixed
  elif [ -z "$what" ] || [ $checks_rc != 0 ]; then what=Open
  fi
  if [ "$what" = Fixed ] && ! new=$(commit); then what=Open how="the agent took back the whole change, so its version isn't kept."; fi
  if [ "$what" = Fixed ]; then good=$new; else take_back $was "$checks_were"; fi
  settled "$1" "$4" "$what" "${how:-the agent said nothing.}"
}

take_back() { # goes back to the last good version, and to how the checks ended with it: take_back CHECKS_RC CHECKS
  as_agent "git reset -q --hard $good && git clean -fdq"
  checks_rc=$1 checks=$2
  cp "$OUT/checks.was" "$OUT/checks.txt"
}

put_back() { # puts back a place where the change rewrites older tests, if the checks pass with that: put_back STAGE PROBLEM <DIFF
  local checks_were=$checks what=Open how="nothing was put back: see for yourself whether the issue asks for it." new
  stage "$1"
  cp "$OUT/checks.txt" "$OUT/checks.was"
  if as_agent "git apply --reverse" 2>&3; then
    run_checks
    if [ $checks_rc != 0 ]; then how="with the older test as it was, the checks $checks. So it's still as the agents left it."
    elif new=$(commit); then what="Put back" how="the checks pass with the older test as it was."
    fi
  fi
  if [ "$what" != Open ]; then good=$new; else take_back 0 "$checks_were"; fi
  settled "$1" "$2" "$what" "$how"
}

# What fails without any change isn't the agent's to fix. It wouldn't know that, and would "repair" what has nothing to do
# with the issue.
stage "Checking main as it is"
run_checks
[ $checks_rc = 0 ] || run_checks  # The browser test has stalled once, in about 20 runs.
if [ $checks_rc != 0 ]; then
  checks="didn't start: main's own checks $checks"
  log "$checks"
  exit 1
fi
# Main's checks have passed; now mark the high‑level "Set up" stage as completed.
end "done" "main's checks pass"

shim "$MAX_CALLS" "$TIMEOUT"
begin "Write the change"
stage "Writing the change"
work "$TIMEOUT" "$base"
[ $round = 1 ] || checks+=", in round $round"
printf '%s\n' "$said" >"$OUT/summary.md"
wrote=$rc

review() { # has the models review the change in $OUT/change.diff, and prints what they found: review [OPTION]
  REVIEW_TOKEN_COMMAND="$TOKEN_COMMAND https://cognitiveservices.azure.com" recording python3 factory/review.py "$@" \
    "$OUT/issue.json" "$OUT/change.diff" "$OUT/files.diff" "$OUT/notes.jsonl" "$OUT/shim.log" factory/prompts/worker.md AGENTS.md
}

good=$(commit)  # the version that's worth keeping
if [ -n "$good" ]; then
  : >"$OUT/settled.jsonl"
  if [ $checks_rc != 0 ]; then  # first, so that the reviews see what it takes
    FIX_EACH=$((FIX_EACH * 2)) FIX_MAX_CALLS=$((FIX_MAX_CALLS * 2)) settle "Fixing what the checks found" \
      "Get factory/checks.sh to pass with" \
      "factory/checks.sh fails with it. This is how its output ends:"$'\n\n'"$(tail -c 16000 "$OUT/checks.txt")" "The checks $checks"
  fi
  # End "Write the change" stage before moving on to review.
  if [ -z "$good" ]; then
    end "failed" "the agent changed nothing"
  elif [ $checks_rc = 0 ]; then
    end "done" "$checks"
  else
    end "failed" "$checks"
  fi

  # Begin the high‑level "Review it" stage before we log the stage entry, as required.
  begin "Review it"
  stage "Reviewing the change"
  as_agent "git show --format= $good" >"$OUT/change.diff"
  # The same with the whole of each file that changed, unless that's more than a model can read at once
  for context in -U9999 -W -U3; do
    as_agent "git show --format= $context $good" >"$OUT/files.diff"
    [ "$(wc -c <"$OUT/files.diff")" -gt 250000 ] || break
  done
  review >"$OUT/found.json" || echo '{"reviews": 0, "problems": []}' >"$OUT/found.json"
  reviews=$(jq .reviews "$OUT/found.json") found=$(jq '.problems | length' "$OUT/found.json")
  reviewed="$reviews review$([ "$reviews" = 1 ] || echo s), $found finding$([ "$found" = 1 ] || echo s)"
  log "$reviewed"
  for n in $(seq "$found"); do
    short=$(jq -r ".problems[$n - 1] | .[0] + if length > 1 then \" Found \(length) times.\" else \"\" end" "$OUT/found.json")
    if [ $checks_rc != 0 ]; then
      settled "Finding $n of $found" "$short" Open "nobody looked into this one, since the checks fail."
    else
      settle "Finding $n of $found" "Settle a finding from the reviews of" \
        "$(jq -r ".problems[$n - 1] | map(\"- \" + .) | join(\"\n\")" "$OUT/found.json")" "$short"
    fi
  done
  # End "Review it" stage now that all findings have been counted.
  end "done" "$reviewed"
  begin "Settle the findings"
  places=0
  if [ $checks_rc = 0 ]; then
    stage "Looking at the older tests once more"
    as_agent "git show --format= $good" >"$OUT/change.diff"
    review --older-tests >"$OUT/older.json" || echo '{"places": []}' >"$OUT/older.json"
    places=$(jq '.places | length' "$OUT/older.json") deadline=$((SECONDS + PUT_BACK_WITHIN))
    for n in $(seq "$places"); do
      problem=$(jq -r ".places[$n - 1].problem" "$OUT/older.json")
      if [ $SECONDS -ge $deadline ]; then settled "Older test $n of $places" "$problem" Open "nobody got to this one before the time was up."
      else put_back "Older test $n of $places" "$problem" < <(jq -j ".places[$n - 1].diff" "$OUT/older.json")
      fi
    done
  fi
  
  # End "Settle the findings" stage, summarising its outcome.
  if [ -s "$OUT/settled.jsonl" ]; then
    # Determine overall state: any open finding means failure.
    if grep -q '"what":"Open"' "$OUT/settled.jsonl"; then
      settle_state="failed"
    else
      settle_state="done"
    fi
    # Build the result string from findings and older tests.
    findings=$(jq -r '
      map(select(.stage | startswith("Finding"))) |
      group_by(.what) |
      map("\(. | length) \(.[] .what | ascii_downcase)") |
      join(", ")
      ' "$OUT/settled.jsonl" | tr -d "\n")
    older=$(jq -r '
      map(select(.stage | startswith("Older test"))) |
      group_by(.what) |
      map("\(. | length) \(.[] .what | ascii_downcase)") |
      join(", ")
      ' "$OUT/settled.jsonl" | tr -d "\n")
    if [ -n "$findings" ] && [ -n "$older" ]; then
      settle_result="${findings}; older tests: ${older}"
    elif [ -n "$findings" ]; then
      settle_result="$findings"
    elif [ -n "$older" ]; then
      settle_result="older tests: $older"
    else
      settle_result="nothing to settle"
      settle_state="done"
    fi
  else
    settle_state="done"
    settle_result="nothing to settle"
  fi
  end "$settle_state" "$settle_result"
  
  if [ -s "$OUT/settled.jsonl" ]; then
    { printf '\n## Reviews\n\nWhat the checks and the reviews found in that version, and what came of it, open problems first:\n\n'
      jq -s -r 'sort_by(.what != "Open") | to_entries[] | "\(.key + 1). \(.value.problem)\n   **\(.value.what):** \(.value.how)"' "$OUT/settled.jsonl"; } >>"$OUT/summary.md"
  fi
  came_of() { # counts what came of the problems whose stage starts with that
    jq -s -r --arg stage "$1" 'map(select(.stage | startswith($stage))) | group_by(.what) |
      map("\(length) \(.[0].what | ascii_downcase)") | join(", ")' "$OUT/settled.jsonl"
  }

  # Functions to track the high‑level stages of a run.
  begin() { # start a stage: set its State to "running" and record its Start time
    local name=$1
    jq --arg name "$name" '
      map(if .Name == $name then .State = "running" | .Start = (now | todate) else . end)
    ' "$OUT/stages.json" >"$OUT/stages.tmp" && mv "$OUT/stages.tmp" "$OUT/stages.json"
  }

  end() { # finish a running stage: set its State, End time and Result. Args: STATE RESULT
    local state=$1 result=$2
    jq --arg state "$state" --arg result "$result" '
      map(if .State == "running" then .State = $state | .End = (now | todate) | .Result = $result else . end)
    ' "$OUT/stages.json" >"$OUT/stages.tmp" && mv "$OUT/stages.tmp" "$OUT/stages.json"
  }
  [ "$found" = 0 ] || reviewed+=": $(came_of Finding)"
  [ "$places" = 0 ] || reviewed+="; older tests: $(came_of "Older test")"
  checks+="; $reviewed"
  # If the first agent ran out of time, something may be missing, unless it was reviewed and nothing is left open.
  rc=$wrote
  if [ $checks_rc = 0 ] && [ "$reviews" != 0 ] && ! grep -q '"what":"Open"' "$OUT/settled.jsonl"; then rc=0; fi
fi

as_agent "git add -A && git diff --cached --binary $base" >"$OUT/patch.diff"
if [ $rc = 124 ]; then outcome=timeout
elif [ ! -s "$OUT/patch.diff" ]; then outcome=$([ $rc = 0 ] && echo no_change || echo error)
elif [ $checks_rc = 0 ]; then outcome=passed
else outcome=failed
fi
log "== $outcome: $(as_agent "git diff --cached --stat $base | tail -1")"
