// A browser test of the dashboard: how the page signs you in, reads the runs, shows them and reports what happened, with
// the real MSAL and no Azure. Chromium runs dashboard/site from a local server that sends the config file's headers, and
// the stand-ins in fakes.js answer for Microsoft Entra, the dashboard's API, GitHub and Application Insights.
//
// The functions given to page.evaluate() and page.waitForFunction() run in the page. They can't take a locator, so find
// the element in there. waitForFunction() takes the function, then its argument, then the options. What they return
// arrives as plain data: an SVG element's getBBox() comes out empty, but the numbers in it don't.
//
// Needs Node and Playwright with Chromium. factory/checks.sh runs it when they're installed:
//
//   node --test dashboard/test/dashboard.test.js
"use strict";
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { API, API_HOST, API_URL, CONFIG, CSP, INSIGHTS, INSIGHTS_HOST, SAMPLE, SETTINGS, SITE, SITE_CONFIG, USER,
  FakeDashboardApi, FakeEntra, FakeInsights, FakeGitHub, answerConfig, claimsOf, extraScopes, jwt, look, openPage, settle,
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
async function open(t, entra, api, options) {
  const { page, check } = await openPage(site, { entra, api, ...options });
  t.after(check);
  return page;
}

const EXPECTED_TILES = { runs24h: "5", passed24h: "3 passed", cost24h: "$0.30", cost30d: "$0.81", tokens24h: "1.3M", passed30d: "64%" };

// One call to the dashboard's API for each load of the page, with the sign-in's token, which is for the factory's API.
function assertCalledAsTheUser(api, token) {
  assert.deepEqual(api.calls, [{ method: "GET", url: API_URL, token }]);
  const claims = claimsOf(token);
  assert.equal(claims.aud, API.clientId);
  assert.equal(claims.azp, CONFIG.clientId);
}

test("the site blocks its built-in sign-ins, and the page gets only its own files, and calls only what it needs", () => {
  assert.deepEqual(SITE_CONFIG.routes, ["aad", "github"].map((provider) =>
    ({ route: `/.auth/login/${provider}`, statusCode: 404 })));
  assert.deepEqual(CSP["connect-src"], ["'self'", "https://login.microsoftonline.com", `https://${API_HOST}`,
    `https://${INSIGHTS_HOST}`, "https://api.github.com"]);
  for (const files of ["script-src", "style-src", "img-src", "manifest-src"]) {
    assert.deepEqual(CSP[files], ["'self'"], files);
  }
  assert.deepEqual(CSP["default-src"], ["'none'"]);
});

test("browsers can install the page as an app, with its name and icons", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeDashboardApi(entra), { app: true, insights });
  const devtools = await page.context().newCDPSession(page);
  const missing = async () => (await devtools.send("Page.getInstallabilityErrors")).installabilityErrors
    .map((e) => e.errorId);
  await page.goto("about:blank");
  assert.notDeepEqual(await missing(), [], "Chromium would find nothing missing whatever the page");
  await page.goto(origin + "/");
  assert.deepEqual((await settle(page)).tiles, EXPECTED_TILES);
  assert.deepEqual(await missing(), []);
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.display), ["app"]);

  const { data, errors } = await devtools.send("Page.getAppManifest");
  assert.deepEqual(errors, []);
  const { name, start_url: opens, display, icons } = JSON.parse(data);
  assert.deepEqual([name, opens, display], ["Factory", "/", "standalone"]);
  assert.deepEqual(icons.map((icon) => `${icon.sizes} ${icon.purpose ?? "any"}`),
    ["192x192 any", "512x512 any", "512x512 maskable"], "the icons that Chrome asks for, and one that Android can cut");
  // The page names favicon.ico for tabs, with the sizes of the pictures in it. Browsers ask for that file by themselves
  // too, on any page that names no icon, such as redirect.html.
  const linked = await page.locator('link[rel="icon"]').evaluateAll((links) =>
    links.map((link) => ({ src: link.getAttribute("href"), sizes: link.sizes.value })));
  const ico = fs.readFileSync(path.join(SITE, "favicon.ico"));
  const held = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => `${ico[6 + 16 * i]}x${ico[7 + 16 * i]}`);
  assert.deepEqual(linked[0], { src: "/favicon.ico", sizes: held.join(" ") });

  // Each picture named is there, as large as it says, and icons/ holds no other, such as an older look. Playwright
  // stops every request for favicon.ico, but not one with a query.
  const named = [...linked, ...icons];
  const sizes = await page.evaluate((files) => Promise.all(files.map(async (file) => {
    const image = new Image();
    image.src = `${file}?`;
    await image.decode();
    return `${image.naturalWidth}x${image.naturalHeight}`;
  })), named.map((icon) => icon.src));
  assert.deepEqual(sizes, named.map((icon) => icon.sizes.split(" ").at(-1)));
  const inIcons = named.map((icon) => icon.src).filter((src) => src !== "/favicon.ico").map((src) => path.basename(src));
  assert.deepEqual(fs.readdirSync(path.join(SITE, "icons")).sort(), [...new Set(inIcons)].sort());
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
  const page = await open(t, entra, new FakeDashboardApi(entra), { expected: /status of 503/, insights });
  await page.goto(origin + "/");
  const { message } = await settle(page);
  assert.match(message, /Sign-in isn't set up yet/);
  assert.match(message, /Deploy infra\/dashboard-signin\.bicep/);
  assert.equal(entra.authorizations.length, 0, "no sign-in without the app's settings");
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["not set up"]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success]),
    [["GET /api/config", "503", false]]);
});

test("with no Entra session, the page tries silently, then goes to Entra's sign-in page by itself, and reads the runs",
  async (t) => {
  const entra = new FakeEntra(origin);
  const api = new FakeDashboardApi(entra);
  const page = await open(t, entra, api);
  // Entra sends the sign-in to redirect.html, whose bridge hands it back to the page.
  await Promise.all([page.waitForURL((url) => url.pathname === "/redirect.html"), page.goto(origin + "/")]);
  await page.waitForURL(`${origin}/`);
  let shown = await settle(page);
  assert.equal(shown.message, null, shown.message);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.runs, SAMPLE.runs.length);
  assert.equal(shown.facts["Token from"], "sign-in page (redirect)");
  assert.equal(shown.facts["Signed in as"], USER.username);
  assert.deepEqual(entra.authorizations.map((p) => p.prompt), ["none", undefined],
    "the first try is silent, and the sign-in page can ask for credentials");
  for (const { scope } of entra.authorizations) {
    assert.deepEqual(extraScopes(scope), [API.scope], "it asks for the factory API's .default scope only");
  }
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code"]);
  assertCalledAsTheUser(api, [...entra.accessTokens][0]);

  // A reload signs in from the browser's cache: no trip to Entra.
  api.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "access token cached in this browser");
  assert.equal(entra.grants.length, 1);
  assertCalledAsTheUser(api, [...entra.accessTokens][0]);
});

test("with an Entra session, a hidden iframe signs in, and a token near its end is renewed with the refresh token",
  async (t) => {
    // MSAL renews tokens with less than five minutes left, so a two-minute one is due as soon as it arrives.
    const entra = new FakeEntra(origin, { session: true, lifetime: 120 });
    const api = new FakeDashboardApi(entra);
    const page = await open(t, entra, api);
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");
    assert.equal(entra.authorizations[0].prompt, "none");

    api.calls = [];
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
    assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
    assertCalledAsTheUser(api, [...entra.accessTokens][1]);
  });

// MSAL finds a cached token again only if Entra's answer listed .default, which the page asks for. If it doesn't, each
// load costs one more trip to Entra, but still works.
test("when Entra's answers don't list .default, each load renews the token with the refresh token", async (t) => {
  const entra = new FakeEntra(origin, { session: true, listsDefault: false });
  const api = new FakeDashboardApi(entra);
  const page = await open(t, entra, api);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");

  api.calls = [];
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.ok(shown.facts["Not by access token cached in this browser"], "the cached token isn't found");
  assert.equal(shown.facts["Token from"], "refresh token cached in this browser");
  assert.deepEqual(entra.grants.map((g) => g.grant_type), ["authorization_code", "refresh_token"]);
  assertCalledAsTheUser(api, [...entra.accessTokens][1]);
});

test("when the API takes someone else's tokens only, the page says whose it takes", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { user: "someone-else" }), { expected: /status of 403/ });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.match(shown.message, /The dashboard's API answered 403/);
  assert.match(shown.message, /account that deployed infra\/dashboard-signin\.bicep/);
});

test("when the API can't read Log Analytics, the page says so", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { broken: true }), { expected: /status of 502/ });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /The dashboard's API answered 502/);
  assert.match(shown.message, /couldn't read Log Analytics/);
});

