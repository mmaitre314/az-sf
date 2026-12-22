# The factory's runtime

What coding agents run with, in Azure or in GitHub Actions. The smoke test in [evals/codex-smoke](../evals/codex-smoke) uses these files, and so does the worker that takes issues ([docs/05](../docs/05-worker-pool-and-dashboard.md)).

## The worker

When the repository's owner labels one of their own issues `factory:ready`, [.github/workflows/factory-worker.yml](../.github/workflows/factory-worker.yml) runs a coding agent on it, and the agent's change comes back as a draft pull request. Nobody else can start it, and it takes nobody else's issues.

- [worker.sh](worker.sh) is the work job. It runs Codex with gpt-oss-120b on the issue, as a separate Linux user that holds no token, then runs the checks and saves the agent's changes as a patch.
- [publish.sh](publish.sh) is the publish job, whose token can push. It runs none of the agent's code: it applies the patch to a fresh checkout, opens a draft pull request and reports on the issue.
- [prompts/worker.md](prompts/worker.md) is what the agent is told besides the issue.
- [setup-github.sh](setup-github.sh) sets up a repository for the worker and for the [dashboard](../dashboard/README.md)'s deploy, once. It has GitHub keep changes to `main`, pull requests, new issues and workflows to the owner, stores the secrets that the jobs need, and creates the worker's labels. Run it in Azure Cloud Shell or on your computer, after deploying [infra/main.bicep](../infra/main.bicep).

## Shared parts

- [gpt_oss_shim.py](gpt_oss_shim.py) is a local proxy between Codex and gpt-oss-120b on Azure. It works around the ways Azure loses the model's tool calls ([docs/04](../docs/04-codex-on-azure.md)), logs the tokens each call uses, and in the worker signs the requests itself and caps the number of calls.
- [telemetry.py](telemetry.py) sends a run's record and its model calls to Log Analytics, through the Logs Ingestion API.
- [checks.sh](checks.sh) runs the repository's checks: the Python tests, the dashboard's browser test and a build of every Bicep file. Run it before you commit.
- [codex-config.toml](codex-config.toml) holds Codex's settings, as a template the scripts fill in.
- [bin/entra-token](bin/entra-token) prints a Microsoft Entra token from the managed identity, in Azure, so nothing needs an API key. [bin/github-token](bin/github-token) does the same in GitHub Actions, by trading the job's OpenID Connect token.
