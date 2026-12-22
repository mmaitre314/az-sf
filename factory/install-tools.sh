#!/bin/bash
# Installs what an agent needs to work on this repository, at pinned versions: Codex, git, ripgrep, Bicep, pytest and
# PyYAML, and Playwright with Chromium for the dashboard's browser test. For Ubuntu with Node, npm and curl, as root or
# with sudo.
# The worker runs it on GitHub's machine at the start of each run. It needs nothing from the run, so it can also prepare
# a machine or an image beforehand. Prints the versions, and exits with 1 if anything is missing.
set -uo pipefail
CODEX_VERSION=0.177.3
PLAYWRIGHT_VERSION=1.63.0
BICEP_VERSION=v0.49.2
BROWSERS=${PLAYWRIGHT_BROWSERS_PATH:-/opt/playwright}  # where Playwright puts Chromium, for every user of the machine

as_root() { $([ "$(id -u)" = 0 ] || echo sudo) env DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_BROWSERS_PATH="$BROWSERS" "$@"; }
step() { # NAME COMMAND...: runs one step, and shows what it printed only if it failed
  local name=$1 out
  shift
  out=$("$@" 2>&1) && return
  echo "couldn't install $name:"
  tail -15 <<<"$out"
  exit 1
}
npm=$(command -v npm) || { echo "couldn't install anything: Node and npm are missing"; exit 1; }

step "the lists of packages" as_root apt-get update -qq
step "git, ripgrep, pytest and PyYAML" as_root apt-get install -y -qq git ripgrep python3-pytest python3-yaml
# Neither package has to run anything to install, so npm doesn't let them.
step "Codex and Playwright" as_root "$npm" install -g --ignore-scripts --no-fund --no-audit \
  "@openai/codex@$CODEX_VERSION" "playwright@$PLAYWRIGHT_VERSION"
step "Chromium" as_root "$("$npm" prefix -g)/bin/playwright" install --with-deps chromium
step "Bicep" as_root curl -fsSL --retry 3 -o /usr/local/bin/bicep \
  "https://github.com/Azure/bicep/releases/download/$BICEP_VERSION/bicep-linux-x64"
step "Bicep" as_root chmod 755 /usr/local/bin/bicep
echo "$(codex --version | tail -1) | playwright $(playwright --version | awk '{print $2}') | $(bicep --version) |" \
  "$(python3 -m pytest --version) | $(python3 --version) | node $(node --version)"
