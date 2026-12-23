# To-do

What's left to do on the factory and its experiments. It was gathered on 2026-12-21 from the chat that built notes 03 to 07, checked against Azure and GitHub that day, and updated when the new [dashboard](../dashboard/README.md) was deployed, and on 2026-12-22, when its deploys stopped waiting for an approval and the worker had its first run.

**You** means the repository's owner. **Claude** means a Claude Code session in the cloud environment, which does its part when you ask. Tick an item off when it's done.

## The dashboard

[dashboard/README.md](../dashboard/README.md#set-it-up) has the steps, all done since 2026-12-22.

- [x] **Create the sign-in apps.** Done on 2026-12-22, by you: step 1.
- [x] **Turn the sign-in on.** Done on 2026-12-22, by Claude: step 3.
- [x] **Sign in from your phone.** Done on 2026-12-22, by you: step 5. The page went to Microsoft by itself, the API took your token, and a reload reused it.
- [x] **Install the dashboard on your phone,** as an app. Done on 2026-12-22. The page's telemetry shows it opening in a window of its own, already signed in, with the runs there in under a second.
- [x] **Turn on the page's telemetry.** Done on 2026-12-22, once you allowed its key. The deployed page, loaded from Azure in Chromium and WebKit, had its events in the workspace within about four minutes. [dashboard/README.md](../dashboard/README.md#telemetry) says what bounds the key and how to read what arrives.
- [ ] **Get an email when the telemetry's daily cap is reached.** Optional, and Claude can write it. Anyone can flood the telemetry with the key that the page hands out, and an alert on the workspace's `Operation` table can tell you. It needs your email address, which you'd pass in when you deploy rather than keep in the repo.
- [x] **Decide whether changes to the page start their own deploy.** Done on 2026-12-22: a push to main that changes the page deploys it, and nothing asks you first. You accepted what's left of threat 1 in [docs/07](07-static-web-apps-threat-model.md#threats).
- [x] **Retire the proof of concept and the dashboard on Container Apps.** Done on 2026-12-21. The tag [swa-poc-2026-12-21](https://github.com/mmaitre314/az-sf/releases/tag/swa-poc-2026-12-21) keeps both, and [docs/06](06-static-web-apps-poc.md#bring-it-back) says how to bring the proof of concept back.
- [ ] **Report two Static Web Apps problems to Microsoft,** if you want them fixed. You.
  - The AzureAccessToken policy's misleading errors. On a computer with the Azure CLI, run [the repro](https://github.com/mmaitre314/az-sf/blob/swa-poc-2026-12-21/poc/swa/repro-azure-access-token-500.sh) from the repository's folder, and send Microsoft its output. It creates a site and an identity of its own, and deletes them.

    ```bash
    git fetch origin tag swa-poc-2026-12-21
    ```

    ```bash
    AZURE_RESOURCE_GROUP=<resource-group> CAPTURE=1 bash <(git show swa-poc-2026-12-21:poc/swa/repro-azure-access-token-500.sh)
    ```

  - The route rule that Microsoft documents for blocking a built-in sign-in provider only matches the path in lower case. So `/.auth/login/GitHub` still leads to GitHub's sign-in. This shows it, with `<site>` replaced by the dashboard's address:

    ```bash
    for p in github GitHub; do curl -sS -o /dev/null -w "$p: %{http_code} %{redirect_url}\n" "https://<site>/.auth/login/$p"; done
    ```

## Access to Azure and GitHub

- [x] **Set up GitHub.** Done on 2026-12-22: you ran [setup-github.sh](../factory/setup-github.sh), without a warning. Strangers can't change main anymore, or open pull requests or issues, which addresses threats 22 to 24 in [docs/07](07-static-web-apps-threat-model.md#threats). Claude then read the rule on main back, pushed to main under it, and ran the first deploy from GitHub.
- [ ] **Delete the repository's secret `SWA_POC_CLIENT_ID`.** You, any time: only the proof of concept used it. Keep `AZURE_TENANT_ID`, which the workflows use.
- [ ] **Give Claude's service principal less than Owner.** You. This addresses threats 4, 12, 14 and 18 in docs/07.
  - Replace its Owner role on the resource group with Contributor. Add Role Based Access Control Administrator, with a condition that allows only the roles the templates assign. Claude can write the condition.
  - Contributor can't create custom roles or assign policies. So:
    - you'd create the publisher role in [infra/dashboard.bicep](../infra/dashboard.bicep) yourself, once;
    - the deny policies would have to come out of [infra/main.bicep](../infra/main.bicep) and stay only on the subscription, where two of the four are already (next item).
  - Contributor can still rewrite federated credentials and read the deployment token. So add activity log alerts for:
    - changes to federated credentials;
    - role assignments;
    - changes to Logic Apps;
    - `listSecrets` and `resetapikey` calls on the site.

    Claude can write them in Bicep, with your email address passed in when you deploy rather than kept in the repo. Deploy them yourself to another resource group, so Claude's service principal can't remove them.
- [ ] **Move the last two key-blocking policies up to the subscription.** You.
  - The policies that deny keys on AI Services, AI Search and storage accounts are on the subscription already, where Claude's service principal can't remove them. The ones for Log Analytics workspaces and Application Insights are only on the resource group.
  - First check that no workspace or Application Insights resource elsewhere in the subscription still takes data sent with a key. The policies would block changes to it.

    ```bash
    az policy assignment create --name deny-log-keys --display-name "Deny shared keys on Log Analytics workspaces" --policy e15effd4-2278-4c65-a0da-4d6f6d1890e2 --params '{"effect":{"value":"Deny"}}' --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID"
    ```

    ```bash
    az policy assignment create --name deny-app-insights-keys --display-name "Deny instrumentation key ingestion on Application Insights" --policy 199d5677-e4d9-4264-9465-efe1839c06bd --params '{"effect":{"value":"Deny"}}' --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID" --not-scopes "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/$AZURE_RESOURCE_GROUP/providers/Microsoft.Insights/components/factory-dashboard-insights"
    ```

  - The second one leaves out the dashboard page's Application Insights, as main.bicep does.
- [ ] **Check what Claude can't see from here.** You:
  - the tokens and apps that can act as you, in your GitHub account's settings, under Applications and Developer settings. Each one that can write to this repository can change main;
  - that the fine-grained GitHub token you made on 2026-12-13, to switch the proof of concept's deploy policy, is deleted, unless it has expired.

## The factory

- [x] **Start the worker's first live run.** Done on 2026-12-22, by you, on [#2](https://github.com/mmaitre314/az-sf/issues/2). Its [draft pull request](https://github.com/mmaitre314/az-sf/pull/6) was open in under five minutes, for 26 cents. [docs/05](05-worker-pool-and-dashboard.md#the-live-runs) has the details.
- [x] **Merge the worker's first pull request, and have it do the next three issues.** Done on 2026-12-22, by Claude, once you said so. It opened a pull request for each, for $3.20 together: one was right as it was, two needed a fix, and one wasn't usable, so Claude wrote that change. [docs/05](05-worker-pool-and-dashboard.md#the-live-runs) has the details.
- [x] **Show each run's agent log on the dashboard,** [#9](https://github.com/mmaitre314/az-sf/issues/9). Done on 2026-12-22, by Claude, once you chose Log Analytics for the logs. It also follows a run while it goes on.
- [x] **Show how far each run has come,** [#12](https://github.com/mmaitre314/az-sf/issues/12): the stages that are done and the ones to come, which depend on the kind of run. Done on 2026-12-23, by the worker and Claude, once you said so. It took five issues, and the list of runs now also updates itself. A new kind of run brings its own stages, and the page shows them as they come.
- [x] **Have a worker reproduce reports in Azure, and keep its logs there,** [#11](https://github.com/mmaitre314/az-sf/issues/11). Done on 2026-12-23, by Claude, once you said so. A made-up report became a failing test in about a minute, for a cent, and nothing of it got to GitHub ([docs/08](08-workers-and-trust.md#what-keeps-a-report-out-of-github)).
- [ ] **Get ready for real reports,** such as vulnerability reports from strangers. That's what the factory is for, as you said on 2026-12-22. [docs/08](08-workers-and-trust.md#next) has the design and the steps.
  - You decide where the reports arrive, where their fixes go and which code they're about. It can't be this repository, where everything is public.
  - You also decide whether to turn off web search for the whole subscription.
  - Claude adds triage, and measures it and the new worker on 20 or so made-up reports. That needs none of your decisions, only your go-ahead.
- [ ] **Measure the worker on 10–20 real issues,** while it works on the factory itself.
  - Note what each run shows about the factory's design: that's what those issues are for.
  - Record the pass rate, the cost per merged pull request, and how much fixing each one needed. Nine are done, and in [docs/05](05-worker-pool-and-dashboard.md#the-live-runs): eight got merged, for $1.25 each. One of those was right as it was, and Claude changed the other seven.
  - This answers an open question in the [README](../README.md#open-questions), and is step 3 in [docs/03](03-gpt-oss-120b.md#next-steps).
- [ ] **Find out how much a stronger model would help.** Optional, since the factory's own code mostly serves to test its design. Have one do #3 and #4 again from where the worker started, and compare the changes. You choose the model, and Claude does the rest:
  - Claude, on your plan;
  - or Qwen 3.8 27B, for a night on a CPU, or on a GPU once Microsoft gives you quota ([docs/03](03-gpt-oss-120b.md#other-options)).
- [x] **Have models review the worker's pull requests.** Done on 2026-12-23, by Claude, once you said so. Two models review each change five times before the pull request opens, and a fresh agent proves or refutes each problem that they find. In the end, the factory puts back what the agents changed in older tests without need. [docs/08](08-workers-and-trust.md#on-real-changes) has the tests behind that, on the worker's first four changes.
- [ ] **Catch new tests that pass by luck.** One that the worker wrote for #10 fails in most runs of the same code, and passed just when it counted ([docs/08](08-workers-and-trust.md#who-acts-on-what-they-find)). So the checks should run each test that a change adds several times. That's small enough to be the worker's next issue, which Claude can write when you say so.
- [ ] **Run the checks on GitHub after each push to main,** the way the worker does: on the same machine image, as its agent's user. Claude, when you say so. The worker stops at once if main's own checks fail, and today you'd only find out from its next run. On 2026-12-22, one of the tests failed when the worker's agent ran it, and nowhere else.
- [ ] **Build a planning skill** that splits a goal into small issues with tests. Claude, when you say so.
- [ ] **Answer the README's other open questions.** You:
  - In Cost Management, check that the model's charges come out of the Visual Studio credit.
  - Choose between Claude Pro and Max.

## Each time you upgrade

- **The worker's tools** are pinned in [factory/install-tools.sh](../factory/install-tools.sh): Codex 0.177.3, Playwright 1.63.0 and Bicep 0.49.2. [evals/codex-smoke/run.sh](../evals/codex-smoke/run.sh) pins the same Codex. The shim depends on that version's behavior, so run the [smoke test](../evals/codex-smoke/README.md) before you move: 4 minutes and 5 cents.
- **The model** is version 1 of gpt-oss-120b, in [infra/main.bicep](../infra/main.bicep). Azure has versions 2 to 4 too, and version 4 does no better ([docs/04](04-codex-on-azure.md#what-it-means-for-the-factory)). Run the smoke test when you change it.
- **The second reviewer,** gpt-4.1-mini, retires on 2027-04-14. Before that, choose another model that isn't from gpt-oss-120b's family, in infra/main.bicep and [factory/review.py](../factory/review.py). West US 2, where the rest is, didn't offer gpt-4.1-mini, so it has an account in West US 3.
- **The dashboard's deploy** makes the calls of Microsoft's deployment client itself, in [deploy.py](../dashboard/deploy.py). There's nothing to upgrade, but Microsoft doesn't document those calls. If deploys fail day after day, compare them with what a newer client sends: [docs/06](06-static-web-apps-poc.md#without-microsofts-client) has the calls, and how to go back to the client.
- **MSAL,** which signs you in to the dashboard, is copied into the repository at version 5.31.2. [Its README](../dashboard/site/vendor/README.md) says how to update it. Look when Microsoft announces a security fix.

## Open questions that need nothing yet

See [docs/06](06-static-web-apps-poc.md#what-isnt-verified) and [docs/07](07-static-web-apps-threat-model.md#what-isnt-covered-or-verified).
