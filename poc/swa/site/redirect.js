// Hands Microsoft Entra's sign-in response to the page that asked for it. If that fails, this page may be the last you
// see, so it tells Application Insights itself rather than leave the error for the page's next load.
"use strict";
msalRedirectBridge.broadcastResponseToMainFrame().catch(async (e) => {
  document.body.textContent = `Sign-in didn't finish: ${(e && (e.errorCode || e.message)) || e}`;
  try {
    telemetry.exception(e, { step: "redirect bridge" });
    const config = await (await fetch("/api/config", { cache: "no-store" })).json();
    telemetry.configure(config.insightsConnectionString);
  } catch {
    // telemetry.js didn't load, or the error waits for the page's next load.
  }
});
