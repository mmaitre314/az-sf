# The factory's runtime

What coding agents run with, in Azure or in GitHub Actions. The worker that takes issues uses these files ([docs/05](../docs/05-worker-pool-and-dashboard.md)), and so do the two trials in [evals/](../evals/).

## The worker

When the repository's owner labels one of their own issues `factory:ready`, [.github/workflows/factory-worker.yml](../.github/workflows/factory-worker.yml) runs a coding agent on it, and the agent's change comes back as a draft pull request. Nobody else can start it, and it takes nobody else's issues.

- [worker.sh](worker.sh) is the work job. It runs Codex with gpt-oss-120b on the issue, as a separate Linux user that holds no token, then runs the checks. If they fail, the agent gets to see why and goes on, for three rounds at most. Then it saves the agent's changes as a patch.
- [publish.sh](publish.sh) is the publish job, whose token can push. It runs none of the agent's code: it applies the patch to a fresh checkout, opens a draft pull request and reports on the issue.
- [prompts/worker.md](prompts/worker.md) is what the agent is told besides the issue.
- [setup-github.sh](setup-github.sh) sets up a repository for the worker and for the [dashboard](../dashboard/README.md)'s deploy, once. It has GitHub keep changes to `main`, pull requests, new issues and workflows to the owner, stores the secrets that the jobs need, and creates the worker's labels. Run it in Azure Cloud Shell or on your computer, after deploying [infra/main.bicep](../infra/main.bicep).

## Shared parts

- [install-tools.sh](install-tools.sh) installs what an agent needs to work on this repo, at pinned versions: Codex, ripgrep, Bicep, pytest and a browser. The worker runs it at the start of each run. It can also prepare a sandbox ahead of time ([docs/08](../docs/08-workers-and-trust.md)).
- [gpt_oss_shim.py](gpt_oss_shim.py) is a local proxy between Codex and gpt-oss-120b on Azure. It reads the model's replies token by token, because Azure drops most of its tool calls, and gives the model its reasoning back ([docs/04](../docs/04-codex-on-azure.md)). When Azure is busy, it waits. It logs the tokens each call uses, and in the worker it signs the requests itself and caps the number of calls.
- [telemetry.py](telemetry.py) sends a run's record and its model calls to Log Analytics, through the Logs Ingestion API.
- [checks.sh](checks.sh) runs the repository's checks: the Python tests, the dashboard's browser test and a build of every Bicep file. Run it before you commit.
- [codex-config.toml](codex-config.toml) holds Codex's settings, as a template the scripts fill in.
- [bin/entra-token](bin/entra-token) prints a Microsoft Entra token from the managed identity, in Azure, so nothing needs an API key. [bin/github-token](bin/github-token) does the same in GitHub Actions, by trading the job's OpenID Connect token.
