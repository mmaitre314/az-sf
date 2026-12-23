# The factory's runtime

What coding agents run with, in Azure or in GitHub Actions. There are two workers: one takes your issues ([docs/05](../docs/05-worker-pool-and-dashboard.md)), and one takes reports that strangers write ([docs/08](../docs/08-workers-and-trust.md)). The two trials in [evals/](../evals/) use these files too.

## The worker on your issues

When the repository's owner labels one of their own issues `factory:ready`, [.github/workflows/factory-worker.yml](../.github/workflows/factory-worker.yml) runs a coding agent on it, and the agent's change comes back as a draft pull request. Nobody else can start it, and it takes nobody else's issues.

- [worker.sh](worker.sh) is the work job. It first runs the checks on main as it is, and stops if they fail. Then it runs Codex with gpt-oss-120b on the issue, as a separate Linux user that holds no token, and the checks again. If they fail, the agent gets to see why and goes on, for six rounds at most. If they still fail, a fresh agent tries. Then the reviews look at the change. If the checks pass, a fresh agent takes each problem that the reviews found, and a fix that makes the checks fail stays out. In the end, one more review looks at the older tests that the change still rewrites. The job itself puts back what the issue doesn't ask for, if the checks pass with that, and saves the change as a patch.
- [review.py](review.py) has two models review the change, five times in all. Two reviews go through the change line by line, two through the issue sentence by sentence, and one through the places where it rewrites older tests, since agents like to make a test fit their code. That last one runs again at the end, since the agents that settle the problems do the same. They can only read, so some of what they find is wrong. One more call says which findings are about the same problem.
- [publish.sh](publish.sh) is the publish job, whose token can push. It runs none of the agent's code: it applies the patch to a fresh checkout, opens a draft pull request and reports on the issue.
- [prompts/worker.md](prompts/worker.md) is what the first agent is told besides the issue. [prompts/fixer.md](prompts/fixer.md) is for the ones after it, which each prove or refute one problem by running something, and fix it if it's real.
- [setup-github.sh](setup-github.sh) sets up a repository for the worker and for the [dashboard](../dashboard/README.md)'s deploy, once. It has GitHub keep changes to `main`, pull requests, new issues and workflows to the owner, stores the secrets that the jobs need, and creates the worker's labels. Run it in Azure Cloud Shell or on your computer, after deploying [infra/main.bicep](../infra/main.bicep).

## The worker on reports

A vulnerability report from a stranger can order an agent to do anything, and bring code that does it. So this worker runs in Azure, in the job `factory-reports` of [infra/reports.bicep](../infra/reports.bicep), and its agents get sandboxes that reach the model and nothing else. It turns a report into a failing test that proves the bug, or finds that there's none to show. Nothing of the report goes to GitHub: the log of the run is on the dashboard, and the test is in that log.

- [report.py](report.py) is the job. It cuts the report down to plain text, has Codex try its claims in a locked sandbox, and runs the test that the agent leaves in a second one, which reaches nothing at all. It holds the tokens, so it runs nothing that comes out of a sandbox.
- [sandbox.py](sandbox.py) makes the sandboxes, with their network rules, and the snapshot that they start from.
- [ways_out.py](ways_out.py) runs in each sandbox before the report goes in, and tries to get out. If anything works, the run stops there.
- [prompts/report.md](prompts/report.md) is what the agent is told besides the report.

So far it only had a made-up report, which [evals/untrusted-report/](../evals/untrusted-report/README.md) sends it. Whoever starts the job hands it a report in the variable `REPORT`, and in `ABOUT` the folder of this repository with the code that it's about. Where real ones arrive isn't decided yet.

## Shared parts

- [install-tools.sh](install-tools.sh) installs what an agent needs to work on this repo, at pinned versions: Codex, ripgrep, Bicep, pytest and a browser. The worker on your issues runs it at the start of each run. The one on reports has a snapshot with these tools in it, which it makes again each month and when this script changes.
- [gpt_oss_shim.py](gpt_oss_shim.py) is a local proxy between Codex and gpt-oss-120b on Azure. It reads the model's replies token by token, because Azure drops most of its tool calls, and gives the model its reasoning back ([docs/04](../docs/04-codex-on-azure.md)). When Azure is busy, it waits. It logs the tokens each call uses, caps the number of calls, and tells the agent when little of its budget is left. For the worker on your issues it also signs the requests, so that the agent holds no token.
- [telemetry.py](telemetry.py) sends a run's record, its model calls and its log to Log Analytics, through the Logs Ingestion API. The worker calls it every 30 seconds while a run goes on, and it sends what's new.
- [steps.py](steps.py) turns Codex's session file into the steps of a run's log, which the dashboard shows.
- [checks.sh](checks.sh) runs the repository's checks: the Python tests, the dashboard's browser test and a build of every Bicep file. Run it before you commit.
- [codex-config.toml](codex-config.toml) holds Codex's settings, as a template the scripts fill in.
- [bin/entra-token](bin/entra-token) prints a Microsoft Entra token from the managed identity, in Azure's containers and jobs, so nothing needs an API key. [bin/github-token](bin/github-token) does the same in GitHub Actions, by trading the job's OpenID Connect token.

## The stages of a run

The `Stages` column of a run's record lists what the run goes through, in order, from its start to the merged change. Each run brings its own list, and the dashboard shows whatever list it gets. So a new kind of worker, or another order, takes no change to the page. A worker sends the whole list with each record, and may add to it as it goes.

A stage is an object with these fields:

| Field | What it holds |
|---|---|
| `Name` | What gets done in it, such as `Write the change` |
| `State` | `done`, `running`, `waiting` (for the owner), `failed`, or `todo` if it's still to come |
| `Start`, `End` | When it started and ended, such as `2026-12-13T02:36:20Z`. Left out as long as it hasn't. |
| `Result` | What came out of it, in a few words, such as `5 reviews, 2 findings`. Left out if there's nothing to say. |
| `Branch`, `Until` | Only in stages that end on GitHub, after the worker is done: the branch of the run's pull request, and whether the stage ends once that's `opened` or `merged`. The worker leaves such a stage `todo`, and the page asks GitHub how far it is. |

There are two lists so far:

- The worker's: `Set up`, `Write the change`, `Review it`, `Settle the findings`, `Open a pull request` and `Merge it`. The last two end on GitHub. [worker.sh](worker.sh) keeps it.
- The one of the [worker on reports](../evals/untrusted-report/README.md): `Read the report`, `Get a locked machine`, `Reproduce the bug` and `Check the test`. Nothing of it ends on GitHub.

Runs from before 2026-12-23, and the smoke test's, have no stages.