// Presses the button, and waits for Entra to send the browser back to the page.
async function pressSignIn(page) {
  await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Sign in with Microsoft" }).click()]);
  await page.waitForURL(`${origin}/`);
  return settle(page);
}
// Loads the page, and waits until it has gone to Entra's sign-in page, which waits for you to sign in.
const goToEntra = (page, load) => Promise.all([page.waitForURL(/^https:\/\/login\.microsoftonline\.com\//), load()]);
// Has the browser's session end, and MSAL's key to its tokens with it.
async function endSession(page, entra) {
  await page.context().clearCookies();
  entra.session = false;
}

test("after a trip to Entra that didn't sign you in, the page waits for the button, and doesn't go round in circles",
  async (t) => {
    const entra = new FakeEntra(origin, { signInPage: "waits" });
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
    await goToEntra(page, () => page.goto(origin + "/"));
    // The browser's Back button, then a reload.
    for (const load of [() => page.goBack(), () => page.reload()]) {
      await load();
      assert.match((await settle(page)).message, /Sign in to see the runs/);
      assert.equal(entra.trips, 1);
    }
    // Entra sends the browser back, but the browser lost track of the sign-in.
    entra.signInPage = "loses";
    assert.match((await pressSignIn(page)).message, /Sign in to see the runs/);
    assert.equal(entra.trips, 2);
    entra.signInPage = "answers";
    assert.deepEqual((await pressSignIn(page)).tiles, EXPECTED_TILES);
    // Once it has signed you in, it goes by itself again.
    await endSession(page, entra);
    await page.reload();
    assert.deepEqual((await settle(page)).tiles, EXPECTED_TILES);
    assert.equal(entra.trips, 4);
    assert.deepEqual(insights.of("Event").map((e) => e.properties.by), ["page", "button", "button", "page"]);
    assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["signing in", "sign-in needed",
      "sign-in needed", "sign-in needed", "dashboard", "signing in", "dashboard"]);
  });

// Browsers keep some pages in memory as they leave them, and the Back button then shows them as they were, without a
// load. Playwright turns that off, so here Entra leaves the browser on the page, which hears what the browser would say.
test("back from Entra to the page as the browser kept it, the page starts over", async (t) => {
  const entra = new FakeEntra(origin, { signInPage: "stays away" });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
  const goBackAfterTrip = async (trip) => {
    for (let i = 0; i < 200 && entra.trips < trip; i++) await page.waitForTimeout(20);
    assert.equal(entra.trips, trip);
    assert.match((await look(page)).message, /Taking you to Microsoft/);
    await Promise.all([page.waitForEvent("load"), page.evaluate(() => {
      setTimeout(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    })]);
    return settle(page);
  };
  await page.goto(origin + "/");
  assert.match((await goBackAfterTrip(1)).message, /Sign in to see the runs/);
  // Back to it once more, but after signing in.
  await page.getByRole("button", { name: "Sign in with Microsoft" }).click();
  entra.session = true;
  assert.deepEqual((await goBackAfterTrip(2)).tiles, EXPECTED_TILES);
  assert.deepEqual(insights.of("Exception"), [], "going back isn't an error");
});

// Once the page is installed, Android may open Entra's answer in the app though a browser's tab asked. The app has the
// tab's localStorage and cookies, but not its sessionStorage, where MSAL keeps what it takes to finish the sign-in.
test("when Entra's answer opens in another window than the one that asked, that window signs in silently",
  async (t) => {
    const entra = new FakeEntra(origin, { signInPage: "answers elsewhere" });
    const page = await open(t, entra, new FakeDashboardApi(entra));
    await goToEntra(page, () => page.goto(origin + "/"));
    const app = await page.context().newPage();
    await app.goto(entra.answer);
    await app.waitForURL(`${origin}/`);
    const shown = await settle(app);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);
    assert.equal(shown.facts["Token from"], "hidden iframe, with your Entra session (ssoSilent)");
    assert.equal(entra.trips, 1);
  });

test("where the browser can't keep the note that stops the page from going round in circles, the page waits",
  async (t) => {
    const entra = new FakeEntra(origin);
    const page = await open(t, entra, new FakeDashboardApi(entra));
    await page.addInitScript(() => {
      const { setItem } = Storage.prototype;
      Storage.prototype.setItem = function (key, value) {
        if (key === "factory.dashboard.wait") throw new DOMException("Storage is full", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    });
    await page.goto(origin + "/");
    assert.match((await settle(page)).message, /Sign in to see the runs/);
    assert.equal(entra.trips, 0);
    assert.deepEqual((await pressSignIn(page)).tiles, EXPECTED_TILES);
  });

// The page's clock, 19 minutes after the sample's last run, and the time zone that it shows times in.
const NOW = Date.parse("2026-12-13T03:00:00Z");
const HOUR = 3600e3;
const UTC = { timezoneId: "UTC" };

test("a run shows what it worked on, how it ended in words, how long ago, for how long and at what cost", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), UTC);
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const items = await page.evaluate(() => [...document.querySelectorAll("#runs .run")].map((run) => [
    run.querySelector(".title").textContent, run.querySelector(".title a")?.href,
    run.querySelector(".status").className, run.querySelector(".status").lastChild.textContent,
    run.querySelector(".facts").textContent, run.querySelector(".checks").textContent]));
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

// Runs in the page, which can only hand plain objects back: one of the browser's own boxes would arrive empty.
function boundingBoxes(nodes) {
  return nodes.map((node) => {
    const { x, y, width, height } = node.getBBox();
    return { x, y, width, height };
  });
}

test("the chart shows what each of the last 14 days cost, with a table of the same", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), UTC);
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const texts = (selector) => page.locator(`#daily ${selector}`).allTextContents();
  const days = await texts(".chart title");
  assert.equal(days.length, 14);
  assert.deepEqual([days[0], days[2], days[5], days[12], days[13]],
    ["Nov 30: $0", "Dec 2: $0.04", "Dec 5: $0.12", "Dec 12: $0.45", "Dec 13: $0.28"]);
  assert.deepEqual(await texts(".chart text"), ["$0.45", "Nov 30", "Dec 13"], "the highest amount, then both ends");
  assert.equal(await page.locator("#daily .bar").count(), 4, "no bar for a day without spend");
  const boxes = await page.locator("#daily .bar").evaluateAll(boundingBoxes);
  assert.deepEqual([boxes[2].y, boxes[2].height].map(Math.round), [18, 82], "the highest bar");
  assert.equal(await page.getByRole("img", { name: "Spend per day" }).getAttribute("aria-label"),
    "Spend per day, Nov 30 to Dec 13: $0.89 in all, $0.45 at most.");
  assert.deepEqual((await texts("tr")).slice(-2), ["Dec 12$0.45", "Dec 13$0.28"]);
});

test("the chart's labels stay inside it, also above the last bar", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const daily = [{ Day: "2026-12-13T00:00:00Z", CostUsd: 1234.5 }];
  const page = await open(t, entra, new FakeDashboardApi(entra, { daily }), UTC);
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const boxes = await page.locator("#daily .chart text").evaluateAll(boundingBoxes);
  assert.equal(boxes.length, 3);
  for (const { x, width } of boxes) {
    assert.ok(Math.round(x) >= 0 && Math.round(x + width) <= 320, `from ${x} to ${x + width}`);
  }
});

test("without spend, or before the API has the query, the chart gives way to a sentence", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { daily: [] }));
  await page.goto(origin + "/");
  await settle(page);
  assert.equal(await page.locator("#daily").textContent(), "No spend in the last 14 days.");
  assert.deepEqual(await page.evaluate(() => lastDays(undefined, new Date(0)).map((day) => day.cost)), Array(14).fill(0));
});

test("opening a run's model calls gets them from the API, once", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const odd = "a&b='c'|d";
  const runs = [SAMPLE.runs[0], SAMPLE.runs[1], { ...SAMPLE.runs[2], RunId: odd }, { ...SAMPLE.runs[3], RunId: undefined }];
  const api = new FakeDashboardApi(entra, { runs, modelCalls: { [SAMPLE.runs[0].RunId]: SAMPLE.calls,
    [odd]: [{ ...SAMPLE.calls[0], Status: "<b>429</b>" }] } });
  const page = await open(t, entra, api, { ...UTC, expected: /status of 502/ });
  await page.goto(origin + "/");
  await settle(page);
  assert.equal(await page.locator("#runs details.calls").count(), 3, "none for a run without an ID");
  const press = (n) => page.locator("#runs details.calls summary").nth(n).click();
  const calls = page.locator("#runs details.calls > div");
  const asked = () => api.calls.slice(1).map((call) => new URL(call.url).searchParams.get("run"));

  await press(0);
  await calls.first().locator("table").waitFor();
  assert.deepEqual((await calls.first().locator("tr").allInnerTexts()).map(plain), ["Time Reply Took In Out",
    "2:34:21 AM tool call · recovered 2.1 s 8,021 212", "2:34:33 AM tool call · 3 tries 9.9 s 27.3K 1,604",
    "2:40:58 AM text 3.3 s 12K 388"]);
  await press(0);
  await press(0);
  assert.deepEqual(asked(), [SAMPLE.runs[0].RunId]);

  // A run without calls, after an answer that failed.
  api.broken = true;
  await press(1);
  await page.waitForFunction(() => /502/.test(document.querySelectorAll("#runs details > div")[1].textContent));
  api.broken = false;
  await press(1);
  await press(1);
  await page.waitForFunction(() => document.querySelectorAll("#runs details > div")[1].textContent === "None recorded.");

  // An ID gets to the API as it is, and what comes back is text.
  await press(2);
  await calls.nth(2).locator("table").waitFor();
  assert.match(await calls.nth(2).innerText(), /HTTP <b>429<\/b>/);
  assert.deepEqual(asked(), [SAMPLE.runs[0].RunId, SAMPLE.runs[1].RunId, SAMPLE.runs[1].RunId, odd]);
});

