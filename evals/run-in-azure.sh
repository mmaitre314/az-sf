#!/bin/bash
# Runs a folder's run.sh, such as codex-smoke's, in an Azure container that signs in as the agents' managed identity, with
# factory/ next to it. Prints the container's log, deletes the container and its deployment record, and ends with the exit
# code of run.sh.
# Needs AZURE_SUBSCRIPTION_ID and AZURE_RESOURCE_GROUP, and infra/main.bicep deployed under the deployment name "main".
set -euo pipefail
folder=${1:?usage: evals/run-in-azure.sh FOLDER}
cd "$(dirname "$0")"
. ./arm.sh
name=$folder-$(date -u +%Y%m%d-%H%M%S)
cg="$rg/providers/Microsoft.ContainerInstance/containerGroups/$name"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# It travels in a variable, which holds 128 KB at most.
tar czf "$tmp/bundle.tgz" --exclude=run-in-azure.sh --exclude=README.md --exclude=__pycache__ --exclude=factory/tests \
  -C "$PWD/$folder" . -C "$PWD/.." factory
base64 <"$tmp/bundle.tgz" | tr -d '\n' >"$tmp/bundle"
# The last two say where the runs are recorded: in Log Analytics, through the Logs Ingestion API (see infra/telemetry.bicep).
arm GET "$(deployment main)" | jq --arg name "$name" --rawfile bundle "$tmp/bundle" '.properties |
  {location: .parameters.location.value, name: $name, bundle: $bundle, openAiBaseUrl: .outputs.openAiBaseUrl.value,
   ingestionEndpoint: (.outputs.runsIngestionEndpoint.value // ""), ruleId: (.outputs.runsRuleId.value // "")}' >"$tmp/parameters.json"

echo "Starting $name..." >&2
deploy "$name" ../infra/agent-run.bicep "$tmp/parameters.json"
echo "It runs. This takes a few minutes..." >&2
for _ in $(seq 720); do
  current=$(arm GET "$cg?api-version=2025-09-01" | jq -c '.properties.containers[0].properties.instanceView.currentState')
  [ "$(jq -r .state <<<"$current")" = Terminated ] && break
  sleep 5
done

# Azure sometimes answers with an error, or without the log.
for _ in $(seq 24); do
  log=$(arm GET "$cg/containers/agent/logs?api-version=2025-09-01" | jq -r '.content // empty' || true)
  [ -n "$log" ] && break
  sleep 5
done
[ -n "$log" ] || { echo "Azure doesn't hand over the log. The container $name, which has ended, is still there." >&2; exit 1; }
printf '%s\n' "$log"
arm DELETE "$cg?api-version=2025-09-01" >/dev/null
arm DELETE "$(deployment "$name")" >/dev/null
exit "$(jq -r '.exitCode // 1' <<<"$current")"
