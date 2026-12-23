#!/usr/bin/env python3
"""Looks for a word in everything that GitHub shows the public of a repository.

Usage: python3 search.py WORD SINCE [REPOSITORY]

SINCE is a time such as 2026-12-23T10:00:00Z. Of the workflow runs, it only looks at those that went on after it, since the
others can't know the word. Everything else it looks at whole: each version of each file on any branch, tag or pull request
with its commits, the issues and pull requests with their comments and reviews, the releases, and what checks say. It needs
gh, signed in, and git.

It prints how much it read of each, and where the word is. A search that finds nothing proves nothing unless it would have
found something, so it also counts the texts with a word that's in all of them. Exits with 1 if it found the word, or if it
couldn't read something. It doesn't look at the repository's wiki, which nothing of the factory's writes to.
"""
import datetime, io, json, re, subprocess, sys, tempfile, zipfile

KNOWN = "factory"  # found in every place that this looks at
TEXTS = ("title", "body", "message", "name", "tag_name", "output", "head_branch", "display_title", "description")


def api(path):
    """One answer of GitHub's API, as bytes."""
    done = subprocess.run(["gh", "api", path], capture_output=True)
    if done.returncode:
        raise RuntimeError(f"{path}: {done.stderr.decode(errors='replace').strip()[:200]}")
    return done.stdout


def pages(path, key=None):
    """All that a list of GitHub's API holds."""
    found = []
    for page in range(1, 100):
        answer = json.loads(api(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}"))
        rows = answer[key] if key else answer
        found += rows
        if len(rows) < 100:
            return found


def in_git(repository):
    """Every version of every file, and every commit, on any branch, tag or pull request."""
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(["git", "clone", "-q", "--mirror", f"https://github.com/{repository}.git", folder], check=True)
        objects = subprocess.run(["git", "cat-file", "--batch", "--batch-all-objects"], cwd=folder, capture_output=True,
                                 check=True).stdout
        names = subprocess.run(["git", "for-each-ref"], cwd=folder, capture_output=True, check=True).stdout
    yield "names of branches, tags and pull requests", names
    at = 0
    while at < len(objects):
        end = objects.index(b"\n", at)
        name, kind, size = objects[at:end].decode().split()
        yield f"{kind} {name[:7]}", objects[end + 1:end + 1 + int(size)]
        at = end + 1 + int(size) + 1


def on_github(repository):
    """The issues, pull requests, comments, reviews and releases."""
    root = f"repos/{repository}"
    about = api(root)
    yield "the repository's own page", about
    if has := [what for what in ("discussions", "pages") if json.loads(about)[f"has_{what}"]]:
        raise RuntimeError(f"the repository has {' and '.join(has)} now, which this can't read yet")
    issues = pages(f"{root}/issues?state=all")
    for issue in issues:
        yield f"issue or pull request {issue['number']}", json.dumps(issue).encode()
        if "pull_request" in issue:
            for review in pages(f"{root}/pulls/{issue['number']}/reviews"):
                yield f"a review of {issue['number']}", json.dumps(review).encode()
    for what in ("issues/comments", "pulls/comments", "comments", "releases", "labels", "milestones?state=all", "deployments"):
        for row in pages(f"{root}/{what}"):
            yield f"{what} {row.get('id')}", json.dumps(row).encode()


def in_workflows(repository, since):
    """What the workflow runs since then print, keep and say."""
    root = f"repos/{repository}"
    yield "the list of workflows", api(f"{root}/actions/workflows")  # there even if none ran since then
    day_before = datetime.date.fromisoformat(since[:10]) - datetime.timedelta(days=1)  # one may go on past midnight
    for run in pages(f"{root}/actions/runs?created=>={day_before}", "workflow_runs"):
        if run["status"] == "completed" and run["updated_at"] < since:  # which stays at its start as long as it goes on
            continue
        name = f"run {run['id']}, {run['name']}"
        yield name, json.dumps(run).encode()
        if run["status"] != "completed":
            raise RuntimeError(f"{name} is still going on: search again when it's done")
        for job in pages(f"{root}/actions/runs/{run['id']}/jobs", "jobs"):
            yield f"{name}: job {job['name']}", json.dumps(job).encode()
            check = json.loads(api(f"{root}/check-runs/{job['id']}"))
            says = [check["output"], pages(f"{root}/check-runs/{job['id']}/annotations")]
            yield f"{name}: what {job['name']} says", json.dumps(says).encode()
        kept = pages(f"{root}/actions/runs/{run['id']}/artifacts", "artifacts")
        archives = [("log", f"{root}/actions/runs/{run['id']}/logs")] if run["conclusion"] != "skipped" else []
        archives += [(f"artifact {a['name']}", f"{root}/actions/artifacts/{a['id']}/zip") for a in kept if not a["expired"]]
        for what, path in archives:
            with zipfile.ZipFile(io.BytesIO(api(path))) as archive:
                for entry in archive.namelist():
                    yield f"{name}: {what}: {entry}", entry.encode() + b"\n" + archive.read(entry)


def search(word, since, repository="mmaitre314/az-sf"):
    """Prints what it looked at and where the word is. Returns the places with it, and what it couldn't read."""
    places = {"git": in_git(repository), "issues, pull requests and releases": on_github(repository),
              "workflow runs": in_workflows(repository, since)}
    wanted, known = re.compile(re.escape(word).encode(), re.I), KNOWN.encode()
    found, unread = [], []
    for place, texts in places.items():
        count = size = control = 0
        try:
            for name, content in texts:
                count, size, control = count + 1, size + len(content), control + (known in content)
                if wanted.search(content):
                    found.append(f"{place}: {name}")
        except (RuntimeError, subprocess.CalledProcessError, zipfile.BadZipFile) as e:
            unread.append(f"{place}: {e}")
        if not control:
            unread.append(f"{place}: not even \"{KNOWN}\" is there, so it wasn't read")
        print(f"{place}: read {count:,} texts, {size / 1e6:.1f} MB, {control:,} of them with \"{KNOWN}\"")
    for line in found:
        print(f"FOUND in {line}")
    for line in unread:
        print(f"couldn't read {line}")
    return found, unread


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        sys.exit(__doc__)
    sys.exit(any(search(*sys.argv[1:])))