// What the page shows of each run's stages: the marks with their colors and what a screen reader says for them, the text
// next to them, and the lines of the list.
const stagesOnPage = (page) => page.locator("#runs .run").evaluateAll((runs) => runs.map((run) => {
  const row = run.querySelector(".stages");
  const marks = (list) => [...list].map((mark) => `${mark.className.replace("mark ", "")} ${mark.textContent}`.trim());
  return row && { marks: marks(row.querySelectorAll(".marks > *")), says: row.querySelector(".marks").getAttribute("aria-label"),
    text: row.querySelector(".current").textContent, open: row.open, list: [...row.querySelectorAll("li")].map((item) => [
      ...marks(item.querySelectorAll(".mark")), item.querySelector(".label").previousSibling.textContent,
      item.querySelector(".label").textContent]) };
}));

test("a run shows a mark for each of its stages, which open to how long each took and what came of it", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), { github: new FakeGitHub({ pulls: [] }) });
  await page.goto(origin + "/");
  await settle(page);
  const [first, second, ...older] = await stagesOnPage(page);
  assert.deepEqual(first, { marks: ["good ✓", "good ✓", "good ✓", "good ✓", "to-come", "to-come"], open: false,
    says: "Set up: done, Write the change: done, Review it: done, Settle the findings: done, Open a pull request: to come, "
      + "Merge it: to come", text: "4 of 6 · Open a pull request",
    list: [["good ✓", "Set up", "done · 2 min · main's checks pass"], ["good ✓", "Write the change", "done · 2 min · all 6 passed"],
      ["good ✓", "Review it", "done · 2 min · 5 reviews, 2 findings"],
      ["good ✓", "Settle the findings", "done · 87 s · 1 fixed, 1 no problem"], ["to-come", "Open a pull request", "to come"],
      ["to-come", "Merge it", "to come"]] });
  assert.deepEqual([second.text, second.marks[1], second.list[1][2]],
    ["2 of 6 · Write the change", "critical ✗", "failed · 14 min · failed: python tests"]);
  assert.deepEqual(older, SAMPLE.runs.slice(2).map(() => null), "older runs have no stages");

  const list = page.locator("#runs .stages ol").first();
  assert.equal(await list.isVisible(), false);
  await page.locator("#runs .stages summary").first().click();
  assert.equal(await list.isVisible(), true);
  const drawn = await page.locator("#runs .marks").first().evaluate((marks) => [0, 5].map((n) => {
    const style = getComputedStyle(marks.children[n]);
    return [style.width, style.height, style.backgroundColor === "rgba(0, 0, 0, 0)", parseFloat(style.borderTopWidth) > 0];
  }));
  assert.deepEqual(drawn, [["18px", "18px", false, false], ["18px", "18px", true, true]], "an empty circle for what's to come");
});

// A run that goes on, recorded that many seconds before NOW, with these stages.
let runsMade = 0;
const going = (stages, seconds = 60) => ({ ...SAMPLE.runs[0], RunId: `made-up-${++runsMade}`, Outcome: "running", Checks: "",
  Stages: stages, TimeGenerated: new Date(NOW - seconds * 1000).toISOString() });
const at = (minutes) => new Date(NOW - minutes * 60e3).toISOString().replace(/\d{3}Z$/, "0000000Z"); // as the API has it

test("each state of a stage has a mark, and a run that stopped reporting has none that goes on", async (t) => {
  const stages = [{ Name: "One", State: "done", Start: at(90), End: at(30), Result: "fine" },
    { Name: "Two", State: "failed", Start: at(30), End: at(29.5) }, { Name: "Three", State: "running", Start: at(12), Result: "3 of 9" },
    { Name: "Four", State: "waiting", Start: at(200) }, { Name: "Five", State: "todo" }, { Name: "Six", State: "odd", End: at(1) },
    { Name: "Seven", State: "running", Start: at(-5) }, { State: "done" }, null, 7];
  const all = (state) => stages.slice(0, 3).map((stage) => ({ ...stage, State: state }));
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { runs: [going(stages), going(stages, 3600), going(all("done")),
    going([...all("failed"), stages[3]]), going(all("todo")), going("nonsense"), going({ Name: "One" }), going([]), going("null")] }));
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const [now, lost, done, waits, starts, ...without] = await stagesOnPage(page);
  assert.deepEqual(now, { marks: ["good ✓", "critical ✗", "active …", "warning !", "to-come", "to-come", "active …"], open: false,
    says: "One: done, Two: failed, Three: going on, Four: waiting for you, Five: to come, Six: to come, Seven: going on",
    text: "1 of 7 · Three", list: [["good ✓", "One", "done · 60 min · fine"], ["critical ✗", "Two", "failed · 30 s"],
      ["active …", "Three", "going on · 12 min · 3 of 9"], ["warning !", "Four", "waiting for you · 3.3 h"],
      ["to-come", "Five", "to come"], ["to-come", "Six", "to come"], ["active …", "Seven", "going on · 0 s"]] });
  assert.deepEqual([lost.marks[2], lost.list[2], lost.text], ["critical ✗", ["critical ✗", "Three", "failed · 3 of 9"], "1 of 7 · Four"]);
  assert.deepEqual([done.text, waits.text, starts.text], ["3 of 3", "0 of 4 · Four", "0 of 3 · One"]);
  assert.deepEqual(without, [null, null, null, null], "what isn't a list of stages shows as none");
});

test("stages that you opened stay open when the page reads the runs again", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const runs = SAMPLE.runs.slice(0, 2);
  const api = new FakeDashboardApi(entra, { runs });
  const page = await open(t, entra, api);
  await page.goto(origin + "/");
  await settle(page);
  const openOnes = async () => (await stagesOnPage(page)).map((run) => run.open);
  const again = async (more) => { // each run has a stage more by then
    api.runs = runs.map((run) => ({ ...run, Stages: [...run.Stages, { Name: more }] }));
    await page.evaluate(() => updateRuns());
    assert.deepEqual((await stagesOnPage(page)).map((run) => run.list.at(-1)[1]), [more, more]);
  };
  const press = (n) => page.locator("#runs .stages summary").nth(n).click();
  await press(1);
  await page.waitForFunction(() => openStages.size === 1);
  await again("Tell someone");
  assert.deepEqual(await openOnes(), [false, true]);
  await press(1);
  await press(0);
  await page.waitForFunction((run) => openStages.size === 1 && openStages.has(run), runs[0].RunId);
  await again("Celebrate");
  assert.deepEqual(await openOnes(), [true, false]);
});

test("a stage's name and result show as text, and don't push the page sideways", async (t) => {
  const odd = `<b>${"w".repeat(200)}</b>`;
  const stages = [{ Name: odd, State: "running", Start: at(1), Result: odd }, ...Array(40).fill({ Name: "x", State: "todo" })];
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { runs: [going(stages)] }));
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  const width = () => page.evaluate(() => document.documentElement.scrollWidth);
  assert.equal(await width(), 390);
  await page.locator("#runs .stages summary").click();
  assert.equal(await page.locator("#runs .stages ol").isVisible(), true);
  assert.equal(await width(), 390);
  assert.equal(await page.locator("#runs b").count(), 0);
  const [run] = await stagesOnPage(page);
  assert.deepEqual([run.text, run.list[0].slice(1)], [`0 of 41 · ${odd}`, [odd, `going on · 60 s · ${odd}`]]);
});

// The page with these runs, for tests of what it does with them later: when it reads them again, or GitHub answers.
async function openRuns(t, { github = new FakeGitHub({ pulls: [] }), timers, ...more } = {}, options = {}) {
  const entra = new FakeEntra(origin, { session: true });
  const api = new FakeDashboardApi(entra, more);
  const page = await open(t, entra, api, { github, ...UTC, ...options });
  await (timers ? page.clock.install({ time: NOW }) : page.clock.setFixedTime(NOW));
  await page.goto(origin + "/");
  await settle(page);
  const pass = async (seconds) => { // goes on at once
    await page.clock.fastForward(seconds * 1000);
    await page.waitForTimeout(150);
  };
  const asked = (what) => github.calls.filter(({ url }) => url.includes(`/${what}?`)).length;
  return { page, api, github, pass, asked, reads: () => asksRuns(api) };
}
const asksRuns = (api) => api.calls.filter(({ url }) => !/&(run|log)=/.test(url)).length;

// What the page says of the runs' age, from now on.
const agesOf = async (page) => {
  await page.evaluate(() => {
    window.ages = [];
    const age = document.getElementById("age");
    new MutationObserver(() => window.ages.push(age.textContent)).observe(age, { childList: true });
  });
  return () => page.evaluate(() => window.ages);
};

