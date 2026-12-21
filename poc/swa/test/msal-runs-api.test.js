// A browser test of the page's sign-in, its call to the runs API and its telemetry, with the real MSAL and no Azure.
// Chromium runs poc/swa/site from a local server that sends the config file's headers, while a fake Microsoft Entra,
// a fake runs API and a fake Application Insights answer for login.microsoftonline.com and for the Logic Apps and
// Application Insights hosts that the Content Security Policy allows. The fakes check what the real services would:
// Entra the app, the redirect URI, PKCE, the nonce and the scope; the runs API the method and the token's claims, as
// its policy in infra/swa-poc.bicep does; Application Insights the instrumentation key. Their answers carry the CORS
// headers that the real services sent from Azure. The runs come from dashboard/sample.json.
//
// A test fails on a request to any other host, a script error or a Content Security Policy violation, and on telemetry
// that doesn't match test/envelopes.schema.json or that holds a code or token Entra issued, or who you are.
//
// Needs Node and Playwright with Chromium. factory/checks.sh runs it when they're installed:
//
//   node --test poc/swa/test/msal-runs-api.test.js
"use strict";
const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("playwright");

const SITE = path.resolve(__dirname, "../site");
const SAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../dashboard/sample.json"), "utf8"));
const SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, "envelopes.schema.json"), "utf8"));
const { globalHeaders } = JSON.parse(fs.readFileSync(path.join(SITE, "staticwebapp.config.json"), "utf8"));
const CSP = Object.fromEntries(globalHeaders["Content-Security-Policy"].split(";").map((d) => d.trim().split(/\s+/))
  .filter(([name]) => name).map(([name, ...values]) => [name, values]));
// The hosts the policy lets the page call, as deployed: the runs API's Logic App, and the page's Application Insights.
const allowedHost = (suffix) => new URL(CSP["connect-src"].find((source) => source.endsWith(suffix))).hostname;
const RUNS_HOST = allowedHost(".logic.azure.com");
const INSIGHTS_HOST = allowedHost(".applicationinsights.azure.com");
const RUNS_URL = `https://${RUNS_HOST}/workflows/test-workflow/triggers/manual/paths/invoke?api-version=2016-10-01`;
// The page's Application Insights, in the format of its connection string, which infra/swa-poc.bicep hands the site.
const INSIGHTS = { key: "test-key", connectionString: `InstrumentationKey=test-key;IngestionEndpoint=https://` +
  `${INSIGHTS_HOST}/;LiveEndpoint=https://eastus.livediagnostics.monitor.azure.com/;ApplicationId=test-app` };
// The factory API's app registration. On Azure, the sign-in template creates it; here they're names, not real IDs.
// The page asks for its .default scope, which gets what was granted on it: its one permission.
const API = { clientId: "test-api", scope: "api://test-tenant/test-api/.default",
  granted: "api://test-tenant/test-api/access_as_user" };
// What /api/config hands the page.
const CONFIG = { tenantId: "test-tenant", clientId: "test-client", apiScope: API.scope, runsUrl: RUNS_URL,
  insightsConnectionString: INSIGHTS.connectionString };
// You. Your username is an email address, as in Entra, which the page must never send to Application Insights.
const USER = { oid: "test-user", name: "Test owner", username: "test-owner@example.com" };
// MSAL's hidden iframe has the sandbox attributes that make Chromium warn; that's MSAL's choice, not the page's.
const EXPECTED_WARNING = /allow-scripts and allow-same-origin/;

const b64url = (data) => Buffer.from(data).toString("base64url");
// An unsigned token in a real one's shape: MSAL reads the ID token's claims, the nonce among them, without a signature.
const jwt = (claims) => [{ typ: "JWT", alg: "none" }, claims].map((p) => b64url(JSON.stringify(p))).join(".") + ".x";
const claimsOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "GET, POST" };
// MSAL adds these to every request; the page should ask for nothing else than the runs API's scope.
const SIGN_IN_SCOPES = ["openid", "profile", "offline_access"];
const extraScopes = (scope) => scope.split(" ").filter((s) => !SIGN_IN_SCOPES.includes(s));

