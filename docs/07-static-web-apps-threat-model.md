# 07 · A threat model of the Static Web Apps proof of concept

**Question:** Which identities can act on the dashboard's Static Web Apps proof of concept ([docs/06](06-static-web-apps-poc.md)), how do they interact, and where is it weak?

Researched with Claude on 2026-12-21, from the repository and from Azure as they stood that day. Roles, settings and the products' behavior change, so check them before relying on this.

## Short answer

- **There's no secret in the design.** The page is a public client that signs in with PKCE. GitHub deploys through a federated credential. Nothing reads or uses the site's deployment token, which is a key.
- **The sign-in is tight.** The page's app registration lets in one person, you, from your tenant only, and its token can only read Log Analytics data.
- **The risk sits in what the site serves.** Any code on the site's address can get a Log Analytics token as you, the way the page does: MSAL keeps your tokens in the browser, for that address. That token reads every workspace your account can read, not only the factory's. Each token lasts about an hour, and the refresh token renews it for 24 hours. So whoever can change the site's files can read your logs the next time you open the page. That's:
  - you and Claude Code sessions, which push to main directly and can start the deploy workflow;
  - any job on main that asks for GitHub's ID token outside a GitHub environment: it signs in as the deployer, just like the deploy job;
  - Owner or Contributor on the resource group or above: you, and the service principal of Claude Code's cloud environment, which is Owner;
  - anyone holding the site's deployment token. This project has never read it, but it exists, and whether the site still takes it is untested.