test("a run's last stages show what became of its pull request on GitHub", async (t) => {
  const github = new FakeGitHub();
  const { page, asked } = await openRuns(t, { github });
  const again = async (pulls) => {
    github.pulls = pulls;
    await page.reload();
    await settle(page);
    return (await stagesOnPage(page))[0];
  };
  const links = (run) => page.locator("#runs .run").nth(run).locator(".stages li a")
    .evaluateAll((all) => all.map((link) => [link.textContent, link.href]));
  const to = (n) => ["Open a pull request", "Merge it"].map((name) => [name, `https://github.com/mmaitre314/az-sf/pull/${n}`]);
  const [waits, closed, ...older] = await stagesOnPage(page);
  assert.deepEqual([waits.text, ...waits.list.slice(4)], ["5 of 6 · Merge it", ["good ✓", "Open a pull request", "done · #21"],
    ["warning !", "Merge it", "waiting for you · 18 min"]]);
  assert.deepEqual([closed.text, ...closed.list.slice(4)], ["3 of 6 · Write the change",
    ["good ✓", "Open a pull request", "done · #20"], ["critical ✗", "Merge it", "failed · 60 min · closed without merging"]]);
  assert.deepEqual(older, SAMPLE.runs.slice(2).map(() => null));
  assert.deepEqual([await links(0), await links(1)], [to(21), to(20)]);
  assert.equal(asked("pulls"), 1);

  const [others, ours] = SAMPLE.pulls;
  const merged = { ...ours, number: 23, closed_at: "2026-12-13T02:52:00Z", merged_at: "2026-12-13T02:52:00Z" };
  const done = await again([merged, { ...ours, closed_at: "2026-12-13T02:43:00Z" }]);
  assert.deepEqual([done.text, done.list[4][2], done.list[5]], ["6 of 6", "done · #23", ["good ✓", "Merge it", "done · 10 min"]],
    "the newest one of a branch counts");
  // The branch of someone else's copy can have any name, and a copy that's gone is null.
  const strangers = [others, { ...others, number: 24, head: { ...others.head, repo: null } }];
  assert.equal((await again([...strangers, ours])).list[4][2], "done · #21");
  assert.equal((await again(strangers)).text, "4 of 6 · Open a pull request");
  assert.equal((await again([{ ...ours, html_url: "javascript:alert(1)" }])).text, "5 of 6 · Merge it");
  assert.deepEqual(await links(0), [], "no link to anywhere but GitHub");
});

test("the runs don't wait for GitHub's pull requests, and show without them", async (t) => {
  const github = new FakeGitHub();
  const [handle, answers] = [github.handle.bind(github), []];
  github.handle = async (route, url) => {
    if (url.pathname.endsWith("/pulls")) await new Promise((resolve) => answers.push(resolve));
    return handle(route, url);
  };
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), { github, expected: /status of 403/ });
  const load = async () => {
    await page.goto(origin + "/");
    await page.locator("#runs .stages").first().waitFor();
    assert.equal((await stagesOnPage(page))[0].text, "4 of 6 · Open a pull request");
  };
  await load();
  await page.locator("#runs .stages summary").first().click();
  answers.pop()();
  await page.waitForFunction(() => /Merge it/.test(document.querySelector("#runs .current").textContent));
  assert.equal((await stagesOnPage(page))[0].open, true);
  await settle(page);
  for (const trouble of [{ status: 403 }, { status: 200, pulls: { message: "odd" } }]) {
    Object.assign(github, trouble);
    await load();
    answers.pop()();
    const shown = await settle(page);
    assert.deepEqual([shown.runs, shown.message], [SAMPLE.runs.length, null]);
    assert.equal((await stagesOnPage(page))[0].text, "4 of 6 · Open a pull request");
  }
});

test("reading the runs again leaves what you opened and where you are as it was", async (t) => {
  const runs = SAMPLE.runs.slice(0, 3);
  const [calls, more] = [SAMPLE.calls, [...SAMPLE.calls, { ...SAMPLE.calls[0], Status: "empty" }]];
  const { page, api } = await openRuns(t, { runs, modelCalls: { [runs[0].RunId]: calls, [runs[1].RunId]: calls },
    github: new FakeGitHub() });
  const asked = () => api.calls.map(({ url }) => new URL(url).searchParams.get("run")).filter(Boolean);
  const update = async (now) => {
    api.runs = now;
    assert.equal(await page.evaluate(() => updateRuns()), true);
  };
  const costMore = () => { api.daily = api.daily.map((day) => ({ ...day, CostUsd: day.CostUsd + 1 })); };
  const costs = () => table.locator("td:last-child").allTextContents();
  const [details, table] = [page.locator("#runs details.calls"), page.locator("#daily details")];
  const isOpen = (one) => one.evaluate((d) => d.open);
  const rows = (n) => details.nth(n).locator("tr").count();
  const press = (one) => one.locator("summary").click();
  await press(table);
  await press(details.nth(0));
  await press(details.nth(1));
  await details.nth(0).locator("table").waitFor();
  await details.nth(1).locator("table").waitFor();
  await press(details.nth(1));

  // Nothing new, and then more calls: only the open ones are read again, and the closed ones once they open.
  await update(runs);
  assert.deepEqual([asked().length, await rows(0), await isOpen(details.nth(0)), await isOpen(table)], [2, 4, true, true]);
  api.modelCalls = { [runs[0].RunId]: more, [runs[1].RunId]: more };
  const before = await costs();
  costMore();
  await update(runs.map((run) => ({ ...run, ModelCalls: run.ModelCalls + 1 })));
  await page.waitForFunction(() => document.querySelectorAll("#runs .run")[0].querySelectorAll("tr").length === 5);
  assert.deepEqual([asked().slice(2), await isOpen(details.nth(0)), await isOpen(details.nth(1)), await isOpen(table)],
    [[runs[0].RunId], true, false, true]);
  assert.notDeepEqual(await costs(), before);
  await press(details.nth(1));
  await page.waitForFunction(() => document.querySelectorAll("#runs .run")[1].querySelectorAll("tr").length === 5);
  assert.deepEqual(asked().slice(3), [runs[1].RunId]);
  await press(table);
  costMore();
  await update(runs);
  assert.equal(await isOpen(table), false);

  // The keyboard's place stays, also when what's there changes, and when the run gets another place in the list.
  const newest = { ...runs[1], RunId: "newest", Title: "Newest" };
  const news = { ...runs[0], Checks: "News", Stages: runs[0].Stages.map((stage) => ({ ...stage, Result: "News" })) };
  const placeOf = (one) => page.evaluate((selector) => [...document.querySelectorAll("#runs .run")]
    .findIndex((run) => run.querySelector(selector) === document.activeElement), one);
  await press(page.locator("#runs .stages").first());
  for (const one of [".stages summary", ".stages li:last-child a", ".calls summary", ".to-log"]) {
    await update(runs);
    await page.locator("#runs .run").first().locator(one).focus();
    await update([newest, news]);
    assert.equal(await placeOf(one), 1, one);
    await update([news, newest]);
    assert.equal(await placeOf(one), 0, one);
  }
  await table.locator("summary").focus();
  costMore();
  await update(runs);
  assert.equal(await page.evaluate(() => document.activeElement.closest("#daily") !== null), true);

  // What you selected stays, when something next to it changes and a new run comes first.
  await page.locator("#runs .title").nth(2).selectText();
  await update([newest, ...runs.map((run) => ({ ...run, Checks: "News" }))]);
  assert.equal(await page.evaluate(() => getSelection().toString()), runs[2].Title);
  assert.match(await page.locator("#runs .checks").nth(3).innerText(), /News/);

  // The runs are in the API's order, and those that are gone aren't there anymore.
  for (const now of [[runs[2], runs[0]], [], runs]) {
    await update(now);
    assert.deepEqual(await page.locator("#runs .title").allTextContents(), now.map((run) => run.Title));
    assert.equal(await page.getByText("No runs in the last 30 days.").count(), now.length ? 0 : 1);
  }
});

