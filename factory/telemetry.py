#!/usr/bin/env python3
"""Sends a coding agent's run, the model calls it made and its log to the factory's Log Analytics workspace.

Usage: python3 telemetry.py RUN_JSON [SHIM_LOG [STEPS]]

RUN_JSON is a file with the run's fields, named like the columns of FactoryRuns_CL in infra/telemetry.bicep. RunId,
Source and Outcome are required. With SHIM_LOG, the shim's log for the run, the script adds a FactoryCalls_CL record
for each model call, and works out the run's model calls, tries, tokens and cost from them. Without it, the run keeps
the token counts given in RUN_JSON, as the agent reported them. With STEPS, the agent's log as steps.py writes it, it
adds a FactorySteps_CL record for each step, and counts the run's steps and commands. Either file may be missing.

A run can be sent again and again while it goes on, with the outcome "running". Each time, the script sends the run as
it stands, and only the calls and steps that it hasn't sent before: RUN_JSON.sent keeps how many it has. So a run can
have several records in FactoryRuns_CL, of which the last one counts.

The records go through the Logs Ingestion API to FACTORY_INGEST_ENDPOINT, using the data collection rule whose
immutable ID is FACTORY_RULE_ID. Both come from main.bicep's outputs. The script signs in with the Microsoft Entra
token that FACTORY_TOKEN_COMMAND prints, by default "entra-token https://monitor.azure.com". No keys.
Without FACTORY_INGEST_ENDPOINT, it prints the records instead. It exits with 1 if sending fails.
"""
import datetime, json, os, subprocess, sys, time, urllib.error, urllib.request

# List prices in US dollars per million tokens, (input, output), as of December 2026: Azure AI Foundry, Global
# Standard. Cached input tokens are counted at the input price.
PRICES = {"gpt-oss-120b": (0.15, 0.60), "gpt-4.1-mini": (0.40, 1.60)}

TOKENS = ("InputTokens", "CachedTokens", "OutputTokens", "ReasoningTokens")
COUNTS = ("Commands", "ModelCalls", "Tries", "EmptyReplies", "Rewritten", "Recovered", "Steps")
COMMANDS = ("command", "read", "search", "list")  # the kinds of steps in which the agent ran one
TEXT = ("Repo", "Task", "Title", "Agent", "Model", "Checks", "Url")
MAX_REQUEST = 900_000  # bytes. The Logs Ingestion API takes 1 MB.


def iso(seconds):
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def cost(model, input_tokens, output_tokens):
    """Estimated cost in US dollars, or 0 for a model without a known price."""
    price_in, price_out = PRICES.get(model, (0, 0))
    return round((input_tokens * price_in + output_tokens * price_out) / 1e6, 6)


def lines_of(path):
    """The rows of a file of JSON lines. A last line that isn't all there yet doesn't count."""
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return [json.loads(line) for line in f.read().split("\n")[:-1] if line.strip()]


def calls_from_log(path, run_id, model):
    """One FactoryCalls_CL record for each model call in the shim's log. review.py adds its own there."""
    calls = []
    for entry in lines_of(path):
        if not entry.get("path", "").endswith(("/responses", "/chat/completions")) or entry.get("refused"):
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


def run_record(fields, calls=None, steps=()):
    """The FactoryRuns_CL record for a run: its fields, with totals from its model calls and steps when there are any."""
    missing = [k for k in ("RunId", "Source", "Outcome") if not fields.get(k)]
    if missing:
        raise ValueError(f"the run needs {', '.join(missing)}")
    run = {"TimeGenerated": iso(time.time()), "DurationSec": 0.0, "Stages": [], **dict.fromkeys(TEXT, ""),
           **dict.fromkeys(COUNTS + TOKENS, 0), **fields}
    if steps:
        run["Steps"], run["Commands"] = len(steps), sum(s["Kind"] in COMMANDS for s in steps)
    if calls:
        for k in TOKENS + ("Tries", "Rewritten", "Recovered"):
            run[k] = sum(c[k] for c in calls)
        run["ModelCalls"] = len(calls)
        run["EmptyReplies"] = sum(c["Status"] == "empty" for c in calls)
    # Each call at its own model's price: the reviews are another model's.
    run["CostUsd"] = round(sum(cost(c["Model"], c["InputTokens"], c["OutputTokens"]) for c in calls or [run]), 6)
    return run


def token():
    command = os.environ.get("FACTORY_TOKEN_COMMAND") or "entra-token https://monitor.azure.com"
    result = subprocess.run(command, shell=True, capture_output=True, text=True)
    value = result.stdout.strip()
    if result.returncode or not value or value == "null":
        raise RuntimeError(f"no token from FACTORY_TOKEN_COMMAND (exit {result.returncode})")
    return value


def send(stream, records, endpoint, rule_id, bearer, attempts):
    """Posts records to a stream of the data collection rule, retrying while a new role assignment propagates."""
    url = f"{endpoint.rstrip('/')}/dataCollectionRules/{rule_id}/streams/Custom-{stream}?api-version=2023-01-01"
    for body in bodies(records):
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


def bodies(records):
    """The records as JSON lists, each small enough for one request."""
    batch, size = [], 0
    for text in map(json.dumps, records):
        if batch and size + len(text) > MAX_REQUEST:
            yield f"[{','.join(batch)}]".encode()
            batch, size = [], 0
        batch.append(text)
        size += len(text) + 1
    if batch:
        yield f"[{','.join(batch)}]".encode()


def sent_before(path, run_id):
    """How many records of each stream were sent for this run."""
    try:
        with open(path) as f:
            sent = json.load(f)
    except (OSError, ValueError):
        sent = {}
    return sent if sent.get("RunId") == run_id else {"RunId": run_id}


def main(argv):
    if len(argv) not in (2, 3, 4):
        sys.exit(__doc__)
    with open(argv[1]) as f:
        fields = json.load(f)
    run_id = fields.get("RunId")
    calls = calls_from_log(argv[2], run_id, fields.get("Model", "")) if len(argv) > 2 else []
    steps = [{"RunId": run_id, **step} for step in lines_of(argv[3])] if len(argv) > 3 else []
    run = run_record(fields, calls, steps)
    endpoint, rule_id = os.environ.get("FACTORY_INGEST_ENDPOINT"), os.environ.get("FACTORY_RULE_ID")
    if not endpoint:
        for record in [run] + calls + steps:
            print(json.dumps(record))
        return 0
    sent, new = sent_before(argv[1] + ".sent", run_id), []
    attempts = 1 if run["Outcome"] == "running" else 4  # while it's running, the next time is soon enough
    try:
        bearer = token()
        send("FactoryRuns", [run], endpoint, rule_id, bearer, attempts)
        for stream, records in (("FactoryCalls", calls), ("FactorySteps", steps)):
            send(stream, records[sent.get(stream, 0):], endpoint, rule_id, bearer, attempts)
            new.append(len(records) - sent.get(stream, 0))
            sent[stream] = len(records)
            with open(argv[1] + ".sent", "w") as f:
                json.dump(sent, f)
    except (RuntimeError, urllib.error.URLError, OSError) as e:
        print(f"telemetry: not sent: {e}", file=sys.stderr)
        return 1
    print(f"telemetry: sent run {run_id} ({run['Outcome']}, ${run['CostUsd']:.4f}), {new[0]} model calls and {new[1]} steps")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
