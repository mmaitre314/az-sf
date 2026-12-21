// A browser test of the dashboard: how the page signs you in, reads the runs, shows them and reports what happened, with
// the real MSAL and no Azure. Chromium runs dashboard/site from a local server that sends the config file's headers, and
// the stand-ins in fakes.js answer for Microsoft Entra, the runs API and Application Insights.
//
// Needs Node and Playwright with Chromium. factory/checks.sh runs it when they're installed:
//
//   node --test dashboard/test/dashboard.test.js
"use strict";
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { API, CONFIG, CSP, DEPLOYED_INSIGHTS_HOST, INSIGHTS, RUNS_HOST, RUNS_URL, SAMPLE, SETTINGS, SITE_CONFIG, USER,
  FakeEntra, FakeInsights, FakeRunsApi, answerConfig, claimsOf, extraScopes, jwt, look, openPage, settle,
  start } = require("./fakes.js");

let site, origin;
let config = () => answerConfig(SETTINGS); // what /api/config answers

before(async () => {
  site = await start(() => config());
  origin = site.origin;
});

after(() => site?.stop());

// Has /api/config answer something else until the test ends.
function answerInstead(t, answer) {
  config = answer;
  t.after(() => { config = () => answerConfig(SETTINGS); });
}

// A page of its own, closed and checked when the test ends: see openPage in fakes.js.
async function open(t, entra, runs, options) {
  const { page, check } = await openPage(site, { entra, runs, ...options });
  t.after(check);
  return page;
}

const EXPECTED_TILES = { runs24h: "5", passed24h: "3 passed", cost24h: "$0.30", cost30d: "$0.81", tokens24h: "1.3M" };

// One call to the runs API for each load of the page, with the sign-in's token, which is for the factory's API.
function assertCalledAsTheUser(runs, token) {
  assert.deepEqual(runs.calls, [{ method: "GET", url: RUNS_URL, token }]);
  const claims = claimsOf(token);
  assert.equal(claims.aud, API.clientId);
  assert.equal(claims.azp, CONFIG.clientId);
}

test("the site blocks its built-in sign-ins, and lets the page connect to Entra and the runs API only", () => {
  assert.deepEqual(SITE_CONFIG.routes, ["aad", "github"].map((provider) =>
    ({ route: `/.auth/login/${provider}`, statusCode: 404 })));
  assert.deepEqual(CSP["connect-src"], ["'self'", "https://login.microsoftonline.com", `https://${RUNS_HOST}`,
    // Once the repository's owner allows its key: see dashboardTelemetry in infra/main.bicep.
    ...(DEPLOYED_INSIGHTS_HOST ? [`https://${DEPLOYED_INSIGHTS_HOST}`] : [])]);
  assert.deepEqual(CSP["script-src"], ["'self'"]);
});

// Telemetry's connection string comes even when sign-in isn't set up: that's when the page has the most to report.
test("/api/config hands the page the fields it reads, and none for sign-in until all are set", async () => {
  const ready = await answerConfig(SETTINGS);
  assert.deepEqual([ready.status, ready.body], [200, CONFIG]);
  // The browser may keep a ready answer for a while, but no other.
  assert.match(ready.headers["Cache-Control"], /^private, max-age=300, stale-while-revalidate=\d+$/);
  const telemetry = "DASHBOARD_INSIGHTS_CONNECTION_STRING";
  for (const name of Object.keys(SETTINGS).filter((n) => n !== telemetry)) {
    const { status, headers, body } = await answerConfig({ ...SETTINGS, [name]: "" });
    assert.deepEqual([status, headers["Cache-Control"]], [503, "no-store"], `without ${name}`);
    assert.deepEqual(Object.keys(body), ["error", "insightsConnectionString"]);
    assert.equal(body.insightsConnectionString, INSIGHTS.connectionString);
  }
  const { status, body } = await answerConfig({ ...SETTINGS, [telemetry]: "" });
  assert.deepEqual([status, body], [200, { ...CONFIG, insightsConnectionString: "" }]);
});

