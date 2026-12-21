// Tells the page which Microsoft Entra app and tenant to sign in with, which scope to ask for, where the runs API is,
// and where to send its telemetry. None of them is in the repo: infra/swa-poc.bicep sets them as the site's app
// settings, which only functions can read. The IDs come from infra/swa-poc-signin.bicep, which the owner deploys.
//
// The telemetry's connection string holds the instrumentation key of the page's Application Insights, which every
// browser that loads the page gets, as Microsoft's own SDK would. The key only adds telemetry to that one resource:
// infra/swa-poc.bicep says why it's the repository's one key, and what bounds what it can do.
module.exports = async function (context) {
  const config = {
    tenantId: process.env.POC_TENANT_ID || "",
    clientId: process.env.POC_CLIENT_ID || "",
    apiScope: process.env.POC_API_SCOPE || "",
    runsUrl: process.env.POC_RUNS_URL || "",
  };
  const ready = Object.values(config).every(Boolean);
  // Handed out even when sign-in isn't set up, since that's when the page has the most to report.
  const insightsConnectionString = process.env.POC_INSIGHTS_CONNECTION_STRING || "";
  context.res = {
    status: ready ? 200 : 503,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: ready
      ? { ...config, insightsConnectionString }
      : { error: "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again.",
        insightsConnectionString },
  };
};