test("while a run goes on, and you look at the runs, the page reads them again every 30 seconds", async (t) => {
  const run = { ...going([], 5), RunId: SAMPLE.runs[0].RunId, Checks: "Writing the change" }; // which has a log
  const record = (seconds, news) => Object.assign(run, news, { TimeGenerated: new Date(NOW + seconds * 1000).toISOString() });
  const { page, api, pass, reads } = await openRuns(t, { runs: [run], timers: true }, { expected: /status of 502/ });
  const shows = () => page.locator("#runs .run").innerText();
  const ages = await agesOf(page);
  await tellThatYou(page, "leave");
  await pass(31);
  assert.equal(reads(), 1, "nobody's looking");
  await tellThatYou(page, "comeBack");
  await page.waitForTimeout(150);
  assert.equal(reads(), 2);
  record(55, { Checks: "Finding 1 of 2" });
  await pass(20);
  assert.equal(reads(), 2);
  await pass(11);
  assert.equal(reads(), 3);
  assert.match(await shows(), /Finding 1 of 2/);

  // An open log reads on by itself.
  await openLogOf(page);
  await pass(31);
  assert.equal(reads(), 3);
  await page.goBack();

  // When the API fails, the runs stay, and the page waits longer.
  api.broken = true;
  await pass(31);
  assert.equal(reads(), 4);
  assert.match((await look(page)).age, /couldn't update/);
  assert.match(await shows(), /Finding 1 of 2/);
  api.broken = false;
  await pass(31);
  assert.equal(reads(), 4);
  await pass(31);
  assert.equal(reads(), 5);
  assert.doesNotMatch((await look(page)).age, /update/);
  record(200, { Outcome: "passed", Checks: "all 6 passed" });
  await pass(31);
  assert.equal(reads(), 6);
  assert.match(await shows(), /all 6 passed/);
  await pass(600);
  assert.equal(reads(), 6, "nothing goes on anymore");
  assert.deepEqual((await ages()).filter((age) => /updating/.test(age)), [], "nothing flickers");
});

test("the page doesn't read again without a run that goes on, or for one that stopped reporting", async (t) => {
  for (const runs of [SAMPLE.runs, [going([], 11 * 60)]]) {
    const { pass, reads } = await openRuns(t, { runs, timers: true });
    await pass(31);
    await pass(31);
    assert.equal(reads(), 1);
  }
});

test("a run's pull request shows soon after the run, for which the page asks GitHub again, for five minutes", async (t) => {
  const run = going(SAMPLE.runs[0].Stages, 5);
  const { page, github, pass, asked } = await openRuns(t, { runs: [run], timers: true });
  await pass(31);
  assert.equal(asked("pulls"), 1, "not while the run goes on");
  Object.assign(run, { Outcome: "passed", TimeGenerated: new Date(NOW + 40e3).toISOString() });
  await pass(31);
  await pass(31);
  assert.equal(asked("pulls"), 2);
  github.pulls = SAMPLE.pulls;
  await pass(31);
  assert.equal((await stagesOnPage(page))[0].text, "5 of 6 · Merge it");
  await pass(31);
  assert.equal(asked("pulls"), 3);

  const without = await openRuns(t, { runs: [{ ...run, TimeGenerated: new Date(NOW).toISOString() }], timers: true });
  for (let i = 0; i < 12; i++) await without.pass(31);
  assert.equal(without.asked("pulls"), 10, "it may never open");
});

// The run whose log the sample has.
const LOGGED = SAMPLE.runs[0];

// Opens the first run's log from the list, and waits for its first step.
async function openLogOf(page) {
  await page.getByRole("link", { name: "Log", exact: true }).first().click();
  await page.locator("#log .step").first().waitFor();
}

// What an item of the log says while it's closed, after its kind.
const linesOf = (items) => items.evaluateAll((all) => all.map((item) => `${item.className.replace("step ", "")}: ${
  (item.querySelector("summary") ?? item).innerText.trim().replace(/\s+/g, " ")}`));
const logItems = (page) => page.locator("#log .card > .steps > .step");
const logState = (page) => page.locator("#log [role=status]").textContent();

// The runs and steps that the page asked the API for, after the runs that it read first.
const asksFor = (api) => api.calls.slice(1).map((call) => {
  const query = new URL(call.url).searchParams;
  return query.has("log") ? [query.get("log"), Number(query.get("after"))] : "runs";
});

test("a run's log shows what the agent thought and did, a line for each step, which opens to what came out", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const api = new FakeDashboardApi(entra);
  const page = await open(t, entra, api, UTC);
  await page.clock.install({ time: NOW });
  await page.goto(origin + "/");
  await settle(page);
  assert.equal(await page.getByRole("link", { name: "Log" }).count(), 1, "none for a run without steps");
  await openLogOf(page);
  assert.equal((await page.locator("#log .run").innerText()).replace(/\s+/g, " "),
    `${LOGGED.Title} ✓ passed 18 min ago · 7 min · 58 calls · $0.09 worker · all 6 passed`);
  assert.deepEqual(await linesOf(logItems(page)), [
    "stage: Setting up 0:00",
    "stage: Writing the change 0:37",
    "look: Read 1 file, searched 2 times 0:47",
    "thought: One bar per day. Add the query first, then the page.",
    "edit: Edited dashboard.bicep +6 −1 1:29",
    "edit failed: Couldn't edit app.js apply_patch verification failed: Failed to find expected lines in " +
      "dashboard/site/app.js: 2:43",
    "edit: Edited app.js, style.css +3 −0 3:05",
    "command failed: node --test dashboard/test/dashboard.test.js 41 s · exit 1 ✖ the chart shows what each of the " +
      "last 14 days cost (812.1ms) 3:16",
    "thought: 13 days, not 14: today is missing, because it has no runs yet.",
    "edit: Edited app.js +1 −1 4:05",
    "command: factory/checks.sh 68 s 4:09",
    "said: Added a chart of the spend per day to the dashboard. - API: a daily query, with the spend of each of the " +
      "last 14 days. - Page: chart() draws a bar per day, and a day without runs has none. I ran factory/checks.sh, and " +
      "all checks passed.",
    "checks: The factory's checks: all 6 passed · 70 s 5:28",
  ]);
  assert.equal(await logState(page), "");
  assert.deepEqual(await logItems(page).nth(11).locator("b, code").allTextContents(),
    ["API", "daily", "Page", "chart()", "factory/checks.sh"]);

  // Looks in a row share a line, which opens to each of them, and each of those to what it found.
  assert.equal(await page.locator("#log pre").count(), 0, "what's inside a line is built when it opens");
  const press = (item) => item.locator("summary").first().click();
  const looks = logItems(page).nth(2);
  await press(looks);
  const inside = looks.locator(".step");
  await inside.nth(4).waitFor();
  assert.deepEqual(await linesOf(inside), [
    "thought: We need to add a chart of the spend per day. Let's look at the page first. Then the API's queries, in " +
      "infra/dashboard.bicep.",
    "look: Listed dashboard 0:47", "look: Searched all files for Cost24h|Cost30d 0:51",
    "thought: The tiles are filled in showRuns. Open app.js there.", "look: Read app.js, lines 190–214 0:55"]);
  await press(inside.nth(4));
  await inside.nth(4).locator("pre").waitFor();
  assert.equal(await inside.nth(4).locator(".label").textContent(), "dashboard/site/app.js");
  assert.match(await inside.nth(4).locator("pre").textContent(), /^190:function showRuns[^]+\n199:.*\n$/);
  assert.equal(await inside.nth(4).locator(".more summary").textContent(), "… 15 more lines");
  await press(inside.nth(4).locator(".more"));
  await inside.nth(4).locator(".more pre").waitFor();
  assert.match(await inside.nth(4).locator(".more pre").textContent(), /^200:[^]+\n214: {2}\}\n$/);

  // A diff shows what's added and removed, and a long output its end, with what came before in a fold.
  const edited = logItems(page).nth(4);
  await press(edited);
  await edited.locator("pre").waitFor();
  assert.deepEqual(await edited.locator("pre span").evaluateAll((lines) => lines.map((line) => line.className)),
    ["place", "", "", "removed", ...Array(6).fill("added")]);
  const failed = logItems(page).nth(7);
  await press(failed);
  await failed.locator("pre").waitFor();
  assert.match(await failed.locator("details > pre").first().textContent(), /AssertionError[^]+ℹ fail 1\n$/);
  await press(failed.locator(".more"));
  await failed.locator(".more pre").waitFor();
  assert.match(await failed.locator(".more pre").textContent(), /^✔ test number 1 /);

  // A log that's all there is read once.
  await page.clock.fastForward(20 * 60e3);
  await page.waitForTimeout(100);
  assert.deepEqual(asksFor(api), [[LOGGED.RunId, 0]]);
});

test("a log's reviews open to what they found, and one that failed is in red like what else failed", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const step = { TimeGenerated: "2026-12-13T02:00:00Z", Path: "", Output: "", ExitCode: 0, DurationMs: 0 };
  const steps = [
    { ...step, Kind: "stage", Text: "Reviewing the change", ExitCode: null },
    { ...step, Kind: "review", Text: "one model: no findings", DurationMs: 18000 },
    { ...step, Kind: "review", Text: "another model: 1 finding", Output: "app.js: x = 1\nIt's never declared. (high)" },
    { ...step, Kind: "review", Text: "a third one: no review", Output: "HTTP 429: too_many_requests", ExitCode: 1 },
  ].map((step, i) => ({ ...step, Step: i + 1 }));
  const page = await open(t, entra, new FakeDashboardApi(entra, { logs: { [LOGGED.RunId]: steps } }), UTC);
  await page.goto(origin + "/");
  await settle(page);
  await openLogOf(page);
  const items = logItems(page);
  assert.deepEqual(await linesOf(items), ["stage: Reviewing the change 0:00", "review: Review: one model: no findings · 18 s 0:00",
    "review: Review: another model: 1 finding 0:00", "review failed: Review: a third one: no review 0:00"]);
  const marks = await items.evaluateAll((all) => all.map((item) => getComputedStyle(item, "::before").backgroundColor));
  const [found, critical] = await page.evaluate(() => ["--bar", "--critical"].map((color) => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = `var(${color})`;
    const shown = getComputedStyle(probe).color;
    probe.remove();
    return shown;
  }));
  assert.notEqual(found, critical);
  assert.deepEqual(marks.slice(1), [found, found, critical]);
  await items.nth(2).locator("summary").click();
  await items.nth(2).locator("pre").waitFor();
  assert.equal(await items.nth(2).locator("pre").textContent(), "app.js: x = 1\nIt's never declared. (high)\n");
});

