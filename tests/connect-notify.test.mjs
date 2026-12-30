// Connect is told when a password changes or an account is switched off: the
// right address and key, never on a local machine, never failing the action.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const { tellConnectPasswordChanged } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/connect-notify.ts")).href);

async function call(origin, env, answer = () => new Response("{}", { status: 200 })) {
  const sent = [];
  const waiting = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), init });
    return answer();
  };
  try {
    const app = new Hono();
    app.post("/x", async (c) => {
      await tellConnectPasswordChanged(c, "a@zz.test");
      return c.json({ ok: true });
    });
    const res = await app.request(`${origin}/x`, { method: "POST" }, env, { waitUntil: (p) => waiting.push(p), passThroughOnException() {} });
    await Promise.all(waiting);
    return { status: res.status, sent };
  } finally {
    globalThis.fetch = real;
  }
}

test("sends the address and the key to the built-in or configured place", async () => {
  const { sent } = await call("https://erp.zz.test", { CONNECT_LOGIN_KEY: "zz-key" });
  assert.equal(sent[0].url, "https://chat.houzscentury.com/api/erp/password-changed");
  assert.equal(sent[0].init.headers.authorization, "Bearer zz-key");
  assert.deepEqual(JSON.parse(sent[0].init.body), { email: "a@zz.test" });
  const other = await call("https://erp.zz.test", { CONNECT_LOGIN_KEY: "zz-key", CONNECT_BASE_URL: "https://c.zz.test/" });
  assert.equal(other.sent[0].url, "https://c.zz.test/api/erp/password-changed");
});

test("silent on a local machine or with no key; a refusal or a dead line changes nothing", async () => {
  assert.equal((await call("http://localhost", { CONNECT_LOGIN_KEY: "zz-key" })).sent.length, 0);
  assert.equal((await call("https://erp.zz.test", {})).sent.length, 0);
  for (const answer of [() => new Response("no", { status: 404 }), () => { throw new Error("down"); }]) {
    assert.equal((await call("https://erp.zz.test", { CONNECT_LOGIN_KEY: "zz-key" }, answer)).status, 200);
  }
});

test("every place that changes a password or switches an account off calls it", () => {
  const read = (p) => readFileSync(p, "utf8");
  assert.equal((read("src/api/routes/auth.ts").match(/await tellConnectPasswordChanged\(/g) ?? []).length, 2);
  assert.equal((read("src/api/routes/users.ts").match(/await tellConnectPasswordChanged\(/g) ?? []).length, 3);
});
