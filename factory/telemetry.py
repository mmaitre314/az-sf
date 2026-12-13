#!/usr/bin/env python3
"""Sends a coding agent's run, and the model calls it made, to the factory's Log Analytics workspace.

Usage: python3 telemetry.py RUN_JSON [SHIM_LOG]

RUN_JSON is a file with the run's fields, named like the columns of FactoryRuns_CL in infra/telemetry.bicep. RunId,
Source and Outcome are required. With SHIM_LOG, the shim's log for the run, the script adds a FactoryCalls_CL record
for each model call, and works out the run's model calls, tries, tokens and cost from them. Without it, the run keeps
the token counts given in RUN_JSON, as the agent reported them.

The records go through the Logs Ingestion API to FACTORY_INGEST_ENDPOINT, using the data collection rule whose
immutable ID is FACTORY_RULE_ID. Both come from main.bicep's outputs. The script signs in with the Microsoft Entra
token that FACTORY_TOKEN_COMMAND prints, by default "entra-token https://monitor.azure.com". No keys.
Without FACTORY_INGEST_ENDPOINT, it prints the records instead. It exits with 1 if sending fails.
"""
import datetime, json, os, subprocess, sys, time, urllib.error, urllib.request

# List prices in US dollars per million tokens, (input, output), as of December 2026: Azure AI Foundry, Global
# Standard. Cached input tokens are counted at the input price.
PRICES = {"gpt-oss-120b": (0.15, 0.60)}

TOKENS = ("InputTokens", "CachedTokens", "OutputTokens", "ReasoningTokens")
COUNTS = ("Commands", "ModelCalls", "Tries", "EmptyReplies", "Rewritten", "Recovered")
TEXT = ("Repo", "Task", "Title", "Agent", "Model", "Checks", "Url")


def iso(seconds):
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def cost(model, input_tokens, output_tokens):
    """Estimated cost in US dollars, or 0 for a model without a known price."""
    price_in, price_out = PRICES.get(model, (0, 0))
    return round((input_tokens * price_in + output_tokens * price_out) / 1e6, 6)


def calls_from_log(path, run_id, model):
    """One FactoryCalls_CL record for each model call in the shim's log."""
    calls = []
    with open(path) as f:
        for line in f:
            if not line.strip():
                continue
            entry = json.loads(line)
            if not entry.get("path", "").endswith("/responses") or entry.get("refused"):
                continue  # not a model call, or one the shim refused because the run's budget was used up
            tries, usage = entry.get("tries") or [], entry.get("usage") or {}
            calls.append({
                "TimeGenerated": iso(entry["time"]), "RunId": run_id, "Model": entry.get("model") or model,
                "Status": tries[-1] if tries else "", "Tries": len(tries), "LatencyMs": entry.get("ms", 0),
                "InputTokens": usage.get("input", 0), "CachedTokens": usage.get("cached", 0),
                "OutputTokens": usage.get("output", 0), "ReasoningTokens": usage.get("reasoning", 0),
                "Rewritten": len(entry.get("rewritten") or []), "Recovered": len(entry.get("recovered") or []),
            })
    return calls


def run_record(fields, calls=None):
    """The FactoryRuns_CL record for a run: its fields, with totals from its model calls when there are any."""
    missing = [k for k in ("RunId", "Source", "Outcome") if not fields.get(k)]
    if missing:
        raise ValueError(f"the run needs {', '.join(missing)}")
    run = {"TimeGenerated": iso(time.time()), "DurationSec": 0.0, **dict.fromkeys(TEXT, ""),
           **dict.fromkeys(COUNTS + TOKENS, 0), **fields}
    if calls:
        for k in TOKENS + ("Tries", "Rewritten", "Recovered"):
            run[k] = sum(c[k] for c in calls)
        run["ModelCalls"] = len(calls)
        run["EmptyReplies"] = sum(c["Status"] == "empty" for c in calls)
    run["CostUsd"] = cost(run["Model"], run["InputTokens"], run["OutputTokens"])
    return run


def token():
    command = os.environ.get("FACTORY_TOKEN_COMMAND") or "entra-token https://monitor.azure.com"
    result = subprocess.run(command, shell=True, capture_output=True, text=True)
    value = result.stdout.strip()
    if result.returncode or not value or value == "null":
        raise RuntimeError(f"no token from FACTORY_TOKEN_COMMAND (exit {result.returncode})")
    return value


def send(stream, records, endpoint, rule_id, bearer, attempts=4):
    """Posts records to a stream of the data collection rule, retrying while a new role assignment propagates."""
    url = f"{endpoint.rstrip('/')}/dataCollectionRules/{rule_id}/streams/Custom-{stream}?api-version=2023-01-01"
    for i in range(0, len(records), 500):  # each request must stay under 1 MB
        body = json.dumps(records[i:i + 500]).encode()
        for attempt in range(attempts):
            request = urllib.request.Request(url, data=body, method="POST", headers={
                "Authorization": f"Bearer {bearer}", "Content-Type": "application/json"})
            try:
                urllib.request.urlopen(request, timeout=60).close()
                break
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", "replace")[:300]
                if (e.code not in (403, 429) and e.code < 500) or attempt == attempts - 1:
                    raise RuntimeError(f"HTTP {e.code} from the Logs Ingestion API: {detail}") from None
            time.sleep(15 * (attempt + 1))


def main(argv):
    if len(argv) not in (2, 3):
        sys.exit(__doc__)
    with open(argv[1]) as f:
        fields = json.load(f)
    calls = calls_from_log(argv[2], fields.get("RunId"), fields.get("Model", "")) if len(argv) == 3 else []
    run = run_record(fields, calls)
    endpoint, rule_id = os.environ.get("FACTORY_INGEST_ENDPOINT"), os.environ.get("FACTORY_RULE_ID")
    if not endpoint:
        for record in [run] + calls:
            print(json.dumps(record))
        return 0
    try:
        bearer = token()
        send("FactoryRuns", [run], endpoint, rule_id, bearer)
        if calls:
            send("FactoryCalls", calls, endpoint, rule_id, bearer)
    except (RuntimeError, urllib.error.URLError, OSError) as e:
        print(f"telemetry: not sent: {e}", file=sys.stderr)
        return 1
    print(f"telemetry: sent run {run['RunId']} ({run['Outcome']}, ${run['CostUsd']:.4f}) and {len(calls)} model calls")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
