// A run's log, the way Claude Code shows one. What the agent thought and said is in the open, and what it did is one line
// per step, which opens to what went in and what came out. Files that it read and searched in a row fold into one line.
//
// The steps come from the dashboard's API. factory/steps.py says what kinds there are. They quote files, test output and
// whatever else the agent saw, so they go on the page as text, through el(), like all the rest. While the run goes on, the
// log reads on from its last step every few seconds.
//
// index.html loads this file before app.js, whose functions it uses.
"use strict";

const LOOKS = ["read", "search", "list"]; // the kinds of steps that change nothing
const SHOWN_LINES = 10; // of a long text. Another tap shows the others.
const READ_ON_AFTER = 20e3; // ms
const READ_ON_WITHIN = 5 * 60e3; // ms, when the API keeps failing
const MAY_ARRIVE_FOR = 10 * 60e3; // ms after a run's end, for its last steps

// A line that opens, or that starts out open. What's inside is built then, because a log can hold a megabyte of text.
function fold(attrs, line, inside, open = false) {
  const details = el("details", attrs, el("summary", {}, ...line));
  details.open = open;
  if (open) details.append(...inside());
  else details.addEventListener("toggle", () => details.append(...inside()), { once: true });
  return details;
}

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

// A text's first lines, or its last ones, and the others in a fold. A diff's lines show what they add and remove.
function textLines(text, { end = false, diff = false } = {}) {
  const all = text.trimEnd().split("\n");
  const change = { "+": "added", "-": "removed", "@": "place", "*": "place" };
  const block = (some) => el("pre", {}, ...some.map((line) =>
    el("span", (diff && change[line[0]]) ? { class: change[line[0]] } : {}, `${line}\n`)));
  if (all.length <= SHOWN_LINES + 2) return [block(all)];
  const rest = all.length - SHOWN_LINES;
  return end
    ? [fold({ class: "more" }, [`… ${many(rest, "line")} before`], () => [block(all.slice(0, rest))]), block(all.slice(rest))]
    : [block(all.slice(0, SHOWN_LINES)), fold({ class: "more" }, [`… ${many(rest, "more line")}`],
      () => [block(all.slice(SHOWN_LINES))])];
}

// The Markdown that agents write the most, bold and code, built as elements.
function marked(text) {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((part) =>
    /^\*\*.+\*\*$/.test(part) ? el("b", {}, ...marked(part.slice(2, -2)))
      : /^`.+`$/.test(part) ? el("code", {}, part.slice(1, -1)) : part);
}

// Files by their names, which fit on a phone. The whole paths are inside the fold.
function fileNames(paths) {
  return el("b", {}, paths.split("\n").map((path) => path === "." ? "all files" : path.split("/").pop() || path).join(", "));
}

// The line of a failed step's output that says what went wrong. Many tools go on to say something else after it.
function whatWentWrong(output) {
  const all = output.trim().split("\n");
  return (all.find((line) => /^\s*(FAIL|✖|not ok|error|\w*Error\b|Traceback)/i.test(line)) ?? all.at(-1)).trim();
}

