# To-do

What's left to do on the factory and its experiments. It was gathered on 2026-12-21 from the chat that built notes 03 to 07, and checked against Azure and GitHub that day.

**You** means the repository's owner. **Claude** means a Claude Code session in the cloud environment, which does its part when you ask. Tick an item off when it's done.

## Static Web Apps proof of concept

The first item is the one to do next. Now that you sign in to the page, whoever can change the site's files could use your sign-in to see what the dashboard shows. If the clean-up comes first, do it for the new dashboard instead.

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
- [x] **Reset factory-swa-mi's deployment token.** Claude did, on 2026-12-21, without reading the new one. The activity log shows no read of the old one either. Nothing uses the token: the workflow deploys with the deployer's Entra token.
- [x] **Deploy the page's sign-in app.** You did, on 2026-12-21. Claude then deployed infra/swa-poc.bicep again, so sign-in is on, and checked the page from Azure as far as Microsoft's sign-in page ([docs/06](06-static-web-apps-poc.md#on-the-site)).
- [x] **Make yourself the owner of its two apps.** You did, on 2026-12-21, by deploying the template again. Entra doesn't make administrators the owners of the apps they create, so the template now does it.
- [ ] **Sign in to the page from your phone.** You. It works from a computer: on 2026-12-21, you signed in, the page listed the runs, a reload reused the cached token, and Claude found no name, address or token of yours in the telemetry ([docs/06](06-static-web-apps-poc.md#on-the-site)). A phone's browser may treat the sign-in or the telemetry differently, so check there too, under *How you were signed in*:
  - after a reload, *Token from* says *access token cached in this browser*;
  - *Telemetry* says that the page's events were sent. If a content blocker stops them, the page still works.

  If something fails, tell Claude when.
- [x] **Decide whether the proof of concept stays.** You did, on 2026-12-21: a static web app and a Logic App will replace the dashboard on Container Apps.
- [ ] **Publish the snapshot of it.** You: publish the tag and GitHub release [swa-poc-2026-12-21](https://github.com/mmaitre314/az-sf/releases/tag/swa-poc-2026-12-21), from main. Claude prepared it, but its GitHub access in the cloud can't create tags or releases. [docs/06](06-static-web-apps-poc.md#bring-it-back) says how to bring the proof of concept back.
- [ ] **Clean up the proof of concept's code and Azure resources,** once the snapshot is published. Claude, when you say so, then you. The end of [docs/06's steps for the owner](06-static-web-apps-poc.md#steps-for-the-owner) lists what to delete.
  - Claude can delete the two sites, the runs API and its role assignment, the page's Application Insights and its workspace, the deployer identity, the custom role and the resource group's tags. It then takes the Application Insights resource out of main.bicep's policy exception.
  - You delete the two app registrations and the two repository secrets.
- [ ] **Build the dashboard that replaces the one on Container Apps.** Claude, when you say so.
  - It's best under names of its own. Otherwise, deploying the snapshot again would overwrite it. That takes one more run of a sign-in template by you, and your OK for its own Application Insights to take a key, since [AGENTS.md](../AGENTS.md) allows only the proof of concept's.
  - It can leave out what only shows what the platform does: `/api/platform`, `me.html`, `owner.html` and their routes, and preview environments. With the clean-up, that addresses threats 7, 9, 11 and 12.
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
- [ ] **Turn on the dashboard's sign-in.** You, once, in Azure Cloud Shell (Bash):

  ```bash
  az login --use-device-code --tenant "$(az account show --query tenantId --output tsv)"
  ```

  ```bash
  curl -fsSLO https://raw.githubusercontent.com/mmaitre314/az-sf/main/infra/dashboard-signin.bicep
  ```

  ```bash
  az deployment group create --resource-group <resource-group> --template-file dashboard-signin.bicep
  ```

  - Without `az login`, the deployment fails with `Authorization_RequestDenied`, whatever your role: [docs/06](06-static-web-apps-poc.md#steps-for-the-owner) says why.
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
