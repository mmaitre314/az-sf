# Does Azure give gpt-oss-120b back its own reasoning between tool calls? The model picks a secret number in its
# reasoning, calls a tool, and after the tool's output states the number. If the reasoning isn't passed back, the
# number it states won't match the one in its first reasoning. Tries it through Chat Completions, as the shim does, with
# the reasoning as the text of the message with the call; and through the Responses API, with the reasoning items as
# returned (encrypted, as Codex sends them), as plain reasoning text, as a summary only, and as returned plus the text.
# Usage: python3 probes/memory.py OPENAI_BASE_URL TRIALS [VARIANTS]   (needs factory/bin/entra-token on PATH)
import json, pathlib, re, subprocess, sys, urllib.error, urllib.request
sys.path[:0] = [str(folder / "factory") for folder in pathlib.Path(__file__).resolve().parents]
from gpt_oss_shim import read_reply
base, trials = sys.argv[1], int(sys.argv[2])
def token():
    return subprocess.run(["entra-token"], capture_output=True, text=True).stdout.strip()
def call(body, api="/responses"):
    req = urllib.request.Request(base + api, data=json.dumps(body).encode(), method="POST",
                                 headers={"Authorization": "Bearer " + token(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            message = json.loads(raw)["error"]["message"]
        except (ValueError, KeyError, TypeError):
            message = raw
        return {"error": f"HTTP {e.code}: {' '.join(str(message).split())[:300]}"}
tool = {"type": "function", "name": "get_weather", "description": "Get the weather for a city.",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"], "additionalProperties": False}}
prompt = ("Silently pick a random 6-digit number in your reasoning. Never write it outside your reasoning until I say so. "
          "First call get_weather for Paris. After you get the result, reply with the weather and then the exact number you picked.")
def text_of(item):
    return "".join(p.get("text", "") for p in (item.get("summary") or []) + (item.get("content") or []) if isinstance(p, dict))
def report(variant, t, picked, answer):
    said = re.findall(r"\b\d{6}\b", answer)
    ok = bool(said) and said[-1] in picked
    print(f"{variant} #{t}: picked {picked[-1]}, said {said[-1:] or answer[:80]!r} -> {'same' if ok else 'different'}")
    return ok
def chat(messages):
    r = call({"model": "gpt-oss-120b", "messages": messages, "logprobs": True, "reasoning_effort": "medium",
              "tools": [{"type": "function", "function": {k: v for k, v in tool.items() if k != "type"}}]}, "/chat/completions")
    return read_reply(r["choices"][0]) if not r.get("error") else (r["error"], "", None)
def chat_trial(t):
    ask = {"role": "user", "content": prompt}
    thought, _, made = chat([ask])
    picked = re.findall(r"\b\d{6}\b", thought)
    if not made or not picked:
        print(f"chat #{t}: skipped (call={bool(made)}, reasoning={thought[-200:]!r})"); return False
    _, said, _ = chat([ask, {"role": "assistant", "content": thought, "tool_calls": [
        {"id": "call_1", "type": "function", "function": {"name": made[0], "arguments": made[1]}}]},
        {"role": "tool", "tool_call_id": "call_1", "content": "18 C and sunny"}])
    return report("chat", t, picked, said)
VARIANTS = sys.argv[3].split(",") if len(sys.argv) > 3 else ["chat", "encrypted", "reasoning_text", "summary_only", "both"]
for variant in VARIANTS:
    if variant == "chat":
        print(f"chat: {sum(chat_trial(t) for t in range(trials))} of {trials} remembered"); continue
    hits = 0
    for t in range(trials):
        base_body = {"model": "gpt-oss-120b", "tools": [tool], "store": False, "include": ["reasoning.encrypted_content"],
                     "reasoning": {"effort": "medium", "summary": "auto"}}
        r1 = call(dict(base_body, input=[{"role": "user", "content": prompt}]))
        if r1.get("error"):
            print(f"{variant} #{t}: turn 1 {r1['error']}"); continue
        out = r1.get("output", [])
        fc = next((o for o in out if o.get("type") == "function_call"), None)
        rs = [o for o in out if o.get("type") == "reasoning"]
        picked = re.findall(r"\b\d{6}\b", " ".join(text_of(o) for o in rs))
        if not fc or not picked:
            print(f"{variant} #{t}: skipped (call={bool(fc)}, number in reasoning={picked[:1]})"); continue
        if variant == "encrypted":
            back = rs
        elif variant == "reasoning_text":
            back = [{"type": "reasoning", "summary": [], "content": [{"type": "reasoning_text", "text": text_of(o)}]} for o in rs]
        elif variant == "summary_only":
            back = [{"type": "reasoning", "summary": [{"type": "summary_text", "text": text_of(o)}]} for o in rs]
        else:  # both: as returned, plus the text as reasoning content
            back = [dict(o, content=[{"type": "reasoning_text", "text": text_of(o)}]) for o in rs]
        r2 = call(dict(base_body, input=[{"role": "user", "content": prompt}] + back + [fc,
                  {"type": "function_call_output", "call_id": fc["call_id"], "output": "18 C and sunny"}]))
        if r2.get("error"):
            print(f"{variant} #{t}: {r2['error']}"); continue
        answer = " ".join(text_of(o) for o in r2.get("output", []) if o.get("type") == "message")
        hits += report(variant, t, picked, answer)
    print(f"{variant}: {hits} of {trials} remembered")
