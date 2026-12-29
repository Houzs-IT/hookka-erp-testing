// Store-review copy: which requests leave for it, and what it lets through
// (docs/STORE-REVIEW-COPY.md). The database half is tests/pg/store-review.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: app } = await import("../src/api/worker.ts");
const { onRequest } = await import("../functions/api/[[route]].ts");
const route = await import("../src/api/lib/review-route.ts");
const review = await import("../src/api/lib/review-app.ts");

const ORIGIN = "https://erp.example.test";
const req = (path, { method = "GET", headers = {}, body } = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers: { ...(body && { "content-type": "application/json" }), ...headers }, body: body && JSON.stringify(body) });
const post = (path, body, headers) => req(path, { method: "POST", body, headers });
const cookie = (c) => ({ headers: { cookie: c } });

const THEIRS = [
  post("/api/auth/login", { email: " Reviewer@Store-Review.invalid " }),
  post("/api/auth/forgot-password", { email: "reviewer@store-review.invalid" }),
  post("/api/worker-auth/login", { empNo: "review01" }),
  post("/api/worker-auth/reset-pin", { empNo: "REVIEW 1" }),
  post("/api/auth/accept-invite", { token: "rv_abc" }),
  post("/api/auth/totp/login-verify", { pendingToken: "rv_abc" }),
  req("/api/auth/invite/rv_abc"),
  req("/api/customers", cookie("hookka_session=rv_abc; hk_review=1")),
  req("/api/customers", { headers: { authorization: "Bearer rv_abc" } }),
  req("/api/worker/today", { headers: { "x-worker-token": "rv_abc" } }),
  req("/api/public/do-qr/x", cookie("hk_review=1")),
];
const OURS = [
  post("/api/auth/login", { email: "boss@company.example" }),
  // The account typed decides a sign-in, not what the browser still holds.
  post("/api/auth/login", { email: "boss@company.example" }, { cookie: "hookka_session=rv_abc; hk_review=1" }),
  post("/api/worker-auth/login", { empNo: "EMP-001" }, { "x-worker-token": "rv_abc" }),
  post("/api/worker-auth/login", { empNo: "OSC-001" }),
  post("/api/auth/login", undefined),
  post("/api/auth/accept-invite", { token: "0b4c-real" }),
  req("/api/auth/invite/0b4c-real", cookie("hk_review=1")),
  req("/api/customers", cookie("hookka_session=abc; hk_review=1")),
  req("/api/customers", { headers: { authorization: "Bearer abc" } }),
  req("/api/worker/today", { headers: { "x-worker-token": "abc", cookie: "hk_review=1" } }),
  req("/api/health"),
  // A reviewer's cookies left in a browser do not take a real person's sign-in.
  req("/api/auth/oauth/google/start", cookie("hk_review=1")),
  req("/api/auth/oauth/google/callback?code=c", cookie("hk_review=1")),
  post("/api/auth/totp/login-verify", { pendingToken: "real-pending", code: "1" }, { cookie: "hookka_session=rv_abc; hk_review=1" }),
  post("/api/auth/reset-password", { token: "real-reset", password: "p" }, { cookie: "hookka_session=rv_abc; hk_review=1", "x-worker-token": "rv_abc" }),
  post("/api/auth/forgot-password", { email: "boss@company.example" }, { cookie: "hk_review=1" }),
];

test("what goes to the review copy and what stays", async () => {
  for (const r of THEIRS) assert.equal(await route.isReviewRequest(r), true, `${r.method} ${r.url} ${[...r.headers]}`);
  for (const r of OURS) assert.equal(await route.isReviewRequest(r), false, `${r.method} ${r.url} ${[...r.headers]}`);
});

test("the cookie name matches the app's", async () => {
  const { SESSION_COOKIE } = await import("../src/api/lib/auth-middleware.ts");
  assert.equal(route.SESSION_COOKIE_NAME, SESSION_COOKIE);
});

test("not switched on: the app gets the very same request, unread", async (t) => {
  const seen = [];
  t.mock.method(app, "fetch", async (request) => {
    seen.push(request);
    return new Response("app");
  });
  for (const request of [...THEIRS, ...OURS].map((r) => r.clone())) {
    const res = await onRequest({ request, env: {}, waitUntil() {} });
    assert.equal(await res.text(), "app");
    assert.equal(seen.at(-1), request);
    assert.equal(request.bodyUsed, false);
  }
});