test("without sign-in set up, the page says so, and tells Application Insights", async (t) => {
  answerInstead(t, () => answerConfig({ ...SETTINGS, DASHBOARD_CLIENT_ID: "" }));
  const entra = new FakeEntra(origin);
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra), { expected: /status of 503/, insights });
  await page.goto(origin + "/");
  const { message } = await settle(page);
  assert.match(message, /Sign-in isn't set up yet/);
  assert.match(message, /Deploy infra\/dashboard-signin\.bicep/);
  assert.equal(entra.authorizations.length, 0, "no sign-in without the app's settings");
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["not set up"]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success]),
    [["GET /api/config", "503", false]]);
});

test("with no Entra session, the page tries silently, then signs in through Entra and reads the runs", async (t) => {
  const entra = new FakeEntra(origin);
  const runs = new FakeRunsApi(entra);
  const page = await open(t, entra, runs);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /Sign in to see the runs/);
  assert.match(shown.facts["Not by a hidden iframe (ssoSilent)"], /login_required/);
  const [silent] = entra.authorizations;
  assert.equal(silent.prompt, "none", "the first try is silent");
  assert.deepEqual(extraScopes(silent.scope), [API.scope], "it asks for the factory API's .default scope only");
  assert.equal(entra.grants.length, 0);
  assert.equal(runs.calls.length, 0);

  // Entra sends the sign-in to redirect.html, whose bridge hands it back to the page.
  await Promise.all([page.waitForURL((url) => url.pathname === "/redirect.html"),
    page.getByRole("button", { name: "Sign in with Microsoft" }).click()]);
  await page.waitForURL(`${origin}/`);
  shown = await settle(page);
  assert.equal(shown.message, null, shown.message);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.runs, SAMPLE.runs.length);
  assert.equal(shown.facts["Token from"], "sign-in page (redirect)");
  assert.equal(shown.facts["Signed in as"], USER.username);
  const interactive = entra.authorizations.at(-1);
  assert.equal(interactive.prompt, undefined, "the sign-in page can ask for credentials");
  assert.deepEqual(extraScopes(interactive.scope), [API.scope]);
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code"]);
  assertCalledAsTheUser(runs, [...entra.accessTokens][0]);

  // A reload signs in from the browser's cache: no trip to Entra.
  runs.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "access token cached in this browser");
  assert.equal(entra.grants.length, 1);
  assertCalledAsTheUser(runs, [...entra.accessTokens][0]);
});

test("with an Entra session, a hidden iframe signs in, and a token near its end is renewed with the refresh token",
  async (t) => {
    // MSAL renews tokens with less than five minutes left, so a two-minute one is due as soon as it arrives.
    const entra = new FakeEntra(origin, { session: true, lifetime: 120 });
    const runs = new FakeRunsApi(entra);
    const page = await open(t, entra, runs);
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");
    assert.equal(entra.authorizations[0].prompt, "none");

    runs.calls = [];
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
    assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
    assertCalledAsTheUser(runs, [...entra.accessTokens][1]);
  });

// MSAL finds a cached token again only if Entra's answer listed .default, which the page asks for. If it doesn't, each
// load costs one more trip to Entra, but still works.
test("when Entra's answers don't list .default, each load renews the token with the refresh token", async (t) => {
  const entra = new FakeEntra(origin, { session: true, listsDefault: false });
  const runs = new FakeRunsApi(entra);
  const page = await open(t, entra, runs);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");

  runs.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.ok(shown.facts["Not by access token cached in this browser"], "the cached token isn't found");
  assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
  assertCalledAsTheUser(runs, [...entra.accessTokens][1]);
});

test("when the runs API takes someone else's tokens only, the page says whose it takes", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra, { user: "someone-else" }), { expected: /status of 403/ });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.match(shown.message, /The runs API answered 403/);
  assert.match(shown.message, /account that deployed infra\/dashboard-signin\.bicep/);
});

test("when the runs API can't read Log Analytics, the page says so", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra, { broken: true }), { expected: /status of 502/ });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /The runs API answered 502/);
  assert.match(shown.message, /couldn't read Log Analytics/);
});

