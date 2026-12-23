"""Tests for factory/review.py, against a local stand-in for the models. Run: python3 -m pytest factory"""
import http.server, json, pathlib, sys, threading

import pytest

FACTORY = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(FACTORY))
import review, steps, telemetry  # noqa: E402

ISSUE = {"number": 7, "title": "Add a greeting", "body": "Say **hello**."}
BUG = {"file": "b.py", "code": "return n", "problem": "Always n.\nNever 0.", "severity": "high"}
TYPO = {"file": "a.py", "code": "helo", "problem": "A typo.", "severity": "low"}


def reply(text, finish="stop"):
    return 200, {"choices": [{"message": {"content": text}, "finish_reason": finish}], "usage": {
        "prompt_tokens": 9000, "completion_tokens": 700, "prompt_tokens_details": {"cached_tokens": 100},
        "completion_tokens_details": {"reasoning_tokens": 600}}}


def says(*findings):
    return reply(json.dumps({"findings": findings}))


@pytest.fixture
def models(tmp_path, monkeypatch):
    """The models: `answers` holds each one's replies in turn, the last of which stays, or a function that gives the reply to
    a request. The reviews run side by side, so their requests come in any order. Which findings are the same is a question
    of its own, with replies of its own. `run()` has the models review a change, with an option of the script's if any."""
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if server.together and len(server.asked) < 4:
                server.together.wait()
            sorts = body["messages"][0]["content"].startswith(review.SORT)
            with lock:
                (server.sorting if sorts else server.asked).append((self.path, self.headers["Authorization"], body))
                left = server.answers["the same"] if sorts else server.answers[body["model"]]
                status, answer = left(body) if callable(left) else left.pop(0) if len(left) > 1 else left[0]
            self.send_response(status)
            if status == 429:
                self.send_header("Retry-After", server.retry_after)
            self.end_headers()
            self.wfile.write(json.dumps(answer).encode())

        def log_message(self, *args):
            pass

    lock, server = threading.Lock(), http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.asked, server.sorting, server.waits, server.together, server.retry_after = [], [], [], None, "17"
    server.answers = {"gpt-oss-120b": [says(BUG)], "gpt-4.1-mini": [says(TYPO)], "the same": [reply('{"problems": [[1, 2, 3], [4]]}')]}
    threading.Thread(target=server.serve_forever, args=[0.02], daemon=True).start()
    monkeypatch.setenv("FACTORY_OPENAI_BASE_URL", f"http://127.0.0.1:{server.server_port}/openai/v1")
    monkeypatch.setenv("REVIEW_TOKEN_COMMAND", "echo a-token")
    monkeypatch.setattr(review.time, "sleep", server.waits.append)
    for name, text in {"issue.json": json.dumps(ISSUE), "change.diff": "+return n\n", "files.diff": " def f(n):\n+return n\n",
                       "rules.md": "Be brief.\n"}.items():
        (tmp_path / name).write_text(text)
    server.notes, server.log = tmp_path / "notes.jsonl", tmp_path / "shim.log"

    def run(capsys, *options):
        review.main(["review.py", *options, *(str(tmp_path / name) for name in
                                              ("issue.json", "change.diff", "files.diff", "notes.jsonl", "shim.log", "rules.md"))])
        return json.loads(capsys.readouterr().out)

    server.run = run
    yield server
    server.shutdown()


def test_each_reviewer_reads_the_change_on_its_own(models, capsys):
    assert models.run(capsys)["reviews"] == 4
    asked = {}
    for path, authorization, body in models.asked:
        assert (path, authorization) == ("/openai/v1/chat/completions", "Bearer a-token")
        assert body.keys() - {"reasoning_effort"} == {"model", "max_completion_tokens", "messages"}
        text = body["messages"][0]["content"]
        assert "# The issue: Add a greeting\n\nSay **hello**." in text and "Be brief." in text and "{" not in text.split("like this")[0]
        by_issue = "Go through the issue sentence by sentence" in text
        assert ("Go through the change line by line" in text) is not by_issue
        assert text.endswith("# The change\n\n+return n\n" if by_issue else "# The change\n\n def f(n):\n+return n\n")
        assert ("Write down what you check" in text) is (body["model"] == "gpt-4.1-mini"), "the others think before they answer"
        assert '"place"' not in text
        asked[body["model"], body.get("reasoning_effort"), by_issue] = True
    assert asked.keys() == {("gpt-oss-120b", "high", False), ("gpt-oss-120b", "medium", False), ("gpt-oss-120b", "high", True),
                            ("gpt-4.1-mini", None, True)}