test("the way back from a log leads to the runs as you left them, and they're read again after a while", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const api = new FakeDashboardApi(entra);
  const page = await open(t, entra, api, { ...UTC, expected: /status of 502/ });
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  await settle(page);
  await page.locator("#runs details.calls summary").first().click();
  await page.locator("#runs table").waitFor();
  const shows = () => page.evaluate(() => ({ log: document.getElementById("log").offsetHeight > 0,
    runs: document.getElementById("dashboard").offsetHeight > 0, y: scrollY, table: !!document.querySelector("#runs table"),
    open: document.querySelector("#runs details.calls").open }));
  const link = page.getByRole("link", { name: "Log", exact: true });
  await link.scrollIntoViewIfNeeded();
  const before = await shows();
  assert.ok(before.y > 0 && before.open && before.table, JSON.stringify(before));
  assert.equal(before.log, false);
  for (const back of [() => page.goBack(), () => page.getByRole("link", { name: "‹ Runs" }).click()]) {
    await openLogOf(page);
    const { log, runs, y } = await shows();
    assert.deepEqual({ log, runs, y }, { log: true, runs: false, y: 0 });
    await back();
    await page.locator("#runs").waitFor();
    assert.deepEqual(await shows(), before);
    // Chromium remembers where you were on the page by itself. The second time, it's like a browser that doesn't.
    await page.evaluate(() => { history.scrollRestoration = "manual"; });
  }
  await page.goForward();
  assert.equal((await shows()).log, true, "the link went back, as the button does");

  // An open log stays, however long you were away. The runs were read with it, so they're old by then.
  await page.locator("#log .step").first().waitFor();
  await page.clock.setFixedTime(NOW + 2 * HOUR);
  const called = api.calls.length;
  await tellThatYou(page, "leave");
  await tellThatYou(page, "comeBack");
  await page.waitForTimeout(300);
  assert.deepEqual([(await shows()).log, api.calls.length], [true, called]);
  api.totals = [{ ...SAMPLE.totals[0], Runs24h: 6 }];
  const ages = await agesOf(page);
  await page.goBack();
  await page.waitForFunction(() => document.getElementById("runs24h").textContent === "6");
  assert.deepEqual((await ages()).map(plain), ["As of 3:00 AM · updating…", "As of 5:00 AM"]);
  assert.deepEqual(asksFor(api).slice(-1), ["runs"]);

  // When they can't be read again, the old ones stay.
  await openLogOf(page);
  await page.clock.setFixedTime(NOW + 4 * HOUR);
  api.broken = true;
  await page.goBack();
  await page.waitForFunction(() => /couldn't update/.test(document.getElementById("age").textContent));
  assert.equal((await look(page)).runs, SAMPLE.runs.length);
});

test("the log of a run that goes on follows it to its end, and what you opened stays open", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const steps = SAMPLE.steps;
  const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
  const run = { ...LOGGED, Outcome: "running", Checks: "Writing the change", TimeGenerated: at(-20), Steps: 5 };
  const logs = { [run.RunId]: steps.slice(0, 5) };
  const api = new FakeDashboardApi(entra, { runs: [run], logs });
  const page = await open(t, entra, api, { ...UTC, expected: /status of 502/ });
  await page.clock.install({ time: NOW });
  await page.goto(origin + "/");
  await settle(page);
  assert.equal(await page.locator("#runs .status").getAttribute("class"), "status active");
  assert.match(await page.locator("#runs .run").innerText(), /running\s+just now[^]+worker · Writing the change/);
  await openLogOf(page);
  const GOES_ON = "The run goes on. New steps show up here.";
  assert.equal(await logState(page), GOES_ON);
  const items = logItems(page);
  assert.equal((await linesOf(items)).at(-1), "look: Searched 2 times 0:47");
  await items.last().locator("summary").first().click();
  await items.last().locator(".step", { hasText: "Searched all files" }).locator("summary").click();
  await items.last().locator("pre").waitFor();

  // Every 20 seconds, it asks for what follows the last step, and only the end of the list changes.
  const waitFor = (text) => page.waitForFunction((words) => document.getElementById("log").innerText.includes(words), text);
  await items.first().evaluate((item) => { item.dataset.same = "yes"; });
  Object.assign(logs, { [run.RunId]: steps.slice(0, 8) });
  Object.assign(run, { TimeGenerated: at(18), Steps: 8 });
  await page.clock.fastForward(20e3);
  await waitFor("One bar per day.");
  assert.equal((await linesOf(items)).at(-2), "look: Read 1 file, searched 2 times 0:47");
  assert.equal(await items.nth(2).locator("pre").isVisible(), true, "the search is still open, in the group that grew");
  assert.equal(await items.first().getAttribute("data-same"), "yes");
  assert.deepEqual(asksFor(api), [[run.RunId, 0], [run.RunId, 5]]);

  // A step that's late: the ones after it show, and it finds its place when it comes.
  Object.assign(logs, { [run.RunId]: [...steps.slice(0, 8), ...steps.slice(9, 11)] });
  await page.clock.fastForward(20e3);
  await waitFor("Edited app.js, style.css");
  logs[run.RunId] = steps.slice(0, 11);
  api.broken = true;
  await page.clock.fastForward(20e3);
  await waitFor("Couldn't read on. Trying again in 40 s. The dashboard's API answered 502.");
  api.broken = false;
  await page.clock.fastForward(40e3);
  await waitFor("Edited dashboard.bicep +6 −1");
  assert.deepEqual((await linesOf(items)).slice(4, 6).map((line) => line.split(" ").slice(0, 3).join(" ")),
    ["edit: Edited dashboard.bicep", "edit failed: Couldn't"]);
  assert.deepEqual(asksFor(api).slice(2), [[run.RunId, 8], [run.RunId, 8], [run.RunId, 8]]);
  assert.equal(await logState(page), GOES_ON);

  // It ended, and its last steps come later. At the end of the page, you stay there.
  Object.assign(run, { Outcome: "passed", Checks: "all 6 passed", TimeGenerated: at(100), Steps: steps.length });
  await page.getByRole("button", { name: "Last step" }).click();
  await page.clock.fastForward(20e3);
  await waitFor("The last steps are on their way.");
  assert.match(await page.locator("#log .run").innerText(), /passed/);
  logs[run.RunId] = steps;
  await page.clock.fastForward(20e3);
  await waitFor("The factory's checks: all 6 passed");
  assert.equal(await logState(page), "");
  assert.ok(await page.evaluate(() => innerHeight + scrollY >= document.documentElement.scrollHeight - 1));
  const called = api.calls.length;
  await page.clock.fastForward(60e3);
  await page.waitForTimeout(100);
  assert.equal(api.calls.length, called, "nothing more to ask for");
});

test("a log stops following a run that stopped reporting, or whose steps got lost, and doesn't ask while it's hidden",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const run = { ...LOGGED, Outcome: "running", Checks: "Writing the change", Steps: SAMPLE.steps.length + 2,
      TimeGenerated: new Date(NOW - 9.5 * 60e3).toISOString() };
    const api = new FakeDashboardApi(entra, { runs: [run] });
    const page = await open(t, entra, api, UTC);
    await page.clock.install({ time: NOW });
    await page.goto(origin + "/");
    await settle(page);
    await openLogOf(page);
    assert.match(await logState(page), /The run goes on/);
    await tellThatYou(page, "leave");
    await page.clock.fastForward(60e3);
    await page.waitForTimeout(100);
    assert.equal(asksFor(api).length, 1, "nobody's looking");
    await tellThatYou(page, "comeBack");
    await page.waitForFunction(() => /stopped reporting/.test(document.querySelector("#log .run").innerText));
    assert.equal(await logState(page), "2 steps of this log didn't arrive.");
    assert.equal(asksFor(api).length, 2);
    await page.clock.fastForward(10 * 60e3);
    await page.waitForTimeout(100);
    assert.equal(asksFor(api).length, 2);
    await page.goBack();
    assert.match(await page.locator("#runs .status").innerText(), /stopped reporting/);
  });

test("a log's address opens it, also through Microsoft's sign-in, and a log that isn't there says so", async (t) => {
  const entra = new FakeEntra(origin);
  const odd = "a&b='c'|d+e";
  const api = new FakeDashboardApi(entra, { logs: { [LOGGED.RunId]: SAMPLE.steps,
    [odd]: [{ ...SAMPLE.steps[0], Text: "Odd" }] } });
  const page = await open(t, entra, api, { ...UTC, expected: /status of 502/ });
  await page.clock.setFixedTime(NOW);
  const address = (id) => `${origin}/#log=${encodeURIComponent(id)}`;
  await Promise.all([page.waitForURL((url) => url.pathname === "/redirect.html"), page.goto(address(LOGGED.RunId))]);
  await page.waitForURL(address(LOGGED.RunId));
  await settle(page);
  await page.locator("#log .step").first().waitFor();
  assert.equal(await page.locator("#log .run .title").textContent(), LOGGED.Title);
  assert.equal(entra.trips, 1);
  await page.getByRole("link", { name: "‹ Runs" }).click();
  await page.locator("#runs").waitFor();
  assert.equal(new URL(page.url()).hash, "");

  // A run that isn't among the last ones, with an odd ID.
  await page.goto(address(odd));
  await page.locator("#log .step").first().waitFor();
  assert.deepEqual([await page.locator("#log .title").textContent(), await linesOf(logItems(page))],
    [odd, ["stage: Odd 0:00"]]);
  assert.deepEqual(asksFor(api).at(-1), [odd, 0]);
  await page.goto(address("worker-0-1"));
  await page.waitForFunction(() => /No log of this run/.test(document.getElementById("log").innerText));

  // An API that's older than the page has no logs, and says how to get them.
  api.withoutLogs = true;
  await page.goto(address(LOGGED.RunId));
  await page.waitForFunction(() => /Couldn't read the log\. .*Deploy infra\/main\.bicep again/
    .test(document.getElementById("log").innerText));
});

