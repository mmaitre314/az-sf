# For the scripts here to source: calls to Azure Resource Manager, with the Azure CLI when it's installed, and otherwise
# with curl, as in the Claude Code cloud environment, whose proxy signs them.
: "${AZURE_SUBSCRIPTION_ID:?}" "${AZURE_RESOURCE_GROUP:?}"
rg="https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourcegroups/$AZURE_RESOURCE_GROUP"

arm() { # METHOD URL [BODY_FILE]: prints the JSON response
  if command -v az >/dev/null; then
    az rest --method "$1" --url "$2" ${3:+--body "@$3"}
  else
    curl -sS -X "$1" -H 'Content-Type: application/json' ${3:+--data "@$3"} "$2"
  fi
}

deployment() { echo "$rg/providers/Microsoft.Resources/deployments/$1?api-version=2024-11-01"; }

deploy() { # NAME BICEP_FILE PARAMETERS_FILE: deploys a template and waits for it. The parameters are a JSON object of values.
  local body state
  body=$(mktemp)
  if command -v bicep >/dev/null; then bicep build "$2" --stdout; else az bicep build --file "$2" --stdout; fi 2>/dev/null |
    jq --slurpfile p "$3" '{properties: {mode: "Incremental", template: ., parameters: ($p[0] | map_values({value: .}))}}' >"$body"
  arm PUT "$(deployment "$1")" "$body" >/dev/null
  rm -f "$body"
  for _ in $(seq 120); do
    state=$(arm GET "$(deployment "$1")" | jq -r .properties.provisioningState)
    case $state in
      Succeeded) return ;;
      Failed | Canceled | null) arm GET "$(deployment "$1")" | jq '.properties.error // .error' >&2; return 1 ;;
    esac
    sleep 5
  done
  echo "The deployment $1 is still $state after 10 minutes." >&2
  return 1
}
