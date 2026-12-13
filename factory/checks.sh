#!/bin/bash
# The checks every change must pass: the Python tests, the Static Web Apps page's browser test, and a build of every
# Bicep file. The worker runs them after the agent finishes, and agents run them before they do. Prints one line per
# check and exits with 1 if any failed. The browser test needs Node and Playwright with Chromium, and is skipped
# without them.
cd "$(git rev-parse --show-toplevel)" || exit 1
failed=0
check() { # NAME COMMAND...: runs one check
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then
    echo "ok   $name"
  else
    echo "FAIL $name"
    tail -25 <<<"$out" | sed 's/^/     /'
    failed=1
  fi
}
check "python tests" python3 -m pytest -q -p no:cacheprovider
if node -e 'process.exit(require("fs").existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)' 2>/dev/null
then
  check "page test poc/swa" node --test poc/swa/test/msal-loganalytics.test.js
else
  echo "skip page test poc/swa: needs Node and Playwright with Chromium"
fi
for f in infra/*.bicep; do check "bicep build $f" bicep build "$f" --stdout; done
for f in infra/*.bicepparam; do check "bicep build-params $f" bicep build-params "$f" --stdout; done
exit $failed
