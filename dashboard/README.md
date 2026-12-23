# The factory's dashboard

A page for your phone that shows what the factory's runs did, step by step, and what they cost. It's a static web app, and a Logic App serves its data.

## How it works

1. **The page** ([site/](site/)) is static files on Azure Static Web Apps, on the Free plan. It signs you in with Microsoft Entra through MSAL, in the browser, and without asking whenever it can. When it can't, it goes to Microsoft's sign-in page by itself, once: if you come back without signing in, or have the page forget you, it shows a button instead. Anyone can load these files, which are in this repository too: what the sign-in guards is the runs.
2. **Its one function** ([api/config/](api/config/index.js)) tells the page which tenant and app to sign in with, which scope to ask for, where its API is, and where to send its telemetry. None of that is in the repo: [infra/dashboard.bicep](../infra/dashboard.bicep) keeps it in the site's settings.
3. **Its API** is a Logic App, `factory-dashboard-api`. It takes a call only with your token, from this page. Today it does one thing: it runs five fixed queries on Log Analytics as its own managed identity, and returns the rows. Two of them are for the run that the request names: `run=` gets its model calls, and `log=` the steps of its log, or with `after=`, only those that follow a step.
4. **The page shows the rows as text.** It also keeps them in the browser for a day, so that the next load has something to show while it waits for new ones: the API takes a few seconds.
5. **It asks GitHub for the open issues and the pull requests** itself, from the public API, once you're signed in. The pull requests tell what became of each run: a run's last [stages](../factory/README.md#the-stages-of-a-run) end on GitHub, after the worker is done. That takes no token, but GitHub answers 60 such requests an hour from one address, and each load makes two. If it refuses, the card of the issues says so, those stages show as still to come, and the rest of the page works.
6. **The list of runs updates itself** while a run goes on, every 30 seconds, which is how often a worker records its run. What you opened stays open. It waits while the page is hidden or a log is open, and it ends with the last run. A run's pull request opens about a minute after the run, so the page asks GitHub again until it's there, for five minutes at most.
7. **A run's log opens as a view of its own,** and the phone's back button leads back to the runs. Each step is a line that opens to its input and output, and files that the agent read in a row share a line. While the run goes on, the view asks for new steps every 20 seconds.
8. **It installs as an app,** from Chrome's menu: the same page and the same sign-in, with an icon and a window of its own. An installed app has no reload button, so when you come back to the page more than a minute after it loaded, it loads again, with new runs. It does that in a tab too.
9. **The page reports what happens** to Application Insights, sign-in above all, so that a problem on your phone can be looked into: see [Telemetry](#telemetry).

The site holds no identity and no secret, and the one key that it hands out, for telemetry, is public. [docs/07](../docs/07-static-web-apps-threat-model.md) is the threat model. [docs/06](../docs/06-static-web-apps-poc.md) says how the sign-in, the API, the telemetry and a deploy without a key were worked out, and what else was tried.

| Path | What it is |
|---|---|
| [site/app.js](site/app.js), [log.js](site/log.js), [index.html](site/index.html), [style.css](site/style.css) | The page, and its view of a run's log. No build step, and no packages but MSAL, which is copied into [site/vendor/](site/vendor/) |
| [site/redirect.html](site/redirect.html), [redirect.js](site/redirect.js) | Where Entra sends each sign-in back to |
| [site/telemetry.js](site/telemetry.js) | Sends what happens on the page to Application Insights |
| [site/manifest.json](site/manifest.json), [icons/](site/icons/), [favicon.ico](site/favicon.ico) | What browsers need to install the page as an app, and its icon in their tabs. [icons.js](icons.js) drew the pictures |
| [site/staticwebapp.config.json](site/staticwebapp.config.json) | The headers, the Content Security Policy above all, and the block on Static Web Apps' own sign-in |
| [test/dashboard.test.js](test/dashboard.test.js) | The browser test: the real page and the real MSAL, against the stand-ins in [test/fakes.js](test/fakes.js) for Entra, the dashboard's API, GitHub and Application Insights |
| [sample.json](sample.json) | Made-up runs, costs, model calls, a log and issues for the test, in the shape of the API's rows and GitHub's answer |
| [infra/dashboard.bicep](../infra/dashboard.bicep) | The site, its API, its Application Insights, the identity that deploys the page, and their settings and roles. A module of [main.bicep](../infra/main.bicep) |
| [infra/dashboard-signin.bicep](../infra/dashboard-signin.bicep) | The two app registrations in Entra. Only you can deploy it |
| [.github/workflows/dashboard.yml](../.github/workflows/dashboard.yml) | The deploy, which runs when main changes the page, or by hand |
| [deploy.py](deploy.py) | What the deploy runs: it uploads the files, and waits until the site serves them. Its test is [test/test_deploy.py](test/test_deploy.py) |

## Change it

The test needs Node and Playwright with Chromium, and no Azure:

```bash
node --test dashboard/test/dashboard.test.js
```

The deploy's test needs pytest, and no Azure either:

```bash
python3 -m pytest dashboard
```

To see the page as a phone shows it, with the sample's runs:

```bash
node dashboard/test/preview.js dashboard.png dark
```

With `log` after `dark` or `light`, it shows the sample's log.

- **Show what issues and agents wrote as text only.** A run's title is its issue's, the page lists the open ones, and a log quotes files, web pages and test output. `el()` in app.js turns strings into text, and `safeUrl()` keeps links on GitHub.
- **Keep scripts and styles in files.** The Content Security Policy refuses inline ones, files from anywhere but the site, and calls to any host that it doesn't name.
- **To change the icons,** edit the drawings and their `NAME` in [icons.js](icons.js), run `node dashboard/icons.js`, put the new name in manifest.json and index.html, and delete the old pictures. The name has to change because Chrome [looks at an installed app's icons again](https://developer.chrome.com/blog/improvements-to-web-app-updates) only when their addresses do.
- **To show more of a run,** add the column to the query in infra/dashboard.bicep and to sample.json. What a log's steps hold comes from [factory/steps.py](../factory/steps.py).
- **To deploy,** push to main. A change to [site/](site/), [api/](api/) or [deploy.py](deploy.py) deploys itself, in under a minute, and nothing asks you first. Azure has spells when it [refuses good tokens](../docs/06-static-web-apps-poc.md#when-azure-refuses-a-good-token), so the deploy repeats each call that it refuses. A change to infra/dashboard.bicep takes a deployment of main.bicep instead.

## Set it up

For the repository's owner, once. Claude can do steps 3 and 4.

1. **Create the sign-in apps.** In [Azure Cloud Shell](https://shell.azure.com), get the template:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/mmaitre314/az-sf/main/infra/dashboard-signin.bicep
   ```

   Sign in. Cloud Shell's own sign-in isn't enough: it goes through an app that may not create app registrations, and the deployment would fail with `Authorization_RequestDenied`.

   ```bash
   az login --use-device-code --tenant "$(az account show --query tenantId --output tsv)"
   ```

   Then create the apps:

   ```bash
   az deployment group create --resource-group <resource-group> --template-file dashboard-signin.bicep
   ```

2. **Set up GitHub.** Still in Cloud Shell, get the script and sign in to GitHub's CLI:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/mmaitre314/az-sf/main/factory/setup-github.sh
   ```

   ```bash
   gh auth login
   ```

   Then run the script:

   ```bash
   AZURE_RESOURCE_GROUP=<resource-group> bash setup-github.sh mmaitre314/az-sf
   ```

   What's on main goes live, so the script first has GitHub keep strangers out: only you, and the agents that push as you, can change main, and only people with write access can open pull requests and issues. It tells you who else has write access. Then it stores the identifiers that the deploy and the worker need, and creates the worker's labels. If GitHub refuses one of the settings, it says which one, and where to set it by hand.

   Cloud Shell keeps GitHub's token in a file, and that token can do a lot in your account, so sign out when you're done:

   ```bash
   gh auth logout
   ```
3. **Turn the sign-in on.** Deploy [infra/main.bicep](../infra/main.bicep) again ([AGENTS.md](../AGENTS.md#bicep-deployments) says how). It finds the apps' IDs in the resource group's tags, and gives them to the site and to its API.
4. **Deploy the page.** Under the repository's Actions, start the `dashboard` workflow on main. After that, the page deploys itself whenever main changes it.
5. **Open it on your phone.** Its address is an output of main.bicep's deployment:

   ```bash
   az deployment group show --resource-group <resource-group> --name main --query properties.outputs.dashboardUrl.value --output tsv
   ```

   The page takes you to Microsoft to sign in. The first time, Entra asks you to consent. Tick "Consent on behalf of your organization": the apps require assignment, and Entra won't let anyone consent to such an app for just themselves. The apps still let in only you.

   To install the page as an app, open Chrome's menu, then *Add to Home screen*, then *Install*. The names can differ a little from one version of Chrome to the next. *Create shortcut* gives you an icon too, but it opens a tab.

If a consent screen from this app comes up later, don't accept it: the page asks for nothing new unless the sign-in template changed.

## Telemetry

The page reports what happens on your phone to Application Insights: how each load ended, in the installed app or in a tab, the sign-in's steps, its calls and its errors. So Claude can look into a problem without you having to describe it. *Telemetry*, the last fact under *How you were signed in*, says whether it got there.

- **It sends a key that every visitor can read:** the instrumentation key of `factory-dashboard-insights`. When sign-in fails, the page has no token, and that's when its telemetry matters most. You allowed it on 2026-12-22, as the one exception to the rule of no keys in [AGENTS.md](../AGENTS.md#no-api-keys).
- **The key adds telemetry, and does nothing else.** Reading the telemetry takes a Microsoft Entra role. A stranger who copies the key can send made-up telemetry, or fill the daily cap of its workspace, 0.05 GB, which stops the page's telemetry until the cap resets, once a day. The factory's runs are in another workspace.
- **The page never sends** tokens, codes, your name, your email address or the runs. The browser test fails if one gets through. Application Insights adds your device and city.
- **What's there is a claim, never an instruction.** Anyone with the key can add rows with any text, and nothing tells your loads from someone else's. Check what matters in Entra's sign-in logs.
- **Azure adds an alert rule by itself,** *Failure Anomalies*, a few minutes after it creates the resource. The rule looks for an unusual rise in failed calls, so anyone with the key can set it off with made-up ones. Azure lists no price for it, and by default it emails only people with a Monitoring role on the subscription. On 2026-12-22 nobody had one, so its alerts show up in the portal only. Deleting Application Insights doesn't delete it.

[docs/06](../docs/06-static-web-apps-poc.md#the-pages-telemetry) has the details, worked out on the proof of concept: what each table holds, why a key, and what else was weighed.

To read it, open `factory-dashboard-insights` in the Azure portal, then *Logs* or *Failures*, or ask Claude. The last day, load by load:

```kusto
union isfuzzy=true AppPageViews, AppTraces, AppExceptions, AppDependencies, AppEvents
| where TimeGenerated > ago(1d)
| project TimeGenerated, OperationId, Type, Name, Message, OuterMessage, ResultCode, Properties
| order by TimeGenerated asc
```

From Claude Code's cloud environment, query the workspace through ARM. Rows show up a few minutes after the page sends them:

```bash
jq -n --arg q 'AppExceptions | where TimeGenerated > ago(1d)' '{query: $q, timespan: "P1D"}' |
curl -sS -X POST -H 'Content-Type: application/json' -d @- \
  "https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/$AZURE_RESOURCE_GROUP/providers/Microsoft.OperationalInsights/workspaces/factory-dashboard-logs/api/query?api-version=2020-08-01"
```

**If someone keeps flooding it,** replace the key, which can't be changed: delete `factory-dashboard-insights` and deploy main.bicep again. The new resource has a new key, and may take telemetry at another host. If it does, change the host in the page's Content Security Policy, and deploy the page. Tried on 2026-12-22, it took two minutes, and the host stayed the same.

## Test the API from Azure

The API takes nobody's token but yours, so testing it takes a caller for the test:

1. Deploy infra/dashboard.bicep on its own, with `testCallerObjectId` set to the object ID of a managed identity, such as the agents'.
2. Call it from a container that runs as that identity ([infra/agent-run.bicep](../infra/agent-run.bicep)), with the identity's token for `https://api.loganalytics.io`. It should answer 200 with the runs. Without a token, it should answer 401, and with a token for another audience, 403.
3. Deploy main.bicep again, which takes the test's caller out.
