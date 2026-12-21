// Tells the page which Microsoft Entra app and tenant to sign in with, which scope to ask for, and where the runs API
// is. None of them is a secret, and none is in the repo: infra/swa-poc.bicep sets them as the site's app settings,
// which only functions can read. The IDs come from infra/swa-poc-signin.bicep, which the owner deploys.
module.exports = async function (context) {
  const config = {
    tenantId: process.env.POC_TENANT_ID || "",
    clientId: process.env.POC_CLIENT_ID || "",
    apiScope: process.env.POC_API_SCOPE || "",
    runsUrl: process.env.POC_RUNS_URL || "",
  };
  const ready = Object.values(config).every(Boolean);
  context.res = {
    status: ready ? 200 : 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: ready
      ? config
      : { error: "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again." },
  };
};