test("what a log quotes shows as text, whatever the kind of step, and nothing in it pushes the page sideways", async (t) => {
  const odd = "<script>alert(1)</script><img src=x onerror=alert(2)><i>`<u>x</u>`</i> **<s>y</s>** " + "w".repeat(300);
  const kinds = ["thought", "said", "read", "search", "list", "edit", "command", "compacted", "error", "stage", "checks",
    "review", "<u>new</u>"];
  const odder = kinds.flatMap((Kind) => [0, 3].map((ExitCode) => ({ Kind, ExitCode, Text: odd, Path: `${odd}/${odd}`,
    Output: `${odd}\n`.repeat(30), Added: 1, Removed: 2, DurationMs: 6000 })));
  const steps = odder.map((step, i) => ({ ...step, Step: i + 1, TimeGenerated: "2026-12-13T02:00:00Z" }));
  const entra = new FakeEntra(origin, { session: true });
  const api = new FakeDashboardApi(entra, { runs: [{ ...LOGGED, Title: odd, Checks: odd }], logs: { [LOGGED.RunId]: steps } });
  const page = await open(t, entra, api);
  await page.goto(origin + "/");
  await settle(page);
  await openLogOf(page);
  // Opens every line, and then what's in it.
  for (let closed = 1; closed;) {
    closed = await page.locator("#log details:not([open])").evaluateAll((all) => all.map((d) => { d.open = true; }).length);
    await page.waitForTimeout(50);
  }
  assert.equal(await page.locator("#log :is(script, img, i, u, s)").count(), 0);
  assert.equal(await page.locator("#log .step").count(), steps.length + 1, "one line for the looks in a row, and each");
  assert.equal((await page.locator("#log").textContent()).split("<img src=x onerror=alert(2)>").length > 100, true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
});

test("what issues wrote shows as text, and a link that isn't GitHub's shows as no link", async (t) => {
  const title = "<script>alert(1)</script><img src=x onerror=alert(2)>";
  const run = { TimeGenerated: "2026-12-13T02:00:00Z", Source: "<i>worker</i>", Title: title, Outcome: "<u>odd</u>",
    Checks: "<b>bold</b>", DurationSec: 1, ModelCalls: 1, CostUsd: 0 };
  const urls = ["javascript:alert(1)", "https://github.com.example.org/x", "http://github.com/x", 7, null];
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra, { runs: urls.map((Url) => ({ ...run, Url })) }));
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
  const totals = [{ Runs24h: 0, Passed24h: 0, Cost24h: 0, Tokens24h: 0, Runs30d: 0, Cost30d: 0, Passed30d: 0 }];
  const page = await open(t, entra, new FakeDashboardApi(entra, { totals, runs: [] }));
  await page.goto(origin + "/");
  assert.deepEqual((await settle(page)).tiles,
    { runs24h: "0", passed24h: "0 passed", cost24h: "$0", cost30d: "$0", tokens24h: "0", passed30d: "–" });
  assert.equal(await page.locator("#runs").textContent(), "No runs in the last 30 days.");
});

test("numbers, costs, durations and ages fit a phone", async (t) => {
  const entra = new FakeEntra(origin);
  const page = await open(t, entra, new FakeDashboardApi(entra));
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
  // Verify percent formatting behaves as specified.
  const percents = await page.evaluate(() => [
    percent(9, 14),
    percent(0, 5),
    percent(0, 0),
    percent(undefined, 14),
  ]);
  assert.deepEqual(percents, ["64%", "0%", "–", "–"]);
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

// The issue board aggregates open issues from GitHub. It shows three label lines and up to five links per label.
test("the issue board shows counts and links", async (t) => {
  // Seven ready issues, one with a non‑GitHub URL to test safeUrl().
  const extraReady = Array.from({ length: 7 }, (_, i) => ({
    title: `Ready ${i + 1}`,
    html_url: i === 0 ? "https://example.org/" : `https://github.com/mmaitre314/az-sf/issues/${100 + i}`,
    labels: [{ name: "factory:ready" }],
  }));
  const github = new FakeGitHub({ issues: extraReady.concat(SAMPLE.issues) });
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), { github });
  await page.goto(origin + "/");
  // Wait for the page to settle; this also lets the board fetch finish.
  await settle(page);
  const lines = await page.locator("#board > div").allTextContents();
  const titles = await page.locator("#board li").allTextContents();
  assert.deepEqual(lines, [
    "Waiting: 7",
    "Pull request open: 1",
    "Needs you: 1",
  ]);
  const prIssue = SAMPLE.issues.find((iss) => iss.labels?.some((l) => l.name === "factory:pr-open"));
  const needsIssue = SAMPLE.issues.find((iss) => iss.labels?.some((l) => l.name === "factory:needs-work"));
  const listed = [...extraReady.slice(0, 5), prIssue, needsIssue];
  assert.deepEqual(titles, listed.map((issue) => issue.title));
  assert.deepEqual(await page.locator("#board a").evaluateAll((links) => links.map((a) => a.href)),
    listed.slice(1).map((issue) => issue.html_url), "no link to anywhere but GitHub");
  assert.deepEqual(github.calls.filter(({ url }) => url.includes("/issues")), [{ method: "GET",
    url: "https://api.github.com/repos/mmaitre314/az-sf/issues?state=open&per_page=100" }]);
});

// When the GitHub API fails, the board should show a fallback message and not break the rest of the page.
test("GitHub error shows a message and runs remain visible", async (t) => {
  const github = new FakeGitHub({ status: 403 });
  const entra = new FakeEntra(origin, { session: true });
  const page = await open(t, entra, new FakeDashboardApi(entra), { github, expected: /status of 403/ });
  await page.goto(origin + "/");
  // Wait for the page to settle so the board fetch finishes.
  await settle(page);
  const boardText = await page.locator('#board').textContent();
  assert.match(boardText.trim(), /GitHub didn't answer\./);
  // The runs should still be displayed.
  const runsCount = await page.locator('#runs .run').count();
  assert.equal(runsCount, SAMPLE.runs.length);
});

// The runs that the page keeps in the browser.
const keptRuns = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("factory.dashboard.runs")));
// Loads the page while the API takes its time. Returns what the page shows until it answers, and a function that has it
// answer.
async function loadSlowly(page, api, load = () => page.reload()) {
  let answer;
  api.ready = new Promise((resolve) => { answer = resolve; });
  const called = api.calls.length + 1;
  await load();
  for (let i = 0; i < 200 && api.calls.length < called; i++) await page.waitForTimeout(20);
  assert.equal(api.calls.length, called, "the page asks for new runs");
  return [await look(page), answer];
}
// The names of the entries in which MSAL keeps tokens, in localStorage.
const keptTokens = (page) => page.evaluate(() => Object.keys(localStorage)
  .filter((key) => /(access|refresh|id)token/i.test(key)));
const plain = (text) => text.replace(/\s/g, " "); // Chromium puts a narrow space before AM and PM

test("while new runs load, the page shows the last ones and when they were read, for a day", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const api = new FakeDashboardApi(entra);
  const page = await open(t, entra, api, { ...UTC, expected: /status of 502/ });
  await page.clock.setFixedTime(NOW);
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.equal(plain(shown.age), "As of 3:00 AM");
  assert.deepEqual(shown.tiles, EXPECTED_TILES);

  // Two hours later, with one more run to come: the last ones show at once, then the new ones.
  await page.clock.setFixedTime(NOW + 2 * HOUR);
  api.totals = [{ ...SAMPLE.totals[0], Runs24h: 6 }];
  let answer;
  [shown, answer] = await loadSlowly(page, api);
  assert.deepEqual([plain(shown.age), shown.message, shown.runs], ["As of 3:00 AM · updating…", null, 6]);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
  assert.match(await page.locator("#runs .meta").first().textContent(), /2 h ago/, "ages count from now");
  answer();
  shown = await settle(page);
  assert.deepEqual([plain(shown.age), shown.tiles.runs24h], ["As of 5:00 AM", "6"]);

  // The next day, when the API can't read Log Analytics: the last ones stay, under what went wrong.
  await page.clock.setFixedTime(NOW + 25 * HOUR);
  api.broken = true;
  await page.reload();
  shown = await settle(page);
  assert.equal(plain(shown.age), "As of Sun 5:00 AM · couldn't update");
  assert.match(shown.message, /The dashboard's API answered 502/);
  assert.equal(shown.tiles.runs24h, "6");

  // A day after they were read, they're gone.
  await page.clock.setFixedTime(NOW + 26 * HOUR + 1);
  api.broken = false;
  [shown, answer] = await loadSlowly(page, api);
  assert.deepEqual([shown.message, shown.tiles], ["Loading…", null]);
  assert.equal(await keptRuns(page), null);
  answer();
  shown = await settle(page);
  assert.equal(plain(shown.age), "As of 5:00 AM");
});