// What in `value` doesn't match `schema`, a JSON schema with the keywords test/envelopes.schema.json uses.
function mismatches(schema, value, where = "$") {
  const kind = Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer"
    : typeof value;
  const types = [schema.type ?? []].flat();
  if (types.length && !types.some((type) => type === kind || (type === "number" && kind === "integer"))) {
    return [`${where} is ${kind}, not ${types.join(" or ")}`];
  }
  const found = [];
  if (schema.enum && !schema.enum.includes(value)) found.push(`${where} is ${value}`);
  if (kind === "string" && value.length > (schema.maxLength ?? Infinity)) found.push(`${where} is too long`);
  if (kind === "array") {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) {
      found.push(`${where} has ${value.length} items`);
    }
    value.forEach((item, i) => found.push(...mismatches(schema.items ?? {}, item, `${where}[${i}]`)));
  }
  if (kind === "object") {
    const names = Object.keys(value);
    if (names.length > (schema.maxProperties ?? Infinity)) found.push(`${where} has ${names.length} properties`);
    for (const name of schema.required ?? []) if (!(name in value)) found.push(`${where}.${name} is missing`);
    for (const name of names) {
      const sub = schema.properties?.[name] ?? schema.additionalProperties ?? {};
      if (sub === false) found.push(`${where}.${name} isn't allowed`);
      else found.push(...mismatches(sub, value[name], `${where}.${name}`));
    }
  }
  return found;
}