test("switched on: real staff still get the same request; the reviewer never reaches this app", async (t) => {
  const here = [];
  const there = [];
  t.mock.method(app, "fetch", async (r) => (here.push(r), new Response("here")));
  const REVIEW_APP = { fetch: async (r) => (there.push(r), new Response("there")) };
  for (const r of OURS) {
    const request = r.clone();
    await onRequest({ request, env: { REVIEW_APP }, waitUntil() {} });
    assert.equal(here.at(-1), request);
    assert.equal(request.bodyUsed, false);
  }
  for (const r of THEIRS) await onRequest({ request: r.clone(), env: { REVIEW_APP }, waitUntil() {} });
  assert.equal(here.length, OURS.length);
  assert.equal(there.length, THEIRS.length);
  const said = t.mock.method(console, "error", () => {});
  const broken = await onRequest({ request: THEIRS[0].clone(), env: { REVIEW_APP: { fetch: async () => { throw new Error("gone"); } } }, waitUntil() {} });
  assert.equal(broken.status, 503);
  assert.equal(here.length, OURS.length);
  assert.equal(said.mock.callCount(), 1);
});

test("the copy strips its mark and drops every unmarked credential", async () => {
  const inner = await review.unmarked(req("/api/x", { headers: { cookie: "hookka_session=rv_abc; hk_review=1; hookka_csrf=c", authorization: "Bearer real", "x-worker-token": "real" } }));
  assert.equal(inner.headers.get("cookie"), "hookka_session=abc; hookka_csrf=c");
  assert.equal(inner.headers.get("authorization"), null);
  assert.equal(inner.headers.get("x-worker-token"), null);
  const bare = await review.unmarked(req("/api/x", { headers: { cookie: "hookka_session=real" } }));
  assert.equal(bare.headers.get("cookie"), null);
  const body = await review.unmarked(post("/api/auth/accept-invite", { token: "rv_t1", password: "p" }));
  assert.deepEqual(await body.json(), { token: "t1", password: "p" });
  const unmarkedBody = await review.unmarked(post("/api/auth/accept-invite", { token: "t1" }));
  assert.deepEqual(await unmarkedBody.json(), { token: "" });
  assert.equal(new URL((await review.unmarked(req("/api/auth/invite/rv_t1"))).url).pathname, "/api/auth/invite/t1");
  assert.equal(new URL((await review.unmarked(req("/api/auth/invite/t1"))).url).pathname, "/api/auth/invite/");
});

test("the copy marks what it hands out", async () => {
  const headers = new Headers();
  headers.append("set-cookie", "hookka_session=abc; HttpOnly; Path=/");
  headers.append("set-cookie", "hookka_csrf=c; Path=/");
  const out = await review.marked("/api/auth/login", new Response("{}", { headers }));
  assert.deepEqual(out.headers.getSetCookie().map((c) => c.split(";")[0]), ["hookka_session=rv_abc", "hookka_csrf=c", "hk_review=1", "hk_review_ui=1"]);
  const cleared = await review.marked("/api/auth/logout", new Response("{}", { headers: { "set-cookie": "hookka_session=; Max-Age=0; Path=/" } }));
  assert.match(cleared.headers.getSetCookie().join("\n"), /hookka_session=;[\s\S]*hk_review=;.*Max-Age=0/);
  const worker = await review.marked("/api/worker-auth/login", Response.json({ success: true, token: "abc" }));
  assert.equal((await worker.json()).token, "rv_abc");
});

test("the copy gets no key to anything outside, whatever its settings hold", () => {
  const given = { HYPERDRIVE: {}, SESSION_CACHE: {}, API_CORS_ORIGIN: "o", APP_URL: "u", RESEND_FROM_EMAIL: "f" };
  const secrets = ["RESEND_API_KEY", "VAPID_PRIVATE_KEY", "CONNECT_LOGIN_KEY", "SUPABASE_SERVICE_KEY", "SUPABASE_PROJECT_REF", "CRON_SECRET", "ANTHROPIC_API_KEY", "CLAUDE_FORWARDER", "HYPERDRIVE_STAGING", "IT_HUB_URL", "HRMS_API_KEY"];
  for (const name of secrets) given[name] = "set";
  const PLAIN = ["API_CORS_ORIGIN", "APP_URL", "ASSISTANT_ENABLED", "ENVIRONMENT", "HYPERDRIVE", "RESEND_FROM_EMAIL", "SESSION_CACHE"];
  assert.deepEqual(Object.keys(review.reviewEnv(given)).sort(), PLAIN);
  const stored = review.reviewEnv({ ...given, REVIEW_FILES: {} }, "made-here");
  assert.deepEqual(Object.keys(stored).sort(), [...PLAIN, "REVIEW_FILES", "SUPABASE_PROJECT_REF", "SUPABASE_SERVICE_KEY"].sort());
  assert.equal(stored.SUPABASE_PROJECT_REF, "review.invalid");
  assert.equal(stored.SUPABASE_SERVICE_KEY, "made-here");
});

