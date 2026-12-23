#!/bin/bash
# The checks every change must pass: the Python tests, the dashboard's browser test, and a build of every Bicep file. The
# worker runs them after the agent finishes, and agents run them before they do. Prints one line per check, with the end
# of its output if it failed, and exits with 1 if any did. The Python tests need pytest and PyYAML. The browser test needs
# Node and Playwright with Chromium, and is skipped without them, or with NO_SKIP=1 fails.
cd "$(git rev-parse --show-toplevel)" || exit 1
out=$(mktemp -d) jobs=() failed=0
trap 'rm -rf "$out"' EXIT
check() { # NAME COMMAND...: runs one check, for 5 minutes at most
  local name=$1 log
  shift
  if log=$(timeout 300 "$@" 2>&1); then
    echo "ok   $name"
  else
    echo "FAIL $name"
    tail -60 <<<"$log" | sed 's/^/     /'
  fi
}
python_tests() { # each file in a process of its own, side by side, since they wait more than they compute
  find factory dashboard -name 'test_*.py' -print0 | xargs -0 -P 8 -I{} \
    sh -c 'log=$(python3 -m pytest -q -p no:cacheprovider "$1" 2>&1) || { printf "%s\n" "$log"; exit 1; }' - {}
}
export -f python_tests
browser_test() {
  if node -e 'process.exit(require("fs").existsSync(require("playwright").chromium.executablePath()) ? 0 : 1)' 2>/dev/null
  then
    # The spec reporter ends with the tests that failed. Before Node 23, the default one buries them in the middle.
    check "dashboard test" node --test --test-reporter=spec dashboard/test/dashboard.test.js
  elif [ "${NO_SKIP:-}" = 1 ]; then
    echo "FAIL dashboard test"
    echo "     Node doesn't find Playwright with its Chromium. They're in \$NODE_PATH, unless a node_modules folder gets in the way."
  else
    echo "skip dashboard test: needs Node and Playwright with Chromium"
  fi
}
bicep_builds() {
  for f in infra/*.bicep; do check "bicep build $f" bicep build "$f" --stdout; done
  for f in infra/*.bicepparam; do check "bicep build-params $f" bicep build-params "$f" --stdout; done
}
# All three at the same time: whoever makes a change waits for them.
check "python tests" bash -c python_tests >"$out/0" & jobs+=($!)
browser_test >"$out/1" & jobs+=($!)
bicep_builds >"$out/2" & jobs+=($!)
for i in "${!jobs[@]}"; do
  wait "${jobs[i]}"
  cat "$out/$i"
  ! grep -q '^FAIL ' "$out/$i" || failed=1
done
exit $failed
