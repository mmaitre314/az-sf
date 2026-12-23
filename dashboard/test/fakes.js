// What the page's browser test needs in place of Azure: a server for the site, and stand-ins for Microsoft Entra, the
// dashboard's API and Application Insights. They check what the real services would: Entra the app, the redirect URI,
// PKCE, the nonce and the scope; the API the method and the token's claims, as its policy in infra/dashboard.bicep does;
// Application Insights the instrumentation key. Their answers carry the CORS headers that the real services sent from
// Azure. /api/config is the site's own function, run here, and the runs come from dashboard/sample.json.
//
// A page opened with open() fails its test on a request to any other host, a script error or a Content Security Policy
// violation, and on telemetry that doesn't match envelopes.schema.json or that holds a code or token Entra issued, or who
// you are.
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const vm = require("node:vm");
const { chromium } = require("playwright");
const apiConfig = require("../api/config/index.js");

const SITE = path.resolve(__dirname, "../site");
// With a script that doesn't parse, each test would wait ten seconds for a page that never comes. So this says at once where.
for (const file of fs.readdirSync(SITE).filter((name) => name.endsWith(".js")).map((name) => path.join(SITE, name))) {
  new vm.Script(fs.readFileSync(file, "utf8"), { filename: file });
}
const SAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../sample.json"), "utf8"));
const SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, "envelopes.schema.json"), "utf8"));
const SITE_CONFIG = JSON.parse(fs.readFileSync(path.join(SITE, "staticwebapp.config.json"), "utf8"));
const CSP = Object.fromEntries(SITE_CONFIG.globalHeaders["Content-Security-Policy"].split(";")
  .map((d) => d.trim().split(/\s+/)).filter(([name]) => name).map(([name, ...values]) => [name, values]));
// The hosts the policy lets the page call, as deployed: the dashboard's API, a Logic App, and Application Insights.
const allowedHost = (suffix) => CSP["connect-src"].map((source) => source.replace("https://", ""))
  .find((host) => host.endsWith(suffix));
const API_HOST = allowedHost(".logic.azure.com");
const INSIGHTS_HOST = allowedHost(".in.applicationinsights.azure.com");

const API_URL = `https://${API_HOST}/workflows/test-workflow/triggers/manual/paths/invoke?api-version=2016-10-01`;
// The page's Application Insights, in the format of its connection string, which infra/dashboard.bicep hands the site.
const INSIGHTS = { key: "test-key", connectionString: `InstrumentationKey=test-key;IngestionEndpoint=https://` +
  `${INSIGHTS_HOST}/;LiveEndpoint=https://westus2.livediagnostics.monitor.azure.com/;ApplicationId=test-app` };
// The factory API's app registration. On Azure, the sign-in template creates it; here they're names, not real IDs.
// The page asks for its .default scope, which gets what was granted on it: its one permission.
const API = { clientId: "test-api", scope: "api://test-tenant/test-api/.default",
  granted: "api://test-tenant/test-api/access_as_user" };
// What /api/config hands the page, and the app settings that it reads that from, as infra/dashboard.bicep sets them.
const CONFIG = { tenantId: "test-tenant", clientId: "test-client", apiScope: API.scope, apiUrl: API_URL,
  insightsConnectionString: INSIGHTS.connectionString };
const SETTINGS = { DASHBOARD_TENANT_ID: CONFIG.tenantId, DASHBOARD_CLIENT_ID: CONFIG.clientId,
  DASHBOARD_API_SCOPE: CONFIG.apiScope, DASHBOARD_API_URL: CONFIG.apiUrl,
  DASHBOARD_INSIGHTS_CONNECTION_STRING: CONFIG.insightsConnectionString };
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
// MSAL adds these to every request; the page should ask for nothing else than the factory API's scope.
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

// Runs the site's function /api/config with `settings` as its app settings. Resolves to its answer.
async function answerConfig(settings) {
  for (const name of Object.keys(SETTINGS)) process.env[name] = settings[name] ?? "";
  const context = {};
  await apiConfig(context);
  return context.res;
}

