# Agent instructions

A personal, low-cost AI software factory on Azure and Claude. See [README.md](README.md) for the goal and [docs/](docs/) for the research notes.

This is an experimentation repo, not production code:

- Commit directly to `main` and push. Don't open pull requests unless asked.
- Keep commits small, with messages that say why.

## Keep private identifiers out of the repo

The repo is public. Don't commit any of these, whether in code, Bicep and parameter files, scripts, docs, sample output or commit messages:

- Azure subscription and tenant IDs
- Microsoft Entra IDs: application (client) IDs, and object or principal IDs of users, groups, service principals and managed identities
- Full Azure resource IDs and role assignment IDs, which contain the subscription ID
- Resource group names
- Keys, tokens, connection strings, SAS URLs and passwords
- Email addresses, and tracking parameters in URLs (such as YouTube's `si=`)

Public, well-known GUIDs are fine, such as Azure built-in role definition IDs in Bicep role assignments. In docs, write placeholders like `<subscription-id>`.

### What to use instead

| Value | In scripts | In Bicep |
|---|---|---|
| Subscription ID | `$AZURE_SUBSCRIPTION_ID` | `subscription().subscriptionId` |
| Tenant ID | `$AZURE_TENANT_ID` | `tenant().tenantId` |
| Resource group | `$AZURE_RESOURCE_GROUP` | `resourceGroup().name` |
| Object ID of whoever deploys | (see below) | `deployer().objectId` |
| Principal ID of an identity the template creates | (see below) | the resource's `identity.principalId` |

The three environment variables are set in the Claude Code cloud environment. Locally, export them from your shell profile or an `.envrc` (both `.env` and `.envrc` are gitignored).

There's no environment variable for Entra client or object IDs, and you rarely need one, because Bicep supplies them at deployment time. If a script really needs the caller's IDs, decode them from an access token you hold: `oid` is the object ID, `appid` (or `azp`) the client ID, `tid` the tenant ID. Don't set `AZURE_CLIENT_ID` just to pass a value around: Azure SDKs read it to choose which identity to sign in as.

### Check before committing

```bash
git diff --cached | grep -nE '[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
git diff --cached | grep -nF -e "${AZURE_SUBSCRIPTION_ID:?}" -e "${AZURE_TENANT_ID:?}"
```

The first command lists every GUID being added, so you can confirm each is public. The second should print nothing.

## Azure access from the Claude Code cloud environment

- A proxy adds the credentials to requests sent to `management.azure.com`. They belong to a service principal. You don't sign in, you can't read the token, and the `az` CLI isn't installed. Call the ARM REST API with `curl`. The `bicep` CLI and `jq` are installed.
- That service principal is Owner of the resource group only, plus Cognitive Services Usages Reader on the subscription so it can read model quotas. It can't create resource groups or register resource providers, so ask the user for anything at subscription scope.

## Bicep deployments

Bicep files don't need the resource group name. Keep templates at resource-group scope (the default `targetScope`) and pick the group when you deploy. Default locations to `resourceGroup().location`, and pass other settings through `readEnvironmentVariable()` in a `.bicepparam` file. Put Bicep files in `infra/`.

With the Azure CLI:

```bash
az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --parameters infra/main.bicepparam
```

In the cloud environment, compile the files and send the deployment to ARM yourself:

```bash
out=$(bicep build-params infra/main.bicepparam --stdout)
jq -n --argjson t "$(jq -r .templateJson <<<"$out")" --argjson p "$(jq -r .parametersJson <<<"$out")" \
  '{properties: {mode: "Incremental", template: $t, parameters: $p.parameters}}' |
curl -sS -X PUT -H 'Content-Type: application/json' -d @- \
  "https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourcegroups/$AZURE_RESOURCE_GROUP/providers/Microsoft.Resources/deployments/main?api-version=2024-11-01"
```

To check a deployment without running it, send the same body with `POST` to `.../deployments/main/validate`. A deployment runs asynchronously: `GET` its URL until `properties.provisioningState` is `Succeeded` or `Failed`.

## Docs

- Research notes go in `docs/`, numbered in reading order (`01-...`, `02-...`). Start each with the question it answers and the date of the research, since prices, quotas and terms change.
- Third-party material, such as the talk transcript, isn't covered by the repo's MIT license. Say so in [docs/README.md](docs/README.md) when you add any.
