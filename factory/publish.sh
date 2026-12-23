#!/bin/bash
# Turns the worker's results into a draft pull request, and reports on the issue: the publish job of
# .github/workflows/factory-worker.yml. This job's token can push, so it runs none of the agent's code. It only
# applies the agent's patch, on a fresh checkout of main.
# Needs ISSUE, GH_TOKEN and IN, the folder with the work job's results.
set -euo pipefail
: "${ISSUE:?}" "${GH_TOKEN:?}" "${IN:?}" "${GITHUB_REPOSITORY:?}"
api() { gh api "$@"; }
# Models write the summary, and quote code and reviews in it. As plain text, an @media would notify whoever has that name,
# and "fixed #3" would close issue 3 once the pull request is merged. In code, neither does.
defuse() { perl -0pe 's/(```.*?```|`[^`\n]*`)|([\@#])(?=\w)/$1 \/\/ "$2<!-- -->"/gse'; }
run_url="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/actions/runs/${GITHUB_RUN_ID:-0}"
record=$IN/record.json
[ -s "$record" ] || { echo '{"Outcome": "error", "Checks": "the work job left no record"}' >"$record"; }
outcome=$(jq -r .Outcome "$record")
title=$(jq -r '.Title // empty' "$record"); title=${title:-"Issue #$ISSUE"}
facts=$(jq -r --arg run "$run_url" '"| | |\n|---|---|\n| Outcome | \(.Outcome) |\n| Checks | \(.Checks) |\n| Time | \((.DurationSec // 0) / 60 * 10 | round / 10) min |\n| Model calls | \(.ModelCalls // 0), in \(.Tries // 0) tries |\n| Tokens | \(.InputTokens // 0) in, \(.OutputTokens // 0) out |\n| Cost | $\((.CostUsd // 0) * 1000 | round / 1000) |\n| Run | [\($run | split("/") | last)](\($run)) |"' "$record")
pr=
note=

if [ -s "$IN/patch.diff" ]; then
  if ! git apply --index "$IN/patch.diff"; then
    note="The agent's patch didn't apply to this commit. It's in the run's artifacts."
  elif git diff --cached --name-only | grep -q '^\.github/workflows/'; then
    # GitHub doesn't let this job's token change workflows, and they deserve a person's eye anyway.
    note="The agent changed files under .github/workflows/, which the factory doesn't publish. Its patch is in the run's artifacts."
  else
    branch="factory/issue-$ISSUE-${GITHUB_RUN_ID:-0}"
    git -c user.name="factory worker" -c user.email="factory-worker@localhost" commit -q -F - <<EOF
Resolve #$ISSUE: $title

Made by the factory's worker, Codex with gpt-oss-120b. Outcome: $outcome.
Run: $run_url
EOF
    git push -q origin "HEAD:refs/heads/$branch"
    body=$(printf 'Closes #%s.\n\n%s\n\n---\n\n%s\n\nMade by the factory'"'"'s worker: Codex with gpt-oss-120b, from the issue as written. Review it before merging.\n' \
      "$ISSUE" "$(head -c 20000 "$IN/summary.md" 2>/dev/null | defuse)" "$facts")
    if pr=$(api "repos/$GITHUB_REPOSITORY/pulls" -f title="$title" -f head="$branch" -f base="${BASE_BRANCH:-main}" \
      -f body="$body" -F draft=true --jq .html_url); then
      note="Opened $pr as a draft."
    else
      pr=  # gh prints GitHub's refusal where the address would be
      note="GitHub refused the pull request: see the run's log. The change is on a branch, so you can [open it yourself](https://github.com/$GITHUB_REPOSITORY/compare/${BASE_BRANCH:-main}...$branch?expand=1)."
    fi
  fi
else
  note="The agent made no change."
fi

api "repos/$GITHUB_REPOSITORY/issues/$ISSUE/comments" -f body="$(printf 'Factory worker: **%s**. %s\n\n%s\n' "$outcome" "$note" "$facts")" >/dev/null
api -X DELETE "repos/$GITHUB_REPOSITORY/issues/$ISSUE/labels/factory%3Aready" >/dev/null 2>&1 || true
# factory:pr-open means that a pull request waits for review: it passes the checks, and none of the problems that the reviews
# found is open. factory:needs-work, that a person should look at the issue, the draft pull request if there is one, or the run.
label=factory:needs-work
[ -n "$pr" ] && [ "$outcome" = passed ] && ! grep -qs '"what":"Open"' "$IN/settled.jsonl" && label=factory:pr-open
api "repos/$GITHUB_REPOSITORY/issues/$ISSUE/labels" -f "labels[]=$label" >/dev/null
echo "$note"