// Tells the page that you left it or came back to it, as phones do when you switch apps.
const tellThatYou = (page, action) => page.evaluate((value) => {
  Object.defineProperty(document, "visibilityState", { value, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}, { leave: "hidden", comeBack: "visible" }[action]);

test("when you come back to it after a minute, the page loads again, but not over the button or without a network",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const api = new FakeDashboardApi(entra);
    const page = await open(t, entra, api, { ...UTC, expected: /ERR_INTERNET_DISCONNECTED/ });
    let loads = 0;
    page.on("load", () => loads++);
    const staysAsItWas = async (action, when) => {
      const before = loads;
      await tellThatYou(page, action);
      await page.waitForTimeout(300);
      assert.equal(loads, before, `${action} ${when}`);
    };
    await page.clock.setFixedTime(NOW);
    await page.goto(origin + "/");
    await settle(page);
    await page.clock.setFixedTime(NOW + 59e3);
    await staysAsItWas("leave", "within a minute");
    await staysAsItWas("comeBack", "within a minute");

    // Two hours later, without a network and then with one.
    await page.clock.setFixedTime(NOW + 2 * HOUR);
    api.totals = [{ ...SAMPLE.totals[0], Runs24h: 6 }];
    await staysAsItWas("leave", "after two hours");
    await page.context().setOffline(true);
    await staysAsItWas("comeBack", "without a network");
    assert.deepEqual((await look(page)).tiles, EXPECTED_TILES);
    await page.context().setOffline(false);
    await Promise.all([page.waitForEvent("load"), tellThatYou(page, "comeBack")]);
    const shown = await settle(page);
    assert.deepEqual([plain(shown.age), shown.tiles.runs24h], ["As of 5:00 AM", "6"]);

    await page.locator("#signin summary").click();
    await Promise.all([page.waitForEvent("load"), page.locator("#forget").click()]);
    assert.match((await settle(page)).message, /This browser has forgotten you/);
    await page.clock.setFixedTime(NOW + 4 * HOUR);
    await staysAsItWas("comeBack", "while it waits for the button");
  });

test("the last runs show to the account that read them only, and go when it has to sign in again, or with its tokens",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const api = new FakeDashboardApi(entra);
    const page = await open(t, entra, api);
    await page.goto(origin + "/");
    await settle(page);
    for (const change of [{ account: "someone-else" }, { time: Date.now() + HOUR }, { runs: null }]) {
      await page.evaluate((changed) => {
        const kept = JSON.parse(localStorage.getItem("factory.dashboard.runs"));
        localStorage.setItem("factory.dashboard.runs", JSON.stringify({ ...kept, ...changed }));
      }, change);
      const [shown, answer] = await loadSlowly(page, api);
      assert.deepEqual([shown.message, shown.tiles], ["Loading…", null], JSON.stringify(change));
      answer();
      assert.deepEqual((await settle(page)).tiles, EXPECTED_TILES);
    }

    // By the time you're at Entra's sign-in page, they're gone.
    await endSession(page, entra);
    entra.signInPage = "waits";
    await goToEntra(page, () => page.reload());
    const { origins } = await page.context().storageState();
    const kept = origins.find((site) => site.origin === origin).localStorage.map((item) => item.name);
    assert.ok(!kept.includes("factory.dashboard.runs"), kept.join(", "));
    entra.signInPage = "answers";
    await page.goBack();
    assert.deepEqual([(await settle(page)).tiles, await keptRuns(page)], [null, null]);
    assert.deepEqual((await pressSignIn(page)).tiles, EXPECTED_TILES);
    assert.equal((await keptRuns(page)).runs.length, SAMPLE.runs.length);
    assert.equal((await keptTokens(page)).length, 3);

    // "Forget my tokens and runs in this browser" leaves nothing, not even until the page has loaded again. Entra still
    // has a session, but the page doesn't use it until you press the button.
    const asked = entra.authorizations.length;
    await page.evaluate(() => addEventListener("pagehide", () =>
      sessionStorage.setItem("test.runs", localStorage.getItem("factory.dashboard.runs") ?? "none")));
    await page.locator("#signin summary").click();
    await Promise.all([page.waitForEvent("load"), page.locator("#forget").click()]);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("test.runs")), "none");
    for (const load of [() => {}, () => page.reload()]) {
      await load();
      const shown = await settle(page);
      assert.match(shown.message, /This browser has forgotten you/);
      assert.deepEqual([shown.tiles, await keptRuns(page), await keptTokens(page)], [null, null, []]);
      assert.equal(entra.authorizations.length, asked, "the page doesn't sign you back in");
    }
    assert.deepEqual((await pressSignIn(page)).tiles, EXPECTED_TILES);
    await page.reload();
    assert.deepEqual((await settle(page)).tiles, EXPECTED_TILES);
  });

test("each load tells Application Insights its steps, its calls and how it ended, and a beacon the sign-in's start",
  async (t) => {
    const entra = new FakeEntra(origin);
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
    await page.goto(origin + "/");
    let shown = await settle(page);
    assert.match(shown.facts.Telemetry, /^\d+ events sent to Application Insights$/);
    await page.reload();
    shown = await settle(page);
    assert.deepEqual(shown.tiles, EXPECTED_TILES);

    // Three loads, each an operation of its own, in one session of one user. The first went to Entra.
    const views = insights.of("Pageview");
    assert.deepEqual(views.map((view) => view.properties.outcome), ["signing in", "dashboard", "dashboard"]);
    assert.deepEqual(views.map((view) => view.properties.display), ["tab", "tab", "tab"]);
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

    // The trip to Entra's sign-in page, for which the page left before it could send anything.
    assert.deepEqual(insights.of("Event").map((e) => [e.name, e.properties.by, e.properties.account, e.load, e.via]),
      [["Sign-in started", "page", "none", loads[0], "beacon"]]);

    // Its calls, without their queries.
    const config = ["GET /api/config", "200", true, `${origin}/api/config`, new URL(origin).host];
    const read = ["GET dashboard API", "200", true, API_URL.split("?")[0], API_HOST];
    assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success,
      call.data, call.target]), [config, config, read, config, read]);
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
    const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
    await page.goto(origin + "/");
    const shown = await settle(page);
    assert.match(shown.message, /Couldn't sign you in/);
    assert.match(shown.message, /access_denied/);
    assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["signing in", "error"]);
    const [error] = insights.of("Exception");
    assert.deepEqual([error.properties.step, error.properties.errorCode, error.properties.errorNo],
      ["sign-in page (redirect)", "access_denied", "50020"]);
    assert.match(error.exceptions[0].message, /^access_denied: AADSTS50020: User account '<email>' from identity/);
    // The page doesn't go back there by itself, but the button does.
    assert.equal(entra.trips, 1);
    entra.refuse = null;
    assert.deepEqual((await pressSignIn(page)).tiles, EXPECTED_TILES);
  });

test("what a load couldn't send goes with the next: without /api/config, or without a network", async (t) => {
  answerInstead(t, () => ({ status: 500, body: { error: "test" } }));
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeDashboardApi(entra),
    { expected: /status of 500|ERR_INTERNET_DISCONNECTED/, insights });
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /\/api\/config answered 500/);
  assert.equal(shown.facts.Telemetry, "kept for later: nowhere to send them yet");

  config = () => answerConfig(SETTINGS);
  insights.down = true;
  await page.reload();
  shown = await settle(page);
  assert.deepEqual(shown.tiles, EXPECTED_TILES);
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
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["error", "dashboard", "dashboard"]);
  assert.deepEqual(insights.of("Exception").map((e) => e.exceptions[0].message), ["/api/config answered 500"]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => call.resultCode), ["500", "200", "200", "200", "200"]);
});

test("if something such as a content blocker stops telemetry.js, the page works without it", async (t) => {
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeDashboardApi(entra), { expected: /ERR_BLOCKED_BY_CLIENT/, insights });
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
  const page = await open(t, entra, new FakeDashboardApi(entra), { expected: /status of 400/, insights });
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
  const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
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
  const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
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
  const moved = API_URL.replace(API_HOST, "prod-99.westus2.logic.azure.com");
  answerInstead(t, () => answerConfig({ ...SETTINGS, DASHBOARD_API_URL: moved }));
  const entra = new FakeEntra(origin, { session: true });
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeDashboardApi(entra),
    { expected: /Content Security Policy|Failed to fetch|Fetch API cannot load/, insights });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Couldn't read the runs/);
  assert.deepEqual(insights.of("Message").filter((m) => m.properties.source === "Content Security Policy")
    .map((m) => m.message), [`Blocked by the Content Security Policy: ${moved.split("?")[0]} (connect-src)`]);
  assert.deepEqual(insights.of("RemoteDependency").map((call) => [call.name, call.resultCode, call.success]),
    [["GET /api/config", "200", true], ["GET dashboard API", "0", false]]);
  assert.deepEqual(insights.of("Pageview").map((view) => view.properties.outcome), ["runs failed"]);
});

test("what looks like a token, an email address or a sign-in response's fields never reaches Application Insights",
  async (t) => {
    const entra = new FakeEntra(origin, { session: true });
    const insights = new FakeInsights();
    const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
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
    const page = await open(t, entra, new FakeDashboardApi(entra), { insights });
    const code = crypto.randomUUID();
    entra.issued.push(code);
    await page.goto(`${origin}/redirect.html?code=${code}&state=unknown`);
    await page.waitForFunction(() => document.body.textContent.startsWith("Sign-in didn't finish"));
    for (let i = 0; i < 100 && !insights.envelopes.length; i++) await page.waitForTimeout(50);
    const [error] = insights.of("Exception");
    assert.deepEqual([error.properties.step, error.properties.errorCode], ["redirect bridge", "invalid_state"]);
    assert.equal(insights.envelopes[0].tags["ai.operation.name"], "/redirect.html");
  });