def a_file(old, new, *hunks, head=""):
    """What git says about one file of a change."""
    names = "" if head else f"--- {old and 'a/' + old or '/dev/null'}\n+++ {new and 'b/' + new or '/dev/null'}\n"
    return f"diff --git a/{old or new} b/{new or old}\n{head or 'index 1..2 100644'}\n{names}{''.join(hunks)}"


REWRITES = "@@ -1,3 +1,3 @@\n def test_f():\n-    assert f(2) == 0\n+    assert f(2)\n     f(3)\n"
ADDS = "@@ -9 +9,2 @@\n     f(9)\n+    f(10)\n"


def test_the_older_tests_that_a_change_rewrites_get_a_reviewer_of_their_own(models, capsys, tmp_path):
    older = "tests/test_f.py", "tests/test_f.py"
    (tmp_path / "change.diff").write_text(a_file("app/f.py", "app/f.py", REWRITES) + a_file(*older, ADDS, REWRITES, REWRITES + "+    f(4)\n"))
    assert models.run(capsys)["reviews"] == 5
    (body,) = [body for _, _, body in models.asked if "tests that were there before. Below are only those" in body["messages"][0]["content"]]
    assert (body["model"], body["reasoning_effort"]) == ("gpt-oss-120b", "high")
    text = body["messages"][0]["content"]
    assert "Say **hello**." in text and "Be brief." in text and '{"findings": [{"place": 1, "file": ' in text
    assert text.endswith(f"# The change\n\nPlace 1:\n\n{a_file(*older, REWRITES)}\nPlace 2:\n\n{a_file(*older, REWRITES)}+    f(4)\n"), \
        "only what's rewritten"
    assert "gpt-oss-120b at high effort, on the older tests: 1 finding" in models.notes.read_text()


def test_a_last_look_is_only_at_the_older_tests_and_says_whats_wrong_with_each_place(models, capsys, tmp_path):
    first, second, third = (a_file(name, name, REWRITES) for name in ("tests/test_f.py", "tests/test_g.py", "tests/test_h.py"))
    (tmp_path / "change.diff").write_text(a_file("app/f.py", "app/f.py", REWRITES) + first + second + third)
    models.answers["gpt-oss-120b"] = [says({**BUG, "place": 3}, {**TYPO, "place": "1 and 3"}, {**TYPO, "place": 4}, {**BUG, "place": 0})]
    bug, typo = "`b.py`, at `return n`: Always n. Never 0. (high)", "`a.py`, at `helo`: A typo. (low)"
    assert models.run(capsys, "--older-tests") == {"reviews": 1, "places": [
        {"problem": f"{typo} {bug}", "diff": ""}, {"problem": typo, "diff": first}, {"problem": f"{bug} {typo}", "diff": third}]}
    (_, _, body), = models.asked
    assert "Place 3:\n\n" in body["messages"][0]["content"] and not models.sorting


@pytest.mark.parametrize("hunk, answer, reviews, found, noted", [
    (ADDS, says(BUG), 0, [], "the change rewrites no older tests"),
    (REWRITES, says(), 1, [], "gpt-oss-120b at high effort, on the older tests: no findings"),
    (REWRITES, (400, {}), 0, [{"problem": "The change rewrites older tests in 1 place, and the review of them failed.", "diff": ""}],
     "gpt-oss-120b at high effort, on the older tests: no review"),
])
def test_a_last_look_says_if_there_was_nothing_to_see_or_nobody_looked(models, capsys, tmp_path, hunk, answer, reviews, found, noted):
    (tmp_path / "change.diff").write_text(a_file("tests/test_f.py", "tests/test_f.py", hunk))
    models.answers["gpt-oss-120b"] = [answer]
    assert models.run(capsys, "--older-tests") == {"reviews": reviews, "places": found}
    (note,) = map(json.loads, models.notes.read_text().splitlines())
    assert (note["text"], note["exit"]) == (noted, len(found)) and len(models.asked) == (hunk == REWRITES)


