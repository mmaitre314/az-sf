# 05 · The worker, its telemetry and a phone dashboard

**Question:** How can the factory turn GitHub issues into pull requests with nobody at a keyboard, record what every run does and costs, and show that on a phone? And how should the workers' first real project, that dashboard, be set up?

Researched with Claude on 2026-12-13, and updated on 2026-12-21, when a static web app replaced the first dashboard, on 2026-12-22, when the guard against strangers replaced GitHub's environments, and the worker was rehearsed in Azure and then did its first four issues for real, and on 2026-12-23, when two models started to review its changes and it did five more. Prices, limits and product features change, so check them before relying on them.

## Short answer

- **One worker, in GitHub Actions.** When the repository's owner labels one of their own issues `factory:ready`, Codex with gpt-oss-120b works on it, and its change comes back as a draft pull request. Nobody else can start it, and it takes nobody else's issues. The agent holds no token and can't push. The job that pushes runs none of the agent's code.
- **Two models review each change, before you see it.** A fresh agent then proves or refutes each problem that they found, and fixes it if it's real. The pull request says what came of each.
- **Every run goes to Log Analytics, with its model calls and its agent's log, without keys.** On the smoke test, the shim's token counts were within half a percent of Azure's own metering, and the gap is the harness's own probe requests.
- **The dashboard is a static web page, and a Logic App serves its data,** both behind Microsoft Entra sign-in. They cost about nothing. Portal dashboards and workbooks are hard to use on a phone, and the Azure mobile app doesn't show them.
- **Status:**
  - The telemetry is live and verified.
  - The worker works. [Rehearsed in Azure](#rehearsals) with the real model, it did all four of its first issues, for 19 to 61 cents each. [Live](#the-live-runs), it has done nine. One of its pull requests was ready to merge, seven went in once Claude had changed them, and one wasn't usable. That's $1.25 for each one merged.
  - The dashboard is deployed, and shows its owner the runs on their phone since 2026-12-22.

## Telemetry

### What's recorded

Three custom tables in the `factory-logs` workspace ([infra/telemetry.bicep](../infra/telemetry.bicep)):

| Table | One row per | Columns |
|---|---|---|
| `FactoryRuns_CL` | Agent run (of a worker, or a smoke test task) | Where it came from (`Source`, `Repo`, `Task`, `Title`, `Url`), agent and model, `Outcome` (running, passed, failed, no_change, timeout, error), its [stages](../factory/README.md#the-stages-of-a-run), the checks, duration, commands, model calls and tries, tokens (input, cached, output, reasoning), and `CostUsd` |
| `FactoryCalls_CL` | Model call | Run, model, status, tries, latency, tokens, and the tool calls the shim rewrote or recovered |
| `FactorySteps_CL` | Step of a run's log | Run and step number, kind (what the agent thought and said, read, searched, ran and changed, plus the worker's stages, checks and reviews), its text and output, exit code, lines added and removed, and duration |

The worker sends a run when it starts and then every 30 seconds, each time with the steps and model calls that are new. So a run has several rows in `FactoryRuns_CL`, of which the last one counts. [steps.py](../factory/steps.py) makes the steps from Codex's own session file, which has more than its `--json` output: when each step started and ended, and what an edit changed.

The Foundry resource also sends its own logs and metrics to the workspace, through a diagnostic setting:

- **`AzureDiagnostics`:** a row per request.
- **`AzureMetrics`:** request counts, token counts and an estimated cost, by deployment.

### How it gets there, without keys

- **The workspace:** it turns shared keys off (`disableLocalAuth`), and a policy denies workspaces, or Application Insights, that turn them back on ([infra/main.bicep](../infra/main.bicep)).
- **The route in:** records go through a data collection rule of kind Direct, which has its own Logs Ingestion endpoint.
- **Who may send:** only identities with the Monitoring Metrics Publisher role on that rule. Today that's the agents' managed identity, and the one of the job that works on reports ([docs/08](08-workers-and-trust.md#what-keeps-a-report-out-of-github)).
- **The token:** [factory/telemetry.py](../factory/telemetry.py) sends with an Entra token. In Azure it comes from the managed identity. In GitHub Actions it comes from trading the job's OpenID Connect token ([factory/bin/github-token](../factory/bin/github-token)).

The first 5 GB a month are free, and the workspace caps ingestion at 0.1 GB a day. The logs are most of it: in nine rehearsals, one was 160 to 660 KB, so the cap is about 150 runs a day. Everything goes after 30 days.

### Do the numbers add up?

A smoke run on 2026-12-13: three tasks, all passed.

| | The run's records (shim) | Azure's metering |
|---|---|---|
| Model requests | 67 tries, in 61 calls | 71 |
| Input tokens | 556,406 | 557,720 |
| Output tokens | 42,566 | 42,772 |
| Cost | $0.1090 | $0.1093 (estimated by Foundry) |

Azure saw four more requests than the run's records, and they're the smoke harness's own probes:

- **What they are:** a readiness check and a tool-call round trip. They're four small requests that [run.sh](../evals/codex-smoke/run.sh) sends straight to Azure before the tasks start.
- **What they add:** the token gap, 1,314 input and 206 output, is about what four small requests use. I didn't measure their tokens separately.

So the per-run records can be trusted for budgeting, with Azure's metrics as the backstop.

The shim counts every try, including the retries it makes when the model sends back an empty reply. Its figures are therefore higher than Codex's own count: $0.0801 against $0.0729 on the biggest task.

## The worker

[.github/workflows/factory-worker.yml](../.github/workflows/factory-worker.yml), [factory/worker.sh](../factory/worker.sh) and [factory/publish.sh](../factory/publish.sh).

### How a run goes

1. **Start.** The owner labels an issue that they wrote `factory:ready`, or runs the workflow by hand with its number.
2. **The work job.** Its GitHub token can only read.
   - It installs what an agent needs for this repository, at pinned versions ([factory/install-tools.sh](../factory/install-tools.sh)), and creates a Linux user `agent` with a copy of the repository.
   - It starts the shim. The shim gets an Entra token by trading the job's OpenID Connect token, and signs the agent's model calls with it.
   - It runs the checks before any change. If they fail on main as it is, the run stops there: an agent can't tell that it isn't to blame, and repairs whatever it finds.
   - The agent works on the issue.
   - The checks then run as the agent, using `factory/checks.sh` from main, which the agent can't change. If one fails, the agent gets its output and goes on, for six rounds at most, with 30 minutes and 200 model calls for all of them. If they still fail, a fresh agent tries.
   - Five reviews by two models go through the change ([review.py](../factory/review.py)): two line by line, two sentence by sentence through the issue, and one through the places where it rewrites older tests, if it does. One more call puts the findings about the same problem together. [docs/08](08-workers-and-trust.md#on-real-changes) has the tests behind that.
   - For each problem, worst first, a fresh agent proves or refutes it by running something, and fixes it if it's real. Its fix goes into the change if the checks pass with it. Each agent gets 8 minutes and 40 model calls, or twice that for the checks, and all of them together 40 minutes.
   - If the checks still fail after the fresh agent's try, nobody looks into the problems, and the pull request lists them as open. No fix could be proven, and the agents would chase the failing test instead ([docs/08](08-workers-and-trust.md#who-acts-on-what-they-find)).
   - In the end, one more review looks at the older tests that the change still rewrites, since these agents too like to make a test fit their code. The job itself puts back each place that the issue doesn't ask for, if the checks pass with it.
   - The job saves the change as a patch, with its summary, what came of each problem, and the run's record. While it runs, it sends the record and the log to Log Analytics every 30 seconds.
3. **The publish job.** Its token can push, and it runs none of the agent's code.
   - It applies the patch to a fresh checkout and pushes it to a branch `factory/issue-<number>-<run>`.
   - It opens a draft pull request that closes the issue, with the agent's summary, the problems that the reviews found, open ones first, and the run's facts.
   - It comments on the issue and labels it `factory:pr-open` if the checks pass and no problem is left open, or else `factory:needs-work`.

### Guard rails

| Risk | What stops it |
|---|---|
| The agent reads or misuses the job's credentials | It runs as another Linux user, with an empty environment and no sudo. The job's OpenID Connect and GitHub tokens stay in the runner's environment, which other users can't read. The shim holds the Azure token, and replaces the dummy one Codex sends. |
| The agents spend without limit | The first agent is stopped after 200 model calls or 30 minutes. Each one after it gets 40 or 80 calls, and all of them together 40 minutes. The job stops after 105. At $0.15 and $0.60 per million input and output tokens, 200 calls cost at most about $5, and only if every one filled the model's 128K-token context. Live, writing the change has cost $0.26 to $1.78, and in rehearsals, the reviews and what came of them have cost $0.05 to $1.65. Behind that is the subscription's [spending limit](https://learn.microsoft.com/azure/cost-management-billing/manage/spending-limit): when the month's credit runs out, Azure stops everything in it until the next month. |
| The agent pushes code, or changes the workflows | It has no token. The publish job applies its patch and never runs it. Changes to `.github/workflows/` aren't published, and GitHub wouldn't let the job's token push them anyway. Every pull request is a draft, for a person to review. |
| Someone else starts a run | Labeling an issue or starting a workflow takes write access, which on a personal repository is the owner's alone, unless they invite someone. The work job also checks that the owner is the one who did it. |
| The agent works on a stranger's issue | Only people with write access can open issues. If the owner lets others open them again, the agent still gets only the owner's. The owner's label isn't enough, because an issue's author can still change it after it's labeled. The workflow checks the author of an issue that you label, and the job checks again before the agent starts, which covers starts by hand. The job doesn't give the agent the issue's comments, which anyone can write. For someone else's idea, open an issue of your own. |
| A stranger's pull request brings its own workflow | Only people with write access can open pull requests. If the owner lets others open them again, their workflows wait for the owner's approval. Azure trusts the jobs on main, and no others. |
| Something else misleads the agent, such as a web page or a comment that it looks up | The agent has nothing worth stealing, and what it makes is a draft pull request. It can still reach the internet: GitHub-hosted runners don't filter outbound traffic. |
| Someone else changes main | A rule on main lets only the owner update it, and the agents that push as the owner. It refuses workflows' tokens, so the publish job couldn't merge its own pull request either. |
| The public logs show identifiers | The identity's client and tenant IDs and the Azure endpoints are the repository's secrets, which GitHub masks in logs. There are no keys anywhere. |

[factory/setup-github.sh](../factory/setup-github.sh) sets up what GitHub enforces: the rule on main, the limits on pull requests and issues, and the approval for workflows from forks. [A test](../factory/tests/test_workflows.py) fails if a workflow gets a trigger that strangers can set off.

### What's tested

Locally, with stand-ins for the model, the Logs Ingestion API, GitHub and the Azure CLI:

- **worker.sh:**
  - The shim signed all three model calls with its own token for the model. The run's record went out with a separate token for Azure Monitor.
  - The agent couldn't read the job's environment, or the folder with the job's outputs.
  - The patch held the agent's change and nothing else.
  - It stops before the agent starts when someone else wrote the issue. [Its test](../factory/tests/test_worker.py) runs with the repository's checks, like the ones for the workflows and the setup.
- **publish.sh:** a normal patch, a patch that changes a workflow, a patch that doesn't apply, and no patch. Testing turned up two gaps, both fixed: a failed apply used to stop the job without telling anyone, and a failed run used to get the `factory:pr-open` label. If GitHub refuses the pull request, the job links to its branch instead.
- **The workflow's condition:** [its test](../factory/tests/test_workflows.py) works it out for the owner and for strangers, by label and by hand.
- **The rounds:** the agent gets the output of the checks that failed, and what it changed in the earlier rounds stays. It doesn't start at all if the checks fail on main.
- **The reviews:** if a change rewrites or removes lines of older tests, one reviewer gets just those. Each problem gets an agent of its own, which knows nothing of the others and has its own budget. A fix that makes the checks fail stays out, and so does one by an agent that didn't get done, that says it fixed something and changed nothing, or that took back the whole change. The next agent starts from the last good version. While the checks fail without any fix, no agent starts. A review that fails is left out, and doesn't lose the change.
- **The older tests at the end:** if an agent bent one while it settled something else, the last review sees that, and the job puts it back. If the checks fail with the test as it was, it stays as the agent left it, and the pull request says so.
- **What the agents write:** an `@name` or "fixed #3" in a summary notifies nobody and closes no issue.
- **setup-github.sh:** [its tests](../factory/tests/test_setup_github.py) check that it makes the right calls, keeps strangers out before it stores anything, and passes the secrets' values on stdin. It warns when Azure doesn't trust the repository, when GitHub refuses a setting, and when someone else has write access. Its requests, sent by the real GitHub CLI to a local server, matched GitHub's published description of its API.

In GitHub, once the owner had run setup-github.sh on 2026-12-22, without a warning:

- **The rule on main** lets through a Claude Code session, which pushes as the owner.
- **The dashboard's deploy** signed in to Azure from main and uploaded the page: first when started by hand, then on a push that changed the page.

### Rehearsals

On 2026-12-22, the work job ran in Azure containers with the real model, on this repository's first four issues for the worker. Only GitHub had a stand-in. Each passed all 8 checks in its first round:

| Issue | Time | Commands | Model calls | Cost |
|---|---|---|---|---|
| [#2](https://github.com/mmaitre314/az-sf/issues/2), a pass rate | 4.6 min | 26 | 38 | $0.19 |
| [#3](https://github.com/mmaitre314/az-sf/issues/3), a spend chart | 11.4 min | 85 | 104 | $0.61 |
| [#4](https://github.com/mmaitre314/az-sf/issues/4), each run's model calls | 11.8 min | 51 | 69 | $0.52 |
| [#5](https://github.com/mmaitre314/az-sf/issues/5), the issue board | 6.6 min | 51 | 64 | $0.45 |

The changes do what the issues ask. A reviewer would still find small things, such as a comment that gives the wrong reason for the code below it.

It took six failed or flawed rehearsals to get there. What they changed:

- **The agent stopped before it had changed anything,** because Azure had dropped its tool calls six times in a row. The shim now asks in a way that gets every call back ([docs/04](04-codex-on-azure.md#what-gets-them-back)).
- **Whole functions came out two spaces too far right.** It depended on how the shim numbers a file's lines.
- **Four agents at once ran into the model's rate limit,** and one gave up after 20 seconds. The shim now waits.
- **A change to a Bicep file didn't compile,** and the agent couldn't work out why. The issue now has the exact text.
- **#4 ran out of time,** at $1.20. Every failing browser test waited 30 seconds, and didn't say that the test's own stand-in had refused the page's new address. Now a test waits 10 seconds and says what the page showed. `factory/checks.sh` runs its parts side by side, in 35 seconds instead of 80.

So most of it was about what the agent sees, not about the model.

### The live runs

On 2026-12-22, the worker did the same four issues for real, on main, each one once the one before was in. Claude reviewed its pull requests, and merged three of them, two with a fix of its own on top:

| Issue | Pull request | Checks | Time | Model calls | Cost | What the review found |
|---|---|---|---|---|---|---|
| [#2](https://github.com/mmaitre314/az-sf/issues/2), a pass rate | [#6](https://github.com/mmaitre314/az-sf/pull/6) | all passed | 4.2 min | 47 | $0.26 | Nothing to fix |
| [#5](https://github.com/mmaitre314/az-sf/issues/5), the issue board | [#7](https://github.com/mmaitre314/az-sf/pull/7) | all passed | 13.3 min | 66 | $0.51 | It worked, but it changed three older tests to fit its code, showed an odd answer from GitHub as no issues, and let a long word push the page sideways |
| [#3](https://github.com/mmaitre314/az-sf/issues/3), a spend chart | [#8](https://github.com/mmaitre314/az-sf/pull/8) | one failed, in all three rounds | 10.6 min | 85 | $0.65 | The failing test was itself wrong. The chart's labels were cut off, and its bars weren't the shape that the issue asks for |
| [#4](https://github.com/mmaitre314/az-sf/issues/4), each run's model calls | [#10](https://github.com/mmaitre314/az-sf/pull/10), not merged | one failed, when the model calls ran out | 25.3 min | 200 | $1.78 | It wasn't usable. Stuck on a mistake in its own test, the agent changed the page to please the test: a made-up property on every JavaScript object, silenced errors, and a variable that doesn't exist. Claude wrote the change instead |

One of the four was ready to merge, two needed a fix, and one was thrown away. Together they took $3.20 and 53 minutes. One try says little, though: in rehearsals, the same model did all four, and #4 both timed out for $1.20 and passed for $0.52.

What they settled:

- **The worker's token can open pull requests,** although GitHub limits those to people with write access. GitHub's [announcement](https://github.com/orgs/community/discussions/187038) says that Dependabot still can, and doesn't mention workflows.
- **Signing in to Azure works** for the worker as it does for the dashboard's deploy.
- **The public log gives nothing away:** no ID of ours, no endpoint and no token.
- **A run's record and its model calls arrive within seconds,** most of the time. In two of the first three runs, one of the two took three minutes.
- **What costs is reading.** Each call sends the whole conversation again, at full price: on #4, 11.4 million tokens in for 120,000 out, which made 96% of its cost. So a run that goes on for long costs more with every call.
- **Little time goes to anything but the agent.** On #2, the draft pull request was open 4 minutes and 45 seconds after the label. GitHub's machine, the tools, the checks and the pull request took about two minutes of that.

What they changed:

- **The worker is told to follow the issue, and to leave older tests alone.** On #5, it had done what the code around its change does, where the issue says otherwise. That broke three tests, which it then changed.
- **Two models review each change, and fresh agents settle what they find,** since 2026-12-23. [docs/08](08-workers-and-trust.md#who-acts-on-what-they-find) has what that made of these four.
- **A failing check gets six rounds instead of three.** On #3, the agent gave up with 19 of its 30 minutes left. In its last two rounds it changed something and stopped, without running the test again. Now it's also told to look for the cause when its fix changes nothing. On #4 that didn't come into play: the first round used up the 200 calls.
- **The worker is told to suspect its own new test first,** and never to add code only to please a test. On #3 and #4, that's what failed: a test that it had just written. On #4, a comment in its code even says what's wrong with the test. Both times it had tripped over what a function that runs in the page can take and return, which the test file now explains.
- **The agent's user gets an empty home.** GitHub's machine has a big template for new home folders, and copying it took 30 seconds. Now it takes one.

### Five more, now with reviews

On 2026-12-23, the worker did the five parts of [#12](https://github.com/mmaitre314/az-sf/issues/12), which shows on the dashboard how far each run has come. It did two of them side by side, and then three. By now, two models [review each change](08-workers-and-trust.md#who-acts-on-what-they-find), and a fresh agent settles each finding. All five passed all 9 checks. Claude reviewed them, and merged each one with changes of its own on top:

| Issue | Pull request | Time | Model calls | Cost | What came of the findings | What Claude's review found |
|---|---|---|---|---|---|---|
| [#13](https://github.com/mmaitre314/az-sf/issues/13), a mark for each stage | [#15](https://github.com/mmaitre314/az-sf/pull/15) | 28.0 min | 224 | $1.08 | 6 fixed, 1 no problem | Tests for only one of the five groups that the issue lists, and a change to the older status icons |
| [#14](https://github.com/mmaitre314/az-sf/issues/14), the worker records its stages | [#16](https://github.com/mmaitre314/az-sf/pull/16) | 53.3 min | 426 | $2.69 | 5 fixed, 3 no problem, 7 open | None of the tests that the issue lists. One stage always said "nothing to settle". Claude rewrote most of it |
| [#17](https://github.com/mmaitre314/az-sf/issues/17), what became of the pull request | [#20](https://github.com/mmaitre314/az-sf/pull/20) | 20.9 min | 127 | $0.84 | 2 fixed, 2 open | It did all that the issue asks for, in twice the code that it takes. Two of the listed tests were missing |
| [#18](https://github.com/mmaitre314/az-sf/issues/18), what you opened stays open | [#21](https://github.com/mmaitre314/az-sf/pull/21) | 26.2 min | 137 | $0.87 | 2 fixed, 2 no problem | It worked, but it replaced all of a run's parts each time, which the issue rules out: text that you had selected was no longer selected |
| [#19](https://github.com/mmaitre314/az-sf/issues/19), the list updates itself | [#22](https://github.com/mmaitre314/az-sf/pull/22) | 40.8 min | 226 | $1.34 | 4 fixed, 1 no problem, 1 open | It works, but it starts only once GitHub has answered. And it told the test kit to ignore errors, for all tests, so that its own would pass |

None was ready to merge as it was. Together they took $6.81. With the first four, that's nine live runs for $10.01, of which eight got merged: $1.25 for each, before Claude's part.

What they show about the factory's design:

- **Checks that pass say nothing about code without a test.** #13 and #14 passed with most of their tests missing. On #14 the reviewers noticed, but the agents that looked into it answered that the checks pass. Since then, the worker is told that a missing test is a problem, and to go through the issue once more before it ends. On #17 to #19, the reviews found seven missing or thin tests, and four of those got written.
- **"No problem" needs a second look.** Six of those seven answers were wrong: all of them on #14, #18 and #19. The pull request gives the agent's reason with each. In four of the wrong ones, that was only that the change works and its checks pass. In the other two, the agent couldn't fix the problem.
- **An agent with a single finding can still lose sight of it.** On #17 to #19, six of 14 reported on the whole change instead. What they're told now ends with the finding, which helped in [a test](08-workers-and-trust.md#who-acts-on-what-they-find).
- **Settling the findings costs more than writing the change.** It took over half of the tokens, at about 11 cents for each finding.
- **The look at the older tests pays off again.** It put back two that had been bent without need. It also listed the change to the test kit in #22 as open, after an agent had called that fixed.
- **Two versions find more than one.** Claude had written its own version of #18, and it lost the keyboard's focus where the worker's kept it. Running the same tests on both showed that, and a second case that both had missed.

### Limits

- **No CI on the pull requests.** Pull requests opened with the job's GitHub token don't start other workflows. The worker runs the checks itself and reports them in the pull request.
- **This worker's logs are public.** Each run's artifact holds its log for 14 days, and anyone signed in to GitHub can download it. That's fine for work on this repository. The worker on vulnerability reports [keeps everything in Azure](08-workers-and-trust.md#what-keeps-a-report-out-of-github).
- **One run per issue at a time.** Runs on different issues go in parallel. Standard GitHub-hosted runners are free and unlimited for public repositories, and GitHub Free allows 20 jobs at once ([GitHub's Actions limits](https://docs.github.com/en/actions/reference/limits)). The model runs out first: the deployment takes about a million tokens a minute, and an agent uses about 0.4 million while it writes. So two can work at a time without waiting. When three did on 2026-12-23, one call in seven had to wait for its turn during their first ten minutes. The shim does the waiting, and the agents get less done in their 30 minutes.

## The phone dashboard

### Options considered

| Option | On a phone | In Bicep | Cost | Verdict |
|---|---|---|---|---|
| Azure portal dashboards or workbooks | Poorly. The portal is built for desktops, and the Azure mobile app shows resources, alerts and service health but no dashboards or workbooks | Yes | Free | No |
| Azure Monitor dashboards with Grafana (preview) | Poorly: they're in the portal | Yes, `Microsoft.Dashboard/dashboards` (2025-09-01-preview) | Free | No |
| Azure Managed Grafana | Usable but dense | The instance, yes. Its dashboards go through Grafana's API | Essential tier $6 per user a month | No |
| A small web page on Container Apps | Built for it | Yes, code included | About $0, inside the monthly free grant | Until 2026-12-21 |
| A static page on Static Web Apps, with a Logic App for its data | Built for it | The site and the Logic App, yes. A GitHub workflow uploads the page | $0 for the site, on the Free plan, and about $0 for the Logic App | **Yes, since 2026-12-21** |

### Design

[dashboard/README.md](../dashboard/README.md) says how it works, how to change it and how to set it up. [docs/07](07-static-web-apps-threat-model.md) is its threat model.

- **The page is static,** on Azure Static Web Apps, so there's no server to wait for. It shows the runs in the last 24 hours, spend over 24 hours and 30 days, tokens, the pass rate, the factory's open issues, spend per day for two weeks, and the 25 latest runs with their outcomes, stages and model calls.
- **Each run has its log,** in a view that reads like Claude Code's. What the agent thought and said is in the open, and each thing that it did is one line, which opens to what went in and what came out. While a run goes on, the open log reads on every 20 seconds. In a whole run on 2026-12-23, nine of ten steps were there within 35 seconds, and the log was complete a few seconds after the run ended.
- **Each run shows how far it has come,** with a mark for each of its [stages](../factory/README.md#the-stages-of-a-run), and the name of the one that goes on or waits for you. The marks differ in their shape too, not only in their color, and a screen reader says the same. They open to how long each stage took and what came of it. The worker sends its stages with each record. What happens to the pull request comes after the worker's last record, so the page asks GitHub. A mark informs, and guards nothing: only you can merge.
- **The list of runs updates itself** while a run goes on, every 30 seconds, and leaves what you opened as it is.
- **Its data comes from its API,** a Logic App that runs five fixed queries on Log Analytics as its own managed identity. That takes a few seconds, so the page shows the runs it read last in the meantime. The API asks for fresh answers, because by default Log Analytics [repeats one for two minutes](https://learn.microsoft.com/azure/azure-monitor/logs/api/cache).
- **Sign-in is MSAL in the page,** with two app registrations that let in only you, and no secret. The token that the page gets is good for that API and nothing else.
- **It installs as an app,** with an icon and a window of its own. Chrome on Android [asks for](https://web.dev/articles/install-criteria) a manifest with a name, a start address, a display mode, and icons of 192 and 512 pixels. Since version 108 it [doesn't ask for a service worker](https://developer.chrome.com/blog/update-install-criteria), and the page has none. So it doesn't work offline, and it can't tell you when a run ends: push notifications take a service worker, and [a private key](https://web.dev/articles/push-notifications-web-push-protocol) on a server.
- **It reports problems to Application Insights,** sign-in above all, with a key that every visitor can read. The key adds telemetry and does nothing else. It's the one exception to the repository's rule of no keys.
- **What issues wrote shows as text.** The page never parses it as HTML, links only to github.com, and has a strict Content Security Policy.
- **It deploys without a key.** main.bicep deploys the site and the Logic App. A GitHub workflow uploads the page as a managed identity, whenever main changes it.
- **It costs about nothing.** The site is on the Free plan. Each visit runs eight of the Logic App's operations, and an hour of watching a run about a thousand. The first few thousand a month are free. Queries on the workspace's tables are free.

The first version was one Python file on Container Apps, behind the platform's own sign-in, which was never set up. It took about 13 seconds to wake up after a quiet spell. [docs/06](06-static-web-apps-poc.md) compares the two, and the tag [swa-poc-2026-12-21](https://github.com/mmaitre314/az-sf/tree/swa-poc-2026-12-21) keeps the first.

### Who builds what

- **Claude, in this repository:** the infrastructure, the sign-in, the guard rails and a first page.
- **The worker:** the dashboard's features, one small issue at a time.
  - Each issue comes with tests that run without Azure, against [dashboard/sample.json](../dashboard/sample.json).
  - The issues are labeled `dashboard`, and wait for the owner to add `factory:ready`. The first four are [done](#the-live-runs): the pass rate, the issue board, the spend chart and each run's model calls.
  - Some also change the queries of the dashboard's API. The page deploys itself after a merge, but the API doesn't: that takes a redeploy of infra/main.bicep. Until then, the page has to cope with answers from the old API, and the issues say so.

## Steps for the owner

1. **Set up GitHub, once,** for the worker and for the dashboard's deploy. In Azure Cloud Shell or on your computer, signed in to the Azure CLI and the GitHub CLI:

   ```bash
   AZURE_RESOURCE_GROUP=<resource-group> factory/setup-github.sh
   ```

   It reads everything from the deployment, so nothing is pasted. It keeps strangers out first, then stores the secrets and creates the labels. It also warns if the agents' identity or the dashboard's deployer doesn't trust the subject of GitHub's tokens for main. For this repository, the subject names the owner and the repository by their numeric IDs as well as their names, as [docs/06](06-static-web-apps-poc.md#the-azureaccesstoken-policy) explains. infra/main.bicep writes it that way since 2026-12-14.
2. **Set up the dashboard's sign-in, once.** [dashboard/README.md](../dashboard/README.md#set-it-up) has the steps, with this script among them.
3. **Label an issue `factory:ready`.** It has to be one that you wrote. Those that Claude opens for you count: GitHub names you as their author. [TODO.md](TODO.md#the-factory) has the next ones, in order.

## Next

- **Workers for untrusted reports,** such as vulnerability reports from strangers. This worker isn't built for that: it can reach the internet. The first one that is runs in Azure since 2026-12-23, on a locked machine. [docs/08](08-workers-and-trust.md#next) has what comes after it.
- **A planning skill.** Claude would split a goal into small issues with tests.
- **Measure on the dashboard:** the pass rate, and the cost per merged pull request.
