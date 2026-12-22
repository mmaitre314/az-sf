# 07 · A threat model of the dashboard

**Question:** Which identities can act on the factory's [dashboard](../dashboard/README.md), how do they interact, and where is it weak?

Researched with Claude on 2026-12-21, first for the proof of concept in [docs/06](06-static-web-apps-poc.md), then for the dashboard that replaced it that day, from the repository and from Azure as they stood, and updated on 2026-12-22 for the dashboard's telemetry. Roles, settings and the products' behavior change, so check them before relying on this.

## Short answer

- **There's no secret in the design, and one key, which is public.** The page is a public client that signs in with PKCE. GitHub deploys through a federated credential. The dashboard's API, a Logic App, takes a call only with an Entra token, has its signed URL turned off, and reads Log Analytics as its own managed identity. The page sends its telemetry with Application Insights' instrumentation key, which anyone who loads the page can read, so that it can report a sign-in that failed. Azure also gives every site a deployment token, which is a key, but nothing here reads or uses it.
- **The sign-in is tight.** Two app registrations, the page's and the factory API's, let in one person, you, from your tenant only. Global Administrators skip that check, but the dashboard's API also checks your object ID. The page's token is good for the factory's API alone, whose one Logic App so far, the dashboard's API, answers with what the dashboard shows.
- **The risk sits in what the site serves.** Any code on the site's address can get a token as you, the way the page does: MSAL keeps your tokens in the browser, for that address. That token gets what the factory API's Logic Apps return, today the dashboard's runs and costs, and nothing else. Each one lasts [60 to 90 minutes](https://learn.microsoft.com/entra/identity-platform/access-tokens#token-lifetime), and the refresh token renews it for 24 hours. So whoever can change the site's files can see what the dashboard shows, change what you see, or put a consent screen for more in front of you, the next time you open the page.
- **So a deploy waits for your approval.** The identity that uploads the files trusts only the jobs of GitHub's `dashboard` environment, and that environment holds each job until you approve it. Three gaps are left:
  - Claude Code's service principal is Owner of the resource group. It can change whom that identity trusts, or read the site's deployment token. So can any other Owner or Contributor, you among them.
  - Claude Code's GitHub access acts as you. It can read which runs wait for an approval, so it may be able to approve one too. That's untested.
  - You may approve a run without seeing what's in it.