// Serves the site like Static Web Apps would for these tests: the config file's global headers on every answer, and
// a stand-in for /api/config.
function serveSite(configAnswer) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/api/config") {
      const [status, body] = configAnswer();
      res.writeHead(status, { ...globalHeaders, "Content-Type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    const file = path.join(SITE, pathname === "/" ? "index.html" : pathname);
    if (!file.startsWith(SITE + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404, globalHeaders);
      return res.end();
    }
    res.writeHead(200, { ...globalHeaders, "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Microsoft Entra's side of a single-page app's sign-in: the authorization code flow with PKCE. An interactive
// sign-in starts a session, as Entra's cookie would, and the silent kind (prompt=none) works only once there is one.
// `listsDefault` says whether a token's answer lists .default along with the permission granted; `refuse` is the error
// that an interactive sign-in ends with, if any.
class FakeEntra {
  constructor(origin, { session = false, lifetime = 3600, listsDefault = true, refuse = null } = {}) {
    Object.assign(this, { origin, session, lifetime, listsDefault, refuse });
    this.codes = new Map();
    this.refreshTokens = new Set();
    this.authorizations = [];
    this.grants = [];
    this.accessTokens = new Set();
    this.issued = []; // every code and token it hands out
  }

  async handle(route, url) {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const base = `https://login.microsoftonline.com/${CONFIG.tenantId}`;
    if (url.pathname.endsWith("/v2.0/.well-known/openid-configuration")) {
      return route.fulfill({ headers: cors, json: {
        issuer: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`,
        authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
        token_endpoint: `${base}/oauth2/v2.0/token`,
        end_session_endpoint: `${base}/oauth2/v2.0/logout`,
        jwks_uri: `${base}/discovery/v2.0/keys`,
        response_modes_supported: ["query", "fragment", "form_post"],
      } });
    }
    if (url.pathname === "/common/discovery/instance") {
      return route.fulfill({ headers: cors, json: {
        tenant_discovery_endpoint: `${base}/v2.0/.well-known/openid-configuration`, "api-version": "1.1",
        metadata: [{ preferred_network: "login.microsoftonline.com", preferred_cache: "login.windows.net",
          aliases: ["login.microsoftonline.com", "login.windows.net", "login.microsoft.com", "sts.windows.net"] }],
      } });
    }
    if (url.pathname === `/${CONFIG.tenantId}/oauth2/v2.0/authorize`) return this.authorize(route, url.searchParams);
    if (url.pathname === `/${CONFIG.tenantId}/oauth2/v2.0/token`) return this.token(route, request.postData());
    return route.fulfill({ status: 404, headers: cors, body: `not faked: ${url.pathname}` });
  }

  authorize(route, q) {
    const p = Object.fromEntries(q);
    this.authorizations.push(p);
    const reply = (fields) => {
      const answer = new URLSearchParams({ ...fields, state: p.state }).toString();
      const sep = p.response_mode === "query" ? "?" : "#";
      return route.fulfill({ status: 302, headers: { Location: `${p.redirect_uri}${sep}${answer}` } });
    };
    if (p.client_id !== CONFIG.clientId || p.redirect_uri !== `${this.origin}/redirect.html`) {
      return route.fulfill({ status: 400, body: "AADSTS50011: the redirect URI doesn't match the app's" });
    }
    if (p.response_type !== "code" || p.code_challenge_method !== "S256" || !p.code_challenge) {
      return reply({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    }
    if (p.prompt === "none" && !this.session) {
      return reply({ error: "login_required", error_description: "AADSTS50058: no session" });
    }
    if (p.prompt !== "none" && this.refuse) return reply(this.refuse);
    this.session = true;
    const code = crypto.randomUUID();
    this.issued.push(code);
    this.codes.set(code, { scope: p.scope, nonce: p.nonce, challenge: p.code_challenge, redirect: p.redirect_uri });
    return reply({ code, client_info: b64url(JSON.stringify({ uid: USER.oid, utid: CONFIG.tenantId })) });
  }

  token(route, body) {
    const p = Object.fromEntries(new URLSearchParams(body));
    this.grants.push(p);
    const refuse = (error) => route.fulfill({ status: 400, headers: cors, json: { error, error_description: error } });
    if (p.client_id !== CONFIG.clientId) return refuse("unauthorized_client");
    let nonce;
    if (p.grant_type === "authorization_code") {
      const grant = this.codes.get(p.code);
      this.codes.delete(p.code);
      if (!grant || grant.redirect !== p.redirect_uri) return refuse("invalid_grant");
      const challenge = crypto.createHash("sha256").update(p.code_verifier || "").digest("base64url");
      if (challenge !== grant.challenge) return refuse("invalid_grant: the code verifier doesn't match");
      nonce = grant.nonce;
    } else if (p.grant_type === "refresh_token") {
      if (!this.refreshTokens.delete(p.refresh_token)) return refuse("invalid_grant");
    } else {
      return refuse("unsupported_grant_type");
    }
    if (!p.scope.split(" ").includes(API.scope)) return refuse("invalid_scope");
    const now = Math.floor(Date.now() / 1000);
    const common = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, tid: CONFIG.tenantId,
      oid: USER.oid, iat: now, nbf: now, exp: now + this.lifetime, uti: crypto.randomUUID(), ver: "2.0" };
    // A version 2 token for the factory's API, as its app registration asks for: aud is its client ID, azp the page's,
    // and scp the permission granted, which .default stands for.
    const accessToken = jwt({ ...common, aud: API.clientId, azp: CONFIG.clientId, scp: API.granted.split("/").at(-1) });
    const refreshToken = crypto.randomUUID();
    const idToken = jwt({ ...common, aud: CONFIG.clientId, sub: USER.oid, name: USER.name,
      preferred_username: USER.username, ...(nonce && { nonce }) });
    this.accessTokens.add(accessToken);
    this.refreshTokens.add(refreshToken);
    this.issued.push(accessToken, refreshToken, idToken);
    return route.fulfill({ headers: cors, json: {
      // MSAL keeps the access token under these scopes, and finds it again for a request whose scopes are all here.
      token_type: "Bearer", scope: this.listsDefault ? `${API.granted} ${API.scope}` : API.granted,
      expires_in: this.lifetime, ext_expires_in: this.lifetime,
      access_token: accessToken, refresh_token: refreshToken, id_token: idToken,
      client_info: b64url(JSON.stringify({ uid: USER.oid, utid: CONFIG.tenantId })),
    } });
  }
}

// One query's answer from Log Analytics: a table of columns and rows.
function table(rows) {
  const names = Object.keys(rows[0]);
  return { tables: [{ name: "PrimaryResult", columns: names.map((name) => ({ name, type: "dynamic" })),
    rows: rows.map((row) => names.map((n) => row[n])) }] };
}

// The runs API as Logic Apps runs it. It answers any origin's preflight, and allows any origin on every answer. It
// takes GET only, and runs the workflow only for a token Entra issued whose claims all match the policy. `user` is
// the object ID the policy names; `broken` makes the workflow fail to read Log Analytics.
class FakeRunsApi {
  constructor(entra, { user = USER.oid, broken = false } = {}) {
    Object.assign(this, { entra, user, broken, calls: [] });
  }

  async handle(route, url) {
    const request = route.request();
    const anyOrigin = { "Access-Control-Allow-Origin": "*" };
    if (request.method() === "OPTIONS") {
      return route.fulfill({ headers: { ...anyOrigin, "Access-Control-Max-Age": "3600",
        "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD",
        "Access-Control-Allow-Headers": request.headers()["access-control-request-headers"] || "" } });
    }
    const token = (request.headers()["authorization"] || "").replace(/^Bearer /, "");
    this.calls.push({ method: request.method(), url: url.href, token });
    const refuse = (status, code) => route.fulfill({ status, headers: anyOrigin, json: { error: { code } } });
    if (url.href !== RUNS_URL) return refuse(404, "WorkflowNotFound");
    if (request.method() !== "GET") return refuse(400, "TriggerRequestMethodNotValid");
    if (!token) return refuse(401, "DirectApiAuthorizationRequired");
    const claims = this.entra.accessTokens.has(token) ? claimsOf(token) : {};
    const policy = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, aud: API.clientId,
      azp: CONFIG.clientId, oid: this.user };
    if (Object.entries(policy).some(([name, value]) => claims[name] !== value) || claims.exp < Date.now() / 1000) {
      return refuse(403, "MisMatchingOAuthClaims");
    }
    if (this.broken) {
      return route.fulfill({ status: 502, headers: anyOrigin,
        json: { error: "The runs API couldn't read Log Analytics." } });
    }
    return route.fulfill({ headers: { ...anyOrigin, "Cache-Control": "no-store" },
      json: { totals: table(SAMPLE.totals), runs: table(SAMPLE.runs) } });
  }
}

// Application Insights' ingestion endpoint, as it answered from Azure: any origin on every answer, with counts of the
// events it took. It takes the page's requests, which need no preflight, and the beacons that settle() hands it. What
// doesn't match test/envelopes.schema.json or the page's key it lists in `problems`, which fail the test. `down` makes
// it unreachable, as without a network; `refuse` refuses every request with that status, as for another resource's
// key.
class FakeInsights {
  constructor() {
    Object.assign(this, { down: false, refuse: 0, envelopes: [], requests: [], problems: [] });
  }

  // Takes a request's body, which came by fetch or by beacon. Returns the status that the real service would answer.
  take(url, text, via) {
    let batch;
    try {
      batch = JSON.parse(text);
    } catch {
      batch = null;
    }
    const found = url.pathname === "/v2/track" ? mismatches(SCHEMA, batch) : [`it went to ${url.pathname}`];
    for (const [i, envelope] of (Array.isArray(batch) ? batch : []).entries()) {
      if (envelope.iKey !== INSIGHTS.key) found.push(`$[${i}].iKey isn't the page's`);
      if (`Microsoft.ApplicationInsights.${envelope.data?.baseType?.replace(/Data$/, "")}` !== envelope.name) {
        found.push(`$[${i}].data.baseType doesn't go with its name`);
      }
    }
    this.problems.push(...found.map((problem) => `${via}: ${problem}`));
    if (found.length) return 400;
    this.requests.push({ via, events: batch.length, bytes: Buffer.byteLength(text) });
    this.envelopes.push(...batch.map((envelope) => ({ ...envelope, via })));
    return 200;
  }

  async handle(route, url) {
    const request = route.request();
    if (this.down) return route.abort("internetdisconnected");
    const anyOrigin = { "Access-Control-Allow-Origin": "*" };
    if (request.method() !== "POST" || !/^text\/plain\b/.test(request.headers()["content-type"])) {
      this.problems.push(`a ${request.method()} request, not a POST of text`);
      return route.fulfill({ status: 400, headers: anyOrigin });
    }
    if (this.refuse) {
      return route.fulfill({ status: this.refuse, headers: anyOrigin, json: { itemsReceived: 1, itemsAccepted: 0,
        appId: null, errors: [{ index: 0, statusCode: this.refuse, message: "Invalid instrumentation key" }] } });
    }
    const status = this.take(url, request.postData() ?? "", "fetch");
    const count = status === 200 ? JSON.parse(request.postData()).length : 0;
    return route.fulfill({ status, headers: anyOrigin,
      json: { itemsReceived: count, itemsAccepted: count, appId: null, errors: [] } });
  }

  // What it took of one kind, Pageview or Message for example: each one's baseData, with the load that sent it (its
  // operation ID) and how it came.
  of(kind) {
    return this.envelopes.filter((e) => e.name === `Microsoft.ApplicationInsights.${kind}`)
      .map((e) => ({ ...e.data.baseData, load: e.tags["ai.operation.id"], via: e.via }));
  }
}

// Fails if what Application Insights took holds a code or token that Entra issued, a PKCE verifier, or who you are.
function assertNothingSecret(insights, entra) {
  const sent = JSON.stringify(insights.envelopes);
  const secrets = [...entra.issued, ...entra.grants.map((grant) => grant.code_verifier), USER.username, USER.name,
    USER.oid];
  for (const secret of secrets.filter(Boolean)) assert.ok(!sent.includes(secret), `telemetry holds ${secret}`);
}

// Beacons leave as a page goes away, too late for Playwright to route them, so the page's sendBeacon is one that keeps
// them in localStorage, from where settle() hands them to the fake Application Insights.
function keepBeacons() {
  navigator.sendBeacon = (url, data) => {
    const kept = JSON.parse(localStorage.getItem("test.beacons") || "[]");
    localStorage.setItem("test.beacons", JSON.stringify([...kept, { url: String(url), body: String(data) }]));
    return true;
  };
}

let browser, server, origin;
let configAnswer = () => [200, CONFIG];
const insightsOf = new WeakMap(); // each page's fake Application Insights, for settle()

before(async () => {
  // Nothing leaves this computer, not even what the routes below can't catch.
  browser = await chromium.launch({ args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  server = await serveSite(() => configAnswer());
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await browser?.close();
  server?.close();
});

// A browser profile of its own, whose requests off this computer go to the fakes or fail. Console errors fail the
// test too, except those that match `expected`.
async function open(t, entra, runs, { expected = /^$/, insights = new FakeInsights() } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(keepBeacons);
  const problems = [];
  const elsewhere = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === "login.microsoftonline.com") return entra.handle(route, url);
    if (url.hostname === RUNS_HOST) return runs.handle(route, url);
    if (url.hostname === INSIGHTS_HOST) return insights.handle(route, url);
    elsewhere.push(url.href);
    return route.abort();
  });
  const page = await context.newPage();
  insightsOf.set(page, insights);
  page.on("console", (m) => {
    const text = m.text();
    if (!["error", "warning"].includes(m.type()) || EXPECTED_WARNING.test(text) || expected.test(text)) return;
    problems.push(text);
  });
  page.on("pageerror", (e) => problems.push(e.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(problems, [], "script errors or Content Security Policy violations");
    assert.deepEqual(elsewhere, [], "requests to hosts other than the site, Entra, the runs API and App Insights");
    assert.deepEqual(insights.problems, [], "telemetry unlike test/envelopes.schema.json, or without the page's key");
    assertNothingSecret(insights, entra);
  });
  return page;
}

// Waits for the page to settle: how the load ended shown, and its telemetry sent. Hands the beacons that pages sent as
// they went away to the fake Application Insights. Returns what the page shows, and "How you were signed in".
async function settle(page) {
  await page.waitForFunction(() => [...document.querySelectorAll("#signin-facts dt")]
    .some((dt) => dt.textContent === "Telemetry"));
  const beacons = await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem("test.beacons") || "[]");
    localStorage.removeItem("test.beacons");
    return kept;
  });
  for (const { url, body } of beacons) insightsOf.get(page).take(new URL(url), body, "beacon");
  return page.evaluate(() => ({
    message: document.getElementById("message").hidden ? null : document.getElementById("message").innerText,
    tiles: document.getElementById("dashboard").hidden ? null : Object.fromEntries(["runs24h", "passed24h",
      "cost24h", "cost30d", "tokens24h"].map((id) => [id, document.getElementById(id).textContent])),
    runs: document.querySelectorAll("#runs .run").length,
    facts: Object.fromEntries([...document.querySelectorAll("#signin-facts dt")]
      .map((dt) => [dt.textContent, dt.nextElementSibling.textContent])),
  }));
}

const EXPECTED_TILES = { runs24h: "5", passed24h: "3 passed", cost24h: "$0.30", cost30d: "$0.81", tokens24h: "1.3M" };

// One call to the runs API for each load of the page, with the sign-in's token, which is for the factory's API.
function assertCalledAsTheUser(runs, token) {
  assert.deepEqual(runs.calls, [{ method: "GET", url: RUNS_URL, token }]);
  const claims = claimsOf(token);
  assert.equal(claims.aud, API.clientId);
  assert.equal(claims.azp, CONFIG.clientId);
}

test("the Content Security Policy lets the page connect to the site, Entra, the runs API and Application Insights only",
  () => {
    assert.deepEqual(CSP["connect-src"], ["'self'", "https://login.microsoftonline.com", `https://${RUNS_HOST}`,
      `https://${INSIGHTS_HOST}`]);
  });

// Telemetry's connection string comes even when sign-in isn't set up: that's when the page has the most to report.
test("/api/config hands the page the fields it reads, and none for sign-in until all are set", async () => {
  const config = require("../api/config/index.js");
  const signIn = { POC_TENANT_ID: CONFIG.tenantId, POC_CLIENT_ID: CONFIG.clientId, POC_API_SCOPE: CONFIG.apiScope,
    POC_RUNS_URL: CONFIG.runsUrl };
  const settings = { ...signIn, POC_INSIGHTS_CONNECTION_STRING: CONFIG.insightsConnectionString };
  const saved = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));
  const answer = async (env) => {
    for (const name of Object.keys(settings)) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
    const context = {};
    await config(context);
    return context.res;
  };
  try {
    assert.deepEqual((await answer(settings)).body, CONFIG);
    for (const name of Object.keys(signIn)) {
      const res = await answer({ ...settings, [name]: undefined });
      assert.equal(res.status, 503, `without ${name}`);
      assert.deepEqual(Object.keys(res.body), ["error", "insightsConnectionString"]);
      assert.equal(res.body.insightsConnectionString, INSIGHTS.connectionString);
    }
    const res = await answer({ ...settings, POC_INSIGHTS_CONNECTION_STRING: undefined });
    assert.deepEqual([res.status, res.body], [200, { ...CONFIG, insightsConnectionString: "" }]);
  } finally {
    await answer(saved);
  }
});

