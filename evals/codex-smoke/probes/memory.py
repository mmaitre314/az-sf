# Does Azure give gpt-oss-120b back its own reasoning between tool calls? The model picks a secret number in its
# reasoning, calls a tool, and after the tool's output states the number. If the reasoning isn't passed back, the
# number it states won't match the one in its first reasoning. Tries the reasoning items as returned (encrypted, as
# Codex sends them), as plain reasoning text, as a summary only, and as returned plus the text.
# Usage: python3 probes/memory.py OPENAI_BASE_URL TRIALS [VARIANTS]   (needs factory/bin/entra-token on PATH)
import json, re, subprocess, sys, urllib.error, urllib.request
base, trials = sys.argv[1], int(sys.argv[2])
def token():
    return subprocess.run(["entra-token"], capture_output=True, text=True).stdout.strip()
def call(body):
    req = urllib.request.Request(base + "/responses", data=json.dumps(body).encode(), method="POST",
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
VARIANTS = sys.argv[3].split(",") if len(sys.argv) > 3 else ["encrypted", "reasoning_text", "summary_only", "both"]
for variant in VARIANTS:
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
        said = re.findall(r"\b\d{6}\b", answer)
        ok = bool(said) and said[-1] in picked
        hits += ok
        print(f"{variant} #{t}: picked {picked[-1]}, said {said[-1:] or answer[:80]!r} -> {'same' if ok else 'different'}")
    print(f"{variant}: {hits} of {trials} remembered")