// Signs in through Entra's sign-in page: clicks the button, and waits for Entra to send the browser back to the page.
async function signInThroughEntra(page) {
  await Promise.all([page.waitForURL((url) => url.pathname === "/redirect.html"),
    page.getByRole("button", { name: "Sign in with Microsoft" }).click()]);
  await page.waitForURL(`${origin}/`);
  return settle(page);
}

// The page's clock, 19 minutes after the sample's last run, and the time zone that it shows times in.
const NOW = Date.parse("2026-12-13T03:00:00Z");
const HOUR = 3600e3;
const UTC = { timezoneId: "UTC" };

test("a run shows what it worked on, how it ended in words, how long ago, for how long and at what cost", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra), UTC);
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const items = await page.evaluate(() => [...document.querySelectorAll("#runs .run")].map((run) => [
    run.querySelector(".title").textContent, run.querySelector(".title a")?.href,
    run.querySelector(".status").className, run.querySelector(".status").lastChild.textContent,
    run.querySelector(".meta > span:last-child").textContent, run.querySelector(".checks").textContent]));
  const link = (id) => `https://github.com/mmaitre314/az-sf/actions/runs/${id}`;
  assert.deepEqual(items, [
    ["Show the last 14 days of spend as a bar chart", link(1001), "status good", "passed",
      "18 min ago · 7 min · 58 calls · $0.09", "worker · all 6 passed"],
    ["Add a page for each run, with its model calls", link(1000), "status critical", "checks failed",
      "1 h ago · 19 min · 120 calls · $0.18", "worker · failed: python tests"],
    ["Smoke test task t3-todo", undefined, "status good", "passed", "6 h ago · 59 s · 11 calls · $0.02",
      "smoke · held-out 5/5, 11 tests passing"],
    ["Smoke test task t2-orders", undefined, "status good", "passed", "6 h ago · 3 min · 42 calls · $0.08",
      "smoke · held-out 5/5, 9 tests passing"],
    ["Explain the budget cap in the README", link(999), "status neutral", "no change",
      "10 h ago · 5 min · 30 calls · $0.04", "worker · all 6 passed"],
    ["Retry the shim's token command when it fails", link(998), "status warning", "timed out",
      "13 h ago · 30 min · 200 calls · $0.32", "worker · failed: python tests"],
  ]);
});

test("what issues wrote shows as text, and a link that isn't GitHub's shows as no link", async (t) => {
  const title = "<script>alert(1)</script><img src=x onerror=alert(2)>";
  const run = { TimeGenerated: "2026-12-13T02:00:00Z", Source: "<i>worker</i>", Title: title, Outcome: "<u>odd</u>",
    Checks: "<b>bold</b>", DurationSec: 1, ModelCalls: 1, CostUsd: 0 };
  const urls = ["javascript:alert(1)", "https://github.com.example.org/x", "http://github.com/x", 7, null];
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeRunsApi(entra, { runs: urls.map((Url) => ({ ...run, Url })) }));
  await page.goto(origin + "/");
  assert.equal((await settle(page)).runs, urls.length);
  assert.equal(await page.locator("#runs :is(script, img, i, u, b, a)").count(), 0);
  assert.deepEqual(await page.locator("#runs .title").allTextContents(), urls.map(() => title));
  assert.deepEqual(await page.locator("#runs .checks").allTextContents(),
    urls.map(() => "<i>worker</i> · <b>bold</b>"));
  assert.match(await page.locator("#runs .status").first().textContent(), /<u>odd<\/u>$/);
});

test("without runs, the page says so", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const totals = [{ Runs24h: 0, Passed24h: 0, Cost24h: 0, Tokens24h: 0, Runs30d: 0, Cost30d: 0 }];
  const page = await open(t, entra, new FakeRunsApi(entra, { totals, runs: [] }));
  await page.goto(origin + "/");
  assert.deepEqual((await settle(page)).tiles,
    { runs24h: "0", passed24h: "0 passed", cost24h: "$0", cost30d: "$0", tokens24h: "0" });
  assert.equal(await page.locator("#runs").textContent(), "No runs in the last 30 days.");
});

