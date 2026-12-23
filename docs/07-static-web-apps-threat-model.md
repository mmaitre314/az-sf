# 07 · A threat model of the dashboard

**Question:** Which identities can act on the factory's [dashboard](../dashboard/README.md), how do they interact, and where is it weak?

Researched with Claude on 2026-12-21, first for the proof of concept in [docs/06](06-static-web-apps-poc.md), then for the dashboard that replaced it that day, from the repository and from Azure as they stood, and updated on 2026-12-22 for the dashboard's telemetry, for deploys that start from main without an approval, and for a deploy with the repository's own code. Roles, settings and the products' behavior change, so check them before relying on this.

## Short answer

- **There's no secret in the design, and one key, which is public.** The page is a public client that signs in with PKCE. GitHub deploys through a federated credential. The dashboard's API, a Logic App, takes a call only with an Entra token, has its signed URL turned off, and reads Log Analytics as its own managed identity. The page sends its telemetry with Application Insights' instrumentation key, which anyone who loads the page can read, so that it can report a sign-in that failed. Azure also gives every site a deployment token, which is a key, but nothing here reads or uses it.
- **The sign-in is tight.** Two app registrations, the page's and the factory API's, let in one person, you, from your tenant only. Global Administrators skip that check, but the dashboard's API also checks your object ID. The page's token is good for the factory's API alone, whose one Logic App so far, the dashboard's API, answers with what the dashboard shows.
- **The sign-in guards your data, not the page.** Anyone can load the page's files, which are public on GitHub anyway, and call `/api/config`, which gives out identifiers and the telemetry key, but no secret. The page takes a stranger to Microsoft's sign-in page, as it does you, and Entra turns them away. That redirect is a convenience, not the lock: the lock is the check that the dashboard's API makes on every call. Static Web Apps could lock the files as well: [Recommendations](#recommendations) says why it doesn't.
- **The risk sits in what the site serves.** Any code on the site's address can get a token as you, the way the page does: MSAL keeps your tokens in the browser, for that address. That token gets what the factory API's Logic Apps return, today the dashboard's runs and costs, and nothing else. Each one lasts [60 to 90 minutes](https://learn.microsoft.com/entra/identity-platform/access-tokens#token-lifetime), and the refresh token renews it for 24 hours. So whoever can change the site's files can see what the dashboard shows, change what you see, or put a consent screen for more in front of you, the next time you open the page.
- **So the guard is on main.** A push to main that changes the page deploys it, and nothing asks you first. You accepted that on 2026-12-22, because the page's token gets only what the dashboard shows. What has to hold is that nobody else can change main or start a workflow:
  - Pushing, labeling an issue and starting a workflow all take write access. On a personal repository only you have it, unless you invite someone. A rule on main also refuses every update but yours, and those of the agents that push as you.
  - A stranger's pull request could bring its own workflow, so only people with write access can open one. Azure wouldn't trust that workflow in any case: the identity that uploads the files trusts jobs on main only.
  - The factory's worker starts only on your label, and takes only issues that you wrote. Only people with write access can open new ones.
- **Two ways around that are left,** both through Claude Code:
  - A session pushes as you. If something it reads misleads it, what it pushes goes live.
  - Its service principal is Owner of the resource group. It can change whom the uploading identity trusts, or read the site's deployment token. So can any other Owner or Contributor, you among them.