/** The parts of an R2 bucket the storage helper uses. */
function fakeBucket() {
  const held = new Map();
  return {
    held,
    async put(key, bytes, opts) { held.set(key, { bytes, ...opts }); },
    async get(key) {
      const o = held.get(key);
      return o ? { body: new Response(o.bytes).body, size: o.bytes.byteLength, httpMetadata: o.httpMetadata } : null;
    },
    async delete(key) { held.delete(key); },
    async list({ prefix = "" } = {}) {
      return { truncated: false, objects: [...held].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.bytes.byteLength, uploaded: new Date(0) })) };
    },
  };
}

test("the copy's files go to its own bucket, never over the network, and it cannot grow without end", async (t) => {
  const storage = await import("../src/api/lib/supabase-storage.ts");
  t.mock.method(globalThis, "fetch", async (url) => { throw new Error(`went out: ${url}`); });
  const env = review.reviewEnv({ HYPERDRIVE: {}, SESSION_CACHE: {}, REVIEW_FILES: fakeBucket() }, "k");
  await storage.putFile(env, "a/b.png", new Uint8Array([1, 2, 3]), "image/png");
  const got = await storage.getFile(env, "a/b.png");
  assert.equal(got.contentType, "image/png");
  assert.equal((await new Response(got.body).arrayBuffer()).byteLength, 3);
  assert.equal(await storage.signedDownloadUrl(env, "a/b.png"), null);
  assert.deepEqual((await storage.listFiles(env, "a/")).map((f) => f.key), ["a/b.png"]);
  await storage.deleteFile(env, "a/b.png");
  assert.equal(await storage.getFile(env, "a/b.png"), null);
  await assert.rejects(storage.putFile(env, "big", new Uint8Array(storage.REVIEW_FILES_MAX_BYTES + 1), "image/png"), /full/);
  for (let i = 0; i < storage.REVIEW_FILES_MAX_OBJECTS; i++) await storage.putFile(env, `n/${i}`, new Uint8Array(1), "image/png");
  await assert.rejects(storage.putFile(env, "one-more", new Uint8Array(1), "image/png"), /full/);
});

test("account removal works in the copy and sends nothing anywhere", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => { throw new Error(`went out: ${url}`); });
  let served = 0;
  const handler = review.reviewHandler({ fetch: async () => (served++, new Response("{}")) }, async () => []);
  const env = { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} };
  for (const path of ["/api/worker/account-removal", "/api/it-support/account-removal"]) {
    assert.equal((await (await handler(req(path), env, {})).json()).data.sentAt, null);
    const sent = await handler(req(path, { method: "POST" }), env, {});
    assert.equal(sent.status, 201);
    assert.ok((await sent.json()).data.sentAt);
  }
  assert.equal(served, 0);
});

test("the copy refuses machine routes, and everything when its login cannot be proved", async (t) => {
  t.mock.method(console, "error", () => {});
  let served = 0;
  const inner = { fetch: async () => (served++, new Response("{}")) };
  const env = { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} };
  const ok = review.reviewHandler(inner, async () => []);
  for (const path of review.CLOSED_IN_REVIEW) assert.equal((await ok(req(path), env, {})).status, 403, path);
  assert.equal(served, 0);
  assert.equal((await ok(req("/api/customers"), env, {})).status, 200);
  for (const [handler, bindings] of [
    [review.reviewHandler(inner, async () => ["it can read or write public.customers"]), env],
    [review.reviewHandler(inner, async () => { throw new Error("no database"); }), env],
    [ok, { SESSION_CACHE: {} }],
    [ok, { HYPERDRIVE: env.HYPERDRIVE }],
  ]) {
    assert.equal((await handler(req("/api/customers"), bindings, {})).status, 503);
  }
  assert.equal(served, 1);
});