test("numbers, costs, durations and ages fit a phone", async (t) => {
  const entra = new FakeEntra(origin);
  const page = await open(t, entra, new FakeRunsApi(entra));
  await page.goto(origin + "/");
  await settle(page);
  const shows = (name, values) => page.evaluate(([f, inputs]) => {
    const format = { compact, money, duration, ago: (seconds) => ago(new Date(0), new Date(seconds * 1000)) }[f];
    return inputs.map((input) => format(input));
  }, [name, Object.keys(values).map(Number)]);
  for (const [name, values] of Object.entries({
    compact: { 0: "0", 7: "7", 1284: "1,284", 10000: "10K", 12900: "12.9K", 557720: "558K", 4200000: "4.2M",
      1.5e9: "1.5B" },
    money: { 0: "$0", 0.004: "<$0.01", 0.080132: "$0.08", 12.5: "$12.50", 250: "$250", 1234.5: "$1,235" },
    duration: { 0: "0 s", 46: "46 s", 180: "3 min", 1800: "30 min", 7200: "2.0 h" },
    ago: { 20: "just now", 1080: "18 min ago", 25200: "7 h ago", 259200: "3 d ago" },
  })) assert.deepEqual(await shows(name, values), Object.values(values), name);
  assert.deepEqual(await page.evaluate(() => [compact, money, duration].map((format) => format(null))),
    ["0", "$0", "0 s"], "without a value");
  // Log Analytics' times can have seven digits of fractional seconds. Chromium takes them, but not every browser does.
  assert.equal(await page.evaluate(() => {
    const BrowserDate = Date;
    let taken;
    window.Date = function (text) { taken = text; };
    parseTime("2026-12-13T09:41:07.1234567Z");
    window.Date = BrowserDate;
    return taken;
  }), "2026-12-13T09:41:07.123Z");
});

// The runs that the page keeps in the browser.
const keptRuns = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("factory.dashboard.runs")));
// Loads the page while the runs API takes its time. Returns what the page shows until it answers, and a function that has
// it answer.
async function loadSlowly(page, runs, load = () => page.reload()) {
  let answer;
  runs.ready = new Promise((resolve) => { answer = resolve; });
  const called = runs.calls.length + 1;
  await load();
  for (let i = 0; i < 200 && runs.calls.length < called; i++) await page.waitForTimeout(20);
  assert.equal(runs.calls.length, called, "the page asks for new runs");
  return [await look(page), answer];
}
// The names of the entries in which MSAL keeps tokens, in localStorage.
const keptTokens = (page) => page.evaluate(() => Object.keys(localStorage)
  .filter((key) => /(access|refresh|id)token/i.test(key)));
const plain = (text) => text.replace(/\s/g, " "); // Chromium puts a narrow space before AM and PM

test("while new runs load, the page shows the last ones and when they were read, for a day", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const runs = new FakeRunsApi(entra);
  const page = await open(t, entra, runs, { ...UTC, expected: /status of 502/ });
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.equal(plain(shown.age), "As of 3:00 AM");
  assert.deepEqual(shown.tiles, EXPECTED_TILES);

  // Two hours later, with one more run to come: the last ones show at once, then the new ones.
  await page.clock.setFixedTime(NOW + 2 * HOUR);
  runs.totals = [{ ...SAMPLE.totals[0], Runs24h: 6 }];
  let answer;
  [shown, answer] = await loadSlowly(page, runs);
  assert.deepEqual([plain(shown.age), shown.message, shown.runs], ["As of 3:00 AM · updating…", null, 6]);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.match(await page.locator("#runs .meta").first().textContent(), /2 h ago/, "ages count from now");
  answer();
  shown = await settle(page);
  assert.deepEqual([plain(shown.age), shown.tiles.runs24h], ["As of 5:00 AM", "6"]);

  // The next day, when the runs API can't read Log Analytics: the last ones stay, under what went wrong.
  await page.clock.setFixedTime(NOW + 25 * HOUR);
  runs.broken = true;
  await page.reload();
  shown = await settle(page);
  assert.equal(plain(shown.age), "As of Sun 5:00 AM · couldn't update");
  assert.match(shown.message, /The runs API answered 502/);
  assert.equal(shown.tiles.runs24h, "6");

  // A day after they were read, they're gone.
  await page.clock.setFixedTime(NOW + 26 * HOUR + 1);
  runs.broken = false;
  [shown, answer] = await loadSlowly(page, runs);
  assert.deepEqual([shown.message, shown.tiles], ["Loading…", null]);
  assert.equal(await keptRuns(page), null);
  answer();
  shown = await settle(page);
  assert.equal(plain(shown.age), "As of 5:00 AM");
});