test("without sign-in set up, the page says so, and tells Application Insights", async (t) => {
  const error = "Sign-in isn't set up yet: deploy infra/swa-poc-signin.bicep, then infra/swa-poc.bicep again.";
  configAnswer = () => [503, { error, insightsConnectionString: INSIGHTS.connectionString }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
  const entra = new FakeEntra(origin);
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra), { expected: /status of 503/, insights });
  await page.goto(origin + "/");
  const shown = await settle(page);
  assert.match(shown.message, /Sign-in isn't set up yet/);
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
  assert.match(shown.message, /account that deployed infra\/swa-poc-signin\.bicep/);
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
  configAnswer = () => [500, { error: "test" }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
  const entra = new FakeEntra(origin);
  const insights = new FakeInsights();
  const page = await open(t, entra, new FakeRunsApi(entra),
    { expected: /status of 500|ERR_INTERNET_DISCONNECTED/, insights });
  await page.goto(origin + "/");
  let shown = await settle(page);
  assert.match(shown.message, /\/api\/config answered 500/);
  assert.equal(shown.facts.Telemetry, "kept for later: nowhere to send them yet");

  configAnswer = () => [200, CONFIG];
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
  configAnswer = () => [200, { ...CONFIG, insightsConnectionString: "" }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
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
  const moved = RUNS_URL.replace(RUNS_HOST, "prod-99.eastus.logic.azure.com");
  configAnswer = () => [200, { ...CONFIG, runsUrl: moved }];
  t.after(() => { configAnswer = () => [200, CONFIG]; });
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
