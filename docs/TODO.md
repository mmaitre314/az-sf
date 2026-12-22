# To-do

What's left to do on the factory and its experiments. It was gathered on 2026-12-21 from the chat that built notes 03 to 07, checked against Azure and GitHub that day, and updated when the new [dashboard](../dashboard/README.md) was deployed, and on 2026-12-22, when its deploys stopped waiting for an approval.

**You** means the repository's owner. **Claude** means a Claude Code session in the cloud environment, which does its part when you ask. Tick an item off when it's done.

## The dashboard

The first three come next, in this order. [dashboard/README.md](../dashboard/README.md#set-it-up) has the commands. They don't wait for GitHub's setup, below: Claude has already uploaded the page from Azure, and until the sign-in is on, it says that it isn't set up.

- [ ] **Create the sign-in apps.** You, in Azure Cloud Shell: step 1.
- [ ] **Turn the sign-in on.** Claude, when you say that the apps are there: step 3.
- [ ] **Sign in from your phone.** You: step 5.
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

- [ ] **Set up GitHub.** You, once, in Azure Cloud Shell: step 2 of [dashboard/README.md](../dashboard/README.md#set-it-up). One script does it all:
  - it keeps strangers out, which addresses threats 22 to 24 in [docs/07](07-static-web-apps-threat-model.md#threats);
  - it lets the page's deploys and the worker sign in to Azure. Until then, both fail;
  - it creates the worker's labels.
- [ ] **Check GitHub's setup.** Claude, when you say that the script has run:
  - read the rule on main back, and see that a push to main still goes through. If GitHub refuses it, you add the Claude app to the rule's bypass list;
  - start one deploy.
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
- [ ] **Limit new issues to people with write access,** since the repository is mostly for yourself. You, with GitHub's CLI. The REST API doesn't have this setting, so the command uses GraphQL. It prints `COLLABORATORS_ONLY` once it's set, and the same command with `ALL` undoes it.

  ```bash
  gh api graphql -f id="$(gh api repos/mmaitre314/az-sf --jq .node_id)" -f query='
    mutation($id: ID!) {
      updateRepository(input: {repositoryId: $id, issueCreationPolicy: COLLABORATORS_ONLY}) {
        repository { issueCreationPolicy }
      }
    }' --jq .data.updateRepository.repository.issueCreationPolicy
  ```

  Strangers can still comment on the issues that exist. GitHub's interaction limits stop that too, but last six months at most, and GitHub doesn't say whether they'd stop the worker's own comments.
- [ ] **Check what Claude can't see from here.** You:
  - the tokens and apps that can act as you, in your GitHub account's settings, under Applications and Developer settings. Each one that can write to this repository can change main;
  - that the fine-grained GitHub token you made on 2026-12-13, to switch the proof of concept's deploy policy, is deleted, unless it has expired.

## The factory

- [ ] **Start the worker's first live run,** once GitHub is set up.
  - Claude, when you say so, first rewrites its issues, [#2](https://github.com/mmaitre314/az-sf/issues/2), [#3](https://github.com/mmaitre314/az-sf/issues/3), [#4](https://github.com/mmaitre314/az-sf/issues/4) and [#5](https://github.com/mmaitre314/az-sf/issues/5). They describe changes to the old dashboard's Python file.
  - It also has the worker install Playwright. Without it, [checks.sh](../factory/checks.sh) skips the dashboard's test, and the worker's changes to the page would go untested.
  - You then label #2, the smallest, `factory:ready`.
  - Watch whether its pull request opens. GitHub lets only people with write access open one, and doesn't say whether a workflow's token counts. If it doesn't, the worker comments with a link to its branch, and you open the pull request yourself.
- [ ] **Measure the worker on 10–20 real issues.**
  - Record the pass rate, the cost per merged pull request, and how much fixing each one needed.
  - This answers an open question in the [README](../README.md#open-questions), and is step 3 in [docs/03](03-gpt-oss-120b.md#next-steps).
- [ ] **Build what comes next,** from [docs/05](05-worker-pool-and-dashboard.md#next):
  - a planning skill that splits a goal into small issues with tests;
  - a gpt-oss-120b reviewer for the draft pull requests;
  - more workers, once one has a known pass rate.
- [ ] **Answer the README's other open questions.** You:
  - In Cost Management, check that the model's charges come out of the Visual Studio credit.
  - Choose between Claude Pro and Max.

## Each time you upgrade

- **Codex** is pinned to 0.177.3 in [factory/worker.sh](../factory/worker.sh) and [evals/codex-smoke/run.sh](../evals/codex-smoke/run.sh). The shim depends on that version's behavior, so run the smoke test before you move.
- **The Static Web Apps deploy client** is pinned by digest in [.github/workflows/dashboard.yml](../.github/workflows/dashboard.yml), since 2026-12-21.
  - Its comment says how to move to a newer one.
  - Look every few months, since a newer client may fix something.
- **MSAL,** which signs you in to the dashboard, is copied into the repository at version 5.31.2. [Its README](../dashboard/site/vendor/README.md) says how to update it. Look when Microsoft announces a security fix.

## Open questions that need nothing yet

See [docs/06](06-static-web-apps-poc.md#what-isnt-verified) and [docs/07](07-static-web-apps-threat-model.md#what-isnt-covered-or-verified).