test("the last runs show to the account that read them only, and go when it has to sign in again, or with its tokens",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const runs = new FakeRunsApi(entra);
    const page = await open(t, entra, runs);
    await page.goto(origin + "/");
    await settle(page);
    for (const change of [{ account: "someone-else" }, { time: Date.now() + HOUR }, { runs: null }]) {
      await page.evaluate((changed) => {
        const kept = JSON.parse(localStorage.getItem("factory.dashboard.runs"));
        localStorage.setItem("factory.dashboard.runs", JSON.stringify({ ...kept, ...changed }));
      }, change);
      const [shown, answer] = await loadSlowly(page, runs);
      assert.deepEqual([shown.message, shown.tiles], ["Loading…", null], JSON.stringify(change));
      answer();
      assert.deepEqual((await settle(page)).tiles, EXPECTED_TILES);
    }

    // The browser's session ends, and MSAL's key to its tokens with it.
    await page.context().clearCookies();
    entra.session = false;
    await page.reload();
    let shown = await settle(page);
    assert.match(shown.message, /Sign in to see the runs/);
    assert.deepEqual([shown.tiles, await keptRuns(page)], [null, null]);

    // "Forget my tokens and runs in this browser". With a live session at Entra, the page signs in and starts over.
    const forget = async () => {
      await page.locator("#signin summary").click();
      await Promise.all([page.waitForEvent("load"), page.locator("#forget").click()]);
    };
    shown = await signInThroughEntra(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    let answer;
    [shown, answer] = await loadSlowly(page, runs, forget);
    assert.deepEqual([shown.message, shown.tiles, await keptRuns(page)], ["Loading…", null, null]);
    answer();
    await settle(page);
    assert.equal((await keptRuns(page)).runs.length, SAMPLE.runs.length);
    assert.equal((await keptTokens(page)).length, 3);
    // Without one, nothing is left.
    entra.session = false;
    await forget();
    shown = await settle(page);
    assert.match(shown.message, /Sign in to see the runs/);
    assert.deepEqual([await keptRuns(page), await keptTokens(page)], [null, []]);
  });

test("each load tells Application Insights its steps, its calls and how it ended, and a beacon the sign-in's start",
  async (t) => {
    const entra = new FakeEntra(origin);
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeRunsApi(entra), { insights });
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.match(shown.facts.Telemetry, /^\d+ events sent to Application Insights$/);
    await signInThroughEntra(page);
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);

    // Three loads, each an operation of its own, in one session of one user.
    const views = insights.of("Pageview");
    assert.deepEqual(views.map((view) => view.properties.outcome), ["sign-in needed", "dashboard", "dashboard"]);
    const loads = views.map((view) => view.load);
    assert.equal(new Set(loads).size, 3);
    for (const view of views) assert.equal(view.id, view.load);
    for (const tag of ["ai.session.id", "ai.user.id"]) {
      assert.equal(new Set(insights.envelopes.map((envelope) => envelope.tags[tag])).size, 1, `one ${tag}`);
    }

    // The facts under "How you were signed in", but your name: the silent try that failed, with Entra's error, then
    // the tokens from the sign-in page and from the browser's cache.
    const steps = (load) => insights.of("Message").filter((m) => m.load === load && m.properties.step)
      .map((m) => m.message.replace(/ms$/, "").replace(/: .*/, (value) => (/\d/.test(value) ? ": …" : value)));
    assert.deepEqual(steps(loads[0]), ["Not by a hidden iframe (ssoSilent): login_required"]);
    assert.deepEqual(steps(loads[1]), ["Token from: sign-in page (redirect)", "Token expires: …", "Sign-in took: …",
      "Runs read in: …"]);
    assert.deepEqual(steps(loads[2]), ["Token from: access token cached in this browser", "Token expires: …",
      "Sign-in took: …", "Runs read in: …"]);
    const silent = insights.of("Message").find((m) => m.properties.step === "Not by a hidden iframe (ssoSilent)");
    assert.equal(silent.properties.errorCode, "login_required");
    assert.match(silent.properties.message, /AADSTS50058/);
    // MSAL's warnings, as codes that its package's log-strings-mapping.json turns back into words. This one says that
    // the silent try had no hint of who you are.
    assert.deepEqual(insights.of("Message").filter((m) => m.properties.source === "MSAL")
      .map((m) => [m.load, m.severityLevel, m.message.replace(/^.* : (@azure\/msal-browser)@[\d.]+ :/, "$1")]),
    [[loads[0], 2, "@azure/msal-browser Warning - 1kl318"]]);

    // The click on "Sign in with Microsoft", which left for Entra before the page could send it.
    assert.deepEqual(insights.of("Event").map((e) => [e.name, e.properties.account, e.load, e.via]),
      [["Sign-in started", "none", loads[0], "beacon"]]);

    // Its calls, without their queries.
    const config = ["GET /api/config", "200", true, `${origin}/api/config`, new URL(origin).host];
    const runs = ["GET runs API", "200", true, RUNS_URL.split("?")[0], RUNS_HOST];
    assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success,
      call.data, call.target]), [config, config, runs, config, runs]);
    assert.deepEqual(insights.of("Exception"), []);
    assert.ok(insights.requests.every((r) => r.events <= 50 && r.bytes <= 64 * 1024), "requests of 50 events, 64 KB");
  });

