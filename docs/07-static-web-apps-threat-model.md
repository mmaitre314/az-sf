# 07 · A threat model of the Static Web Apps proof of concept

**Question:** Which identities can act on the dashboard's Static Web Apps proof of concept ([docs/06](06-static-web-apps-poc.md)), how do they interact, and where is it weak?

Researched with Claude on 2026-12-21, from the repository and from Azure as they stood that day, and updated the same day for the runs API, which took the page's token from Log Analytics, for the factory API whose tokens it takes, and for the page's telemetry, which Application Insights takes with a key. Roles, settings and the products' behavior change, so check them before relying on this.

## Short answer

- **There's no secret in the design, and one public key.** The page is a public client that signs in with PKCE. GitHub deploys through a federated credential. The runs API, a Logic App, takes a call only with an Entra token, has its signed URL turned off, and reads Log Analytics as its own managed identity. Nothing reads or uses the site's deployment token, which is a key. The page sends its telemetry with Application Insights' instrumentation key, which anyone who loads the page can read, so that it can report a sign-in that failed.
- **The sign-in is tight.** The two app registrations, the page's and the factory API's, let in one person, you, from your tenant only. Global Administrators skip their assignment check, but the runs API also checks your object ID. The page's token is good for the factory's API alone, whose one Logic App so far, the runs API, answers with what the dashboard shows.
- **The risk sits in what the site serves, and it's smaller than it was.** Any code on the site's address can get a token as you, the way the page does: MSAL keeps your tokens in the browser, for that address. That token gets what the factory API's Logic Apps return, today the dashboard's runs and costs, and nothing else. Until 2026-12-21, it was a Log Analytics token that read every workspace your account can read. Each token lasts [60 to 90 minutes](https://learn.microsoft.com/entra/identity-platform/access-tokens#token-lifetime), and the refresh token renews it for 24 hours. So whoever can change the site's files can see what the dashboard shows, change what you see, or put a consent screen for more in front of you, the next time you open the page. That's:
  - you and Claude Code sessions, which push to main directly and can start the deploy workflow;
  - any job on main that asks for GitHub's ID token outside a GitHub environment: it signs in as the deployer, just like the deploy job;
  - Owner or Contributor on the resource group or above: you, and the service principal of Claude Code's cloud environment, which is Owner;
  - anyone holding the site's deployment token. The activity log shows that nobody read it before it was reset on 2026-12-21, but it exists, and whether the site still takes it is untested.
- **The built-in sign-in leads to nothing.** Any Microsoft account can sign in through `/.auth`, and so can GitHub accounts, through a path in another case, but that only shows them who they are. The page doesn't use it.
- **Data from issues can't run in the page.** Run titles come from issues, which anyone can open, but the page shows them as text and links only to GitHub, under a strict Content Security Policy.
- **The runs API is new to protect.** Whoever can change the Logic App, Owners and Contributors of the resource group, can change its queries, which can read anything in factory-logs, or whom it lets in. They can read the workspace anyway.
- **Anyone can write to the page's telemetry, and no one but you can read it.** The key adds telemetry to factory-swa-poc-insights and does nothing else. A stranger can send made-up telemetry, to mislead whoever looks into a problem or to fill the workspace's daily cap of 0.05 GB, which stops the page's telemetry for the day and leaves factory-logs alone. The page sends no tokens, codes or personal details. See threats 21 to 24.
- **What would help most:**
  1. Put the deploy behind a GitHub environment that needs your approval, and have the deployer trust that environment instead of main.
  2. Give Claude Code's service principal less than Owner, and get alerted on the changes that matter.
  3. Reset the deployment token. Done on 2026-12-21.
  4. Delete what the proof of concept no longer needs.

  See [Recommendations](#recommendations).
- **Status:** sign-in is on since 2026-12-21, and you signed in that day. So whenever you open the page, code on the site can use your tokens. Recommendation 1 is the one to do next.

## What's worth protecting

| Asset | Why it matters |
|---|---|
| Your tokens | The page holds an access token for the factory's API, as you, and a refresh token that renews it. They get what the API's Logic Apps return, today the dashboard's data, and nothing else, unless you consent to more |
| What the site serves | Code on the site's address can get those tokens, and it decides what you see |
| The runs API | Its managed identity can read all of factory-logs, and its workflow decides which queries run and whose tokens it takes |
| The factory's run data | Runs, costs and outcomes. It's not very sensitive, but its integrity matters, because the page shows it |
| The Azure resources | The site and its settings, the runs API, the deployer identity and what it trusts, and the role assignments |
| The page's telemetry | What happens when you use the page, sign-in above all, in factory-swa-poc-logs. Its value is in being true: Claude reads it to look into problems |
| Identifiers | The tenant ID, the page's client ID, the factory API's scope, and the runs API's address, which `/api/config` gives anyone once sign-in is set up. They aren't credentials. And the connection string of the page's Application Insights, which `/api/config` gives anyone all the time: its instrumentation key writes telemetry |

## Identities

| Identity | Kind | Proves itself with | Can | Can't |
|---|---|---|---|---|
| You | Entra user | Your Entra sign-in | Manage everything in the subscription, as Owner. Sign in to the page and call the runs API: you're the only user the apps let in, Global Administrators aside, and the one the runs API names. Administer the repository | |
| The page, in your browser | MSAL, as a public client | An authorization code with PKCE, as you | Call the factory API's Logic Apps as you, the runs API among them | Get a token for another API, or another permission, without a new consent screen: it asks only for the factory API's `.default`, which gets what you granted, and sign-in |
| The page's app registration | Entra app registration, for a single-page app | Nothing: a public client has no secret | Let Entra issue the page tokens, for you, within what you've consented to. It declares what the page asks for, but that list doesn't stop a page from asking for more | Let anyone else in: it requires assignment, and only you are assigned. Global Administrators skip that check. Whoever owns this app or the API's, or administers the tenant's apps, can change that. The template makes you the owner of both |
| The factory API's app registration | Entra app registration, with one permission, `access_as_user` | Nothing: it only names the API | Be the audience of the page's tokens, for every Logic App that serves the page | Have tokens issued for anyone but you and Global Administrators: it requires assignment too |
| The runs API (factory-swa-poc-api) | Logic App on the Consumption plan, with a system-assigned managed identity | Its managed identity's token, to Log Analytics. Callers prove themselves to it with an Entra token | Read factory-logs, as Log Analytics Reader, and run the dashboard's two queries for a caller whose token matches its policy: your tenant, its audience, the page as the client, and your object ID | Take a call with a signed URL, which is off, or without a matching token. Read other workspaces |
| factory-swa-poc-deployer | User-assigned managed identity | GitHub's ID token, through a federated credential | Upload to factory-swa-mi and read it, through a custom role on that site only | Read the deployment token, change the site's settings, or touch anything else |
| The deploy job ([swa-poc.yml](../.github/workflows/swa-poc.yml)) | GitHub Actions job on main, started by hand | GitHub's ID token, with the subject `repo:mmaitre314@8584604/az-sf@1494268157:ref:refs/heads/main` | Sign in as the deployer | Sign in from another branch, a pull request, a fork, or a repository that takes this name later |
| Claude Code sessions | AI agents in Anthropic's cloud | The environment's proxy, which holds Azure credentials, and your GitHub connection | Push to main, start workflows, and deploy Bicep through ARM | See the service principal's credential |
| Claude Code's service principal | Entra service principal | A credential that only the proxy holds | Everything in the resource group, as Owner, and read model quotas | Create app registrations (it has no Microsoft Graph rights), or change anything outside the resource group |
| factory-agents | User-assigned managed identity | GitHub's ID token, for jobs in the `factory` environment | Call the models, and write runs to Log Analytics through the data collection rule | Read Log Analytics, or deploy the site |
| factory-swa-poc-insights | Application Insights, which writes to factory-swa-poc-logs, a workspace of its own | Nothing: it has no identity. Callers prove nothing but the instrumentation key, which `/api/config` hands out | Take telemetry from anyone with the key, up to the workspace's daily cap | Give the key's holder anything back: reading the telemetry takes an Entra role |
| Visitors | Anyone | Nothing, or any Microsoft or GitHub account through `/.auth` | Load the files, call the functions, see what `me.html` says about themselves, reach the runs API's address, and send telemetry with the key | See your data: the runs API refuses them. Read the telemetry |
| Static Web Apps' built-in sign-in | Microsoft's own multi-tenant app | | Sign in any Microsoft account, and GitHub accounts | Give the page a token for anything |

## How they interact

Who can reach what. Red marks what anyone can do or write. The arrows into the resource group box mean "everything in it".

```mermaid
flowchart LR
  classDef person fill:#e8f0fe,stroke:#1a73e8,color:#0b2e6b
  classDef identity fill:#fef7e0,stroke:#b06000,color:#4a2800
  classDef resource fill:#e6f4ea,stroke:#137333,color:#0d3d1f
  classDef untrusted fill:#fce8e6,stroke:#c5221f,color:#5c0b0a

  you(["You<br/>Owner of the subscription"]):::person
  visitor(["Anyone on the internet"]):::untrusted

  subgraph cc["Claude Code's cloud environment"]
    claude(["Sessions: AI agents"]):::person
    proxy["Proxy that holds the<br/>service principal's credential"]:::identity
  end

  subgraph phone["Your phone's browser"]
    page["The page with MSAL<br/>holds tokens as you"]:::identity
  end

  subgraph gh["GitHub: public repository"]
    issues["Issues<br/>anyone can open one"]:::untrusted
    main["main branch"]:::resource
    deployjob["Deploy job<br/>swa-poc.yml"]:::identity
    workerjob["Worker job<br/>environment: factory"]:::identity
  end

  subgraph entra["Microsoft Entra ID: your tenant"]
    app["Page's app<br/>public client, PKCE<br/>only you assigned"]:::identity
    apiapp["Factory API's app<br/>one permission, access_as_user<br/>only you assigned"]:::identity
    deployer["factory-swa-poc-deployer<br/>managed identity"]:::identity
    agents["factory-agents<br/>managed identity"]:::identity
  end

  subgraph rg["Azure resource group"]
    site["factory-swa-mi<br/>files, functions, settings,<br/>deployment token"]:::resource
    runsapi["factory-swa-poc-api<br/>Logic App, managed identity"]:::resource
    logs["Log Analytics<br/>factory-logs"]:::resource
    insights["factory-swa-poc-insights<br/>Application Insights, takes its key"]:::resource
    pagelogs["Log Analytics<br/>factory-swa-poc-logs, capped"]:::resource
    tag["Tags with the apps'<br/>IDs and yours"]:::resource
  end

  you -->|"opens"| page
  you -->|"deploys the sign-in apps, once"| app
  you -->|"Owner"| rg
  app -.->|"IDs"| tag
  apiapp -.->|"IDs"| tag
  tag -.->|"the claims its policy checks"| runsapi
  page -->|"signs in as you,<br/>for the API's .default"| app
  page -->|"files, /api/config"| site
  page -->|"GET, with your token"| runsapi
  runsapi -->|"two fixed queries,<br/>as its own identity"| logs
  page -->|"telemetry, with the key"| insights
  insights -->|"writes"| pagelogs
  visitor -->|"files, /api/*, /.auth"| site
  visitor -->|"refused without your token"| runsapi
  visitor -->|"made-up telemetry, with the key"| insights
  claude -->|"push"| main
  claude -->|"start"| deployjob
  claude -->|"Azure calls"| proxy
  proxy -->|"Owner, as its service principal"| rg
  main -->|"the code it deploys"| deployjob
  deployjob -->|"GitHub ID token, ref main"| deployer
  deployer -->|"publish and read"| site
  issues -->|"text"| workerjob
  workerjob -->|"GitHub ID token, environment factory"| agents
  agents -->|"writes runs"| logs
```

Reading the runs from your phone, once the sign-in app exists:

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant Page as The page with MSAL
  participant Site as factory-swa-mi
  participant Entra as Microsoft Entra ID
  participant Api as Runs API, a Logic App
  participant Logs as Log Analytics API

  You->>Page: open the site
  Page->>Site: get the files, MSAL included, from the site only, as the CSP requires
  Page->>Site: GET /api/config
  Site-->>Page: tenant ID, the page's client ID, the factory API's scope, the runs API's address,<br/>and where to send telemetry, with Application Insights' key
  Page->>Entra: authorize, with the client ID, a PKCE challenge, /redirect.html and the API's .default
  Note over Entra: Only you are assigned to the apps, so anyone<br/>else stops here, Global Administrators aside
  Entra-->>Page: authorization code, through /redirect.html
  Page->>Entra: the code and the PKCE verifier
  Entra-->>Page: access token for the factory's API, 60 to 90 minutes<br/>refresh token, 24 hours
  Note over Page: MSAL keeps both in localStorage,<br/>under the site's address
  Page->>Api: GET, with the access token
  Note over Api: Issuer, audience, client, scope and<br/>object ID must all match its policy
  Api->>Logs: the two queries, as its own managed identity
  Logs-->>Api: runs and costs
  Api-->>Page: both answers
  Page->>You: tiles and run list, built as text
  Note over Page: Throughout, telemetry goes to Application Insights<br/>with its key, without tokens, codes or your name
```

Deploying the page:

```mermaid
sequenceDiagram
  autonumber
  actor Starter as You or a Claude Code session
  participant Job as Deploy job on main
  participant Entra as Microsoft Entra ID
  participant Graph as Azure Resource Graph
  participant Content as Static Web Apps content server

  Starter->>Job: run swa-poc.yml, which takes write access to the repository
  Job->>Job: get GitHub's ID token<br/>repo:mmaitre314@8584604/az-sf@1494268157:ref:refs/heads/main
  Job->>Entra: trade it for the deployer's token
  Note over Entra: The federated credential on factory-swa-poc-deployer<br/>must match the issuer, the subject and the audience
  Entra-->>Job: token for factory-swa-poc-deployer
  Job->>Graph: find factory-swa-mi's address
  Graph-->>Job: hostname, which the custom role's read right allows
  Job->>Content: the client uploads files, config and functions,<br/>with the token and a stand-in for the deployment token
  Note over Content: AzureAccessToken policy: the identity needs<br/>Microsoft.Web/staticSites/publish/action on the site
  Content-->>Job: Succeeded, and the site serves the new files
```

## Paths to your token

Everything that leads to new code on the site's address leads to your token. Since the runs API, that token gets only what the factory API's Logic Apps return, today what the dashboard shows, but the same code can also ask you to consent to more. Dashed arrows are blocked or narrowed today.

```mermaid
flowchart TB
  classDef goal fill:#fce8e6,stroke:#c5221f,color:#5c0b0a
  classDef step fill:#fef7e0,stroke:#b06000,color:#4a2800
  classDef entry fill:#f1f3f4,stroke:#5f6368,color:#202124

  goal["A token as you for the factory's API,<br/>or a consent screen that asks for more"]:::goal
  origin["Code running on the site's address<br/>asks MSAL for a token, as the page does"]:::step
  upload["New files on factory-swa-mi"]:::step
  inject["Script injected into the page"]:::step
  mainrun["Code on main, then a run of swa-poc.yml"]:::step
  otherjob["Any job on main that asks for an ID token<br/>outside a GitHub environment"]:::step
  dtoken["The site's deployment token"]:::step
  rgowner["Owner or Contributor<br/>on the resource group"]:::step

  origin --> goal
  upload --> origin
  inject --> origin
  mainrun --> upload
  otherjob --> upload
  dtoken --> upload
  rgowner -->|"read it"| dtoken
  rgowner -->|"or change whom the deployer trusts"| upload

  you(["You"]):::entry --> mainrun
  session(["A Claude Code session,<br/>misled by what it reads"]):::entry --> mainrun
  session -->|"its service principal is Owner"| rgowner
  pr(["A merged pull request,<br/>such as the worker's"]):::entry --> mainrun
  image(["The deploy client's image"]):::entry -.->|"sees the deployer's token,<br/>but it's pinned by digest"| upload
  issue(["Anyone who opens an issue"]):::entry -.->|"blocked: shown as text, strict CSP"| inject
```

## Threats

By STRIDE category: spoofing, tampering, repudiation, information disclosure, denial of service and elevation of privilege.

| # | Category | Threat | What's in place | Risk left |
|---|---|---|---|---|
| 1 | Elevation, disclosure | New code on the site takes a token as you, or asks you for more than the page declares through your own app's consent screen | Only the deployer, Owners and Contributors of the resource group or the subscription, and the deployment token can change the files. The deployer's role covers this one site. The token gets only what the factory API's Logic Apps return, today what the dashboard shows | **Medium-low.** Nothing requires a review on main, and Claude Code sessions can push to it and start the workflow. A consent screen for anything beyond the permissions the page declares is the sign to stop |
| 2 | Spoofing | A job other than swa-poc.yml signs in as the deployer | The subject names the repository by its IDs and pins main. Tokens from pull requests and forks don't match | **Medium-low.** Any job on main that asks for an ID token outside an environment matches, including a future one that a new issue starts, which anyone can open |
| 3 | Elevation | The deployment token deploys without Entra | This project has never read it: [AGENTS.md](../AGENTS.md) forbids it. The activity log records each read, and shows none from when the site was made to 2026-12-21, when the token was reset, which makes any copy stop working | **Low.** The new token never expires, so a copy of it would work until the next reset, unless the AzureAccessToken policy refuses it, which is untested |
| 4 | Tampering | A Claude Code session, misled by text it reads, changes the site, the deployer's trust or the roles | The proxy keeps the credential out of the session. Owner covers one resource group only. With no Graph rights, it can't touch the sign-in app | **Medium.** As Owner, it can assign any role in the group and rewrite any federated credential |
| 5 | Tampering | A compromised deploy client image or GitHub action | The checkout action is pinned to a commit, and the client's image to a digest, since 2026-12-21. The image gets only the deployer's token | **Low.** A new image takes a change to the workflow |
| 6 | Spoofing | Someone else signs in to the page's app, or gets a token for the factory's API | Single-tenant apps, assignment required, only you assigned, PKCE, and one exact redirect URI. Global Administrators skip the assignment check, but the runs API checks your object ID | **Low.** Another Global Administrator can sign in to the page, which then shows nothing |
| 7 | Disclosure | The built-in sign-in lets any Microsoft or GitHub account in | Behind it there's only `me.html`, which shows visitors who they are | **Low.** The GitHub block covers the lowercase path only ([docs/06](06-static-web-apps-poc.md)) |
| 8 | Tampering | Script injected through run data that issues feed | The page builds its HTML from text only, links only to `https://github.com/`, and its CSP allows only the site's own scripts | **Low** |
| 9 | Disclosure | `/api/config` and `/api/platform` show identifiers and runtime facts | The IDs aren't credentials, and the runs API's address takes a call only with a matching token. `/api/config` shows none of them until all four are set | **Low** |
| 10 | Tampering | The resource group's tags point the page at another app, or the runs API at another caller | Writing tags takes a role that could change the site's settings and the Logic App directly, and nobody has Tag Contributor | **Low** |
| 11 | Elevation | The functions reach an identity endpoint | The site has no managed identity and no role | **Unknown, likely low.** The endpoint is in their environment, but what it gives is untested |
| 12 | Spoofing | The dormant factory-swa-poc site takes a deploy from a workflow named after it, or from someone with its deployment token, if it still takes that | It's empty and has no settings. The activity log shows one read of its token, by you in the portal on 2026-12-13 | **Low.** Content there would get its own address, which the sign-in app doesn't accept, so it can't reach your data |
| 13 | Denial of service | Traffic uses up the Free plan's bandwidth | The Free plan can't run up a bill | **Low.** The dashboard would go dark |
| 14 | Repudiation | Changes go unnoticed | The ARM activity log (90 days), Entra's sign-in logs (7 days on Entra ID Free, 30 with P1) and the public Actions logs | **Medium.** Nothing alerts |
| 15 | Disclosure | Someone takes your unlocked phone, or copies the browser's storage | Access tokens last 60 to 90 minutes, and get only what the factory API's Logic Apps return, today what the dashboard shows. The refresh token lasts 24 hours, and can't renew itself past that | **Low.** It depends on how your phone is locked |
| 16 | Tampering, elevation | Someone changes the runs API: its queries, which can read anything in factory-logs, its policy, or its identity's role | Changing a Logic App takes Owner or Contributor on the resource group, who can read the workspace anyway. Its identity is Log Analytics Reader on factory-logs only | **Low-medium.** The same people as threat 4, a misled Claude Code session among them. Nothing alerts |
| 17 | Spoofing | A call to the runs API with a signed URL, or with a token from another app, user or tenant | Signed URLs are off. The policy compares the issuer, the audience, the client app and your object ID. Not the permissions: the client app has no secret, so all its tokens are a person's. From Azure, no token got 401, and a token for another audience 403 | **Low** |
| 18 | Denial of service | Someone calls the runs API in a loop, to run up the bill or hit its limits | Calls without a matching token are refused before the workflow runs | **Low.** Whether Logic Apps bills the refusals is unknown. Past the free allowance, each built-in operation costs a fraction of a cent |
| 19 | Disclosure | The runs API's run history keeps each answer | It keeps no token. Reading it takes read access to the Logic App's runs | **Low.** Readers of the resource group can see the runs and costs there for 90 days |
| 20 | Elevation, disclosure | A new Logic App behind the factory's API reads or changes more, and every token of the page can then do it too, a stolen one included | Each is a change to the Bicep, by the same people as threat 16, and takes the same policy. The page asks for `.default`, so it needs no new consent, which also means no consent screen to warn you | **Low today,** with one API, which reads. It grows with each API, and most with one that writes |
| 21 | Spoofing, tampering | Someone sends made-up telemetry with the key, to hide a problem or invent one, or to put instructions in front of the agent that reads it | The key writes to the page's resource only. Application Insights adds the browser and the city from the request itself, and keeps no IP address. [docs/06](06-static-web-apps-poc.md) says to treat the telemetry as claims, never as instructions, and to check what matters in Entra's sign-in logs | **Medium-low.** Nothing tells your loads from someone else's: the session and user IDs are random, and a stranger can send any. A misled agent reading it is threat 4 |
| 22 | Denial of service | Someone floods Application Insights with the key, to run up the bill or blind the telemetry | A workspace of its own with a daily cap of 0.05 GB, which resets at 21:00 UTC, so a flood stops only the page's telemetry, for the rest of the day. Both workspaces' caps add up to 4.65 GB a month, under Log Analytics' free 5 GB if nothing else in the billing account uses it. The page sends 100 events a load at most | **Low.** Microsoft says the cap isn't exact, and lets more through when data comes in fast: how much more is unknown, and billed. A flood repeated day after day blinds the telemetry until the resource is replaced, which gives it a new key |
| 23 | Disclosure | The telemetry carries your tokens, codes or personal details to a place more people can read | The page never sends tokens, codes, the query or fragment of a URL, your name, username or object ID. It replaces what looks like a token or an email address, and MSAL's messages go only if MSAL says that they hold none. The browser test fails if a code, token or verifier that the fake Entra issued, or your name, reaches the fake Application Insights. Reading the telemetry takes an Entra role | **Low.** A new kind of secret could slip past the patterns. Readers of the resource group can read the telemetry, and they can do more already |
| 24 | Disclosure | Script injected into the page sends what it can read to a host that the Content Security Policy allows | `script-src 'self'` keeps out script that isn't the site's own, and the page builds its HTML from text. The policy's connect-src allows only the hosts that the page calls | **Low,** as threat 8. Two of the allowed hosts serve others too: the Logic Apps host runs other people's Logic Apps, and the Application Insights host takes telemetry for other people's resources, with their keys. So connect-src can't stop data from leaving: keeping script out is what counts |

## Recommendations

In order of value for the effort:

1. **Make deploys wait for you.** Put the deploy job in a GitHub environment, say `swa-poc`. Allow only main to use it, and make you its required reviewer. Then change the deployer's federated credential to `…:environment:swa-poc`. After that, a new workflow on main can't deploy without your click. A Claude Code session might still get past it, for two reasons:
   - Its GitHub access acts as you. GitHub records the runs it starts as yours, so it may be able to approve them through GitHub's API. Having it try once to reject a waiting run would tell.
   - With Owner, or even Contributor, it can point the credential back at main. Recommendation 2 watches for that.

   Claude Code can't set up environments from here, so that step is yours. It can then change the workflow and the credential. This addresses threats 1 and 2.
2. **Narrow Claude Code's service principal, and watch it.** This addresses threats 4, 14, 16 and 20.
   - Replace Owner with Contributor, plus Role Based Access Control Administrator limited by a condition to the roles that the templates assign. It then can't give anyone else a role. Creating the custom publisher role would be yours to do, once, like the sign-in app.
   - Contributor can still rewrite federated credentials, change the runs API and read the deployment token. So set activity log alerts on federated credential changes, role assignments, Logic Apps created or changed in the resource group, and `listSecrets` and `resetapikey` calls to the sites.
3. **Reset the deployment token,** so that any copy stops working. Done on 2026-12-21, without reading the new one. Do it again if the activity log shows a `listSecrets` call on the site that you can't explain. This addresses threat 3.
4. **Clean up when the proof of concept is done:**
   - delete factory-swa-poc;
   - turn off preview environments on factory-swa-mi (`stagingEnvironmentPolicy: 'Disabled'`), which nothing uses;
   - drop `/api/platform`, `me.html`, `owner.html` and their routes, which only show what the platform does.

   This addresses threats 7, 9, 11 and 12.
5. **Replace the page's Application Insights resource if someone floods it,** day after day: delete it and deploy swa-poc.bicep again, which gives it a new key. If its ingestion host changes, so must the page's Content Security Policy. This addresses threat 22.

You could also require pull requests on main with a ruleset, but Claude Code commits to main directly by design. The first recommendation protects the deploy without changing that.

[TODO.md](TODO.md) tracks these steps and who does each.

## What isn't covered or verified

- **Some of the sign-in's limits.** You signed in twice, from a computer and from a phone. The runs API took your token, so its claims match the policy, and a reload reused it. Three things weren't observed, and come from [infra/swa-poc-signin.bicep](../infra/swa-poc-signin.bicep) and Microsoft's documentation: the assignment check turning someone away, what the consent screen asked for, and the refresh token's 24-hour limit.
- **Whether Logic Apps bills refused calls** to the runs API.
- **How far past its cap a flood of telemetry gets.** The cap was never reached.
- **GitHub's settings.** Claude Code can't read main's branch protection or the repository's Actions settings. The repository has no rulesets.
- **Approvals.** Whether Claude Code's GitHub access can approve a run that waits for an environment's reviewer is untested.
- **The deployment token.** Whether factory-swa-mi still takes it under the AzureAccessToken policy is untested.
- **The functions' identity endpoint.** What it gives is untested.
- **Out of scope:** the dashboard on Container Apps, your devices, and the security of Microsoft's and GitHub's own services.
