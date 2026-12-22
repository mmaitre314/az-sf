#!/bin/bash
# Sets up a GitHub repository for the factory: its worker (.github/workflows/factory-worker.yml) and its dashboard's
# deploy (.github/workflows/dashboard.yml). Run it once, in Azure Cloud Shell or on a computer, signed in to the Azure CLI
# and the GitHub CLI as the repository's owner, after deploying infra/main.bicep:
#
#   AZURE_RESOURCE_GROUP=<resource-group> factory/setup-github.sh [owner/repo]
#
# What's on main deploys itself and signs in to Azure, and a label starts the worker. So it keeps others out first:
# - Only the owner can change main, and the agents that push as the owner. A collaborator can't, and neither can a
#   workflow's token.
# - Only people with write access can open pull requests. One from a fork can bring its own workflow, which is the only way
#   a stranger could start one here. If you let everyone open them again, those workflows wait for your approval.
# - Only people with write access can open issues, so that a stranger's doesn't end up in front of an agent. Anyone can
#   still comment on the ones that exist.
# - The workflows' token is read-only unless a job asks for more. It may open pull requests, as the worker does.
# - It lists who else has write access, which is what it takes to label an issue or start a workflow.
#
# Then it stores what the jobs need to reach Azure as the repository's secrets, from the deployment's outputs:
# identifiers and endpoints, no keys. They're secrets rather than variables because GitHub masks secrets in the logs,
# which anyone can read in a public repository. Values go to gh on stdin, so they're in no command line. Last, it creates
# the labels the worker uses.
#
# If GitHub refuses one of the settings, it says so and carries on. Running it again updates everything to match the
# current deployment.
set -euo pipefail
: "${AZURE_RESOURCE_GROUP:?set it to the resource group you deployed infra/main.bicep to}"
repo=${1:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
owner=${repo%%/*}
warn() { echo "warning: $*" >&2; }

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
# GitHub's tokens for jobs on main name the repository with the owner's and the repository's numeric IDs, for
# repositories created since July 15, 2026.
read -r owner_id repo_id node_id < <(gh api "repos/$repo" --jq '"\(.owner.id) \(.id) \(.node_id)"')
subject="repo:$owner@$owner_id/${repo#*/}@$repo_id:ref:refs/heads/main"
for identity in "$agents" "$deployer"; do
  if ! az identity federated-credential list -g "$AZURE_RESOURCE_GROUP" --identity-name "$identity" \
    --query '[].subject' -o tsv | grep -xF "$subject" >/dev/null; then
    warn "$identity doesn't trust $subject yet. Deploy infra/main.bicep with githubRepository='$repo'," \
      "githubOwnerId='$owner_id' and githubRepositoryId='$repo_id'."
  fi
done

echo "== main: only you can change it, and the agents that push as you"
rule_name="Only the owner changes main"
protect_main() { # creates the rule or updates it, and checks that it lets you through
  local rule id
  # Role 5 is the repository's admin: on a personal repository, the owner alone. The rule doesn't run for an exempt
  # role, so you push and merge as before.
  rule=$(jq -n --arg name "$rule_name" '{$name, target: "branch", enforcement: "active",
    conditions: {ref_name: {include: ["refs/heads/main"], exclude: []}}, rules: [{type: "update"}],
    bypass_actors: [{actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "exempt"}]}')
  id=$(gh api "repos/$repo/rulesets?per_page=100" --jq ".[] | select(.name == \"$rule_name\") | .id") || return
  if [ -n "$id" ]; then
    gh api -X PUT "repos/$repo/rulesets/$id" --input - --jq .current_user_can_bypass <<<"$rule"
  else
    gh api -X POST "repos/$repo/rulesets" --input - --jq .current_user_can_bypass <<<"$rule"
  fi | grep -xE 'exempt|always' >/dev/null
}
protect_main || warn "GitHub may not have set the rule on main as it should be. Look for \"$rule_name\" in the" \
  "repository's settings, under Rules: it should restrict updates of main, with the repository admin role exempt."

echo "== pull requests: only from people with write access"
limit_pull_requests() {
  gh api -X PATCH "repos/$repo" -f pull_request_creation_policy=collaborators_only --jq .pull_request_creation_policy |
    grep -x collaborators_only >/dev/null
}
limit_pull_requests || warn "anyone may still be able to open pull requests. In the repository's settings, under" \
  "General, Features, limit them to collaborators."
gh api -X PUT "repos/$repo/actions/permissions/fork-pr-contributor-approval" -f approval_policy=all_external_contributors ||
  warn "a stranger's workflow may start without your approval, if you let strangers open pull requests. In the" \
    "repository's settings, under Actions, General, require approval for all external contributors."

echo "== issues: new ones only from people with write access"
limit_issues() { # through GraphQL, because GitHub's REST API doesn't have this setting
  gh api graphql -f id="$node_id" -f query='
    mutation($id: ID!) {
      updateRepository(input: {repositoryId: $id, issueCreationPolicy: COLLABORATORS_ONLY}) {
        repository { issueCreationPolicy }
      }
    }' --jq .data.updateRepository.repository.issueCreationPolicy | grep -x COLLABORATORS_ONLY >/dev/null
}
limit_issues || warn "anyone may still be able to open issues. In the repository's settings, under General, Features," \
  "limit them to collaborators."

echo "== the workflows' token: read-only by default, and allowed to open pull requests"
gh api -X PUT "repos/$repo/actions/permissions/workflow" -f default_workflow_permissions=read \
  -F can_approve_pull_request_reviews=true ||
  warn "the worker may not be able to open pull requests. In the repository's settings, under Actions, General, tick" \
    "\"Allow GitHub Actions to create and approve pull requests\"."

echo "== who else has write access"
others() {
  gh api "repos/$repo/collaborators?per_page=100" --jq ".[] | select(.permissions.push and .login != \"$owner\") | .login" &&
    gh api "repos/$repo/invitations?per_page=100" --jq '.[] | select(.expired | not) |
      "\(.invitee.login // "someone"), once they accept your invitation"' &&
    gh api "repos/$repo/keys?per_page=100" --jq '.[] | select(.read_only | not) | "the deploy key \(.title)"'
}
if ! found=$(others); then
  warn "couldn't list who else has write access. Look in the repository's settings, under Collaborators and Deploy keys."
elif [ -n "$found" ]; then
  warn "besides you, these can push branches, label issues and start workflows: ${found//$'\n'/; }"
else
  echo "nobody"
fi

echo "== secrets"
secret() { # NAME VALUE
  [ -n "$2" ] || { echo "no value for $1" >&2; exit 1; }
  printf %s "$2" | gh secret set "$1" --repo "$repo"
}
secret AZURE_TENANT_ID "$tenant_id"
secret FACTORY_AGENTS_CLIENT_ID "$agents_client_id"
secret FACTORY_OPENAI_BASE_URL "$base_url"
secret FACTORY_INGEST_ENDPOINT "$ingest_endpoint"
secret FACTORY_RULE_ID "$rule_id"
secret DASHBOARD_DEPLOYER_CLIENT_ID "$deployer_client_id"

echo "== labels"
label() {
  gh api "repos/$repo/labels" -f name="$1" -f color="$2" -f description="$3" >/dev/null 2>&1 ||
    gh api -X PATCH "repos/$repo/labels/${1/:/%3A}" -f color="$2" -f description="$3" >/dev/null
}
label factory:ready 0e8a16 "On an issue that you wrote, this starts the factory's worker"
label factory:pr-open 1d76db "The factory's worker opened a pull request that passed its checks"
label factory:needs-work d93f0b "The factory's worker didn't finish the issue: see its comment"

echo "Done. Label an issue that you wrote factory:ready to start the worker on it, or start it yourself:"
echo "  gh workflow run factory-worker.yml --repo $repo -f issue=<number>"
echo "The dashboard deploys itself when its files change on main. To deploy it now:"
echo "  gh workflow run dashboard.yml --repo $repo"
