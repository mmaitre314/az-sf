#!/bin/bash
# Runs the trial in Azure: creates a sandbox group with infra/sandbox-trial.bicep, starts trial.py in a container that may
# create sandboxes in it, prints what happened, and deletes everything.
# Needs AZURE_SUBSCRIPTION_ID and AZURE_RESOURCE_GROUP, and infra/main.bicep deployed under the deployment name "main".
set -euo pipefail
cd "$(dirname "$0")"
. ../arm.sh
name=sandbox-trial-$(date -u +%Y%m%d-%H%M%S)
group="$rg/providers/Microsoft.App/sandboxGroups/$name?api-version=2026-07-01"

tmp=$(mktemp -d) role=
clean_up() {
  [ -z "$role" ] || arm DELETE "https://management.azure.com$role?api-version=2022-04-01" >/dev/null || true
  arm DELETE "$group" >/dev/null || true  # with the snapshot in it
  arm DELETE "$(deployment "$name")" >/dev/null || true
  rm -rf "$tmp"
}
trap clean_up EXIT

arm GET "$(deployment main)" | jq --arg name "$name" '{$name, location: .properties.parameters.location.value}' >"$tmp/parameters.json"
echo "Creating the sandbox group $name..." >&2
deploy "$name" ../../infra/sandbox-trial.bicep "$tmp/parameters.json"
mkdir "$tmp/extra"
arm GET "$(deployment "$name")" | jq '.properties.outputs | map_values(.value)' >"$tmp/extra/settings.json"
role=$(jq -r .roleAssignment "$tmp/extra/settings.json")
EXTRA=$tmp/extra ../run-in-azure.sh untrusted-report
