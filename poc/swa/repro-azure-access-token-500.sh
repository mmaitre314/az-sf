#!/bin/bash
# Repro: Azure Static Web Apps' AzureAccessToken deployment policy answers mistakes with misleading errors, one a 500.
#
# In the resource group you give it, the script:
#   1. creates a user-assigned managed identity;
#   2. creates a Free static site whose deploymentAuthPolicy is AzureAccessToken, with the federatedIdentity*
#      properties naming that identity (API version 2026-03-01-preview, the only one that has them);
#   3. runs Microsoft's deployment client, mcr.microsoft.com/appsvc/staticappsclient:stable, in a container instance
#      that signs in as the identity, to upload one HTML file with the identity's token;
#   4. prints the client's output, then deletes what it created. KEEP=1 keeps the site and the identity.
#
# The client prints only the status and a reason. CAPTURE=1 also records its whole HTTPS exchange, with mitmproxy
# (downloaded from downloads.mitmproxy.org) between the client and the server in the container, and prints it with
# the token masked.
#
# The client runs twice, with DEFAULT_HOSTNAME set two ways. Seen on 2026-12-13, with a token for the Azure CLI's
# default audience, https://management.core.windows.net/:
#   - the first label of the site's generated hostname: 400, "No matching Static Web App was found or the api key was
#     invalid.", though the site exists and names the identity. The cause is that the identity has no role on the site
#     here: with a role that includes Microsoft.Web/staticSites/publish/action, even a custom one with only that and
#     Microsoft.Web/staticSites/read, the same request uploads the file. The answer should say that the permission is
#     missing;
#   - the full hostname, as ARM reports it: 500, "An unexpected error has occurred...", with or without the role. So do
#     https://, the label with .azurestaticapps.net but no slice number, and no DEFAULT_HOSTNAME at all. The answer
#     should say which form the server wants.
# With AUDIENCE=https://management.azure.com/ the server answers 401 instead: "Unable to authenticate access token."
# Passing the client branch and repository details changes nothing.
# CAPTURE=1 shows where the answers come from: the client's first call, POST /api/upload/validateapitoken, gets HTTP 200
# with {"response": null, "statusCode": 400 or 500, "errorMessage": ...} in its body, four times. The response has no
# request ID: its deploymentCorrelationId query parameter is the client's DeploymentId.
#
# The client exits unless DEPLOYMENT_TOKEN parses, even under this policy. It reads only the slice and the region from
# it, to find the content server, and with AZURE_ACCESS_TOKEN set it sends that token alone, as
# "Authorization: bearer azureaccesstoken-<token>". So the container gives it a stand-in with a deployment token's
# shape and no secret, and names the content server with PRIVATE_CONTENT_DISTRIBUTION_ENDPOINT.
#
# Needs the Azure CLI, signed in as someone who can create resources in the group. Takes about 5 minutes:
#
#   AZURE_RESOURCE_GROUP=<resource-group> poc/swa/repro-azure-access-token-500.sh
set -euo pipefail
rg=${AZURE_RESOURCE_GROUP:?set it to the resource group to create the repro in}
location=${LOCATION:-westus2} # Static Web Apps runs in centralus, eastus2, westus2, westeurope and eastasia
site=${SITE:-swa-aat-repro}
identity=${IDENTITY:-$site-deployer}
audience=${AUDIENCE:-https://management.core.windows.net/}
providers="/subscriptions/{subscriptionId}/resourceGroups/$rg/providers" # az rest fills in {subscriptionId}
identity_url="$providers/Microsoft.ManagedIdentity/userAssignedIdentities/$identity?api-version=2024-11-30"
site_url="$providers/Microsoft.Web/staticSites/$site?api-version=2026-03-01-preview"
run_url="$providers/Microsoft.ContainerInstance/containerGroups/$site-run?api-version=2025-09-01"

echo "== 1. identity $identity"
identity_id=$(az rest --method put --url "$identity_url" --body "{\"location\": \"$location\"}" --query id -o tsv)
client_id=$(az rest --method get --url "$identity_url" --query properties.clientId -o tsv)
tenant_id=$(az account show --query tenantId -o tsv)
subscription_id=$(az account show --query id -o tsv)

echo "== 2. site $site, deploymentAuthPolicy:"
site_body=$(cat <<EOF
{
  "location": "$location",
  "sku": {"name": "Free", "tier": "Free"},
  "properties": {
    "deploymentAuthPolicy": "AzureAccessToken",
    "federatedIdentityTenantId": "$tenant_id",
    "federatedIdentityClientId": "$client_id",
    "federatedIdentitySubscriptionId": "$subscription_id"
  }
}
EOF
)
az rest --method put --url "$site_url" --body "$site_body" --query properties.deploymentAuthPolicy -o tsv
hostname=$(az rest --method get --url "$site_url" --query properties.defaultHostname -o tsv)
content_host=$(az rest --method get --url "$site_url" --query properties.contentDistributionEndpoint -o tsv)
content_host=${content_host#https://}
content_host=${content_host%/}

# Runs in the container, as the identity.
client_script=$(cat <<'EOF'
set -u
for i in $(seq 30); do # the identity endpoint can take a moment to know a new identity
  token=$(curl -sS -H Metadata:true --get http://169.254.169.254/metadata/identity/oauth2/token \
    --data-urlencode api-version=2018-02-01 --data-urlencode "resource=$AUDIENCE" --data-urlencode "client_id=$CLIENT_ID" |
    sed -nE 's/.*"access_token":"([^"]+)".*/\1/p')
  [ -n "$token" ] && break
  sleep 5
done
[ -n "$token" ] || { echo "no token from the identity endpoint"; exit 1; }
if [ "$CAPTURE" = 1 ]; then # record the client's HTTPS exchange: .NET's HttpClient follows HTTPS_PROXY
  # The newest standalone build that runs on the client image's C library: 12.x needs glibc 2.35
  for f in 11.0.2/mitmproxy-11.0.2-linux-x86_64 10.4.2/mitmproxy-10.4.2-linux-x86_64 9.0.1/mitmproxy-9.0.1-linux; do
    rm -rf /tmp/mitm && mkdir /tmp/mitm
    curl -sSfL "https://downloads.mitmproxy.org/$f.tar.gz" | tar xz -C /tmp/mitm && /tmp/mitm/mitmdump --version >/dev/null 2>&1 && break
  done
  /tmp/mitm/mitmdump --version >/dev/null 2>&1 || { echo "couldn't run mitmproxy"; exit 1; }
  echo "$(/tmp/mitm/mitmdump --version | head -n 1)"
  /tmp/mitm/mitmdump --listen-host 127.0.0.1 --listen-port 8080 --set flow_detail=4 >/tmp/flows.txt 2>&1 &
  mitm=$!
  for i in $(seq 60); do [ -s ~/.mitmproxy/mitmproxy-ca-cert.pem ] && break; sleep 1; done
  cat /etc/ssl/certs/ca-certificates.crt ~/.mitmproxy/mitmproxy-ca-cert.pem >/tmp/ca.pem
  export SSL_CERT_FILE=/tmp/ca.pem HTTPS_PROXY=http://127.0.0.1:8080
fi
mkdir -p /repro/site && echo '<!doctype html><title>Repro</title><p>Hello.</p>' >/repro/site/index.html
slice=$(sed -nE 's/.*\.([0-9]+)\.azurestaticapps\.net$/\1/p' <<<"$SITE_HOSTNAME")
zeros() { printf '0%.0s' $(seq "$1"); }
version=$(grep -aoE '1\.0\.0\+[0-9a-f]{40}' /bin/staticsites/StaticSitesClient.dll | head -n 1)
client() { # DEFAULT_HOSTNAME
  echo "== client ${version:-of unknown version}, token audience $AUDIENCE, DEFAULT_HOSTNAME $1, $(date -u +%FT%TZ)"
  DEPLOYMENT_ACTION=upload DEPLOYMENT_PROVIDER=SwaCli VERBOSE=true \
    REPOSITORY_BASE=/repro APP_LOCATION=site SKIP_APP_BUILD=true \
    AZURE_ACCESS_TOKEN="{\"accessToken\": \"$token\", \"tenant\": \"$TENANT_ID\"}" DEFAULT_HOSTNAME="$1" \
    DEPLOYMENT_TOKEN="$(zeros 64)$slice-$(zeros 8)-0000-0000-0000-$(zeros 15)" \
    PRIVATE_CONTENT_DISTRIBUTION_ENDPOINT="$CONTENT_ENDPOINT" \
    /bin/staticsites/StaticSitesClient 2>&1 | sed -E 's/eyJ[A-Za-z0-9._-]+/<token>/g'
}
client "${SITE_HOSTNAME%%.*}" # the first label of the generated hostname
client "$SITE_HOSTNAME"       # the full hostname
if [ "$CAPTURE" = 1 ]; then
  sleep 2 && kill "$mitm"
  echo "== the client's HTTPS exchange, recorded by mitmproxy"
  sed -E 's/eyJ[A-Za-z0-9._-]+/<token>/g; s/([?&]sig=)[^&[:space:]"]+/\1<sig>/g' /tmp/flows.txt
fi
EOF
)

echo "== 3. the deployment client, as the identity, in container instance $site-run"
az rest --method delete --url "$run_url" >/dev/null 2>&1 || true # in case an earlier run left it
run_body=$(cat <<EOF
{
  "location": "$location",
  "identity": {"type": "UserAssigned", "userAssignedIdentities": {"$identity_id": {}}},
  "properties": {
    "osType": "Linux",
    "restartPolicy": "Never",
    "containers": [{
      "name": "client",
      "properties": {
        "image": "mcr.microsoft.com/appsvc/staticappsclient:stable",
        "command": ["/bin/bash", "-c", "echo \$CLIENT_SCRIPT | base64 -d >/tmp/client.sh && bash /tmp/client.sh"],
        "environmentVariables": [
          {"name": "CLIENT_SCRIPT", "value": "$(printf '%s\n' "$client_script" | base64 | tr -d '\n')"},
          {"name": "CLIENT_ID", "value": "$client_id"},
          {"name": "TENANT_ID", "value": "$tenant_id"},
          {"name": "AUDIENCE", "value": "$audience"},
          {"name": "SITE_HOSTNAME", "value": "$hostname"},
          {"name": "CONTENT_ENDPOINT", "value": "$content_host"},
          {"name": "CAPTURE", "value": "$([ -n "${CAPTURE:-}" ] && echo 1 || echo 0)"}
        ],
        "resources": {"requests": {"cpu": 1, "memoryInGB": 1.5}}
      }
    }]
  }
}
EOF
)
az rest --method put --url "$run_url" --body "$run_body" --query properties.provisioningState -o tsv

echo "== 4. waiting for the client: pulling its image can take a few minutes"
for i in $(seq 120); do
  state=$(az rest --method get --url "$run_url" \
    --query "properties.containers[0].properties.instanceView.currentState.state" -o tsv 2>/dev/null || true)
  [ "$state" = Terminated ] && break
  sleep 10
done
az container logs --resource-group "$rg" --name "$site-run"

echo "== cleaning up"
az rest --method delete --url "$run_url" >/dev/null
if [ -n "${KEEP:-}" ]; then
  echo "kept the site $site and the identity $identity"
else
  az rest --method delete --url "$site_url" >/dev/null
  az rest --method delete --url "$identity_url" >/dev/null
fi
