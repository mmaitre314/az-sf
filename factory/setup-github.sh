#!/bin/bash
# Sets up a GitHub repository for the factory: its worker (.github/workflows/factory-worker.yml) and its dashboard's
# deploy (.github/workflows/dashboard.yml). Run it once, in Azure Cloud Shell or on a computer, signed in to the Azure CLI
# and the GitHub CLI as the repository's owner, after deploying infra/main.bicep:
#
#   AZURE_RESOURCE_GROUP=<resource-group> factory/setup-github.sh [owner/repo]
#
# - Creates two environments, which only the main branch can use: factory for the worker, and dashboard, whose jobs also
#   wait for your approval. Each has an identity in Azure, whose federated credential trusts that environment's jobs and
#   nothing else in the repository.
# - Stores what the jobs need to reach Azure as the environments' secrets, from the deployment's outputs: identifiers
#   and endpoints, no keys. They're secrets rather than variables because GitHub masks secrets in the logs, which
#   anyone can read in a public repository. Values go to gh on stdin, so they're in no command line.
# - Keeps the workflows' token read-only unless a job asks for more, and lets workflows open pull requests.
# - Creates the labels the worker uses.
# Running it again updates everything to match the current deployment.
set -euo pipefail
: "${AZURE_RESOURCE_GROUP:?set it to the resource group you deployed infra/main.bicep to}"
repo=${1:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}

echo "== reading the deployment of infra/main.bicep"
outputs=$(az deployment group show -g "$AZURE_RESOURCE_GROUP" -n main --query properties.outputs -o json)
output() { jq -er ".$1.value" <<<"$outputs"; }
client_id() { az identity show -g "$AZURE_RESOURCE_GROUP" -n "$1" --query clientId -o tsv; }
agents=$(output agentIdentityName)
agents_client_id=$(client_id "$agents")
deployer=$(output dashboardDeployerName)
deployer_client_id=$(client_id "$deployer")
tenant_id=$(az account show --query tenantId -o tsv)
base_url=$(output openAiBaseUrl)
ingest_endpoint=$(output runsIngestionEndpoint)
rule_id=$(output runsRuleId)
# GitHub's tokens for an environment's jobs name the repository with the owner's and the repository's numeric IDs, for
# repositories created since July 15, 2026.
read -r owner_id repo_id < <(gh api "repos/$repo" --jq '"\(.owner.id) \(.id)"')
trusts() { # IDENTITY ENVIRONMENT: warns unless the identity trusts the environment's jobs
  local subject="repo:${repo%%/*}@$owner_id/${repo#*/}@$repo_id:environment:$2"
  if ! az identity federated-credential list -g "$AZURE_RESOURCE_GROUP" --identity-name "$1" --query '[].subject' -o tsv |
    grep -qxF "$subject"; then
    echo "warning: $1 doesn't trust $subject yet. Deploy infra/main.bicep with githubRepository='$repo'," \
      "githubOwnerId='$owner_id' and githubRepositoryId='$repo_id'." >&2
  fi
}
trusts "$agents" factory
trusts "$deployer" dashboard

environment() { # NAME RULES: creates the environment or updates it, for the main branch only, with RULES, a JSON object
  local body
  body=$(jq -n --argjson rules "$2" \
    '{deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}} + $rules')
  gh api -X PUT "repos/$repo/environments/$1" --input - >/dev/null <<<"$body"
  if ! gh api "repos/$repo/environments/$1/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx main; then
    gh api "repos/$repo/environments/$1/deployment-branch-policies" -f name=main -f type=branch >/dev/null
  fi
}
secret() { # ENVIRONMENT NAME VALUE
  [ -n "$3" ] || { echo "no value for $2" >&2; exit 1; }
  printf %s "$3" | gh secret set "$2" --env "$1" --repo "$repo"
}

echo "== environment factory, for the main branch only"
environment factory '{}'
secret factory AZURE_CLIENT_ID "$agents_client_id"
secret factory AZURE_TENANT_ID "$tenant_id"
secret factory FACTORY_OPENAI_BASE_URL "$base_url"
secret factory FACTORY_INGEST_ENDPOINT "$ingest_endpoint"
secret factory FACTORY_RULE_ID "$rule_id"

# Whoever changes the dashboard's files could use your sign-in, so each deploy waits for you. You can approve the runs
# you start, since GitHub counts what an agent starts for you as yours. Administrators can't skip the approval.
echo "== environment dashboard, for the main branch only, with your approval"
approval=$(gh api user --jq '{reviewers: [{type: "User", id}], prevent_self_review: false, can_admins_bypass: false}')
environment dashboard "$approval"
secret dashboard AZURE_CLIENT_ID "$deployer_client_id"
secret dashboard AZURE_TENANT_ID "$tenant_id"
if ! gh api "repos/$repo/environments/dashboard" |
  jq -e '.can_admins_bypass == false and any(.protection_rules[]; .type == "required_reviewers")' >/dev/null; then
  echo "warning: a deploy of the dashboard may not wait for your approval. In the repository's settings, under" \
    "Environments, dashboard, make yourself a required reviewer, and don't allow administrators to bypass the rules." >&2
fi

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
echo "To deploy the dashboard, start its workflow, then approve the run on GitHub:"
echo "  gh workflow run dashboard.yml --repo $repo"
