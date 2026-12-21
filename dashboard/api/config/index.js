// Tells the page which Microsoft Entra app and tenant to sign in with, which scope to ask for, where the runs API is,
// and where to send its telemetry, if anywhere. None of them is in the repo: infra/dashboard.bicep sets them as the
// site's app settings, which only functions can read. The IDs come from infra/dashboard-signin.bicep, which the owner
// deploys.
//
// The telemetry's connection string holds an instrumentation key, which every browser that loads the page gets, as it
// would with Microsoft's own SDK. infra/dashboard.bicep says what bounds what the key can do. It's empty unless the
// owner has allowed that key.
module.exports = async function (context) {
  const config = {
    tenantId: process.env.DASHBOARD_TENANT_ID || "",
    clientId: process.env.DASHBOARD_CLIENT_ID || "",
    apiScope: process.env.DASHBOARD_API_SCOPE || "",
    runsUrl: process.env.DASHBOARD_RUNS_URL || "",
  };
  const ready = Object.values(config).every(Boolean);
  // Handed out even when sign-in isn't set up, since that's when the page has the most to report.
  const insightsConnectionString = process.env.DASHBOARD_INSIGHTS_CONNECTION_STRING || "";
  context.res = {
    status: ready ? 200 : 503,
    headers: {
      "Content-Type": "application/json",
      // The answer rarely changes, and the page can't show anything before it has it. So the browser reuses the last
      // one, and asks for a new one meanwhile if it's older than five minutes: a change shows on the load after.
      "Cache-Control": ready ? "private, max-age=300, stale-while-revalidate=86400" : "no-store",
    },
    body: ready
      ? { ...config, insightsConnectionString }
      : { error: "Sign-in isn't set up yet: deploy infra/dashboard-signin.bicep, then infra/main.bicep again.",
        insightsConnectionString },
  };
};
