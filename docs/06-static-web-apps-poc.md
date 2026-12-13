# 06 · The dashboard on Azure Static Web Apps: a proof of concept

**Question:** What can Azure Static Web Apps do, and what can't it? Could it host the factory's phone dashboard on the Free plan, signed in with Microsoft Entra, with no keys anywhere? And can GitHub deploy to it with a federated identity rather than a secret?

Researched with Claude on 2026-12-13. Prices, limits and product features change, so check them before relying on them.

## Short answer

- **The page works, but there's no way yet to deploy it without a key.**
  - Static Web Apps takes files only from its own deployment client. That client signs in with the site's deployment token, which is a key that lasts until someone resets it.
  - ARM's upload call, which would have taken an Entra token, answers 405.
  - The one documented keyless route is GitHub's own OpenID Connect token: the site's "GitHub" deployment authorization policy. Azure turns that policy on only when it's given a GitHub token for the repository.
- **Federated identity: yes, but it's GitHub's, not Entra's.**
  - An Entra federated credential (`azure/login`) gets GitHub an ARM token. That token can manage the site, but it can't upload files.
  - Static Web Apps has its own trust in GitHub's ID tokens instead, through the policy above.
  - The preview API also accepts an undocumented third policy, `AzureAccessToken`, with settings for one Entra identity. It may become the Entra route, but nothing documents how to deploy with it ([details](#an-undocumented-third-policy)).
- **MSAL in the page fills gaps that the site's built-in sign-in leaves on the Free plan.**
  - The built-in Entra sign-in lets in anyone with a Microsoft account. You can keep pages to people you invite to a role, but limiting the sign-in itself to your tenant needs the Standard plan, at $9 a month.
  - The built-in sign-in also gives the page no token for Azure.
  - MSAL signs you in to your own app registration, which lets only you in. The page then reads Log Analytics straight from your browser, with a token that can only read data.
- **Keep the dashboard on Container Apps.** It deploys through ARM with Entra, and it locks out everyone but you. What's worth keeping from this proof of concept is the pattern of reading logs from the browser with your own token. That pattern doesn't need Static Web Apps.
- **Status:**
  - The site exists, on the Free plan, with no files on it.
  - The page passed its checks in a local browser, with Azure mocked.
  - The deploy workflow runs, and fails as expected until the policy is switched. See [Deploying without a key](#deploying-without-a-key).

## What was built

| File | What it is |
|---|---|
| [infra/swa-poc.bicep](../infra/swa-poc.bicep) | A Free site in westus2, linked to this repository |
| [infra/swa-poc-signin.bicep](../infra/swa-poc-signin.bicep) | The page's app registration, which only you may use, and the site settings that tell the page which tenant, app and workspace to use. You deploy it, because creating an app registration takes Microsoft Graph permissions |
| [poc/swa/site/](../poc/swa/site/) | The dashboard as a static page ([app.js](../poc/swa/site/app.js)), two pages that show the site's own sign-in and roles, and [staticwebapp.config.json](../poc/swa/site/staticwebapp.config.json): routes, roles and a strict Content Security Policy |
| [poc/swa/api/](../poc/swa/api/) | Three managed functions: the page's settings, who the site says you are, and what the functions run on |
| [.github/workflows/swa-poc.yml](../.github/workflows/swa-poc.yml) | The deploy, with GitHub's ID token and no deployment token |

The page shows the same tiles and run list as [dashboard/app.py](../dashboard/app.py), from the same two queries.

## How the page signs in

The page uses MSAL for JavaScript (`@azure/msal-browser` 5.31.2), copied into [poc/swa/site/vendor/](../poc/swa/site/vendor/). MSAL stopped publishing a CDN build at version 3, and the page's Content Security Policy loads scripts from the site only.

On each visit, the page tries the silent ways to get a token one at a time, so that it can show which one worked under "How you were signed in":

1. A sign-in that has just come back from Microsoft's sign-in page (`handleRedirectPromise`).
2. An access token cached in the browser.
3. The cached refresh token. A single-page app's refresh token lasts 24 hours, and that can't be changed.
4. A hidden iframe that signs in with your Microsoft Entra session cookie (`ssoSilent`, or `acquireTokenSilent` with `CacheLookupPolicy.Skip`). Browsers that block third-party cookies, such as Safari, make this fail.
5. If none of those works, a "Sign in with Microsoft" button, which goes to Microsoft's sign-in page and back.

Details:

- **The token can only read logs.** The page asks for `https://api.loganalytics.io/Data.Read`. An ARM token would have worked too, since ARM allows browser calls. But that token carries all of your Azure rights, which for the owner means Owner.
- **The browser can call Log Analytics.** From an Azure container, the query API answered a CORS preflight with 204 and `Access-Control-Allow-Origin: *`. It allows POST and the `Authorization` and `Content-Type` headers, and its 401 answers carry the same header. That was true at both `api.loganalytics.io` and `api.loganalytics.azure.com`.
- **MSAL 5 needs a redirect page.** Microsoft Entra sends the response to [redirect.html](../poc/swa/site/redirect.html), whose bridge script hands it to the window that asked:
  - after a redirect, it goes back to that page;
  - from a hidden iframe or a popup, it posts the response to the page.
- **Tokens stay in the browser until it closes.** The cache is in `localStorage`, so the site's tabs share it, and MSAL encrypts it with a key kept in a session cookie. The tokens stop working when the browser session ends. "Forget my tokens in this browser" clears the cache.
- **The page shows identifiers to anyone who loads it.** `/api/config` returns the tenant ID, the app's client ID and the workspace ID. Every single-page app that uses MSAL shows the first two, and none of the three is a credential. They stay out of this repository: the sign-in template stores them as the site's app settings.

### Tested locally

Chromium ran the page from a local server that sends the config file's headers and a stand-in `/api/config`. Every request to anything other than the local server was either blocked or mocked:

- **With the real MSAL and no Microsoft Entra to reach,** the hidden iframe timed out after MSAL's 10 seconds, and the page showed its sign-in button.
- **With a stand-in for MSAL and Log Analytics answers mocked from [dashboard/sample.json](../dashboard/sample.json),** the page showed the tiles and runs, and said the token came from the cached refresh token.
- **Neither run broke the Content Security Policy.** The only console message was Chromium's warning about MSAL's own sandboxed iframe.

## Deploying without a key

| Route | Signs in with | Result |
|---|---|---|
| ARM's zipdeploy (`POST .../staticSites/{name}/zipdeploy`) | Microsoft Entra | **405 Method Not Allowed.** Same answer on seven API versions from 2021-02-01 to 2026-03-01-preview, on `builds/default/zipdeploy`, and with PUT. Other actions on the same site, such as listing users, work |
| The Static Web Apps GitHub Action or Azure Pipelines task, with the deployment token | The deployment token | The default. Ruled out here: it's a key |
| The Static Web Apps CLI, or `az staticwebapp` | Entra to ARM, then the deployment token | Underneath, it's the same deployment token, read with ARM's `listSecrets`, which [AGENTS.md](../AGENTS.md) rules out |
| The GitHub Action with GitHub's ID token: the site's "GitHub" deployment authorization policy | GitHub's OpenID Connect token for the repository | The only keyless route, once the policy is GitHub. Switching it takes a GitHub token. The workflow's first run had the policy still at `DeploymentToken`. The client said "deployment_token was not provided", tried the upload anyway, and failed with "ApiToken is invalid". So the client doesn't insist on the token itself. Whether Azure accepts the ID token after the switch is untested |

What the GitHub policy takes:

- **Linking the repository needs no token.** The site records the repository and branch from [infra/swa-poc.bicep](../infra/swa-poc.bicep).
- **Switching the policy does need one.** ARM's 2026-03-01-preview API shows the policy as `deploymentAuthPolicy`, which reads `DeploymentToken`. The 2025-03-01 version that the template uses doesn't have it. ARM refuses `GitHub` without a `repositoryToken`: "DeploymentAuthPolicy is invalid. Cannot update policy without providing repository token."
- **The portal wasn't tried.** It has the policy under *Settings* > *Configuration* > *Deployment configuration*, and presumably gets the token by having you sign in to GitHub.
- **What's still unknown:**
  - whether Azure keeps the GitHub token after the switch;
  - whether revoking the token stops deployments;
  - whether a fine-grained token limited to this repository is enough;
  - whether redeploying [infra/swa-poc.bicep](../infra/swa-poc.bicep), whose API version doesn't know the policy, keeps it.
- **The action declares the deployment token as required.** Microsoft's own example of the GitHub policy still passes the token alongside `github_id_token`. GitHub doesn't enforce required inputs, so the workflow leaves it out.

An Entra federated credential, the kind the factory's worker uses, doesn't help with the published tools. It gets GitHub an ARM token, and ARM can't upload the files.

### An undocumented third policy

API version 2026-03-01-preview hints at an Entra route:

- **A third policy value.** Besides `DeploymentToken` and `GitHub`, the policy accepts `AzureAccessToken`. That was found with PATCH requests paired with a field that can't parse, so each request failed and nothing changed. The answers differ:
  - for an invalid policy value, the API reports "properties.deploymentAuthPolicy: The input was not valid" as well as the other field's error;
  - for a valid one, it reports only the other field's error.

  About 40 other names were rejected, among them `FederatedIdentity`, `ManagedIdentity` and `None`.
- **Settings for an identity.** The site's settings in that version include `federatedIdentityTenantId`, `federatedIdentityClientId` and `federatedIdentitySubscriptionId`, all empty. They suggest the site would accept deployments from one Entra identity, such as a managed identity that trusts GitHub. The same version also has `deploymentStorageAccountResourceId` and `deploymentStorageAccountReferenceIdentity`.
- **No documentation yet.** None of these is in the parts of the published API spec that were read, in Microsoft's SDKs (which target 2025-05-01), in the docs, or in the inputs of the deploy action or the Azure Pipelines task. How a client would present an Azure access token is unknown, and the policy hasn't been tried.

## What Static Web Apps can and can't do

On the Free plan, from Microsoft's documentation, checked against the site where noted:

| Feature | Free plan | Notes |
|---|---|---|
| Static files from a global network | Yes | 100 GB of bandwidth a month, 250 MB per environment. No cold start for files |
| Custom domains, with free TLS certificates | 2 | |
| Preview environments | 3 | From pull requests or branches |
| Routes, redirects, roles per route, response headers | Yes | One `staticwebapp.config.json`; this page sets a Content Security Policy with it |
| Built-in sign-in (`/.auth`) | Entra and GitHub, preconfigured | The preconfigured Entra sign-in lets in any Microsoft account, from any tenant or a personal one. Restricting it to your tenant needs your own registration, which needs Standard |
| Roles | Invitations, up to 25 people | Shown by [owner.html](../poc/swa/site/owner.html) |
| Managed functions (the site's `/api`) | Yes | HTTP only, in one of the site's runtimes (Node 22 here). No managed identity, so they can't call Azure with Entra |
| Your own backend (a Functions app, a container app, API Management) | No | Standard |
| Password protection, private endpoints, SLA | No | Standard |
| Where the resource lives | 5 regions | centralus, eastus2, westus2, westeurope and eastasia. The files are served from everywhere |
| Deploying | GitHub Actions, Azure Pipelines, the CLI | All use the deployment token. Only GitHub Actions can use GitHub's ID token instead, under the GitHub policy. There's no ARM upload |
| Turning the deployment token off | No switch | There's no setting for it, and no Azure Policy alias for the deployment policy. Resetting the token (`resetapikey`) kills every copy of it. Switching the policy away from `DeploymentToken` presumably stops the site from taking the token, but that's untested |
| Price | $0 | Standard is $9.00 a month per site (westus2, from the Azure retail prices API) |

## Compared with the dashboard on Container Apps

| | Container Apps (today) | Static Web Apps (this proof of concept) |
|---|---|---|
| Deploys with | Bicep, through ARM, with Entra | The Static Web Apps client: a deployment token, or GitHub's ID token once the policy is switched |
| Sign-in | Easy Auth with your own app registration: only you | MSAL in the page with your own app registration: only you. The site's built-in sign-in would let in any Microsoft account |
| Who reads Log Analytics | The app's managed identity, on the server | You, from your browser, with a read-only token |
| First visit after a quiet spell | About 13 seconds of cold start, from the dashboard's logs | No wait for the files. The functions weren't measured |
| Cost | About $0, scaled to zero | $0 on Free |
| Code | One Python file | Static HTML and JavaScript, plus 318 KB of MSAL |

## Recommendation

- **Keep the dashboard on Container Apps.** Static Web Apps' strengths don't matter much for a dashboard with one viewer: a global network, preview environments and built-in sign-in for many people. Its deploys are built around a long-lived key.
- **Keep the pattern, if anything.** Reading logs from the browser with your own read-only token means the dashboard needs no identity of its own. That pattern works on any host. GitHub Pages, for example, deploys with GitHub's ID token and needs nothing from Azure. That's untested here.

## Steps for the owner

To finish the proof of concept:

1. **Decide whether to give Azure a GitHub token,** to switch the site's deployment authorization policy to GitHub. Without one, the site can't be deployed under this repository's rules.
2. **Deploy the sign-in app:**

   ```bash
   az deployment group create --resource-group "$AZURE_RESOURCE_GROUP" --template-file infra/swa-poc-signin.bicep
   ```

3. **Run the deploy workflow** from the Actions tab, then open the site on your phone. Its address is in the site's overview in the Azure portal.

To drop the proof of concept instead, delete the `factory-swa-poc` static site. On the Free plan it costs nothing while it waits.

## What isn't verified

Nothing is deployed to the site yet, so none of these has been tried for real:

- the managed functions;
- the built-in sign-in and roles;
- the response headers as Azure serves them;
- the round trip to Microsoft Entra;
- a real query from a phone.
