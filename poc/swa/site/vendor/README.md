# Vendored files

From Microsoft's [MSAL for JavaScript](https://github.com/AzureAD/microsoft-authentication-library-for-js), npm package `@azure/msal-browser` 5.31.2, under the MIT license in [MSAL-LICENSE.txt](MSAL-LICENSE.txt), not the repo's:

- `msal-browser.min.js`: from `lib/msal-browser.min.js`. It defines the `msal` global.
- `msal-redirect-bridge.min.js`: from `lib/redirect-bridge/msal-redirect-bridge.min.js`. It defines `msalRedirectBridge`, which [redirect.html](../redirect.html) uses to hand the sign-in response back to the page.

MSAL stopped publishing a CDN build at version 3, and the page loads scripts from its own site only, so the files are copied here. To update, run `npm pack @azure/msal-browser` and copy the same two files.

MSAL's log messages, which the page sends to Application Insights, are codes such as `1kl318` rather than sentences. The sentences are in `log-strings-mapping.json`, in `lib/` of `@azure/msal-browser` and in `dist-browser/` of the `@azure/msal-common` version it depends on, 16.18.0 for 5.31.2. [docs/06](../../../../docs/06-static-web-apps-poc.md#what-it-sends) shows how to look one up. After an update, check that the two maps still cover every code in the new files.
