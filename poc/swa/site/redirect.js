"use strict";
msalRedirectBridge.broadcastResponseToMainFrame().catch((e) => {
  document.body.textContent = `Sign-in didn't finish: ${(e && (e.errorCode || e.message)) || e}`;
});
