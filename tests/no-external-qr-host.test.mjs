// ---------------------------------------------------------------------------
// no-external-qr-host.test.mjs — security review 2026-12-16 (PR #1768).
//
// The 2FA setup built its QR through api.qrserver.com, so every user's TOTP
// secret (inside the otpauth URL) went to a third party in the image URL. Now
// mandatory for privileged roles, so: QRs are drawn locally, everywhere.
//
//   1. The real /setup-start and /enroll responses carry no external QR URL,
//      only the otpauth URL the page draws locally.
//   2. The setup page draws it with the local `qrcode` helper.
//   3. No file in src/, functions/ or public/ names an external QR host.
//   4. The CSP keeps allowing data: images (the local QR is a data: URL).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const EXTERNAL_QR = /qrserver|chart\.googleapis|quickchart|goqr\.me|api\.qr-code-generator|qrcode\.tec-it/i;

const pwLib = await import("../src/api/lib/password.ts");
const { default: totpRoute } = await import("../src/api/routes/auth-totp.ts");
const PASSWORD = "zztest-password-not-real";

async function fakeDb() {
  const user = {
    id: "zz-user",
    email: "zztest-user@hookka.example",
    passwordHash: await pwLib.hashPassword(PASSWORD),
    role: "SUPER_ADMIN",
    isActive: 1,
    totpSecret: null,
    totpEnrolledAt: null,
  };
  const prepare = (sql) => {
    let b = [];
    const st = {
      bind(...a) {
        b = a;
        return st;
      },
      async first() {
        return /FROM users WHERE id = \?/i.test(sql) && b[0] === user.id ? { ...user } : null;
      },
      async all() {
        return { results: [] };
      },
      async run() {
        return { success: true };
      },
    };
    return st;
  };
  return { prepare, async batch(s) { for (const x of s) await x.run(); return []; } };
}

for (const path of ["setup-start", "enroll"]) {
  test(`/${path}: the response names no external QR host, only the otpauth URL`, async () => {
    const db = await fakeDb();
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", db);
      c.set("userId", "zz-user");
      c.set("userRole", "SUPER_ADMIN");
      await next();
    });
    app.route("/api/auth/totp", totpRoute);
    const res = await app.request(
      `/api/auth/totp/${path}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) },
      {},
      { waitUntil() {}, passThroughOnException() {} },
    );
    assert.equal(res.status, 200, await res.clone().text());
    const text = await res.text();
    assert.doesNotMatch(text, EXTERNAL_QR);
    const raw = JSON.parse(text);
    const body = raw.data ?? raw; // /enroll nests under data
    assert.match(body.otpauthUrl, /^otpauth:\/\/totp\//);
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === "string" && /^https?:/i.test(v)) assert.fail(`${k} is a remote URL: the secret would leave the app`);
    }
  });
}

test("the setup page draws the QR locally from the otpauth URL", () => {
  const src = readFileSync("src/pages/setup-2fa.tsx", "utf8");
  assert.doesNotMatch(src, EXTERNAL_QR);
  assert.match(src, /import \{ getQRCodeDataURL \} from "@\/lib\/qr-utils";/);
  assert.match(src, /getQRCodeDataURL\(json\.otpauthUrl/);
  assert.doesNotMatch(src, /qrCodeUrl/);
});

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?[jt]sx?|html|json|css|toml|md)$/.test(name)) out.push(p);
  }
  return out;
}

test("no source file names an external QR-image host", () => {
  const hits = [];
  for (const f of [...walk("src"), ...walk("functions"), ...walk("public"), ...walk("docs")]) {
    if (EXTERNAL_QR.test(readFileSync(f, "utf8"))) hits.push(f);
  }
  assert.deepEqual(hits, [], "draw QRs locally (src/lib/qr-utils.ts getQRCodeDataURL)");
});

test("the CSP still allows the locally drawn data: QR image", () => {
  const worker = readFileSync("src/api/worker.ts", "utf8");
  const m = worker.match(/"img-src ([^"]*)"/);
  assert.ok(m, "img-src directive found");
  assert.match(m[1], /(^|\s)data:(\s|$)/);
});