- **Static Web Apps' own sign-in leads to nothing.** The site blocks it, but Azure matches the block in lower case only, so any Microsoft or GitHub account can still sign in through `/.auth/login/AAD` or `/.auth/login/GitHub`. Nothing on the site looks at that sign-in.
- **Data from issues can't run in the page.** Run titles come from issues, which anyone can open, but the page shows them as text and links only to GitHub, under a strict Content Security Policy.
- **Whoever can change the dashboard's API can change its queries,** which can read anything in factory-logs, or whom it lets in. That's Owners and Contributors of the resource group, who can read the workspace anyway.
- **Anyone can add to the page's telemetry, but reading it takes an Entra role.** The key adds telemetry to factory-dashboard-insights and does nothing else. A stranger can send made-up telemetry, to mislead whoever looks into a problem, or fill its workspace's daily cap of 0.05 GB, which stops the page's telemetry for the rest of the day and leaves factory-logs alone. The page sends no tokens or codes, and not your name or email address. See threats 19 to 21.
- **What would help most:**
  1. Give Claude Code's service principal less than Owner, and get alerted on the changes that matter.
  2. Find out whether a Claude Code session can approve a deploy.
  3. Look at what changed before you approve one.

  See [Recommendations](#recommendations).
- **Status:** sign-in is off until you deploy its app registrations, so for now there's no token to take: the page shows nothing, and its API refuses everyone. Create GitHub's `dashboard` environment with its rules before you turn sign-in on. GitHub creates an environment that a job names if it doesn't exist, without rules, and Azure would trust its jobs all the same.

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
| You | Entra user, and the repository's owner on GitHub | Your sign-ins to both | Manage everything in the subscription, as Owner. Sign in to the page and call its API: you're the only user the apps let in, Global Administrators aside, and the one that the API names. Administer the repository, and approve its deploys | |
| The page, in your browser | MSAL, as a public client | An authorization code with PKCE, as you | Call the factory API's Logic Apps as you: today, the dashboard's API | Get a token for another API, or another permission, without a new consent screen: it asks only for the factory API's `.default`, which gets what you granted, and sign-in |
| The page's app registration | Entra app registration, for a single-page app | Nothing: a public client has no secret | Let Entra issue the page tokens, for you, within what you've consented to. It declares what the page asks for, but that list doesn't stop a page from asking for more | Let anyone else in: it requires assignment, and only you are assigned. Global Administrators skip that check. Whoever owns this app or the API's, or administers the tenant's apps, can change that. The template makes you the owner of both |
| The factory API's app registration | Entra app registration, with one permission, `access_as_user` | Nothing: it only names the API | Be the audience of the page's tokens, for every Logic App that serves the page | Have tokens issued for anyone but you and Global Administrators: it requires assignment too |
| The dashboard's API (factory-dashboard-api) | Logic App on the Consumption plan, with a system-assigned managed identity | Its managed identity's token, to Log Analytics. Callers prove themselves to it with an Entra token | Read factory-logs, as Log Analytics Reader, and run the dashboard's two queries for a caller whose token matches its policy: your tenant, its audience, the page as the client, and your object ID | Take a call with a signed URL, which is off, or without a matching token. Read other workspaces |
| factory-dashboard-deployer | User-assigned managed identity | GitHub's ID token, through a federated credential | Upload to factory-dashboard and read it, through a custom role on that site only | Read the deployment token, change the site's settings, or touch anything else |
| The deploy job ([dashboard.yml](../.github/workflows/dashboard.yml)) | GitHub Actions job in the `dashboard` environment | GitHub's ID token, with the subject `repo:mmaitre314@8584604/az-sf@1494268157:environment:dashboard` | Sign in as the deployer | Start before you approve it, or run from another branch. Pull requests, forks, and a repository that takes this name later get tokens with other subjects |
| Claude Code sessions | AI agents in Anthropic's cloud | The environment's proxy, which holds Azure credentials, and your GitHub connection | Push to main, start workflows, and deploy Bicep through ARM | See the service principal's credential. Change GitHub's environments, whose settings the proxy refuses to show them |
| Claude Code's service principal | Entra service principal | A credential that only the proxy holds | Everything in the resource group, as Owner, and read model quotas | Create app registrations (it has no Microsoft Graph rights), or change anything outside the resource group |
| factory-agents | User-assigned managed identity | GitHub's ID token, for jobs in the `factory` environment | Call the models, and write runs to Log Analytics through the data collection rule | Read Log Analytics, or deploy the site |
| factory-dashboard-insights | Application Insights, which writes to factory-dashboard-logs, a workspace of its own | Nothing: it has no identity. Callers prove nothing but the instrumentation key, which `/api/config` hands out | Take telemetry from anyone with the key, up to the workspace's daily cap | Give the key's holder anything back: reading the telemetry takes an Entra role |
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
    issues["Issues<br/>anyone can open one"]:::untrusted
    main["main branch"]:::resource
    gate["Environment: dashboard<br/>main only, waits for you"]:::resource
    deployjob["Deploy job<br/>dashboard.yml"]:::identity
    workerjob["Worker job<br/>environment: factory"]:::identity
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
  you -->|"approves each deploy"| gate
  app -.->|"IDs"| tag
  apiapp -.->|"IDs"| tag
  tag -.->|"the claims its policy checks"| dashapi
  page -->|"signs in as you,<br/>for the API's .default"| app
  page -->|"files, /api/config"| site
  page -->|"GET, with your token"| dashapi
  page -->|"telemetry, with the key"| insights
  dashapi -->|"two fixed queries,<br/>as its own identity"| logs
  insights --> pagelogs
  visitor -->|"files, /api/config, /.auth"| site
  visitor -->|"refused without your token"| dashapi
  visitor -->|"made-up telemetry,<br/>with the key"| insights
  claude -->|"push"| main
  claude -->|"start a deploy"| gate
  claude -->|"Azure calls"| proxy
  proxy -->|"Owner, as its service principal"| rg
  main -->|"the code it deploys"| deployjob
  gate -->|"once approved"| deployjob
  deployjob -->|"GitHub ID token,<br/>environment dashboard"| deployer
  deployer -->|"publish and read"| site
  issues -->|"text"| workerjob
  workerjob -->|"GitHub ID token,<br/>environment factory"| agents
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
  Page->>Api: GET, with the access token
  Note over Api: Issuer, audience, client and object ID<br/>must all match its policy
  Api->>Logs: the two queries, as its own managed identity
  Logs-->>Api: runs and costs
  Api-->>Page: both answers
  Page->>You: tiles and run list, built as text
  Page->>Insights: what happened, with the key,<br/>and without tokens, codes or your name
```

Deploying the page:

```mermaid
sequenceDiagram
  autonumber
  actor Starter as You or a Claude Code session
  participant GitHub as GitHub's dashboard environment
  actor You
  participant Job as Deploy job on main
  participant Entra as Microsoft Entra ID
  participant Graph as Azure Resource Graph
  participant Content as Static Web Apps content server

  Starter->>GitHub: run dashboard.yml, which takes write access to the repository
  GitHub->>You: a deploy waits for you
  You->>GitHub: approve it
  GitHub->>Job: start, with the environment's secrets
  Job->>Job: get GitHub's ID token<br/>repo:mmaitre314@8584604/az-sf@1494268157:environment:dashboard
  Job->>Entra: trade it for the deployer's token
  Note over Entra: The federated credential on factory-dashboard-deployer<br/>must match the issuer, the subject and the audience
  Entra-->>Job: token for factory-dashboard-deployer
  Job->>Graph: find factory-dashboard's address
  Graph-->>Job: hostname, which the custom role's read right allows
  Job->>Content: the client uploads files, config and function,<br/>with the token and a stand-in for the deployment token
  Note over Content: AzureAccessToken policy: the identity needs<br/>Microsoft.Web/staticSites/publish/action on the site
  Content-->>Job: Succeeded, and the site serves the new files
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
  approved["A run in the dashboard environment,<br/>which you approve"]:::step
  mainrun["Code on main, then a run of dashboard.yml,<br/>or of a new workflow that names the environment"]:::step
  dtoken["The site's deployment token"]:::step
  rgowner["Owner or Contributor<br/>on the resource group"]:::step

  origin --> goal
  upload --> origin
  inject --> origin
  approved --> upload
  mainrun -.->|"waits for you"| approved
  dtoken --> upload
  rgowner -->|"read it"| dtoken
  rgowner -->|"or change whom the deployer trusts"| upload

  you(["You"]):::entry --> mainrun
  session(["A Claude Code session,<br/>misled by what it reads"]):::entry --> mainrun
  session -->|"its service principal is Owner"| rgowner
  session -.->|"approves it as you: untested"| approved
  pr(["A merged pull request,<br/>such as the worker's"]):::entry --> mainrun
  image(["The deploy client's image"]):::entry -.->|"sees the deployer's token,<br/>but it's pinned by digest"| upload
  issue(["Anyone who opens an issue"]):::entry -.->|"blocked: shown as text, strict CSP"| inject
```

## Threats

By STRIDE category: spoofing, tampering, repudiation, information disclosure, denial of service and elevation of privilege.

| # | Category | Threat | What's in place | Risk left |
|---|---|---|---|---|
| 1 | Elevation, disclosure | New code on the site takes a token as you, or asks you for more than the page declares through your own app's consent screen | Each deploy waits for your approval. Only the deployer, Owners and Contributors of the resource group or the subscription, and the deployment token can change the files. The deployer's role covers this one site. The token gets only what the factory API's Logic Apps return, today what the dashboard shows | **Low-medium.** Nothing requires a review on main, and the approval doesn't show what changed: you have to look. A Claude Code session may be able to approve as you. A consent screen for anything beyond the permissions the page declares is the sign to stop |
| 2 | Spoofing | A job other than dashboard.yml's signs in as the deployer | The subject names the repository by its IDs, and the environment, which only main can use. Tokens from pull requests, forks and other jobs on main don't match | **Low.** A new workflow on main can name the environment, but it waits for your approval too. Check which workflow is asking |
| 3 | Elevation | The deployment token deploys without Entra | Nothing reads it: [AGENTS.md](../AGENTS.md) forbids it. The activity log records each read, and shows none since the site was made on 2026-12-21 | **Low.** It never expires, so a copy would work until the next reset, unless the AzureAccessToken policy refuses it, which is untested |
| 4 | Tampering | A Claude Code session, misled by text it reads, changes the site, the deployer's trust or the roles | The proxy keeps the credential out of the session. Owner covers one resource group only. With no Graph rights, it can't touch the sign-in apps | **Medium.** As Owner, it can assign any role in the group and rewrite any federated credential, which goes around the approval |
| 5 | Tampering | A compromised deploy client image or GitHub action | The checkout action is pinned to a commit, and the client's image to a digest. The image gets only the deployer's token | **Low.** A new image takes a change to the workflow |
| 6 | Spoofing | Someone else signs in to the page's app, or gets a token for the factory's API | Single-tenant apps, assignment required, only you assigned, PKCE, and one exact redirect URI. Global Administrators skip the assignment check, but the dashboard's API checks your object ID | **Low.** Another Global Administrator can sign in to the page, which then shows nothing |
| 7 | Spoofing | Any Microsoft or GitHub account signs in through Static Web Apps' built-in sign-in | Both providers' routes answer 404 in lower case, and nothing on the site looks at that sign-in | **Low.** Other casings still lead to the provider ([docs/06](06-static-web-apps-poc.md#on-the-site)) |
| 8 | Tampering, disclosure | Script injected through run data that issues feed | The page builds its HTML from text only, links only to `https://github.com/`, and its CSP allows only the site's own scripts | **Low.** The CSP can't stop injected script from sending data out: the Logic Apps host it allows runs other people's Logic Apps too, and the Application Insights host takes telemetry for other people's resources. Keeping script out is what counts |
| 9 | Disclosure | `/api/config` shows identifiers | The IDs aren't credentials, and the address of the dashboard's API takes a call only with a matching token. It shows none of them until all four are set. The instrumentation key it always shows: threats 19 and 20 | **Low** |
| 10 | Tampering | The resource group's tags point the page at another app, or the dashboard's API at another caller | Writing tags takes a role that could change the site's settings and the Logic App directly, and nobody has Tag Contributor | **Low** |
| 11 | Denial of service | Traffic uses up the Free plan's bandwidth | The Free plan can't run up a bill | **Low.** The dashboard would go dark |
| 12 | Repudiation | Changes go unnoticed | The ARM activity log (90 days), Entra's sign-in logs (7 days on Entra ID Free, 30 with P1) and the public Actions logs | **Medium.** Nothing alerts |
| 13 | Disclosure | Someone takes your unlocked phone, or copies the browser's storage | Access tokens last 60 to 90 minutes, and get only what the factory API's Logic Apps return, today what the dashboard shows. The refresh token lasts 24 hours, and can't renew itself past that. MSAL encrypts both with a key that goes when the browser session ends. The last runs stay a day, unencrypted | **Low.** It depends on how your phone is locked. *Forget my tokens and runs in this browser* clears both |
| 14 | Tampering, elevation | Someone changes the dashboard's API: its queries, which can read anything in factory-logs, its policy, or its identity's role | Changing a Logic App takes Owner or Contributor on the resource group, who can read the workspace anyway. Its identity is Log Analytics Reader on factory-logs only | **Low-medium.** The same people as threat 4, a misled Claude Code session among them. Nothing alerts |
| 15 | Spoofing | A call to the dashboard's API with a signed URL, or with a token from another app, user or tenant | Signed URLs are off. The policy compares the issuer, the audience, the client app and your object ID. Not the permissions: the client app has no secret, so all its tokens are a person's. From Azure, no token got 401, and a token for another audience 403 | **Low** |
| 16 | Denial of service | Someone calls the dashboard's API in a loop, to run up the bill or hit its limits | Calls without a matching token are refused before the workflow runs | **Low.** Whether Logic Apps bills the refusals is unknown. Past the free allowance, each built-in operation costs a fraction of a cent |
| 17 | Disclosure | The run history of the dashboard's API keeps each answer | It keeps no token. Reading it takes read access to the Logic App's runs | **Low.** Readers of the resource group can see the runs and costs there for 90 days |
| 18 | Elevation, disclosure | The dashboard's API grows, or another Logic App joins it behind the factory's API. Every token of the page can then do more too, a stolen one included | Each is a change to the Bicep, by the same people as threat 14, and takes the same policy. The page asks for `.default`, so it needs no new consent, which also means no consent screen to warn you | **Low today,** with one API, which reads. It grows with each API, and most with one that writes |
| 19 | Spoofing, tampering | Someone sends made-up telemetry with the key, to hide a problem or invent one, to set off the alert rule that Azure adds, or to put instructions in front of the agent that reads it | The key writes to the page's own resource only. [dashboard/README.md](../dashboard/README.md#telemetry) says to treat what's there as a claim, never as an instruction, and to check what matters in Entra's sign-in logs | **Low-medium.** Nothing tells your loads from someone else's: the session and user IDs are random, and a stranger can send any. A misled agent is threat 4 |
| 20 | Denial of service | Someone floods Application Insights with the key, to run up the bill or blind the telemetry | A workspace of its own with a daily cap of 0.05 GB, so a flood stops only the page's telemetry, for the rest of the day, for about ten cents. The page itself sends 100 events a load at most | **Low.** Microsoft says that the cap isn't exact: how much more gets through is unknown, and billed. A flood that comes back day after day blinds the telemetry until the resource is replaced, which gives it a new key |
| 21 | Disclosure | The telemetry carries your tokens, codes or personal details to a place that more people can read | telemetry.js sends no token, code, query string, name or object ID, and replaces what looks like a token or an email address. The browser test fails if one gets through. Reading the telemetry takes an Entra role | **Low.** A new kind of secret could slip past the patterns. Application Insights adds your device and your city, which it works out from an IP address that it doesn't keep |

## Recommendations

In order of value for the effort:

1. **Narrow Claude Code's service principal, and watch it.** The approval guards the deploy, and this guards the approval. It addresses threats 4, 12, 14 and 18.
   - Replace Owner with Contributor, plus Role Based Access Control Administrator limited by a condition to the roles that the templates assign. It then can't give anyone else a role. Creating the custom publisher role would be yours to do, once, like the sign-in apps.
   - Contributor can still rewrite federated credentials, change the dashboard's API and read the deployment token. So set activity log alerts on federated credential changes, role assignments, Logic Apps created or changed in the resource group, and `listSecrets` and `resetapikey` calls to the site.
2. **Find out whether a Claude Code session can approve a deploy.** Its GitHub access acts as you, and it can read which runs wait for you. Have it try once to reject a waiting run through GitHub's API. If that works, the approval stops new workflows on main, but not a Claude session, and closing that would take a GitHub identity of its own for Claude. This addresses threat 1.
3. **Look before you approve.** GitHub's approval names the workflow and the commit, not the changes. Approve only runs that you expect, and look at what changed under `dashboard/` and in the workflow since the last deploy. This addresses threats 1 and 2.
4. **Reset the deployment token** if the activity log shows a `listSecrets` call on the site that you can't explain. This addresses threat 3.
5. **Replace the page's Application Insights resource** if someone floods it day after day. That gives it a new key: [dashboard/README.md](../dashboard/README.md#telemetry) says how. This addresses threat 20.

You could also require pull requests on main with a ruleset, but Claude Code commits to main directly by design. The approval protects the deploy without changing that.

[TODO.md](TODO.md) tracks these steps and who does each.

## What isn't covered or verified

- **Some of the sign-in's limits.** On the proof of concept, which signed in the same way, you signed in twice, from a computer and from a phone. Its API took your token, so the token's claims matched the policy, and a reload reused it. Three things weren't observed, and come from [infra/dashboard-signin.bicep](../infra/dashboard-signin.bicep) and Microsoft's documentation: the assignment check turning someone away, what the consent screen asks for, and the refresh token's 24-hour limit.
- **Whether Logic Apps bills refused calls** to the dashboard's API.
- **How far past its cap a flood of telemetry gets.** The cap was never reached.
- **GitHub's settings.** Claude Code can't read the environments, main's branch protection or the repository's Actions settings. The repository has no rulesets.
- **The deployment token.** Whether the site still takes it under the AzureAccessToken policy is untested.
- **An identity endpoint in the functions.** The proof of concept's functions found one, although Microsoft says that managed functions can't use a managed identity. The site has no identity and no role, so it's likely worth nothing, but what it gives is untested. The dashboard's one function doesn't look for it.
- **Out of scope:** your devices, and the security of Microsoft's and GitHub's own services.