test("the live site reaches the copy through one binding, and the copy reaches nothing back", () => {
  const toml = readFileSync("wrangler.toml", "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.equal(toml.match(/REVIEW_APP|hookka-erp-review/g)?.length, 2);
  assert.match(toml, /\[\[services\]\]\s*binding = "REVIEW_APP"\s*service = "hookka-erp-review"/);
  const own = readFileSync("review-worker/wrangler.toml", "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(own, /crons|\[triggers\]|\[\[services\]\]/);
  const workflow = readFileSync(".github/workflows/deploy.yml", "utf8");
  // A job of its own after the release, so its failure cannot skip a release step.
  const job = workflow.slice(workflow.indexOf("\n  review-worker:"));
  assert.match(job, /needs: \[deploy\]/);
  assert.match(job, /needs\.deploy\.result == 'success' && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && vars\.REVIEW_WORKER_DEPLOY == 'true'/);
  assert.equal(workflow.split("review-worker/wrangler.toml").length, 2);
  assert.ok(job.includes("review-worker/wrangler.toml"));
});

// The copy's login sees schema "review", so a catalog lookup that names public
// finds nothing there, and one that names no schema answers for whichever it
// meets first.
test("catalog lookups ask about the schema the query will run in", async () => {
  const { readdirSync } = await import("node:fs");
  // These report on the whole database on purpose and are not reached by the copy.
  const WHOLE_DATABASE = ["daily-backup", "assistant-tools", "review-db"];
  const bad = [];
  for (const file of readdirSync("src/api", { recursive: true })) {
    if (!file.endsWith(".ts") || WHOLE_DATABASE.some((n) => file.includes(n))) continue;
    const text = readFileSync(`src/api/${file}`, "utf8");
    if (/(table_schema|schemaname|nspname) = 'public'/.test(text)) bad.push(`${file}: names public`);
    if (/FROM pg_constraint WHERE conname/.test(text) && !/conrelid = '/.test(text)) bad.push(`${file}: constraint of any schema`);
  }
  assert.deepEqual(bad, []);
});

test("a database that does not answer refuses the reviewer quickly", async (t) => {
  t.mock.method(console, "error", () => {});
  const never = review.reviewHandler({ fetch: async () => new Response("{}") }, () => new Promise(() => {}), 50);
  const res = await never(req("/api/customers"), { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} }, {});
  assert.equal(res.status, 503);
});

test("the setup script repeats no part of a password, whatever is in it", async () => {
  const { spawnSync } = await import("node:child_process");
  const parts = ["Zq7first", "Kx9second"];
  for (const password of [parts.join("@"), parts.join("#"), parts.join("/"), parts.join("?"), parts.join(" "), parts.join(":@")]) {
    for (const host of ["db.invalid", "db.invalid:5432"]) {
      const run = spawnSync(process.execPath, ["--import", "tsx/esm", "scripts/setup-review-copy.mjs"], {
        encoding: "utf8",
        env: { ...process.env, REVIEW_ADMIN_DATABASE_URL: `postgres://admin:${password}@${host}/postgres` },
      });
      const said = run.stdout + run.stderr;
      assert.notEqual(run.status, 0);
      for (const part of parts) assert.ok(!said.includes(part) && !said.includes(part.toLowerCase()), `${password} ${host}: ${said}`);
      assert.match(said, /not a usable postgres/);
    }
  }
});

const APP_PATHS = ["/api/%69nternal/x", "/api/%61uth/login", "/api/auth/%6Cogin", "/api/a%2Fb", "/api/100%25", "/api/%E4%B8%AD", "/api/plain"];

test("paths are decided on as the router matches them", async () => {
  const { Hono } = await import("hono");
  const router = new Hono();
  router.all("*", (c) => c.text(c.req.path));
  for (const path of APP_PATHS) {
    assert.equal(route.routedPath(`${ORIGIN}${path}`), await (await router.fetch(req(path))).text(), path);
  }
  assert.equal(route.routedPath(`${ORIGIN}/api/%A4`), null);
  // An encoded sign-in address is still a sign-in: the cookie does not decide it.
  assert.equal(await route.isReviewRequest(req("/api/%61uth/oauth/google/start", cookie("hk_review=1"))), false);
  assert.equal(await route.isReviewRequest(post("/api/%61uth/login", { email: "reviewer@store-review.invalid" })), true);
  assert.equal(await route.isReviewRequest(post("/api/%61uth/login", { email: "boss@company.example" }, { cookie: "hk_review=1" })), false);
  const binding = { fetch: async () => new Response("copy") };
  assert.equal((await route.answerFromReview(binding, req("/api/%A4", cookie("hk_review=1")))).status, 400);
});

test("the copy closes its machine routes however they are spelled", async () => {
  let served = 0;
  const handler = review.reviewHandler({ fetch: async () => (served++, new Response("{}")) }, async () => []);
  const env = { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} };
  for (const path of ["/api/%69nternal/run", "/api/%6Dcp", "/api/admin/%68ealth"]) {
    assert.equal((await handler(req(path), env, {})).status, 403, path);
  }
  assert.equal((await handler(req("/api/%A4"), env, {})).status, 400);
  assert.equal(served, 0);
});

test("a review sign-in does not replace a real person's session", async () => {
  let asked = 0;
  const binding = { fetch: async () => (asked++, new Response("copy")) };
  const real = { cookie: "hookka_session=real-abc" };
  for (const r of [
    post("/api/auth/login", { email: "reviewer@store-review.invalid" }, real),
    post("/api/worker-auth/login", { empNo: "REVIEW01" }, real),
    post("/api/auth/accept-invite", { token: "rv_abc" }, real),
    post("/api/auth/%6Cogin", { email: "reviewer@store-review.invalid" }, real),
  ]) {
    const res = await route.answerFromReview(binding, r);
    assert.equal(res.status, 409, r.url);
    assert.match((await res.json()).error, /signed in to the company system/);
    assert.deepEqual(res.headers.getSetCookie(), []);
  }
  assert.equal(asked, 0);
  // A review session in the browser may sign in again.
  await route.answerFromReview(binding, post("/api/auth/login", { email: "reviewer@store-review.invalid" }, { cookie: "hookka_session=rv_abc" }));
  assert.equal(asked, 1);
});

const cleared = (res) => res.headers.getSetCookie().filter((c) => /^hk_review(_ui)?=;/.test(c)).map((c) => c.split("=")[0]).sort();

test("the copy shows its banner, and a refused credential or a sign-out ends it", async () => {
  const ok = await review.marked("/api/customers", new Response("{}"));
  assert.ok(ok.headers.getSetCookie().some((c) => c.startsWith("hk_review_ui=1;") && !c.includes("HttpOnly")));
  for (const res of [
    await review.marked("/api/customers", new Response("{}", { status: 401 })),
    await review.marked("/api/auth/logout", new Response("{}")),
    await review.marked("/api/worker-auth/logout", new Response("{}")),
  ]) {
    assert.deepEqual(cleared(res), ["hk_review", "hk_review_ui"]);
  }
  const { REVIEW_BANNER_COOKIE } = await import("../src/lib/review-cookie.ts");
  assert.equal(REVIEW_BANNER_COOKIE, "hk_review_ui");
  assert.match(readFileSync("src/main.tsx", "utf8"), /<ReviewCopyBanner \/>/);
});

test("a real sign-in clears what a review visit left, and only then", async (t) => {
  const answers = [];
  t.mock.method(app, "fetch", async () => answers.shift());
  const env = { REVIEW_APP: { fetch: async () => new Response("copy") } };
  const left = { cookie: "hk_review=1; hk_review_ui=1" };
  const send = async (request, answer) => {
    answers.push(answer);
    return onRequest({ request, env, waitUntil() {} });
  };
  const office = () => new Response("{}", { headers: { "set-cookie": "hookka_session=abc; Path=/" } });
  assert.deepEqual(cleared(await send(post("/api/auth/login", { email: "boss@company.example" }, left), office())), ["hk_review", "hk_review_ui"]);
  assert.deepEqual(cleared(await send(post("/api/worker-auth/login", { empNo: "EMP-001" }, left), new Response("{}"))), ["hk_review", "hk_review_ui"]);
  assert.deepEqual(cleared(await send(post("/api/auth/login", { email: "boss@company.example" }, left), new Response("{}", { status: 401 }))), []);
  assert.deepEqual(cleared(await send(post("/api/auth/login", { email: "boss@company.example" }), office())), []);
  const stale = { cookie: "hookka_session=rv_abc" };
  const worker = await send(post("/api/worker-auth/login", { empNo: "EMP-001" }, stale), new Response("{}"));
  assert.match(worker.headers.getSetCookie().join("\n"), /^hookka_session=;.*Max-Age=0/);
});

test("changes are counted against the copy's storage, and a refused one is given back", async () => {
  const taken = [];
  let room = true;
  const charge = async (_url, n) => (taken.push(n), n < 0 || room);
  let status = 200;
  const handler = review.reviewHandler({ fetch: async () => new Response("{}", { status }) }, async () => [], 1000, charge);
  const env = { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} };
  const send = (path, size = 10) => handler(req(path, { method: "POST", body: { p: "x".repeat(size) } }), env, {});
  await send("/api/worker/issues", 50000);
  assert.ok(taken[0] > 50000);
  status = 400;
  await send("/api/worker/issues");
  assert.deepEqual(taken.slice(1), [2048, -2048]);
  status = 200;
  await handler(req("/api/customers"), env, {});
  await send("/api/auth/login");
  await send("/api/worker-auth/logout");
  assert.equal(taken.length, 3);
  room = false;
  assert.equal((await send("/api/worker/issues")).status, 413);
});