- **Static Web Apps' own sign-in leads to nothing.** The site blocks it, but Azure matches the block in lower case only, so any Microsoft or GitHub account can still sign in through `/.auth/login/AAD` or `/.auth/login/GitHub`. Nothing on the site looks at that sign-in.
- **Text from issues and agents can't run in the page.** Run titles come from issues, and the page lists the open ones. The worker takes only yours, and the page would show a stranger's the same way: as text, like the agents' logs, which quote whatever an agent read, with links only to GitHub, under a strict Content Security Policy.
- **GitHub learns when you open the page.** To list the open issues, your browser asks GitHub's public API each time that the page loads with you signed in. It sends no token, but GitHub sees your IP address and the site's address.
- **Whoever can change the dashboard's API can change its queries,** which can read anything in factory-logs, or whom it lets in. That's Owners and Contributors of the resource group, who can read the workspace anyway.
- **Anyone can add to the page's telemetry, but reading it takes an Entra role.** The key adds telemetry to factory-dashboard-insights and does nothing else. A stranger can send made-up telemetry, to mislead whoever looks into a problem, or fill its workspace's daily cap of 0.05 GB, which stops the page's telemetry for the rest of the day and leaves factory-logs alone. The page sends no tokens or codes, and not your name or email address. See threats 19 to 21.
- **What would help most:**
  1. Give Claude Code's service principal less than Owner, and get alerted on the changes that matter.
  2. Keep your GitHub account safe, since everything on main trusts it.

  See [Recommendations](#recommendations).
- **Status:** all of this is in place since 2026-12-22, when you deployed the sign-in's app registrations and ran [factory/setup-github.sh](../factory/setup-github.sh). The script puts the rule on main and the limits on pull requests and issues.

## What's worth protecting

| Asset | Why it matters |
|---|---|
| Your tokens | The page holds an access token for the factory's API, as you, and a refresh token that renews it. They get what the API's Logic Apps return, today the dashboard's data, and nothing else, unless you consent to more |
| What the site serves | Code on the site's address can get those tokens, and it decides what you see |
| The dashboard's API | Its managed identity can read all of factory-logs, and its workflow decides which queries run and whose tokens it takes |
| The factory's run data | Runs, costs and outcomes. It's not very sensitive, but its integrity matters, because the page shows it. Your browser keeps the last answer for a day |
| The page's telemetry | What happens when you use the page, sign-in above all, in factory-dashboard-logs. Its value is in being true: Claude reads it to look into problems |
| The Azure resources | The site and its settings, the dashboard's API, the deployer identity and what it trusts, and the role assignments |
| Identifiers | The tenant ID, the page's client ID, the factory API's scope, and the address of the dashboard's API, which `/api/config` gives anyone once sign-in is set up. They aren't credentials. And the connection string of the page's Application Insights, which it gives anyone all the time: its instrumentation key adds telemetry |

## Identities

| Identity | Kind | Proves itself with | Can | Can't |
|---|---|---|---|---|
| You | Entra user, and the repository's owner on GitHub | Your sign-ins to both | Manage everything in the subscription, as Owner. Sign in to the page and call its API: you're the only user the apps let in, Global Administrators aside, and the one that the API names. Administer the repository, change main, and start its workflows | |
| The page, in your browser | MSAL, as a public client | An authorization code with PKCE, as you | Call the factory API's Logic Apps as you: today, the dashboard's API | Get a token for another API, or another permission, without a new consent screen: it asks only for the factory API's `.default`, which gets what you granted, and sign-in |
| The page's app registration | Entra app registration, for a single-page app | Nothing: a public client has no secret | Let Entra issue the page tokens, for you, within what you've consented to. It declares what the page asks for, but that list doesn't stop a page from asking for more | Let anyone else in: it requires assignment, and only you are assigned. Global Administrators skip that check. Whoever owns this app or the API's, or administers the tenant's apps, can change that. The template makes you the owner of both |
| The factory API's app registration | Entra app registration, with one permission, `access_as_user` | Nothing: it only names the API | Be the audience of the page's tokens, for every Logic App that serves the page | Have tokens issued for anyone but you and Global Administrators: it requires assignment too |
| The dashboard's API (factory-dashboard-api) | Logic App on the Consumption plan, with a system-assigned managed identity | Its managed identity's token, to Log Analytics. Callers prove themselves to it with an Entra token | Read factory-logs, as Log Analytics Reader, and run the dashboard's five queries for a caller whose token matches its policy: your tenant, its audience, the page as the client, and your object ID | Take a call with a signed URL, which is off, or without a matching token. Read other workspaces |
| factory-dashboard-deployer | User-assigned managed identity | GitHub's ID token, through a federated credential | Upload to factory-dashboard and read it, through a custom role on that site only | Read the deployment token, change the site's settings, or touch anything else |
| The jobs on main: the deploy ([dashboard.yml](../.github/workflows/dashboard.yml)) and the worker ([factory-worker.yml](../.github/workflows/factory-worker.yml)) | GitHub Actions jobs | GitHub's ID token, with the subject `repo:mmaitre314@8584604/az-sf@1494268157:ref:refs/heads/main` | Sign in as the deployer or as factory-agents. Azure trusts each job on main as either, but each workflow uses its own | Do so from another branch: pull requests, forks, and a repository that takes this name later get tokens with other subjects. Give the worker's agent the token: it runs as another Linux user |
| Claude Code sessions | AI agents in Anthropic's cloud | The environment's proxy, which holds Azure credentials, and your GitHub connection | Push to main as you, which deploys the page, start workflows, and deploy Bicep through ARM | See the service principal's credential. Change the repository's settings, its rules or its secrets, which their GitHub access doesn't cover |
| Claude Code's service principal | Entra service principal | A credential that only the proxy holds | Everything in the resource group, as Owner, and read model quotas | Create app registrations (it has no Microsoft Graph rights), or change anything outside the resource group |
| factory-agents | User-assigned managed identity | GitHub's ID token, for jobs on main | Call the models, and write runs to Log Analytics through the data collection rule | Read Log Analytics, or deploy the site |
| factory-dashboard-insights | Application Insights, which writes to factory-dashboard-logs, a workspace of its own | Nothing: it has no identity. Callers prove nothing but the instrumentation key, which `/api/config` hands out | Take telemetry from anyone with the key, up to the workspace's daily cap | Give the key's holder anything back: reading the telemetry takes an Entra role |
| Strangers on GitHub | Anyone with a GitHub account | Their own account | Comment on issues, and fork the repository | Push, label an issue or start a workflow, which take write access. Open an issue or a pull request, since setup-github.sh ran |
| Visitors | Anyone | Nothing, or any Microsoft or GitHub account through `/.auth` | Load the files, call `/api/config`, reach the address of the dashboard's API, and send telemetry with the key | See your data: the API refuses them. Read the telemetry |
| Static Web Apps' built-in sign-in | Microsoft's own multi-tenant app | | Sign in any Microsoft account, and GitHub accounts, through a path in another case than the one the site blocks | Give the page a token for anything, or open anything: nothing on the site looks at it |

## How they interact

Who can reach what. Red marks what anyone can do or write. The arrows into the resource group box mean "everything in it".

```mermaid
flowchart LR
  classDef person fill:#e8f0fe,stroke:#1a73e8,color:#0b2e6b
  classDef identity fill:#fef7e0,stroke:#b06000,color:#4a2800
  classDef resource fill:#e6f4ea,stroke:#137333,color:#0d3d1f
  classDef untrusted fill:#fce8e6,stroke:#c5221f,color:#5c0b0a

  you(["You<br/>Owner of the subscription<br/>and of the repository"]):::person
  visitor(["Anyone on the internet"]):::untrusted

  subgraph cc["Claude Code's cloud environment"]
    claude(["Sessions: AI agents"]):::person
    proxy["Proxy that holds the<br/>service principal's credential"]:::identity
  end

  subgraph phone["Your phone's browser"]
    page["The page with MSAL<br/>holds tokens as you,<br/>and the last runs"]:::identity
  end

  subgraph gh["GitHub: public repository"]
    issues["Issues<br/>only you can open one,<br/>anyone can comment"]:::untrusted
    main["main branch<br/>only you can change it,<br/>and agents as you"]:::resource
    deployjob["Deploy job on main<br/>dashboard.yml"]:::identity
    workerjob["Worker job on main<br/>factory-worker.yml"]:::identity
  end

  subgraph entra["Microsoft Entra ID: your tenant"]
    app["Page's app<br/>public client, PKCE<br/>only you assigned"]:::identity
    apiapp["Factory API's app<br/>one permission, access_as_user<br/>only you assigned"]:::identity
    deployer["factory-dashboard-deployer<br/>managed identity"]:::identity
    agents["factory-agents<br/>managed identity"]:::identity
  end

  subgraph rg["Azure resource group"]
    site["factory-dashboard<br/>files, one function, settings,<br/>deployment token"]:::resource
    dashapi["factory-dashboard-api<br/>Logic App, managed identity"]:::resource
    logs["Log Analytics<br/>factory-logs"]:::resource
    insights["factory-dashboard-insights<br/>Application Insights,<br/>takes its key"]:::resource
    pagelogs["Log Analytics<br/>factory-dashboard-logs,<br/>daily cap"]:::resource
    tag["Tags with the apps'<br/>IDs and yours"]:::resource
  end

  you -->|"opens"| page
  you -->|"deploys the sign-in apps, once"| app
  you -->|"Owner"| rg
  you -->|"writes and labels"| issues
  app -.->|"IDs"| tag
  apiapp -.->|"IDs"| tag
  tag -.->|"the claims its policy checks"| dashapi
  page -->|"signs in as you,<br/>for the API's .default"| app
  page -->|"files, /api/config"| site
  page -->|"GET, with your token"| dashapi
  page -->|"telemetry, with the key"| insights
  page -->|"lists the open ones,<br/>without a token"| issues
  dashapi -->|"five fixed queries, two of them<br/>for the run that the page names,<br/>as its own identity"| logs
  insights --> pagelogs
  visitor -->|"comments only"| issues
  visitor -->|"files, /api/config, /.auth"| site
  visitor -->|"refused without your token"| dashapi
  visitor -->|"made-up telemetry,<br/>with the key"| insights
  claude -->|"pushes, as you"| main
  claude -->|"Azure calls"| proxy
  proxy -->|"Owner, as its service principal"| rg
  main -->|"a change to the page<br/>starts it"| deployjob
  deployjob -->|"GitHub ID token,<br/>for a job on main"| deployer
  deployer -->|"publish and read"| site
  issues -->|"only yours,<br/>once you label one"| workerjob
  workerjob -->|"GitHub ID token,<br/>for a job on main"| agents
  agents -->|"writes runs"| logs
```

Reading the runs from your phone, once the sign-in apps exist:

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant Page as The page with MSAL
  participant Site as factory-dashboard
  participant Entra as Microsoft Entra ID
  participant Api as Dashboard's API, a Logic App
  participant Logs as Log Analytics API
  participant GitHub as GitHub's public API
  participant Insights as Application Insights

  You->>Page: open the site
  Page->>Site: get the files, MSAL included, from the site only, as the CSP requires
  Page->>Site: GET /api/config
  Site-->>Page: tenant ID, the page's client ID, the factory API's scope,<br/>the dashboard API's address, and where to send telemetry, with the key
  Page->>Entra: authorize, with the client ID, a PKCE challenge, /redirect.html and the API's .default
  Note over Entra: Only you are assigned to the apps, so anyone<br/>else stops here, Global Administrators aside
  Entra-->>Page: authorization code, through /redirect.html
  Page->>Entra: the code and the PKCE verifier
  Entra-->>Page: access token for the factory's API, 60 to 90 minutes<br/>refresh token, 24 hours
  Note over Page: MSAL keeps both in localStorage,<br/>encrypted, under the site's address
  Page->>You: the last runs this account read, if less than a day old
  Page->>GitHub: which issues are open, without a token
  GitHub-->>Page: their titles, links and labels
  Page->>Api: GET, with the access token
  Note over Api: Issuer, audience, client and object ID<br/>must all match its policy
  Api->>Logs: its queries, as its own managed identity
  Logs-->>Api: runs and costs
  Api-->>Page: the rows
  Page->>You: tiles, issues, spend and runs, built as text
  You->>Page: open a run's model calls or its log
  Page->>Api: GET with the run's ID, and the access token
  Api-->>Page: that run's calls or steps too
  Page->>Insights: what happened, with the key,<br/>and without tokens, codes or your name
```

Deploying the page:

```mermaid
sequenceDiagram
  autonumber
  actor Starter as You or a Claude Code session
  participant GitHub as main on GitHub
  participant Job as Deploy job on main
  participant Entra as Microsoft Entra ID
  participant Graph as Azure Resource Graph
  participant Content as Static Web Apps content server

  Starter->>GitHub: push a change to the dashboard's<br/>site, api or deploy.py
  Note over GitHub: A rule refuses everyone<br/>but you, and agents as you
  GitHub->>Job: start dashboard.yml, with the repository's secrets
  Job->>Job: get GitHub's ID token<br/>repo:mmaitre314@8584604/az-sf@1494268157:ref:refs/heads/main
  Job->>Entra: trade it for the deployer's token
  Note over Entra: The federated credential on factory-dashboard-deployer<br/>must match the issuer, the subject and the audience
  Entra-->>Job: token for factory-dashboard-deployer
  Job->>Graph: find factory-dashboard's address
  Graph-->>Job: hostname, which the custom role's read right allows
  Job->>Content: deploy.py uploads files, config and function,<br/>with the token
  Note over Content: AzureAccessToken policy: the identity needs<br/>Microsoft.Web/staticSites/publish/action on the site
  Content-->>Job: Succeeded, and the site serves the new files<br/>with the headers that the config file asks for
```

## Paths to your token

Everything that leads to new code on the site's address leads to your token. That token gets only what the factory API's Logic Apps return, today what the dashboard shows, but the same code can also ask you to consent to more. Dashed arrows are blocked or narrowed today.

```mermaid
flowchart TB
  classDef goal fill:#fce8e6,stroke:#c5221f,color:#5c0b0a
  classDef step fill:#fef7e0,stroke:#b06000,color:#4a2800
  classDef entry fill:#f1f3f4,stroke:#5f6368,color:#202124

  goal["A token as you for the factory's API,<br/>or a consent screen that asks for more"]:::goal
  origin["Code running on the site's address<br/>asks MSAL for a token, as the page does"]:::step
  upload["New files on factory-dashboard"]:::step
  inject["Script injected into the page"]:::step
  mainrun["A push to main that<br/>changes the page, or<br/>another job on main"]:::step
  dtoken["The site's deployment token"]:::step
  rgowner["Owner or Contributor<br/>on the resource group"]:::step

  origin --> goal
  upload --> origin
  inject --> origin
  mainrun --> upload
  dtoken --> upload
  rgowner -->|"read it"| dtoken
  rgowner -->|"or change whom the deployer trusts"| upload

  you(["You"]):::entry --> mainrun
  session(["A Claude Code session,<br/>misled by what it reads"]):::entry -->|"pushes as you"| mainrun
  session -->|"its service principal is Owner"| rgowner
  pr(["A pull request you merge,<br/>such as the worker's"]):::entry --> mainrun
  stranger(["Anyone else on GitHub"]):::entry -.->|"blocked: can't push, label<br/>an issue, start a workflow<br/>or open a pull request"| mainrun
  stranger -.->|"blocked: can't open issues,<br/>which are shown as text,<br/>under a strict CSP"| inject
```

## Threats

By STRIDE category: spoofing, tampering, repudiation, information disclosure, denial of service and elevation of privilege.

| # | Category | Threat | What's in place | Risk left |
|---|---|---|---|---|
| 1 | Elevation, disclosure | New code on the site takes a token as you, or asks you for more than the page declares through your own app's consent screen | Only you, and the agents that push as you, can change main, whose jobs sign in as the deployer. Besides it, only Owners and Contributors of the resource group or the subscription, and the deployment token, can change the files. The deployer's role covers this one site. The token gets only what the factory API's Logic Apps return, today what the dashboard shows | **Low-medium.** Nothing reviews what goes to main, or asks you before a deploy. You accepted that on 2026-12-22. A consent screen for anything beyond the permissions the page declares is the sign to stop |
| 2 | Spoofing | A job other than dashboard.yml's signs in as the deployer | The subject names the repository by its IDs, and main. Tokens from pull requests, forks and other branches don't match | **Low.** Any job on main can, the worker's included, but the worker's agent can't read its job's token. A new workflow on main takes someone who can change main |
| 3 | Elevation | The deployment token deploys without Entra | Nothing reads it: [AGENTS.md](../AGENTS.md) forbids it. The activity log records each read, and shows none since the site was made on 2026-12-21 | **Low.** It never expires, so a copy would work until the next reset, unless the AzureAccessToken policy refuses it, which is untested |
| 4 | Tampering | A Claude Code session, misled by text it reads, changes the site, the deployer's trust or the roles | [AGENTS.md](../AGENTS.md) tells agents to treat what others write as data. The proxy keeps the credential out of the session. Owner covers one resource group only. With no Graph rights, it can't touch the sign-in apps | **Medium.** What it pushes to main goes live. As Owner, it can also assign any role in the group and rewrite any federated credential |
| 5 | Tampering | Someone else's code in the deploy job takes the deployer's token | There's little of it. The job runs one GitHub action, checkout, which is pinned to a commit, and then the repository's own [deploy.py](../dashboard/deploy.py), with no packages and no container image. Azure hands that script two addresses that each take one file for two minutes, and it never prints them | **Low.** GitHub's runner itself has to be trusted |
| 6 | Spoofing | Someone else signs in to the page's app, or gets a token for the factory's API | Single-tenant apps, assignment required, only you assigned, PKCE, and one exact redirect URI. Global Administrators skip the assignment check, but the dashboard's API checks your object ID | **Low.** Another Global Administrator can sign in to the page, which then shows nothing |
| 7 | Spoofing | Any Microsoft or GitHub account signs in through Static Web Apps' built-in sign-in | Both providers' routes answer 404 in lower case, and nothing on the site looks at that sign-in | **Low.** Other casings still lead to the provider ([docs/06](06-static-web-apps-poc.md#on-the-site)) |
| 8 | Tampering, disclosure | Script injected through what issues and logs hold: the runs' titles, the list of open issues, and what an agent wrote, or read somewhere | Only people with write access can open an issue, and the worker takes only yours. The page builds its HTML from text only, links only to `https://github.com/`, and its CSP allows only the site's own scripts, styles and pictures | **Low.** The CSP can't stop injected script from sending data out: the Logic Apps host it allows runs other people's Logic Apps too, the Application Insights host takes telemetry for other people's resources, and GitHub's API takes posts from anyone who has a token there. Keeping script out is what counts |
| 9 | Disclosure | `/api/config` shows identifiers | The IDs aren't credentials, and the address of the dashboard's API takes a call only with a matching token. It shows none of them until all four are set. The instrumentation key it always shows: threats 19 and 20 | **Low** |
| 10 | Tampering | The resource group's tags point the page at another app, or the dashboard's API at another caller | Writing tags takes a role that could change the site's settings and the Logic App directly, and nobody has Tag Contributor | **Low** |
| 11 | Denial of service | Traffic uses up the Free plan's bandwidth | The Free plan can't run up a bill | **Low.** The dashboard would go dark |
| 12 | Repudiation | Changes go unnoticed | The ARM activity log (90 days), Entra's sign-in logs (7 days on Entra ID Free, 30 with P1) and the public Actions logs | **Medium.** Nothing alerts |
| 13 | Disclosure | Someone takes your unlocked phone, or copies the browser's storage | Access tokens last 60 to 90 minutes, and get only what the factory API's Logic Apps return, today what the dashboard shows. The refresh token lasts 24 hours, and can't renew itself past that. MSAL encrypts both with a key that goes when the browser session ends. The last runs stay a day, unencrypted | **Low.** It depends on how your phone is locked. *Forget my tokens and runs in this browser* clears both, for Chrome and for the app installed from it, which share them. But while your session with Microsoft lasts, opening the page again signs you in |
| 14 | Tampering, elevation | Someone changes the dashboard's API: its queries, which can read anything in factory-logs, its policy, or its identity's role | Changing a Logic App takes Owner or Contributor on the resource group, who can read the workspace anyway. Its identity is Log Analytics Reader on factory-logs only | **Low-medium.** The same people as threat 4, a misled Claude Code session among them. Nothing alerts |
| 15 | Spoofing | A call to the dashboard's API with a signed URL, or with a token from another app, user or tenant | Signed URLs are off. The policy compares the issuer, the audience, the client app and your object ID. Not the permissions: the client app has no secret, so all its tokens are a person's. From Azure, no token got 401, and a token for another audience 403 | **Low** |
| 16 | Denial of service | Someone calls the dashboard's API in a loop, to run up the bill or hit its limits | Calls without a matching token are refused before the workflow runs | **Low.** Whether Logic Apps bills the refusals is unknown. Past the free allowance, each built-in operation costs a fraction of a cent |
| 17 | Disclosure | The run history of the dashboard's API keeps each answer | It keeps no token. Reading it takes read access to the Logic App's runs | **Low.** Readers of the resource group can see the runs and costs there for 90 days |
| 18 | Elevation, disclosure | The dashboard's API grows, or another Logic App joins it behind the factory's API. Every token of the page can then do more too, a stolen one included | Each is a change to the Bicep, by the same people as threat 14, and takes the same policy. The page asks for `.default`, so it needs no new consent, which also means no consent screen to warn you | **Low today,** with one API, which reads. It grows with each API, and most with one that writes |
| 19 | Spoofing, tampering | Someone sends made-up telemetry with the key, to hide a problem or invent one, to set off the alert rule that Azure adds, or to put instructions in front of the agent that reads it | The key writes to the page's own resource only. [dashboard/README.md](../dashboard/README.md#telemetry) says to treat what's there as a claim, never as an instruction, and to check what matters in Entra's sign-in logs | **Low-medium.** Nothing tells your loads from someone else's: the session and user IDs are random, and a stranger can send any. A misled agent is threat 4 |
| 20 | Denial of service | Someone floods Application Insights with the key, to run up the bill or blind the telemetry | A workspace of its own with a daily cap of 0.05 GB, so a flood stops only the page's telemetry, for the rest of the day, for about ten cents. The page itself sends 100 events a load at most | **Low.** Microsoft says that the cap isn't exact: how much more gets through is unknown, and billed. A flood that comes back day after day blinds the telemetry until the resource is replaced, which gives it a new key |
| 21 | Disclosure | The telemetry carries your tokens, codes or personal details to a place that more people can read | telemetry.js sends no token, code, query string, name or object ID, and replaces what looks like a token or an email address. The browser test fails if one gets through. Reading the telemetry takes an Entra role | **Low.** A new kind of secret could slip past the patterns. Application Insights adds your device and your city, which it works out from an IP address that it doesn't keep |
| 22 | Elevation | A stranger starts a workflow | The workflows start only on a push to main, on a label or by hand, which all take write access, and [a test](../factory/tests/test_workflows.py) fails on any other trigger. A pull request can bring its own workflow, so only people with write access can open one. If you let others, their workflows wait for your approval, and get neither the repository's secrets nor a token that Azure trusts | **Low,** since setup-github.sh ran |
| 23 | Tampering, elevation | A stranger's issue puts an agent to work, or its author changes it after you've read it | Only people with write access can open an issue, since setup-github.sh ran. In any case, the worker starts only when you label an issue or start it by hand, and only on an issue that you wrote. The workflow checks a label and its issue before the job starts, and the job checks the author again, which covers starts by hand. It doesn't give the agent the comments. AGENTS.md tells Claude Code sessions to work only on your issues | **Low** for the worker. **Low-medium** for a Claude Code session: strangers can still comment on issues, and only that instruction keeps it from acting on what they write, as in threat 4 |
| 24 | Spoofing, tampering | Someone else changes main: a collaborator, a workflow, an app, or whoever gets into your GitHub account | The rule on main lets only the repository's admin role update it, which is you alone, and refuses workflows' tokens. setup-github.sh lists who else has write access, and which deploy keys do | **Low-medium.** Your account is what's left to guard, with its tokens and the apps that act as you |
| 25 | Denial of service | Someone, or an agent that runs away, uses up the month's credit | The subscription's [spending limit](https://learn.microsoft.com/azure/cost-management-billing/manage/spending-limit) is on, so there's no bill past the credit, not even for threats 16 and 20. The worker's agent stops after 200 model calls or 30 minutes, and those that act on the reviews after 40 more minutes | **Accepted** on 2026-12-22. Everything in the subscription would stop until the next month, the dashboard included |
| 26 | Tampering | A mistake in staticwebapp.config.json turns off the Content Security Policy and the block on the built-in sign-in: Azure runs the site without a file that it can't read, and [says nothing](06-static-web-apps-poc.md#when-azure-cant-read-the-config-file) | The browser test pins the file's routes and policy. The deploy fails if the site doesn't send the file's headers | **Low.** After a push that skipped the checks, the site would run without them until the next deploy |
| 27 | Disclosure | GitHub learns when you open the page, from which IP address, and the site's address | The page asks GitHub for the open issues only once you're signed in, without a token or anything about you, and the site's `Referrer-Policy` holds back the page's address. But browsers name the site in such a request's `Origin` header | **Low.** The repository is yours, so GitHub knows you already |
| 28 | Tampering, disclosure | A request to the dashboard's API carries a query of its own, to read more than one run's calls or log: in the run's ID, or in the number of the step to read on from | The API turns both into base64 before it puts them into the query, so nothing in them can end the string that they're in, and it makes a number of the second. None of 17 attempts from Azure got a call out of it, among them IDs that end the string, that hold Logic Apps' own syntax, and two at once, nor did the ones on the log. And a caller needs your token first | **Low** |

## Recommendations

In order of value for the effort:

1. **Run [factory/setup-github.sh](../factory/setup-github.sh).** Done on 2026-12-22. It has GitHub enforce what this note counts on: the rule on main, pull requests and issues from people with write access only, and your approval for workflows from forks. It also lists who else has write access. This addresses threats 1 and 22 to 24. Run it again if you change one of those settings, or invite someone.
2. **Narrow Claude Code's service principal, and watch it.** The rule on main guards the deploy, and this guards the way around it. It addresses threats 4, 12, 14 and 18.
   - Replace Owner with Contributor, plus Role Based Access Control Administrator limited by a condition to the roles that the templates assign. It then can't give anyone else a role. Creating the custom publisher role would be yours to do, once, like the sign-in apps.
   - Contributor can still rewrite federated credentials, change the dashboard's API and read the deployment token. So set activity log alerts on federated credential changes, role assignments, Logic Apps created or changed in the resource group, and `listSecrets` and `resetapikey` calls to the site.
3. **Keep your GitHub account safe.** Sign in to it with a passkey, and remove the tokens and apps that you don't use: each one that can write to this repository can change main as you. This addresses threat 24.
4. **Reset the deployment token** if the activity log shows a `listSecrets` call on the site that you can't explain. This addresses threat 3.
5. **Replace the page's Application Insights resource** if someone floods it day after day. That gives it a new key: [dashboard/README.md](../dashboard/README.md#telemetry) says how. This addresses threat 20.

Three more things are possible, and this note doesn't recommend them:

- **Require pull requests on main.** Claude Code commits to main directly by design.
- **Stop strangers from commenting on issues,** with GitHub's [interaction limits](https://docs.github.com/en/communities/moderating-comments-and-conversations/limiting-interactions-in-your-repository). They last six months at most, and GitHub doesn't say whether they'd stop the worker's own comments.
- **Lock the whole site behind Static Web Apps' own sign-in,** with a [route rule](https://learn.microsoft.com/azure/static-web-apps/authentication-authorization) that asks for a role on every file. Strangers would then get nothing from the site, not even the identifiers and the telemetry key in `/api/config` (threats 9, 19 and 20). But the files are public on GitHub, and the dashboard's API guards the runs either way. It would cost:
  - a second sign-in, since Static Web Apps' own gives the page no token for the dashboard's API;
  - the telemetry of a sign-in that fails there, since the page wouldn't load;
  - on the Free plan, whose sign-in takes any Microsoft account, a role that you give yourself in the portal through [an invitation](https://learn.microsoft.com/azure/static-web-apps/authentication-custom#manage-roles). An app registration of your own, which lets in only your tenant, takes the Standard plan, at $9 a month.

[TODO.md](TODO.md) tracks these steps and who does each.

## What isn't covered or verified

- **Some of the sign-in's limits.** You signed in to the dashboard from a phone on 2026-12-22, and before that to the proof of concept, from a computer and from a phone. Each time, the API took your token, so the token's claims matched the policy, and a reload reused it. Three things weren't observed, and come from [infra/dashboard-signin.bicep](../infra/dashboard-signin.bicep) and Microsoft's documentation: the assignment check turning someone away, what the consent screen asks for, and the refresh token's 24-hour limit.
- **Signing in from the installed app.** You installed the page on 2026-12-22. The app opened with the token that Chrome already had, since the two share [their cookies and storage](https://web.dev/articles/webapks). So it hasn't needed Microsoft's sign-in page yet, and how that shows in the app's window is unknown, as is whether Android ever hands a tab's sign-in over to the app. The browser test covers what would follow: the app signs in silently.
- **Who else opened the page during the install.** Seconds before the app first opened, an automated Chrome loaded the page and was sent to Microsoft's sign-in, like any stranger. It may be Google's server that builds the Android app, but the telemetry can't tell.
- **Whether Logic Apps bills refused calls** to the dashboard's API.
- **How far past its cap a flood of telemetry gets.** The cap was never reached.
- **Most of GitHub's settings.** Claude Code can read the repository's rules and its limit on pull requests, and on 2026-12-22 both were as setup-github.sh sets them. It can't read the limit on issues, who has write access, the deploy keys, the apps or the Actions settings. For those, there's what the script said when you ran it: no warning, and it warns when GitHub refuses or ignores a setting, and when someone else can write.
- **The deployment token.** Whether the site still takes it under the AzureAccessToken policy is untested.
- **An identity endpoint in the functions.** The proof of concept's functions found one, although Microsoft says that managed functions can't use a managed identity. The site has no identity and no role, so it's likely worth nothing, but what it gives is untested. The dashboard's one function doesn't look for it.
- **Out of scope:** your devices, and the security of Microsoft's and GitHub's own services.