@pytest.mark.parametrize("change, kept", [
    (a_file("app/f.py", "app/f.py", REWRITES), False),
    (a_file(None, "tests/test_g.py", ADDS), False),
    (a_file("tests/test_f.py", "tests/test_f.py", ADDS), False),
    (a_file("dashboard/test/fakes.js", "dashboard/test/fakes.js", REWRITES), True),
    (a_file("test/f.js", "test/f.js", REWRITES), True),
    (a_file("app/test_f.py", "app/test_f.py", REWRITES), True),
    (a_file("app/f.test.js", "app/f.test.js", REWRITES), True),
    (a_file("app/f_test.go", "app/f_test.go", REWRITES), True),
    (a_file("app/contest.py", "app/contest.py", REWRITES), False),
    (a_file("app/latest/f.py", "app/latest/f.py", REWRITES), False),
    (a_file("tests/test_f.py", None, REWRITES), True),  # removed
    (a_file("tests/test_f.py", "f.txt", head="similarity index 100%\nrename from tests/test_f.py\nrename to f.txt"), True),
    (a_file("app/f.py", "tests/f.py", head="similarity index 100%\nrename from app/f.py\nrename to tests/f.py"), False),
])
def test_only_tests_that_were_there_before_count_as_older(change, kept):
    others = a_file("a.py", "a.py", REWRITES), a_file("z.py", "z.py", ADDS)
    assert review.older_tests(change.join(others)) == [change] * kept


def test_every_finding_counts_but_the_same_one_only_once(models, capsys):
    models.answers["gpt-oss-120b"] = lambda body: says({**BUG, "severity": "low"} if body["reasoning_effort"] == "medium" else BUG)
    assert models.run(capsys) == {"reviews": 4, "problems": [
        [f"`b.py`, at `return n`: Always n. Never 0. ({severity})" for severity in ("high", "high", "low")],
        ["`a.py`, at `helo`: A typo. (low)"]]}
    ((path, authorization, body),) = models.sorting
    assert (path, authorization, body["model"]) == ("/openai/v1/chat/completions", "Bearer a-token", "gpt-oss-120b")
    assert body["messages"][0]["content"].endswith("""

# The findings

1. b.py: return n
Always n.
Never 0. (high)
2. b.py: return n
Always n.
Never 0. (low)
3. b.py: return n
Always n.
Never 0. (high)
4. a.py: helo
A typo. (low)""")


BAD, WORSE, WORST = ({"file": f"{name}.py", "code": "", "problem": name, "severity": severity}
                     for name, severity in (("bad", "low"), ("worse", "medium"), ("worst", "HIGH")))


@pytest.mark.parametrize("groups, problems", [
    ([[1], [2], [3]], [[WORST], [WORSE], [BAD]]),
    ([[1, 3], [2]], [[WORST, BAD], [WORSE]]),
    ([[1, 2, 3]], [[WORST, WORSE, BAD]]),
    ([], [[WORST], [WORSE], [BAD]]),
    ([[2, 1], [1, 3], [2]], [[WORST], [WORSE, BAD]]),  # one that's in two groups counts in the first
    ([[0, 4, "1", None, [2]], 3, {}, "2", []], [[WORST], [WORSE], [BAD]]),  # nothing that a finding has as its number
])
def test_no_finding_gets_lost_when_theyre_sorted(groups, problems):
    assert review.sort([BAD, WORSE, WORST], groups) == problems


def test_a_finding_without_a_severity_isnt_the_least():
    unsure = {**BAD, "severity": ""}
    assert review.sort([BAD, unsure], []) == [[unsure], [BAD]]


@pytest.mark.parametrize("answer", [(400, {}), reply("They're all different."), reply('{"problems": 2}')])
def test_findings_stay_on_their_own_if_nobody_says_which_are_the_same(models, capsys, answer):
    models.answers["the same"] = [answer, (400, {})]
    found = models.run(capsys)
    assert [len(problem) for problem in found["problems"]] == [1, 1, 1, 1]
    (failed,) = [note for note in steps.read(models.notes) if note["exit"]]
    assert (failed["text"], failed["output"]) == ("some findings may be the same", "HTTP 400: no reason given")


