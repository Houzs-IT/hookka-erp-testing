// ---------------------------------------------------------------------------
// security-medlow-hardening.test.mjs — the smaller medium / low findings of the
// 2026-12-15 security audit, one test block each:
//
//   HK-15  pdfjs-dist >= 6.2.108, and public/pdf.worker.min.mjs is that build.
//   HK-17  the SPA shell (public/_headers) sends frame, HSTS, nosniff and an
//          enforced frame-ancestors CSP — they used to be on /api/* only.
//   HK-18  the heartbeat Worker's fetch trigger needs the cron secret and has
//          no workers.dev route.
//   HK-20  a web-push endpoint must be a real push service (blind SSRF).
//   HK-21  every x-cron-secret check in worker.ts is constant-time.
//   HK-01/07/12 (code side)  no .gstack/ logs, root spreadsheets or the
//          payslip script are tracked, and check-secrets refuses .gstack/.
// ZZTEST data only; no network.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const read = (p) => readFileSync(p, "utf8");

// ---- HK-15 -------------------------------------------------------------------

test("HK-15: pdfjs-dist is at or above 6.2.108 and the served worker is the same build", () => {
  const v = JSON.parse(read("node_modules/pdfjs-dist/package.json")).version.split(".").map(Number);
  const atLeast = (a, b) => a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2])));
  assert.ok(atLeast(v, [6, 2, 108]), `pdfjs-dist ${v.join(".")} is below 6.2.108 (GHSA-hq66-cqwq-w95j)`);
  assert.ok(
    readFileSync("public/pdf.worker.min.mjs").equals(readFileSync("node_modules/pdfjs-dist/build/pdf.worker.min.mjs")),
    "public/pdf.worker.min.mjs must be copied from the installed pdfjs-dist (API and worker versions must match)",
  );
});

// ---- HK-17 -------------------------------------------------------------------

function headersFor(path) {
  const out = [];
  let active = false;
  for (const raw of read("public/_headers").split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      const pat = raw.trim();
      active = pat === "/*" ? true : pat.endsWith("*") ? path.startsWith(pat.slice(0, -1)) : path === pat;
      continue;
    }
    if (active) out.push(raw.trim());
  }
  return out;
}

test("HK-17: every SPA route gets frame, HSTS, nosniff and an enforced frame-ancestors CSP", () => {
  for (const path of ["/", "/login", "/accounting", "/assets/index-zz.js"]) {
    const h = headersFor(path);
    assert.ok(h.includes("X-Frame-Options: DENY"), `${path}: X-Frame-Options`);
    assert.ok(h.includes("X-Content-Type-Options: nosniff"), `${path}: nosniff`);
    assert.ok(h.some((l) => /^Strict-Transport-Security: max-age=\d{8,}/.test(l)), `${path}: HSTS`);
    const csp = h.find((l) => l.startsWith("Content-Security-Policy: "));
    assert.ok(csp, `${path}: an ENFORCED CSP header`);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'self'/);
  }
});

// ---- HK-18 -------------------------------------------------------------------

test("HK-18: the heartbeat fetch trigger refuses callers without the cron secret and calls nothing", async () => {
  const { default: worker } = await imp("agent-heartbeat-worker/src/index.ts");
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response('{"zz":"erp body"}', { status: 200 });
  };
  try {
    const env = { CRON_SECRET: "zztest-cron-secret-0123456789", HEARTBEAT_URL: "https://zz.invalid/hb", WARM_LISTS_URL: "https://zz.invalid/w" };
    const none = await worker.fetch(new Request("https://zz.invalid/"), env, { waitUntil() {} });
    assert.equal(none.status, 404);
    const wrong = await worker.fetch(new Request("https://zz.invalid/", { headers: { "x-cron-secret": "zztest-wrong-secret-000000" } }), env, { waitUntil() {} });
    assert.equal(wrong.status, 404);
    assert.equal(calls.length, 0, "no beat without the secret");
    const ok = await worker.fetch(new Request("https://zz.invalid/", { headers: { "x-cron-secret": env.CRON_SECRET } }), env, { waitUntil() {} });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(await ok.text(), /erp body/, "the ERP reply is never echoed");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(read("agent-heartbeat-worker/wrangler.toml"), /^workers_dev = false$/m);
});

// ---- HK-20 -------------------------------------------------------------------