- **The built-in sign-in leads to nothing.** Any Microsoft account can sign in through `/.auth`, and so can GitHub accounts, through a path in another case, but that only shows them who they are. The page doesn't use it.
- **Data from issues can't run in the page.** Run titles come from issues, which anyone can open, but the page shows them as text and links only to GitHub, under a strict Content Security Policy.
- **What would help most:**
  1. Put the deploy behind a GitHub environment that needs your approval, and have the deployer trust that environment instead of main.
  2. Give Claude Code's service principal less than Owner, and get alerted on the changes that matter.
  3. Reset the deployment token.
  4. Delete what the proof of concept no longer needs.

  See [Recommendations](#recommendations).
- **Status:** the sign-in app isn't deployed yet, because the resource group has no client ID tag. Until it is, nobody can sign in through the page, and `/api/config` answers 503.

## What's worth protecting

| Asset | Why it matters |
|---|---|
| Your Log Analytics read access | The page's token reads, as you, every workspace that your account can read. Your account is Owner of the subscription |
| What the site serves | Code on the site's address can get that token, and it decides what you see |
| The factory's run data | Runs, costs and outcomes. It's not very sensitive, but its integrity matters, because the page shows it |
| The Azure resources | The site and its settings, the deployer identity and what it trusts, and the role assignments |
| Identifiers | The tenant, app and workspace IDs, which `/api/config` gives anyone once sign-in is set up. They aren't credentials |

## Identities

| Identity | Kind | Proves itself with | Can | Can't |
|---|---|---|---|---|
| You | Entra user | Your Entra sign-in | Manage everything in the subscription, as Owner. Sign in to the page: you're the only user the app lets in. Administer the repository | |
| The page, in your browser | MSAL, as a public client | An authorization code with PKCE, as you | Read Log Analytics data as you | Get a token for another API without a new consent screen: it asks only for `Data.Read` and sign-in |
| The sign-in app | Entra app registration, for a single-page app | Nothing: a public client has no secret | Let Entra issue the page tokens, for you, within what you've consented to. It declares what the page asks for, but that list doesn't stop a page from asking for more | Let anyone else in: it requires assignment, and only you are assigned |
| factory-swa-poc-deployer | User-assigned managed identity | GitHub's ID token, through a federated credential | Upload to factory-swa-mi and read it, through a custom role on that site only | Read the deployment token, change the site's settings, or touch anything else |
| The deploy job ([swa-poc.yml](../.github/workflows/swa-poc.yml)) | GitHub Actions job on main, started by hand | GitHub's ID token, with the subject `repo:mmaitre314@8584604/az-sf@1494268157:ref:refs/heads/main` | Sign in as the deployer | Sign in from another branch, a pull request, a fork, or a repository that takes this name later |
| Claude Code sessions | AI agents in Anthropic's cloud | The environment's proxy, which holds Azure credentials, and your GitHub connection | Push to main, start workflows, and deploy Bicep through ARM | See the service principal's credential |
| Claude Code's service principal | Entra service principal | A credential that only the proxy holds | Everything in the resource group, as Owner, and read model quotas | Create app registrations (it has no Microsoft Graph rights), or change anything outside the resource group |
| factory-agents | User-assigned managed identity | GitHub's ID token, for jobs in the `factory` environment | Call the models, and write runs to Log Analytics through the data collection rule | Read Log Analytics, or deploy the site |
| Visitors | Anyone | Nothing, or any Microsoft or GitHub account through `/.auth` | Load the files, call the functions, and see what `me.html` says about themselves | See your data |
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
    app["Sign-in app<br/>public client, PKCE<br/>only you assigned"]:::identity
    deployer["factory-swa-poc-deployer<br/>managed identity"]:::identity
    agents["factory-agents<br/>managed identity"]:::identity
  end

  subgraph rg["Azure resource group"]
    site["factory-swa-mi<br/>files, functions, settings,<br/>deployment token"]:::resource
    logs["Log Analytics<br/>factory-logs"]:::resource
    tag["Tag with the sign-in<br/>app's client ID"]:::resource
  end

  you -->|"opens"| page
  you -->|"deploys the sign-in app, once"| app
  you -->|"Owner"| rg
  app -.->|"its client ID"| tag
  page -->|"signs in as you"| app
  page -->|"files, /api/config"| site
  page -->|"Data.Read query"| logs
  visitor -->|"files, /api/*, /.auth"| site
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
  participant Logs as Log Analytics API

  You->>Page: open the site
  Page->>Site: get the files, MSAL included, from the site only, as the CSP requires
  Page->>Site: GET /api/config
  Site-->>Page: tenant ID, the app's client ID, workspace ID
  Page->>Entra: authorize, with the client ID, a PKCE challenge and /redirect.html
  Note over Entra: Only you are assigned to the app,<br/>so anyone else stops here
  Entra-->>Page: authorization code, through /redirect.html
  Page->>Entra: the code and the PKCE verifier
  Entra-->>Page: access token for Data.Read, about 1 hour<br/>refresh token, 24 hours
  Note over Page: MSAL keeps both in localStorage,<br/>under the site's address
  Page->>Logs: POST the two queries, with the access token
  Note over Logs: Your own roles decide:<br/>any workspace you can read
  Logs-->>Page: runs and costs
  Page->>You: tiles and run list, built as text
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

## Paths to your Log Analytics token

Everything that leads to new code on the site's address leads to your token. Dashed arrows are blocked or narrowed today.

```mermaid
flowchart TB
  classDef goal fill:#fce8e6,stroke:#c5221f,color:#5c0b0a
  classDef step fill:#fef7e0,stroke:#b06000,color:#4a2800
  classDef entry fill:#f1f3f4,stroke:#5f6368,color:#202124

  goal["A Log Analytics token as you,<br/>for every workspace you can read"]:::goal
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
| 1 | Elevation, disclosure | New code on the site takes a token as you, or asks you for more than `Data.Read` through your own app's consent screen | Only the deployer, Owners and Contributors of the resource group or the subscription, and the deployment token can change the files. The deployer's role covers this one site | **Medium.** Nothing requires a review on main, and Claude Code sessions can push to it and start the workflow. A consent screen for anything beyond the permissions the sign-in app declares is the sign to stop |
| 2 | Spoofing | A job other than swa-poc.yml signs in as the deployer | The subject names the repository by its IDs and pins main. Tokens from pull requests and forks don't match | **Medium-low.** Any job on main that asks for an ID token outside an environment matches, including a future one that a new issue starts, which anyone can open |
| 3 | Elevation | The deployment token deploys without Entra | This project has never read it: [AGENTS.md](../AGENTS.md) forbids it. The activity log records each read | **Low-medium.** It exists and never expires, and whether the AzureAccessToken policy refuses it is untested |
| 4 | Tampering | A Claude Code session, misled by text it reads, changes the site, the deployer's trust or the roles | The proxy keeps the credential out of the session. Owner covers one resource group only. With no Graph rights, it can't touch the sign-in app | **Medium.** As Owner, it can assign any role in the group and rewrite any federated credential |
| 5 | Tampering | A compromised deploy client image or GitHub action | The checkout action is pinned to a commit, and the client's image to a digest, since 2026-12-21. The image gets only the deployer's token | **Low.** A new image takes a change to the workflow |
| 6 | Spoofing | Someone else signs in to the page's app | Single-tenant app, assignment required, only you assigned, PKCE, and one exact redirect URI | **Low** |
| 7 | Disclosure | The built-in sign-in lets any Microsoft or GitHub account in | Behind it there's only `me.html`, which shows visitors who they are | **Low.** The GitHub block covers the lowercase path only ([docs/06](06-static-web-apps-poc.md)) |
| 8 | Tampering | Script injected through run data that issues feed | The page builds its HTML from text only, links only to `https://github.com/`, and its CSP allows only the site's own scripts | **Low** |
| 9 | Disclosure | `/api/config` and `/api/platform` show identifiers and runtime facts | The IDs aren't credentials. `/api/config` shows none of them until all three are set | **Low** |
| 10 | Tampering | The resource group's tag points the page at another app | Writing tags takes a role that could change the site's settings directly, and nobody has Tag Contributor | **Low** |
| 11 | Elevation | The functions reach an identity endpoint | The site has no managed identity and no role | **Unknown, likely low.** The endpoint is in their environment, but what it gives is untested |
| 12 | Spoofing | The dormant factory-swa-poc site takes a deploy from a workflow named after it | It's empty and has no settings | **Low.** Content there would get its own address, which the sign-in app doesn't accept, so it can't reach your data |
| 13 | Denial of service | Traffic uses up the Free plan's bandwidth | The Free plan can't run up a bill | **Low.** The dashboard would go dark |
| 14 | Repudiation | Changes go unnoticed | The ARM activity log (90 days), Entra's sign-in logs (7 days on Entra ID Free, 30 with P1) and the public Actions logs | **Medium.** Nothing alerts |
| 15 | Disclosure | Someone takes your unlocked phone, or copies the browser's storage | Access tokens last about an hour. The refresh token lasts 24 hours, and can't renew itself past that | **Low-medium.** It depends on how your phone is locked |

## Recommendations

In order of value for the effort:

1. **Make deploys wait for you.** Put the deploy job in a GitHub environment, say `swa-poc`. Allow only main to use it, and make you its required reviewer. Then change the deployer's federated credential to `…:environment:swa-poc`. After that, a new workflow on main can't deploy without your click. A Claude Code session might still get past it, for two reasons:
   - Its GitHub access acts as you. GitHub records the runs it starts as yours, so it may be able to approve them through GitHub's API. Having it try once to reject a waiting run would tell.
   - With Owner, or even Contributor, it can point the credential back at main. Recommendation 2 watches for that.

   Claude Code can't set up environments from here, so that step is yours. It can then change the workflow and the credential. This addresses threats 1 and 2.
2. **Narrow Claude Code's service principal, and watch it.** This addresses threats 4 and 14.
   - Replace Owner with Contributor, plus Role Based Access Control Administrator limited by a condition to the roles that the templates assign. It then can't give anyone else a role. Creating the custom publisher role would be yours to do, once, like the sign-in app.
   - Contributor can still rewrite federated credentials and read the deployment token. So set activity log alerts on federated credential changes, role assignments, and `listSecrets` and `resetapikey` calls to the sites.
3. **Reset the deployment token,** so that any copy stops working. The alternative, testing whether the site refuses it, means reading it once and then resetting it. This addresses threat 3.
4. **Clean up when the proof of concept is done:**
   - delete factory-swa-poc;
   - turn off preview environments on factory-swa-mi (`stagingEnvironmentPolicy: 'Disabled'`), which nothing uses;
   - drop `/api/platform`, `me.html`, `owner.html` and their routes, which only show what the platform does.

   This addresses threats 7, 9, 11 and 12.

You could also require pull requests on main with a ruleset, but Claude Code commits to main directly by design. The first recommendation protects the deploy without changing that.

[TODO.md](TODO.md) tracks these steps and who does each.

## What isn't covered or verified

- **The sign-in app isn't deployed yet.** Its behavior here comes from [infra/swa-poc-signin.bicep](../infra/swa-poc-signin.bicep) and Microsoft's documentation: the assignment check, the consent prompt and the lifetimes weren't observed.
- **Whose account holds Owner.** One user account holds Owner of the subscription, which is presumably yours. Its ID wasn't compared with your sign-in.
- **GitHub's settings.** Claude Code can't read main's branch protection or the repository's Actions settings. The repository has no rulesets.
- **Approvals.** Whether Claude Code's GitHub access can approve a run that waits for an environment's reviewer is untested.
- **The deployment token.** Whether factory-swa-mi still takes it under the AzureAccessToken policy is untested.
- **The functions' identity endpoint.** What it gives is untested.
- **Out of scope:** the dashboard on Container Apps, your devices, and the security of Microsoft's and GitHub's own services.