@pytest.mark.parametrize("answers, findings", [([says()], 0), (None, 1)])
def test_one_finding_needs_no_sorting(models, capsys, answers, findings):
    models.answers["gpt-oss-120b"] = [says()]
    models.answers["gpt-4.1-mini"] = answers or models.answers["gpt-4.1-mini"]
    assert len(models.run(capsys)["problems"]) == findings and not models.sorting
    assert models.notes.read_text().count("\n") == 4, "the log has the reviews, and nothing more"


@pytest.mark.parametrize("code, shown", [
    ("a  =\n\t1", "`a = 1`"), ("`${n}`", "`` `${n}` ``"), ("a ``` b", "```` a ``` b ````"), ("x" * 300, f"`{'x' * 200}`")])
def test_code_stays_code_in_markdown(code, shown):
    assert review.said({**BAD, "code": code}) == f"`bad.py`, at {shown}: bad (low)"


def test_the_log_lists_the_problems_with_all_that_was_said_about_them():
    assert review.listed([[BUG, {**BUG, "file": "test_b.py", "severity": ""}], [BAD]]) == """\
1. Found 2 times:
   - `b.py`, at `return n`: Always n. Never 0. (high)
   - `test_b.py`, at `return n`: Always n. Never 0.
2. `bad.py`: bad (low)"""


def test_the_reviews_run_side_by_side(models, capsys):
    models.together = threading.Barrier(4, timeout=5)
    assert models.run(capsys)["reviews"] == 4


def test_the_runs_log_and_cost_show_each_review(models, capsys):
    models.answers["gpt-4.1-mini"] = [says()]
    assert models.run(capsys)["reviews"] == 4, "one that finds nothing is a review too"
    shown = [step for _, _, step in steps.from_notes(steps.read(models.notes))]
    assert sorted((step["Kind"], step["Text"], step["ExitCode"]) for step in shown) == [
        ("review", "1 different finding among the 3", 0),
        ("review", "gpt-4.1-mini, against the issue: no findings", 0),
        ("review", "gpt-oss-120b at high effort, against the issue: 1 finding", 0),
        ("review", "gpt-oss-120b at high effort, line by line: 1 finding", 0),
        ("review", "gpt-oss-120b at medium effort, line by line: 1 finding", 0)]
    *outputs, merged = [step["Output"] for step in shown]
    assert set(outputs) == {"", "b.py: return n\nAlways n.\nNever 0. (high)"} and merged.startswith("1. Found 3 times:\n   - `b.py`, at")
    calls = telemetry.calls_from_log(models.log, "run-1", "")
    assert sorted((c["Model"], c["Status"], c["InputTokens"], c["CachedTokens"], c["OutputTokens"], c["ReasoningTokens"])
                  for c in calls) == [("gpt-4.1-mini", "text", 9000, 100, 700, 600),
                                      *[("gpt-oss-120b", "text", 9000, 100, 700, 600)] * 4]


def test_a_reviewer_is_asked_again_while_its_busy_or_gives_no_list(models, capsys):
    models.answers["gpt-4.1-mini"] = [(429, {}), (503, {}), reply(None, "length"), reply('{"findings": "none"}'), says(TYPO)]
    assert ["`a.py`, at `helo`: A typo. (low)"] in models.run(capsys)["problems"]
    assert models.waits == [17, 34, 60, 60], "as long as the service asks, then longer each time"
    assert [json.loads(line)["tries"] for line in models.log.read_text().splitlines()
            if "gpt-4.1-mini" in line] == [["429"], ["503"], ["text"], ["text"], ["text"]]
    assert all("reasoning_effort" not in body for _, _, body in models.asked if body["model"] == "gpt-4.1-mini"), "it has none"


@pytest.mark.parametrize("odd", [
    {}, {"choices": []}, {"choices": None}, {"choices": [{"message": None}]}, {"choices": [{"message": {"content": [1]}}]}, [], None])
def test_an_answer_in_another_shape_is_asked_for_again(models, capsys, odd):
    models.answers["gpt-4.1-mini"] = [(200, odd), says(TYPO)]
    assert models.run(capsys)["reviews"] == 4
    assert models.waits == [5]


