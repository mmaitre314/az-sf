# To-do

What's left to do on the factory and its experiments. It was gathered on 2026-12-21 from the chat that built notes 03 to 07, and checked against Azure and GitHub that day.

**You** means the repository's owner. **Claude** means a Claude Code session in the cloud environment, which does its part when you ask. Tick an item off when it's done.

## Static Web Apps proof of concept

The first two items are best done before you sign in to the page. Until you do, the site holds no token of yours to take.

- [ ] **Make deploys wait for your approval.** You, then Claude. This addresses threats 1 and 2 in [docs/07](07-static-web-apps-threat-model.md#threats).
  1. You: in the repository's settings, under Environments, create `swa-poc`.
     - Allow only the `main` branch to use it, and make yourself its required reviewer.
     - Leave "Prevent self-review" off. GitHub records the runs that Claude starts as yours, so with it on, nobody could approve them.
     - Turn off the setting that lets administrators bypass the protection rules. You're the reviewer, so you don't need it.
  2. Claude, in one change:
     - puts the workflow's job in the environment;
     - changes the deployer identity's federated credential in [infra/swa-poc.bicep](../infra/swa-poc.bicep) from `…:ref:refs/heads/main` to `…:environment:swa-poc`;
     - deploys the template and starts the workflow. You approve the run, from the browser or GitHub's mobile app.
  3. Claude tries once to reject a waiting run through GitHub's API. Its GitHub access acts as you. So if that works, the approval stops new workflows on main, but not a Claude session.
- [ ] **Reset factory-swa-mi's deployment token.** Claude can do it from here, without reading the token, once you say so.
  - Nothing uses the token: the workflow deploys with the deployer's Entra token.
  - A reset makes any copy stop working, which addresses threat 3.
- [x] **Deploy the page's sign-in app.** You did, on 2026-12-21. Claude then deployed infra/swa-poc.bicep again, so sign-in is on, and checked the page from Azure as far as Microsoft's sign-in page ([docs/06](06-static-web-apps-poc.md#on-the-site)).
- [ ] **Make yourself the owner of its two apps.** You, once. Entra doesn't make administrators the owners of the apps they create. The template does it since 2026-12-21, so deploy it again, in Azure Cloud Shell (Bash):

  ```bash
  az login --use-device-code --tenant "$(az account show --query tenantId --output tsv)"
  ```

  ```bash
  curl -fsSLO https://raw.githubusercontent.com/mmaitre314/az-sf/main/infra/swa-poc-signin.bicep
  ```

  ```bash
  az deployment group create --resource-group <resource-group> --template-file swa-poc-signin.bicep
  ```

  - Without `az login`, the deployment fails with `Authorization_RequestDenied`, whatever your role: [docs/06](06-static-web-apps-poc.md#steps-for-the-owner) says why.
  - Then look at each app's *Owners* page in the Entra portal, under *App registrations* and under *Enterprise applications*. You should be on all four.
  - If the deployment fails with "Permission being assigned already exists on the object", look there too. It's [a bug in how Microsoft's extension redeploys role assignments](https://github.com/microsoftgraph/msgraph-bicep-types/issues/336), closed as fixed in November 2026. The template's role assignments come after the owners, which should be set all the same.
- [ ] **Sign in to the page from your phone.** You, then Claude.
  1. You open the site and sign in. Its address is in factory-swa-mi's overview in the Azure portal. The first time, Entra asks you to consent to what the page declares: calling the factory's APIs as you, and signing you in. Both apps require assignment, and Entra doesn't let anyone consent for just themselves to such an app, so tick *Consent on behalf of your organization*. The grant covers those permissions only.
  2. You check that the page lists the factory's runs. That's the round trip to Entra and the runs API that the [browser test](../poc/swa/test/msal-runs-api.test.js) only fakes, and the first token of yours that the runs API sees. Then you reload: under *How you were signed in*, *Token from* should say *access token cached in this browser*. If it says the refresh token, tell Claude: Entra's answers don't list `.default`, and each load makes one more trip to Entra.
  3. Claude reads what your sign-in sent to factory-swa-poc-logs. It checks that the steps and any errors arrived, and that nothing that should stay in the page did, such as your name or email address in one of Entra's messages. Only the signed-out page's telemetry has been seen so far.
- [ ] **Decide whether the proof of concept stays.** [docs/06](06-static-web-apps-poc.md) recommends keeping the dashboard on Container Apps.
  - **To keep it,** Claude cleans it up, which addresses threats 7, 9, 11 and 12:
    - it deletes factory-swa-poc, the empty site from the GitHub-policy experiment;
    - it turns off preview environments on factory-swa-mi;
    - it drops `/api/platform`, `me.html`, `owner.html` and their routes, which only show what the platform does.
  - **To drop it,** follow the end of [docs/06's steps for the owner](06-static-web-apps-poc.md#steps-for-the-owner).
    - Claude can delete the two sites, the runs API and its role assignment, the page's Application Insights and its workspace, the deployer identity, the custom role and the resource group's tags. It then takes the Application Insights resource out of main.bicep's policy exception.
    - You delete the two app registrations and the two repository secrets.
- [ ] **Hear about a flood of the page's telemetry,** if you want to. Claude, when you say so.
  - Anyone can send telemetry with the key that the page hands out ([docs/06](06-static-web-apps-poc.md#the-pages-telemetry)). A flood fills factory-swa-poc-logs' daily cap, and the page's telemetry stops until the next day.
  - An alert rule on the workspace's `Operation` table can tell you when it stops taking data. It needs your email address, which you'd pass in when you deploy rather than keep in the repo.
  - If a flood comes back day after day, Claude replaces the Application Insights resource, which gives it a new key. That's threat 22 in [docs/07](07-static-web-apps-threat-model.md#threats).
- [ ] **Report two Static Web Apps problems to Microsoft,** if you want them fixed. You.
  - The AzureAccessToken policy's misleading errors. On a computer with the Azure CLI, run [the repro](../poc/swa/repro-azure-access-token-500.sh) from the repository's folder, and send Microsoft its output:

    ```bash
    AZURE_RESOURCE_GROUP=<resource-group> CAPTURE=1 poc/swa/repro-azure-access-token-500.sh
    ```

  - The route rule that Microsoft documents for blocking a built-in sign-in provider only matches the path in lower case. So `/.auth/login/GitHub` still leads to GitHub's sign-in. This shows it, with `<site>` replaced by the site's address:

    ```bash
    for p in github GitHub; do curl -sS -o /dev/null -w "$p: %{http_code} %{redirect_url}\n" "https://<site>/.auth/login/$p"; done
    ```

## Access to Azure and GitHub

- [ ] **Give Claude's service principal less than Owner.** You. This addresses threats 4 and 14 in docs/07.
  - Replace its Owner role on the resource group with Contributor. Add Role Based Access Control Administrator, with a condition that allows only the roles the templates assign. Claude can write the condition.
  - Contributor can't create custom roles or assign policies. So:
    - you'd create the publisher role in infra/swa-poc.bicep yourself, once;
    - the deny policies would have to come out of [infra/main.bicep](../infra/main.bicep) and stay only on the subscription, where two of the four are already (next item).
  - Contributor can still rewrite federated credentials and read the deployment token. So add activity log alerts for:
    - changes to federated credentials;
    - role assignments;
    - `listSecrets` and `resetapikey` calls on the sites.

    Claude can write them in Bicep, with your email address passed in when you deploy rather than kept in the repo. Deploy them yourself to another resource group, so Claude's service principal can't remove them.
- [ ] **Move the last two key-blocking policies up to the subscription.** You.
  - The policies that deny keys on AI Services, AI Search and storage accounts are on the subscription already, where Claude's service principal can't remove them. The ones for Log Analytics workspaces and Application Insights are only on the resource group.
  - First check that no workspace or Application Insights resource elsewhere in the subscription still takes data sent with a key. The policies would block changes to it. The exception is the page's Application Insights, factory-swa-poc-insights, which the second command leaves out, as main.bicep does.

    ```bash
    az policy assignment create --name deny-log-keys --display-name "Deny shared keys on Log Analytics workspaces" --policy e15effd4-2278-4c65-a0da-4d6f6d1890e2 --params '{"effect":{"value":"Deny"}}' --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID"
    ```

    ```bash
    az policy assignment create --name deny-app-insights-keys --display-name "Deny instrumentation key ingestion on Application Insights" --policy 199d5677-e4d9-4264-9465-efe1839c06bd --params '{"effect":{"value":"Deny"}}' --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID" --not-scopes "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/<resource-group>/providers/Microsoft.Insights/components/factory-swa-poc-insights"
    ```

- [ ] **Check what Claude can't see from here.** You:
  - main's branch protection, and the repository's Actions settings;
  - that the fine-grained GitHub token you made on 2026-12-13, to switch factory-swa-poc's deploy policy, is deleted, unless it has expired.

## The factory

- [ ] **Set up GitHub for the worker.** You, once, from the repository's folder on a computer signed in to the Azure CLI and the GitHub CLI:

  ```bash
  AZURE_RESOURCE_GROUP=<resource-group> factory/setup-github.sh
  ```

  - It creates the `factory` environment and its secrets, sets the workflows' permissions, and creates the worker's labels.
  - It hasn't run yet: on 2026-12-21 there was no `factory:ready` label, and the worker's four runs had all been skipped.
- [ ] **Turn on the dashboard's sign-in.** You, once:

  ```bash
  az deployment group create --resource-group <resource-group> --template-file infra/dashboard-signin.bicep
  ```

  - In Cloud Shell, run `az login` and download the file first, as for the page's apps above.
  - Then main.bicep needs deploying again. Claude checks its what-if first: on 2026-12-14, a dry run showed many differences from what's in Azure, mostly settings Azure fills in that the template doesn't set.
  - If you deploy main.bicep yourself instead, your account also gets the role to call the model. Codex on your own computer needs that ([docs/04](04-codex-on-azure.md)).
  - Global Administrators skip the app's assignment check, so the dashboard would let them in too. The Static Web Apps page's runs API closes that gap by checking your object ID ([docs/06](06-static-web-apps-poc.md#the-runs-api)). Claude can do the same for the dashboard in [infra/dashboard.bicep](../infra/dashboard.bicep), with Easy Auth's `defaultAuthorizationPolicy`.
  - Then open the dashboard on your phone: its address is main.bicep's `dashboardUrl` output.
  - The first visit after a quiet spell waits about 13 seconds. If that bothers you, keeping one replica running costs about $6–8 a month.
- [ ] **Start the worker's first live run.** You: label [#2](https://github.com/mmaitre314/az-sf/issues/2) `factory:ready`. It's the smallest of the four dashboard issues. [#3](https://github.com/mmaitre314/az-sf/issues/3), [#4](https://github.com/mmaitre314/az-sf/issues/4) and [#5](https://github.com/mmaitre314/az-sf/issues/5) follow.
- [ ] **Measure the worker on 10–20 real issues.**
  - Record the pass rate, the cost per merged pull request, and how much fixing each one needed.
  - This answers an open question in the [README](../README.md#open-questions), and is step 3 in [docs/03](03-gpt-oss-120b.md#next-steps).
- [ ] **Build what comes next,** from [docs/05](05-worker-pool-and-dashboard.md#next):
  - a planning skill that splits a goal into small issues with tests;
  - a gpt-oss-120b reviewer for the draft pull requests;
  - more workers, once one has a known pass rate.
- [ ] **Decide whether merged dashboard changes deploy themselves.**
  - Today a change to [dashboard/app.py](../dashboard/app.py) goes live only when main.bicep is deployed again.
  - Claude could add a workflow that updates only the dashboard's container app, with an identity that can change nothing else.
- [ ] **Answer the README's other open questions.** You:
  - In Cost Management, check that the model's charges come out of the Visual Studio credit.
  - Choose between Claude Pro and Max.

## Each time you upgrade

- **Codex** is pinned to 0.177.3 in [factory/worker.sh](../factory/worker.sh) and [evals/codex-smoke/run.sh](../evals/codex-smoke/run.sh). The shim depends on that version's behavior, so run the smoke test before you move.
- **The Static Web Apps deploy client** is pinned by digest in [.github/workflows/swa-poc.yml](../.github/workflows/swa-poc.yml), since 2026-12-21.
  - Its comment says how to move to a newer one.
  - Look every few months, since a newer client may fix something.

## Open questions that need nothing yet

These matter only if the proof of concept stays. See [docs/06](06-static-web-apps-poc.md#what-isnt-verified) and [docs/07](07-static-web-apps-threat-model.md#what-isnt-covered-or-verified).
