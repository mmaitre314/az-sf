# The factory's runtime

What coding agents run with, in Azure or in GitHub Actions. The worker that takes issues uses these files ([docs/05](../docs/05-worker-pool-and-dashboard.md)), and so do the two trials in [evals/](../evals/).

## The worker

When the repository's owner labels one of their own issues `factory:ready`, [.github/workflows/factory-worker.yml](../.github/workflows/factory-worker.yml) runs a coding agent on it, and the agent's change comes back as a draft pull request. Nobody else can start it, and it takes nobody else's issues.

- [worker.sh](worker.sh) is the work job. It first runs the checks on main as it is, and stops if they fail. Then it runs Codex with gpt-oss-120b on the issue, as a separate Linux user that holds no token, and the checks again. If they fail, the agent gets to see why and goes on, for six rounds at most. If they still fail, a fresh agent tries. Then the reviews look at the change. If the checks pass, a fresh agent takes each problem that the reviews found, and a fix that makes the checks fail stays out. In the end, one more review looks at the older tests that the change still rewrites. The job itself puts back what the issue doesn't ask for, if the checks pass with that, and saves the change as a patch.
- [review.py](review.py) has two models review the change, five times in all. Two reviews go through the change line by line, two through the issue sentence by sentence, and one through the places where it rewrites older tests, since agents like to make a test fit their code. That last one runs again at the end, since the agents that settle the problems do the same. They can only read, so some of what they find is wrong. One more call says which findings are about the same problem.
- [publish.sh](publish.sh) is the publish job, whose token can push. It runs none of the agent's code: it applies the patch to a fresh checkout, opens a draft pull request and reports on the issue.
- [prompts/worker.md](prompts/worker.md) is what the first agent is told besides the issue. [prompts/fixer.md](prompts/fixer.md) is for the ones after it, which each prove or refute one problem by running something, and fix it if it's real.
- [setup-github.sh](setup-github.sh) sets up a repository for the worker and for the [dashboard](../dashboard/README.md)'s deploy, once. It has GitHub keep changes to `main`, pull requests, new issues and workflows to the owner, stores the secrets that the jobs need, and creates the worker's labels. Run it in Azure Cloud Shell or on your computer, after deploying [infra/main.bicep](../infra/main.bicep).

## Shared parts

- [install-tools.sh](install-tools.sh) installs what an agent needs to work on this repo, at pinned versions: Codex, ripgrep, Bicep, pytest and a browser. The worker runs it at the start of each run. It can also prepare a sandbox ahead of time ([docs/08](../docs/08-workers-and-trust.md)).
- [gpt_oss_shim.py](gpt_oss_shim.py) is a local proxy between Codex and gpt-oss-120b on Azure. It reads the model's replies token by token, because Azure drops most of its tool calls, and gives the model its reasoning back ([docs/04](../docs/04-codex-on-azure.md)). When Azure is busy, it waits. It logs the tokens each call uses, and in the worker it signs the requests itself, caps the number of calls, and tells the agent when little of its budget is left.
- [telemetry.py](telemetry.py) sends a run's record, its model calls and its log to Log Analytics, through the Logs Ingestion API. The worker calls it every 30 seconds while a run goes on, and it sends what's new.
- [steps.py](steps.py) turns Codex's session file into the steps of a run's log, which the dashboard shows.
- [checks.sh](checks.sh) runs the repository's checks: the Python tests, the dashboard's browser test and a build of every Bicep file. Run it before you commit.
- [codex-config.toml](codex-config.toml) holds Codex's settings, as a template the scripts fill in.
- [bin/entra-token](bin/entra-token) prints a Microsoft Entra token from the managed identity, in Azure, so nothing needs an API key. [bin/github-token](bin/github-token) does the same in GitHub Actions, by trading the job's OpenID Connect token.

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

Runs from before 2026-12-23, and the smoke test's, have no stages.