// One step, as an item of the list. `at` says how far into the run a step was, in milliseconds.
function stepItem(step, at) {
  const seconds = Math.max(0, Math.floor(at(step) / 1000));
  const time = el("time", {}, `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
  const item = (kind, ...inside) => el("li", { class: `step ${kind}` }, ...inside);
  const line = (what) => [el("span", { class: "what" }, ...what), time];
  const text = step.Text || "";
  const output = step.Output || "";
  const failed = step.ExitCode ? " failed" : "";
  const wrong = (line) => failed ? [el("span", { class: "wrong" }, line)] : [];
  const took = step.DurationMs >= 5000 ? duration(step.DurationMs / 1000) : "";
  const inGray = (...words) => words.length ? [el("span", { class: "took" }, ...words)] : [];
  const paths = step.Path?.includes("/") ? [el("p", { class: "label" }, step.Path)] : [];
  // Opens to the files that the step was about, and what it returned.
  const opens = (kind, what, options) =>
    item(kind, output ? fold({}, line(what), () => [...paths, ...textLines(output, options)]) : el("div", {}, ...line(what)));
  switch (step.Kind) {
    case "stage": return item("stage", el("h2", {}, text), time);
    case "thought": return item("thought", el("details", {}, el("summary", {}, text)));
    case "said": return item("said", el("p", {}, ...marked(text)));
    case "compacted": return item("thought", el("p", {}, "Its history got too long for the model, so it was summed up."));
    case "error": return item("command failed", el("div", {}, ...line(["The agent stopped. ", text])));
    case "checks": return opens("checks" + failed, [el("b", {}, "The factory's checks: "), text,
      ...(took ? inGray(DOT + took) : [])], { end: true });
    case "review": return opens("review" + failed, [el("b", {}, "Review: "), text, ...(took ? inGray(DOT + took) : [])]);
    case "read": return opens("look", ["Read ", fileNames(step.Path), ...(text ? [`, lines ${text}`] : []),
      ...wrong(whatWentWrong(output))]);
    case "search": return opens("look", ["Searched ", fileNames(step.Path), " for ", el("code", {}, text)]);
    case "list": return opens("look", ["Listed ", fileNames(step.Path)]);
    case "edit": return opens("edit" + failed, [`${text} `, fileNames(step.Path), ...(failed ? wrong(output.split("\n")[0])
      : [" ", el("span", { class: "plus" }, `+${step.Added ?? 0}`), " ", el("span", { class: "minus" }, `−${step.Removed ?? 0}`)])],
    { diff: !failed });
    default: return opens("command" + failed, [el("code", {}, text),
      ...inGray(...(took ? [took] : []), ...(took && failed ? [DOT] : []),
        ...(failed ? [el("span", { class: "minus" }, `exit ${step.ExitCode}`)] : [])),
      ...wrong(whatWentWrong(output))], { end: true });
  }
}

// Splits the steps where the list has an item: looks in a row share one, with the thoughts between them.
function grouped(steps) {
  const groups = [];
  for (let i = 0; i < steps.length;) {
    let end = i; // of the looks in a row
    let looks = 0;
    for (let j = i; j < steps.length && (steps[j].Kind === "thought" || LOOKS.includes(steps[j].Kind)); j++) {
      if (steps[j].Kind !== "thought") [end, looks] = [j + 1, looks + 1];
    }
    groups.push(steps.slice(i, looks > 1 ? end : i + 1));
    i += groups.at(-1).length;
  }
  return groups;
}

// A group, as an item of the list. `itemOf` gives a step's own item, and `open` says whether a fold starts out open.
function groupItem(steps, at, itemOf, open) {
  if (steps.length === 1) return itemOf(steps[0]);
  const looks = steps.filter((step) => LOOKS.includes(step.Kind));
  const files = new Set(looks.filter((step) => step.Kind === "read").map((step) => step.Path)).size;
  const searches = looks.filter((step) => step.Kind !== "read").length;
  const words = [...(files ? [`read ${many(files, "file")}`] : []), ...(searches ? [`searched ${many(searches, "time")}`] : [])]
    .join(", ");
  const item = stepItem({ ...looks[0], Kind: "looks", Output: "" }, at);
  return el("li", { class: "step look" }, fold({}, [el("span", { class: "what" }, words[0].toUpperCase() + words.slice(1)),
    item.querySelector("time")], () => [el("ol", { class: "steps" }, ...steps.map(itemOf))], open));
}

// The log on the screen: its run and steps, and what it's drawn with. Null while the page shows the runs.
let openedLog = null;

// Whether there's more to come: the run goes on, or it just ended and its last steps are on their way.
function goesOn({ run, steps }, now) {
  if (!run) return false;
  if (run.Outcome === "running") return !lost(run, now);
  return steps.length < run.Steps && now - parseTime(run.TimeGenerated) < MAY_ARRIVE_FOR;
}

// Shows what's new in the log: the run on top, the steps, and what's to come. Items that stay as they were aren't drawn
// again, and a step that moves into a group keeps its item, so what you opened stays open.
function drawLog(log, now = new Date()) {
  const { run, steps, items } = log;
  log.head.replaceChildren(...(run ? runHead(run, now) : [el("div", { class: "title" }, log.runId)]));
  const start = steps.length ? parseTime(steps[0].TimeGenerated) : now;
  const at = (step) => parseTime(step.TimeGenerated) - start;
  const itemOf = (step) => items[step.Step] ??= stepItem(step, at);
  const groups = grouped(steps);
  const key = (group) => `${group[0].Step}-${group.at(-1).Step}`;
  let same = 0;
  while (same < groups.length && log.drawn[same] === key(groups[same])) same++;
  const wasOpen = log.list.children[same]?.querySelector("details")?.open;
  while (log.list.children.length > same) log.list.lastChild.remove();
  log.list.append(...groups.slice(same).map((group, i) => groupItem(group, at, itemOf, i === 0 && wasOpen)));
  log.drawn = groups.map(key);
  const missing = (run?.Steps || 0) - steps.length;
  const more = goesOn(log, now);
  log.state.textContent = more && run.Outcome === "running" ? "The run goes on. New steps show up here."
    : more ? "The last steps are on their way." : missing > 0 ? `${many(missing, "step")} of this log didn't arrive.`
      : steps.length ? "" : "No log of this run. They stay for 30 days.";
}

// Reads the log's new steps, and the runs, which the API returns with every answer.
async function readOn(log) {
  // Steps can arrive out of order, so it asks for all that follow the last one before a gap.
  let after = 0;
  while (log.steps[after]?.Step === after + 1) after++;
  const answer = await api.ask(`&log=${encodeURIComponent(log.runId)}&after=${after}`);
  if (openedLog !== log) return;
  const read = runsIn(answer);
  showRuns({ ...read, time: Date.now() });
  log.run = read.runs.find((run) => run.RunId === log.runId) ?? log.run;
  log.steps = [...log.steps.slice(0, after), ...rowsOf(answer, "steps")];
  // At the end of the page, it stays there, as a terminal does.
  const atEnd = log.drawn.length && innerHeight + scrollY >= document.documentElement.scrollHeight - 50;
  drawLog(log);
  if (atEnd) scrollTo(0, document.documentElement.scrollHeight);
}

// The page shows the runs, or the log of the run that the address names, such as #log=worker-1-1, so that a phone's back
// button leads from one to the other. The runs stay as they were, and where they were.
let runsScroll = 0;
function showView(e) {
  const runId = new URLSearchParams(location.hash.slice(1)).get("log");
  if (runId === (openedLog?.runId ?? null)) return;
  if (!openedLog) runsScroll = scrollY;
  if (runId) {
    if (e && !openedLog) history.replaceState({ fromRuns: true }, "");
    document.body.dataset.view = "log";
    openLog(runId, shown?.runs.find((run) => run.RunId === runId));
    scrollTo(0, 0);
  } else {
    openedLog = null;
    delete document.body.dataset.view;
    $("log").replaceChildren();
    scrollTo(0, runsScroll);
    if (shown && Date.now() - shown.time > RELOAD_AFTER) updateRuns();
  }
}

// Back to the runs. If you came from there, that's the browser's own way back.
function leaveLog() {
  if (history.state?.fromRuns) history.back();
  else location.replace("#");
}

// Shows the log of a run, and follows it until the run has ended or you leave.
async function openLog(runId, run) {
  const log = { runId, run, steps: [], items: {}, drawn: [], head: el("div", { class: "run" }),
    list: el("ol", { class: "steps" }), state: el("p", { class: "label", role: "status" }, "Reading the log…") };
  openedLog = log;
  if (run) log.head.append(...runHead(run, new Date()));
  const back = el("a", { href: "#" }, "‹ Runs");
  back.addEventListener("click", (e) => {
    e.preventDefault();
    leaveLog();
  });
  const toEnd = el("button", { type: "button", class: "link" }, "Last step ↓");
  toEnd.addEventListener("click", () => scrollTo(0, document.documentElement.scrollHeight));
  $("log").replaceChildren(el("nav", {}, back, toEnd), el("section", { class: "card" }, log.head, log.list, log.state));
  let wait = READ_ON_AFTER;
  while (openedLog === log) {
    try {
      await readOn(log);
      if (!goesOn(log, new Date())) return;
      wait = READ_ON_AFTER;
    } catch (e) {
      if (openedLog !== log) return;
      wait = Math.min(2 * wait, READ_ON_WITHIN);
      log.state.textContent = `Couldn't read ${log.steps.length ? "on" : "the log"}. Trying again in ${duration(wait / 1000)}. `
        + failure(e);
      report.exception(e, { step: "log" });
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    while (document.visibilityState !== "visible") {
      await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true }));
    }
  }
}