test("HK-20: push endpoints must be real push services", async () => {
  const { isAllowedPushEndpoint, sendPush } = await imp("src/api/lib/web-push.ts");
  for (const ok of [
    "https://fcm.googleapis.com/fcm/send/zz-abc",
    "https://updates.push.services.mozilla.com/wpush/v2/zz",
    "https://web.push.apple.com/zz-token",
    "https://wns2-sg2p.notify.windows.com/w/?token=zz",
  ]) {
    assert.equal(isAllowedPushEndpoint(ok), true, ok);
  }
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/zz",
    "https://fcm.googleapis.com:8443/zz",
    "https://169.254.169.254/latest/meta-data",
    "https://erp.hookka.com/api/internal/agents/heartbeat",
    "https://evil.example/fcm.googleapis.com",
    "https://fcm.googleapis.com.evil.example/zz",
    "https://push.apple.com.evil.example/zz",
    "https://user:pw@fcm.googleapis.com/zz",
    "not a url",
  ]) {
    assert.equal(isAllowedPushEndpoint(bad), false, bad);
  }
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("", { status: 201 });
  };
  try {
    const r = await sendPush({ endpoint: "https://169.254.169.254/zz", p256dh: "x", auth: "y" }, { title: "zz" }, { publicKey: "x", privateKey: "y", subject: "mailto:zz@hookka.example" });
    assert.equal(r.ok, false);
    assert.equal(called, false, "an existing bad row is never fetched");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("HK-20: /api/push/subscribe refuses a non-push endpoint before writing", async () => {
  const { default: push } = await imp("src/api/routes/push.ts");
  const writes = [];
  const db = {
    prepare(sql) {
      let b = [];
      const api = {
        bind(...a) {
          b = a;
          return api;
        },
        async first() {
          if (/worker_tokens/i.test(sql)) return { workerId: "zz-w", status: "ACTIVE", resignedAt: null };
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO push_subscriptions/i.test(sql)) writes.push(b);
          return { success: true };
        },
      };
      return api;
    },
  };
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  a.route("/api/push", push);
  const res = await a.request("/api/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json", "x-worker-token": "zz-worker-token" },
    body: JSON.stringify({ endpoint: "https://169.254.169.254/latest", keys: { p256dh: "x", auth: "y" } }),
  });
  assert.equal(res.status, 400);
  assert.equal(writes.length, 0);
});

// ---- HK-21 -------------------------------------------------------------------

test("HK-21: every x-cron-secret check in worker.ts is constant-time", () => {
  const src = read("src/api/worker.ts");
  assert.doesNotMatch(src, /header\("x-cron-secret"\)[^\n;]*(!==|===)/, "a plain !== / === compare on x-cron-secret");
  assert.match(src, /constantTimeEqual\(c\.req\.header\("x-cron-secret"\) \|\| "", expected\)/);
});

// ---- HK-01 / HK-07 / HK-12 (code side) ---------------------------------------

test("HK-07/HK-12: browser logs, root spreadsheets and the real-payslip script are not tracked", () => {
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n");
  assert.deepEqual(tracked.filter((f) => f.startsWith(".gstack/")), []);
  assert.deepEqual(tracked.filter((f) => /^[^/]+\.xlsx$/.test(f)), []);
  assert.ok(!tracked.includes("render-payslip.mjs"));
  const gi = read(".gitignore");
  assert.match(gi, /^\.gstack\/$/m);
  assert.match(gi, /^\/\*\.xlsx$/m);
});

test("HK-07: check-secrets refuses a staged .gstack/ keystroke log", () => {
  const dir = mkdtempSync(join(tmpdir(), "zz-hk07-"));
  // Run with no GIT_* variables: inside a pre-commit hook they point at the
  // repo's own index, and this throwaway repo must never touch it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env });
  git("init", "-q");
  mkdirSync(join(dir, ".gstack"));
  writeFileSync(join(dir, ".gstack", "browse-audit.jsonl"), '{"action":"fill","value":"zztest"}\n');
  writeFileSync(join(dir, "ok.txt"), "zztest\n");
  git("add", "-f", ".");
  const script = resolve(process.cwd(), "scripts/check-secrets.mjs");
  let failed = false;
  let out = "";
  try {
    execFileSync(process.execPath, [script, "--staged"], { cwd: dir, encoding: "utf8", env });
  } catch (e) {
    failed = true;
    out = String(e.stdout);
  }
  assert.ok(failed, "check-secrets must exit non-zero");
  assert.match(out, /\.gstack\/browse-audit\.jsonl/);
  assert.doesNotMatch(out, /zztest/, "the file content is never printed");
});
