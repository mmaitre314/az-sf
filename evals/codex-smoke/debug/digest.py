# Summarizes the proxy log: what Codex asked for and what came back, one exchange at a time.
import collections, json, sys
def short(s, n=300):
    s = s if isinstance(s, str) else json.dumps(s)
    return s if len(s) <= n else s[:n] + f"... ({len(s)} chars)"
for i, line in enumerate(open(sys.argv[1]), 1):
    x = json.loads(line)
    if not x["path"].split("?")[0].endswith("/responses"):
        print(f"#{i} {x['method']} {x['path']} -> {x['status']}")
        continue
    req = x["request"] or {}
    items = req.get("input", []) if isinstance(req.get("input"), list) else []
    print(f"#{i} POST responses -> {x['status']} | {len(items)} input items, last: {[it.get('type', it.get('role')) for it in items[-3:]]} | tools: {[t.get('name', t.get('type')) for t in req.get('tools', [])]}")
    for it in items[-4:]:
        if it.get("type") == "function_call_output":
            print("   tool output sent:", short(it.get("output"), 200))
        elif it.get("type") == "function_call":
            print(f"   call sent back: name={it.get('name')} namespace={it.get('namespace')} args={short(it.get('arguments', ''), 200)}")
        elif it.get("type") == "reasoning":
            print(f"   reasoning sent back: encrypted={bool(it.get('encrypted_content'))} content={short(it.get('content'), 200)}")
    events, final = collections.Counter(), None
    for l in x["response"].splitlines():
        if l.startswith("data: ") and l[6:].strip() not in ("", "[DONE]"):
            try:
                d = json.loads(l[6:])
            except ValueError:
                print("   undecodable event:", short(l, 200)); continue
            events[d.get("type")] += 1
            if d.get("type") in ("response.completed", "response.incomplete", "response.failed", "error"):
                final = d
            if d.get("type") == "response.output_item.done":
                it = d.get("item", {})
                print(f"   item done: type={it.get('type')} name={it.get('name')} status={it.get('status')} "
                      f"args={short(it.get('arguments', ''), 250)} text={short(''.join(c.get('text', '') for c in (it.get('content') or []) + (it.get('summary') or []) if isinstance(c, dict)), 250)} "
                      f"encrypted={'encrypted_content' in it and bool(it.get('encrypted_content'))}")
    if not events and x["response"]:
        print("   body:", short(x["response"], 400))
    print("   events:", dict(events))
    if final:
        r = final.get("response", final)
        print("   final:", short({k: r.get(k) for k in ("status", "incomplete_details", "error", "usage")}, 500))
