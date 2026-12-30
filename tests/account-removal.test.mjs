// "Request account removal" (office login and worker app): filed with the IT Hub
// as the signed-in person only, one open request at a time, and a hub that does
// not answer is reported as not sent.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const { default: itSupport } = await import("../src/api/routes/it-support.ts");

const ENV = { IT_HUB_URL: "https://hub.example", IT_HUB_API_KEY: "hub_hk_test-key" };
const DB = { prepare: () => ({ bind: (id) => ({ first: async () => ({ email: `${id}@hookka.test`, displayName: "Aina" }) }) }) };

function app() {
  const a = new Hono();
  a.use("*", async (c, next) => { c.set("userId", "user-aina"); c.set("DB", DB); await next(); });
  a.route("/api/it-support", itSupport);
  return a;
}

/** A hub that keeps what it is given. `down` makes every call fail. */
function fakeHub(t, { down = false } = {}) {
  const filed = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (down) throw new Error("network");
    const reporter = new Headers(init.headers).get("X-Reporter-Id");
    if (init.method === "POST") {
      filed.push({ reporter, title: init.body.get("title"), name: init.body.get("reporter_name"), created_at: "2026-12-27T01:00:00.000Z" });
      return Response.json({ code: "HK-0001" }, { status: 201 });
    }
    return Response.json({ tickets: filed.filter((f) => f.reporter === reporter) });
  };
  t.after(() => { globalThis.fetch = real; });
  return filed;
}

const send = (a, query = "") =>
  a.request(`/api/it-support/account-removal${query}`, { method: "POST", body: JSON.stringify({ reporter_name: "Boss", userId: "user-boss" }) }, ENV);

test("filed as the session's person, and only once while open", async (t) => {
  const filed = fakeHub(t);
  const a = app();
  assert.equal((await send(a, "?userId=user-boss")).status, 201);
  const again = await send(a);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { success: true, data: { sentAt: "2026-12-27T01:00:00.000Z" } });
  assert.equal(filed.length, 1);
  assert.equal(filed[0].reporter, "user-aina");
  assert.equal(filed[0].name, "Aina");
  assert.equal(filed[0].title, "Account removal request");
});

test("a hub that does not answer is a failure, not a sent request", async (t) => {
  fakeHub(t, { down: true });
  const res = await send(app());
  assert.equal(res.status, 502);
  assert.equal((await res.json()).success, false);
});
