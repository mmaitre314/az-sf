#!/bin/bash
# Runs the smoke test in an Azure container that signs in as the agents' managed identity,
# prints the container's log, then deletes the container group and its deployment record.
# Needs AZURE_SUBSCRIPTION_ID and AZURE_RESOURCE_GROUP, and infra/main.bicep deployed under the deployment name "main".
# Uses the Azure CLI when it's installed; otherwise curl, as in the Claude Code cloud environment, whose proxy signs ARM requests.
set -euo pipefail
cd "$(dirname "$0")"
: "${AZURE_SUBSCRIPTION_ID:?}" "${AZURE_RESOURCE_GROUP:?}"

name=codex-smoke-$(date -u +%Y%m%d-%H%M%S)
rg="https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourcegroups/$AZURE_RESOURCE_GROUP"
cg="$rg/providers/Microsoft.ContainerInstance/containerGroups/$name"
dep="$rg/providers/Microsoft.Resources/deployments/$name?api-version=2024-11-01"

arm() { # METHOD URL [BODY_FILE]: prints the JSON response
  if command -v az >/dev/null; then
    az rest --method "$1" --url "$2" ${3:+--body "@$3"}
  else
    curl -sS -X "$1" -H 'Content-Type: application/json' ${3:+--data "@$3"} "$2"
  fi
}
build() { if command -v bicep >/dev/null; then bicep build "$1" --stdout; else az bicep build --file "$1" --stdout; fi; }

main=$(arm GET "$rg/providers/Microsoft.Resources/deployments/main?api-version=2024-11-01")
location=$(jq -r .properties.parameters.location.value <<<"$main")
base_url=$(jq -r .properties.outputs.openAiBaseUrl.value <<<"$main")
# Where the runs are recorded: Log Analytics, through the Logs Ingestion API (see infra/telemetry.bicep).
ingest=$(jq -r '.properties.outputs.runsIngestionEndpoint.value // ""' <<<"$main")
rule=$(jq -r '.properties.outputs.runsRuleId.value // ""' <<<"$main")

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The bundle holds this folder and ../../factory, which has the shim, the token helper and Codex's config.
tar czf "$tmp/bundle.tgz" --exclude=run-in-azure.sh --exclude=README.md --exclude=__pycache__ . -C ../.. factory
jq -n --argjson t "$(build ../../infra/agent-run.bicep 2>/dev/null)" --arg loc "$location" --arg name "$name" --arg base "$base_url" \
  --arg ingest "$ingest" --arg rule "$rule" --arg bundle "$(base64 <"$tmp/bundle.tgz" | tr -d '\n')" \
  '{properties: {mode: "Incremental", template: $t, parameters:
     {location: {value: $loc}, name: {value: $name}, openAiBaseUrl: {value: $base}, ingestionEndpoint: {value: $ingest},
      ruleId: {value: $rule}, bundle: {value: $bundle}}}}' >"$tmp/body.json"

echo "Starting $name in $location..." >&2
arm PUT "$dep" "$tmp/body.json" >/dev/null
for _ in $(seq 60); do
  state=$(arm GET "$dep" | jq -r .properties.provisioningState)
  case $state in Succeeded) break ;; Failed | Canceled) arm GET "$dep" | jq .properties.error >&2; exit 1 ;; esac
  sleep 10
done

echo "Running; the three tasks take about 10 minutes..." >&2
for _ in $(seq 360); do
  state=$(arm GET "$cg?api-version=2025-09-01" | jq -r '.properties.containers[0].properties.instanceView.currentState.state')
  [ "$state" = Terminated ] && break
  sleep 10
done

arm GET "$cg/containers/agent/logs?api-version=2025-09-01" | jq -r .content
arm DELETE "$cg?api-version=2025-09-01" >/dev/null
arm DELETE "$dep" >/dev/null
