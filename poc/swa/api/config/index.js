// Tells the page which Microsoft Entra app, tenant and Log Analytics workspace to use. None of them is a secret, and
// none is in the repo: infra/swa-poc.bicep sets them as the site's app settings, which only functions can read. The
// app's client ID comes from infra/swa-poc-signin.bicep, which the owner deploys.
module.exports = async function (context) {
  const config = {
    tenantId: process.env.POC_TENANT_ID || "",
    clientId: process.env.POC_CLIENT_ID || "",
    workspaceId: process.env.POC_WORKSPACE_ID || "",
  };
  const ready = Boolean(config.tenantId && config.clientId && config.workspaceId);
  context.res = {
    status: ready ? 200 : 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: ready
      ? config
      : { error: "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again." },
  };
};