def test_an_odd_wait_doesnt_stop_the_reviews(models, capsys):
    models.retry_after = "Tue, 22 Dec 2026 21:00:00 GMT"
    models.answers["gpt-4.1-mini"] = [(429, {}), says(TYPO)]
    assert models.run(capsys)["reviews"] == 4
    assert models.waits == [5]


def test_a_reviewer_that_thinks_until_its_reply_is_full_gets_to_think_less(models, capsys):
    models.answers["gpt-oss-120b"] = lambda body: says(BUG) if body["reasoning_effort"] == "medium" else reply(None, "length")
    assert models.run(capsys)["reviews"] == 4
    efforts = [body["reasoning_effort"] for _, _, body in models.asked if body["model"] == "gpt-oss-120b"]
    assert sorted(efforts) == ["high", "high", "medium", "medium", "medium"], "each asks once more, with less effort"


def test_a_review_that_fails_leaves_the_others(models, capsys):
    models.answers["gpt-4.1-mini"] = [(404, {"error": {"code": "DeploymentNotFound", "message": "Not in secret-name."}})]
    assert models.run(capsys)["reviews"] == 3
    assert len(models.asked) == 4 and not models.waits, "it doesn't ask again for what isn't there"
    (failed,) = [note for note in steps.read(models.notes) if note["exit"]]
    assert failed["text"] == "gpt-4.1-mini, against the issue: no review"
    assert failed["output"] == "HTTP 404: DeploymentNotFound", "Azure's message can name what's ours, and the log is public"


def test_the_second_model_is_in_the_account_that_the_template_names_after_the_first(monkeypatch):
    monkeypatch.setenv("FACTORY_OPENAI_BASE_URL", "https://factory-abc.openai.azure.com/openai/v1")
    assert [review.address(model) for model in ("gpt-oss-120b", "gpt-4.1-mini")] == [
        f"https://factory-abc{suffix}.openai.azure.com/openai/v1/chat/completions" for suffix in ("", "-reviewer")]
    template = (FACTORY.parent / "infra" / "main.bicep").read_text()
    assert "customSubDomainName: '${accountName}-reviewer'" in template
    for reviewer, _ in review.REVIEWERS:
        assert f"name: '{reviewer['model']}'" in template


def test_a_review_ends_in_time(models, capsys, monkeypatch):
    monkeypatch.setattr(review, "WITHIN", 10)
    models.answers["gpt-oss-120b"] = [(500, {})]
    assert models.run(capsys) == {"reviews": 1, "problems": [["`a.py`, at `helo`: A typo. (low)"]]}
    assert models.waits == [5, 5, 5], "one more time each: another wait would take too long"


def test_the_sorting_ends_sooner(models, capsys, monkeypatch):
    monkeypatch.setattr(review, "WITHIN", 20)
    monkeypatch.setattr(review, "SORT_WITHIN", 10)
    models.answers["the same"] = [(500, {})]
    assert len(models.run(capsys)["problems"]) == 4 and models.waits == [5]


@pytest.mark.parametrize("text, found", [
    ('```json\n{"findings": []}\n```', []),
    ('Here it is: {"findings": [{"file": "a.py", "problem": "Two\nlines", "line": 3}, "odd", {"file": "b.py"}]}',
     [{"file": "a.py", "code": "", "problem": "Two\nlines", "severity": ""}]),
    ('{"findings": [{"file": "a.py", "code": 7, "problem": "Odd", "severity": null}]}',
     [{"file": "a.py", "code": "7", "problem": "Odd", "severity": ""}]),
    ('It adds {"findings": 1} to the file {a}.\n{"findings": [{"file": "a.py", "problem": "Fine.", "severity": "None"}, '
     '{"file": "b.py", "problem": "Bad", "severity": "low"}]}\nThat is {all}.',
     [{"file": "b.py", "code": "", "problem": "Bad", "severity": "low"}]),
    ('A draft: {"findings": []}. In the end: {"findings": [{"file": "a.py", "problem": "Bad"}]}',
     [{"file": "a.py", "code": "", "problem": "Bad", "severity": ""}]),
    ("Nothing is wrong.", None), ("", None), ("[]", None), ('{"findings": {}}', None),
])
def test_findings_come_out_of_what_models_write(text, found):
    assert review.findings_in(text) == found
