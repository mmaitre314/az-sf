#!/bin/bash
# Sets up a GitHub repository for the factory's worker (.github/workflows/factory-worker.yml). Run it once, on your
# computer, signed in to the Azure CLI and the GitHub CLI, after deploying infra/main.bicep:
#
#   AZURE_RESOURCE_GROUP=<resource-group> factory/setup-github.sh [owner/repo]
#
# - Creates the factory environment, which only the main branch can use. The federated credential in infra/main.bicep
#   trusts that environment's jobs and nothing else in the repository.
# - Stores what the work job needs to reach Azure as the environment's secrets, from the deployment's outputs:
#   identifiers and endpoints, no keys. They're secrets rather than variables because GitHub masks secrets in the
#   logs, which anyone can read in a public repository. Values go to gh on stdin, so they're in no command line.
# - Keeps the workflows' token read-only unless a job asks for more, and lets workflows open pull requests.
# - Creates the labels the worker uses.
# Running it again updates everything to match the current deployment.
set -euo pipefail
: "${AZURE_RESOURCE_GROUP:?set it to the resource group you deployed infra/main.bicep to}"
repo=${1:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
env=factory

echo "== reading the deployment of infra/main.bicep"
outputs=$(az deployment group show -g "$AZURE_RESOURCE_GROUP" -n main --query properties.outputs -o json)
output() { jq -er ".$1.value" <<<"$outputs"; }
identity=$(output agentIdentityName)
client_id=$(az identity show -g "$AZURE_RESOURCE_GROUP" -n "$identity" --query clientId -o tsv)
tenant_id=$(az account show --query tenantId -o tsv)
base_url=$(output openAiBaseUrl)
ingest_endpoint=$(output runsIngestionEndpoint)
rule_id=$(output runsRuleId)
# The subject of GitHub's tokens for the environment's jobs, with the owner's and the repository's numeric IDs as
# repositories created since July 15, 2026 have it.
read -r owner_id repo_id < <(gh api "repos/$repo" --jq '"\(.owner.id) \(.id)"')
subject="repo:${repo%%/*}@$owner_id/${repo#*/}@$repo_id:environment:$env"
if ! az identity federated-credential list -g "$AZURE_RESOURCE_GROUP" --identity-name "$identity" --query '[].subject' -o tsv |
  grep -qxF "$subject"; then
  echo "warning: $identity doesn't trust $subject yet. Deploy infra/main.bicep with githubRepository='$repo'," \
    "githubOwnerId='$owner_id' and githubRepositoryId='$repo_id'." >&2
fi

echo "== environment $env, for the main branch only"
gh api -X PUT "repos/$repo/environments/$env" --input - >/dev/null <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
if ! gh api "repos/$repo/environments/$env/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx main; then
  gh api "repos/$repo/environments/$env/deployment-branch-policies" -f name=main -f type=branch >/dev/null
fi

echo "== secrets of the $env environment"
secret() {
  [ -n "$2" ] || { echo "no value for $1" >&2; exit 1; }
  printf %s "$2" | gh secret set "$1" --env "$env" --repo "$repo"
}
secret AZURE_CLIENT_ID "$client_id"
secret AZURE_TENANT_ID "$tenant_id"
secret FACTORY_OPENAI_BASE_URL "$base_url"
secret FACTORY_INGEST_ENDPOINT "$ingest_endpoint"
secret FACTORY_RULE_ID "$rule_id"

echo "== workflow permissions: read-only by default, and allowed to open pull requests"
gh api -X PUT "repos/$repo/actions/permissions/workflow" -f default_workflow_permissions=read \
  -F can_approve_pull_request_reviews=true

echo "== labels"
label() {
  gh api "repos/$repo/labels" -f name="$1" -f color="$2" -f description="$3" >/dev/null 2>&1 ||
    gh api -X PATCH "repos/$repo/labels/${1/:/%3A}" -f color="$2" -f description="$3" >/dev/null
}
label factory:ready 0e8a16 "Labeling an issue with this starts the factory's worker on it"
label factory:pr-open 1d76db "The factory's worker opened a pull request that passed its checks"
label factory:needs-work d93f0b "The factory's worker didn't finish the issue: see its comment"

echo "Done. Label an issue factory:ready to start the worker on it, or run the workflow yourself:"
echo "  gh workflow run factory-worker.yml --repo $repo -f issue=<number>"
