# The factory's runtime

What coding agents run with, in Azure or in CI. The smoke test in [evals/codex-smoke](../evals/codex-smoke) uses these files, and so will the worker that takes issues.

- [gpt_oss_shim.py](gpt_oss_shim.py) is a local proxy between Codex and gpt-oss-120b on Azure. It works around the ways Azure loses the model's tool calls: see [docs/04](../docs/04-codex-on-azure.md).
- [codex-config.toml](codex-config.toml) holds Codex's settings, as a template the scripts fill in.
- [bin/entra-token](bin/entra-token) prints a Microsoft Entra token from the managed identity, so nothing needs an API key.