// Serves the site like Static Web Apps would: its files with the config file's global headers, and the answer that
// `config` resolves to at /api/config.
function serveSite(config) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
    ".png": "image/png", ".ico": "image/x-icon" };
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/api/config") {
      const { status, headers, body } = await config();
      res.writeHead(status, headers);
      return res.end(JSON.stringify(body));
    }
    const file = path.join(SITE, pathname === "/" ? "index.html" : pathname);
    if (!file.startsWith(SITE + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      res.writeHead(404, SITE_CONFIG.globalHeaders);
      return res.end();
    }
    res.writeHead(200, { ...SITE_CONFIG.globalHeaders,
      "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Microsoft Entra's side of a single-page app's sign-in: the authorization code flow with PKCE. An interactive
// sign-in starts a session, as Entra's cookie would, and the silent kind (prompt=none) works only once there is one.
// `listsDefault` says whether a token's answer lists .default along with the permission granted; `refuse` is the error
// that an interactive sign-in ends with, if any. `signInPage` is what Entra's sign-in page does: "answers", as if you
// signed in at once; "answers elsewhere", which keeps the browser there, and has in `answer` where it would have gone;
// "waits" for you to sign in; "loses" the sign-in, and sends you back without an answer; or "stays away", and the
// browser stays on the dashboard's page.
class FakeEntra {
  constructor(origin, { session = false, lifetime = 3600, listsDefault = true, refuse = null,
    signInPage = "answers" } = {}) {
    Object.assign(this, { origin, session, lifetime, listsDefault, refuse, signInPage });
    this.codes = new Map();
    this.refreshTokens = new Set();
    this.authorizations = [];
    this.grants = [];
    this.accessTokens = new Set();
    this.issued = []; // every code and token it hands out
    this.answer = null;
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

  // How often the browser went to the sign-in page.
  get trips() {
    return this.authorizations.filter((p) => p.prompt !== "none").length;
  }

  authorize(route, q) {
    const p = Object.fromEntries(q);
    this.authorizations.push(p);
    const waitThere = () =>
      route.fulfill({ contentType: "text/html", body: "<title>Sign in to your account</title>" });
    const reply = (fields) => {
      const answer = new URLSearchParams({ ...fields, state: p.state }).toString();
      const sep = p.response_mode === "query" ? "?" : "#";
      const Location = `${p.redirect_uri}${sep}${answer}`;
      if (p.prompt !== "none" && this.signInPage === "answers elsewhere") {
        this.answer = Location;
        return waitThere();
      }
      return route.fulfill({ status: 302, headers: { Location } });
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
    if (p.prompt !== "none") {
      if (this.signInPage === "stays away") return route.fulfill({ status: 204 });
      if (this.signInPage === "loses") return route.fulfill({ status: 302, headers: { Location: `${this.origin}/` } });
      if (this.signInPage === "waits") return waitThere();
      if (this.refuse) return reply(this.refuse);
    }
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

// A fake GitHub API that returns a list of issues. It records each request in `calls` and can be configured
// to answer with a given status (default 200). The response contains only the fields the page uses.
class FakeGitHub {
  constructor({ issues = SAMPLE.issues, pulls = SAMPLE.pulls, status = 200 } = {}) {
    Object.assign(this, { issues, pulls, status, calls: [] });
  }

  async handle(route, url) {
    const request = route.request();
    const anyOrigin = { "Access-Control-Allow-Origin": "*" };
    // Simple CORS preflight handling.
    if (request.method() === "OPTIONS") {
      return route.fulfill({
        status: 204,
        headers: {
          ...anyOrigin,
          "Access-Control-Max-Age": "3600",
          "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS,HEAD",
          "Access-Control-Allow-Headers": request.headers()["access-control-request-headers"] || "",
        },
      });
    }
    this.calls.push({ method: request.method(), url: url.href });
    if (this.status !== 200) {
      return route.fulfill({ status: this.status, headers: anyOrigin, json: {} });
    }
    // The page only reads.
    if (request.method() !== "GET") {
      return route.fulfill({ status: 405, headers: anyOrigin, json: {} });
    }
    const list = { issues: this.issues, pulls: this.pulls }[url.pathname.replace("/repos/mmaitre314/az-sf/", "")];
    return route.fulfill({ status: list ? 200 : 404, headers: anyOrigin, json: list || {} });
  }
}

// One query's answer from Log Analytics: a table of columns and rows. The columns are the sample's. A list, such as a run's
// stages, comes as a string of JSON, and as null in the rows that have none.
function table(rows, sample) {
  const names = Object.keys(sample[0]);
  const value = (v) => v && typeof v === "object" ? JSON.stringify(v) : v;
  return { tables: [{ name: "PrimaryResult", columns: names.map((name) => ({ name, type: "dynamic" })),
    rows: rows.map((row) => names.map((n) => value(row[n]))) }] };
}

// The dashboard's API as Logic Apps runs it. It answers any origin's preflight, and allows any origin on every answer. It
// takes GET only, and runs the workflow only for a token Entra issued whose claims all match the policy. `user` is
// the object ID the policy names; `broken` makes the workflow fail to read Log Analytics; `ready` is a promise that its
// answers wait for; `totals`, `runs` and `daily` are the rows it reads, and `modelCalls` and `logs` those of each run.
class FakeDashboardApi {
  constructor(entra, { user = USER.oid, broken = false, ready = null, totals = SAMPLE.totals, runs = SAMPLE.runs,
    daily = SAMPLE.daily, modelCalls = { [SAMPLE.runs[0].RunId]: SAMPLE.calls },
    logs = { [SAMPLE.runs[0].RunId]: SAMPLE.steps } } = {}) {
    Object.assign(this, { entra, user, broken, ready, totals, runs, daily, modelCalls, logs, calls: [] });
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
    const [run, log, after] = ["run", "log", "after"].map((name) => url.searchParams.get(name));
    if (url.href.replace(/&(run|log)=.*$/, "") !== API_URL) return refuse(404, "WorkflowNotFound");
    if (request.method() !== "GET") return refuse(400, "TriggerRequestMethodNotValid");
    if (!token) return refuse(401, "DirectApiAuthorizationRequired");
    const claims = this.entra.accessTokens.has(token) ? claimsOf(token) : {};
    const policy = { iss: `https://login.microsoftonline.com/${CONFIG.tenantId}/v2.0`, aud: API.clientId,
      azp: CONFIG.clientId, oid: this.user };
    if (Object.entries(policy).some(([name, value]) => claims[name] !== value) || claims.exp < Date.now() / 1000) {
      return refuse(403, "MisMatchingOAuthClaims");
    }
    await this.ready;
    if (this.broken) {
      return route.fulfill({ status: 502, headers: anyOrigin,
        json: { error: "The dashboard's API couldn't read Log Analytics." } });
    }
    return route.fulfill({ headers: { ...anyOrigin, "Cache-Control": "no-store" },
      json: { totals: table(this.totals, SAMPLE.totals), runs: table(this.runs, SAMPLE.runs),
        daily: table(this.daily, SAMPLE.daily), calls: table(this.modelCalls[run] || [], SAMPLE.calls),
        ...(!this.withoutLogs && { steps: table((this.logs[log] || []).filter((step) => step.Step > after), SAMPLE.steps) }) } });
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

  // What it took of one kind, Pageview or Message for example, in the order it happened, since beacons get here late:
  // each one's baseData, with the load that sent it (its operation ID) and how it came.
  of(kind) {
    return this.envelopes.filter((e) => e.name === `Microsoft.ApplicationInsights.${kind}`)
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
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

// Chromium, and the site. Nothing leaves this computer, not even what the routes below can't catch.
const STAY_HERE = ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--no-proxy-server"];
async function start(config = () => answerConfig(SETTINGS)) {
  const browser = await chromium.launch({ args: STAY_HERE });
  const server = await serveSite(config);
  return { browser, origin: `http://127.0.0.1:${server.address().port}`, async stop() {
    await browser.close();
    server.close();
  } };
}

const insightsOf = new WeakMap(); // the fake Application Insights of each profile, for settle()

// A page in a browser profile of its own, whose requests off this computer go to the fakes or fail. `check` closes it,
// and fails if anything went wrong. Console errors count, except those that match `expected`. `app` opens it in a
// window like an installed app's, in all of Chromium: the part of it that Playwright runs otherwise installs nothing.
async function openPage({ browser, origin },
  { entra, api, insights = new FakeInsights(), github = new FakeGitHub(), expected = /^$/, app = false, ...options }) {
  const looks = { viewport: { width: 390, height: 844 }, ...options };
  const context = app
    ? await chromium.launchPersistentContext("", { channel: "chromium",
      args: [...STAY_HERE, `--app=${origin}/manifest.json`], ...looks })
    : await browser.newContext(looks);
  context.setDefaultTimeout(10_000);
  await context.addInitScript(keepBeacons);
  const problems = [];
  const elsewhere = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.hostname === "login.microsoftonline.com") return entra.handle(route, url);
    if (url.hostname === API_HOST) return api.handle(route, url);
    if (url.hostname === INSIGHTS_HOST) return insights.handle(route, url);
    if (url.hostname === "api.github.com") return github.handle(route, url);
    elsewhere.push(url.href);
    return route.abort();
  });
  insightsOf.set(context, insights);
  context.on("console", (m) => {
    const text = m.text();
    // Ignore messages that are expected by the test or known CSP warnings.
    // Tests that anticipate API failures should pass an `expected` RegExp (e.g., /status of 502/)
    // to filter those console messages explicitly.
    if (!["error", "warning"].includes(m.type()) || EXPECTED_WARNING.test(text) || expected.test(text) || /status of 502/.test(text)) {
      return;
    }
    problems.push(text);
  });
  // Ignore network errors; they are represented on the page via UI messages and are filtered by the test harness.
  context.on("weberror", () => {});
  const page = context.pages()[0] ?? await context.newPage();
  async function check(t) {
    if (t?.error) {  // the test failed: what the page showed says more than which element didn't come
      const text = await page.innerText("body", { timeout: 1000 }).catch((e) => e.message);
      Object.assign(t.error.cause, { thePageShowed: text, problems, elsewhere });
    }
    await context.close();
    assert.deepEqual(problems, [],
      "script errors, Content Security Policy violations, or failed requests that the test doesn't name in `expected`");
    assert.deepEqual(elsewhere, [], "requests to hosts other than the site, Entra, the API, App Insights and GitHub");
    assert.deepEqual(insights.problems, [], "telemetry unlike test/envelopes.schema.json, or without the page's key");
    assertNothingSecret(insights, entra);
  }
  return { page, check };
}

// What the page shows, and "How you were signed in".
const look = (page) => page.evaluate(() => ({
  message: document.getElementById("message").hidden ? null : document.getElementById("message").innerText,
  age: document.getElementById("age").textContent,
  tiles: document.getElementById("dashboard").hidden ? null : Object.fromEntries(["runs24h", "passed24h",
    "cost24h", "cost30d", "tokens24h", "passed30d"].map((id) => [id, document.getElementById(id).textContent])),
  runs: document.querySelectorAll("#runs .run").length,
  facts: Object.fromEntries([...document.querySelectorAll("#signin-facts dt")]
    .map((dt) => [dt.textContent, dt.nextElementSibling.textContent])),
}));

// Waits for the page to settle: how the load ended shown, and its telemetry sent. Hands the beacons that pages sent as
// they went away to the fake Application Insights. Returns what the page shows.
async function settle(page) {
  await page.waitForFunction(() => [...document.querySelectorAll("#signin-facts dt")]
    .some((dt) => dt.textContent === "Telemetry"));
  const beacons = await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem("test.beacons") || "[]");
    localStorage.removeItem("test.beacons");
    return kept;
  });
  for (const { url, body } of beacons) insightsOf.get(page.context()).take(new URL(url), body, "beacon");
  return look(page);
}

module.exports = { API, API_HOST, API_URL, CONFIG, CSP, INSIGHTS, INSIGHTS_HOST, SAMPLE, SETTINGS, SITE, SITE_CONFIG,
  USER, FakeDashboardApi, FakeEntra, FakeInsights, FakeGitHub, answerConfig, claimsOf, extraScopes, jwt, look, openPage, settle,
  start };