test("a sign-in that Entra refuses reaches Application Insights with Entra's error, but not the email address in it",
  async (t) => {
    const entra = new FakeEntra(origin, { refuse: { error: "access_denied",
      error_description: `AADSTS50020: User account '${USER.username}' from identity provider 'live.com' does not ` +
        "exist in tenant 'Test' and cannot access the application 'test-client' in that tenant.",
      error_uri: "https://login.microsoftonline.com/error?code=50020" } });
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeRunsApi(entra), { insights });
    await page.goto(origin + "/");
    await settle(page);
    const shown = await signInThroughEntra(page);
    assert.match(shown.message, /Something went wrong/);
    assert.match(shown.message, /access_denied/);
    assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["sign-in needed", "error"]);
    const [error] = insights.of("Exception");
    assert.deepEqual([error.properties.step, error.properties.errorCode, error.properties.errorNo],
      ["load", "access_denied", "50020"]);
    assert.match(error.exceptions[0].message, /^access_denied: AADSTS50020: User account '<email>' from identity/);
  });

test("what a load couldn't send goes with the next: without /api/config, or without a network", async (t) => {
  answerInstead(t, () => ({ status: 500, body: { error: "test" } }));
  const entra = new FakeEntra(origin);
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra),
    { expected: /status of 500|ERR_INTERNET_DISCONNECTED/, insights });
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /\/api\/config answered 500/);
  assert.equal(shown.facts.Telemetry, "kept for later: nowhere to send them yet");

  config = () => answerConfig(SETTINGS);
  insights.down = true;
  await page.reload();
  shown = await settle(page);
  assert.match(shown.message, /Sign in to see the runs/);
  assert.equal(shown.facts.Telemetry, "kept for later: couldn't reach Application Insights");

  // A copy of the first event, the call to /api/config that failed, from more than 47 hours ago: it goes, since
  // Application Insights would refuse it, so that call is reported once. So does what isn't an event at all.
  await page.evaluate(() => {
    const queue = JSON.parse(localStorage.getItem("factory.telemetry.queue"));
    const time = new Date(Date.now() - 48 * 3600e3).toISOString();
    localStorage.setItem("factory.telemetry.queue", JSON.stringify([null, 1, { ...queue[0], time }, ...queue]));
  });
  insights.down = false;
  await page.reload();
  shown = await settle(page);
  assert.match(shown.facts.Telemetry, /^\d+ events sent to Application Insights$/);
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome),
    ["error", "sign-in needed", "sign-in needed"]);
  assert.deepEqual(insights.of("Exception").map((e) => e.exceptions[0].message), ["/api/config answered 500"]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => call.resultCode), ["500", "200", "200"]);
});

test("if something such as a content blocker stops telemetry.js, the page works without it", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra), { expected: /ERR_BLOCKED_BY_CLIENT/, insights });
  await page.route("**/telemetry.js", (route) => route.abort("blockedbyclient"));
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts.Telemetry, "off: telemetry.js didn't load");
  assert.deepEqual(insights.requests, []);
});

test("what Application Insights refuses goes, and isn't sent again", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  insights.refuse = 400;
  const page = await open(t, entra, new FakeRunsApi(entra), { expected: /status of 400/, insights });
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.equal(shown.facts.Telemetry, "dropped: Application Insights answered 400, Invalid instrumentation key");
  insights.refuse = 0;
  await page.reload();
  shown = await settle(page);
  assert.equal(insights.of("Pageview").length, 1);
});

test("without Application Insights, the page works and keeps nothing for later", async (t) => {
  answerInstead(t, () => answerConfig({ ...SETTINGS, DASHBOARD_INSIGHTS_CONNECTION_STRING: "" }));
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra), { insights });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts.Telemetry, "off: /api/config named no Application Insights resource");
  assert.equal(await page.evaluate(() => localStorage.getItem("factory.telemetry.queue")), "[]");
  await page.reload();
  await settle(page);
  assert.deepEqual(insights.requests, []);
});

test("a load sends 100 events at most, in requests of 50 at most", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra), { insights });
  await page.goto(origin + "/");
  await settle(page);
  const status = await page.evaluate(() => {
    for (let i = 0; i < 300; i++) telemetry.trace(`Flood ${i}`);
    return telemetry.flush();
  });
  assert.match(status, /^100 events sent to Application Insights; \d+ more not sent: a load sends 100 at most$/);
  assert.equal(insights.envelopes.length, 100);
  assert.ok(insights.requests.every((r) => r.events <= 50), "requests of 50 events at most");
});

test("a call that the Content Security Policy blocks reaches Application Insights, with where it went", async (t) => {
  const moved = RUNS_URL.replace(RUNS_HOST, "prod-99.westus2.logic.azure.com");
  answerInstead(t, () => answerConfig({ ...SETTINGS, DASHBOARD_RUNS_URL: moved }));
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra),
    { expected: /Content Security Policy|Failed to fetch|Fetch API cannot load/, insights });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.deepEqual(insights.of("Message").filter((m) => m.properties.source === "Content Security Policy")
    .map((m) => m.message), [`Blocked by the Content Security Policy: ${moved.split("?")[0]} (connect-src)`]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success]),
    [["GET /api/config", "200", true], ["GET runs API", "0", false]]);
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["runs failed"]);
});

test("what looks like a token, an email address or a sign-in response's fields never reaches Application Insights",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeRunsApi(entra), { insights });
    await page.goto(origin + "/");
    await settle(page);
    const token = jwt({ sub: USER.oid });
    entra.issued.push(token);
    await page.evaluate(([text]) => {
      telemetry.trace(text);
      telemetry.exception(new Error(text));
      return telemetry.flush();
    }, [`Got ${token} for ${USER.username} at https://example.org/cb?code=1#id_token=2 and state=3`]);
    const clean = "Got <token> for <email> at https://example.org/cb and state=<removed>";
    assert.equal(insights.of("Message").at(-1).message, clean);
    assert.equal(insights.of("Exception").at(-1).exceptions[0].message, clean);
  });

test("a sign-in response that redirect.html can't hand back reaches Application Insights, without its code",
  async (t) => {
    const entra = new FakeEntra(origin);
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeRunsApi(entra), { insights });
    const code = crypto.randomUUID();
    entra.issued.push(code);
    await page.goto(`${origin}/redirect.html?code=${code}&state=unknown`);
    await page.waitForFunction(() => document.body.textContent.startsWith("Sign-in didn't finish"));
    for (let i = 0; i < 100 && !insights.envelopes.length; i++) await page.waitForTimeout(50);
    const [error] = insights.of("Exception");
    assert.deepEqual([error.properties.step, error.properties.errorCode], ["redirect bridge", "invalid_state"]);
    assert.equal(insights.envelopes[0].tags["ai.operation.name"], "/redirect.html");
  });
