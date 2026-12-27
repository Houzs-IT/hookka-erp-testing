// A punch without a selfie is refused by the server, not only by the screen,
// and nothing is written. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { makeDb, needsSqlite, factory } from "./_worker-phone-db.mjs";
import workerApp from "../src/api/routes/worker.ts";

test("a punch with no photo, a junk one or an oversized one writes nothing", needsSqlite, async () => {
  const db = makeDb(factory());
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    await next();
  });
  app.route("/", workerApp);
  const punch = async (photo) => {
    const res = await app.request("/clock", {
      method: "POST",
      headers: { "x-worker-token": "t-w1", "content-type": "application/json" },
      body: JSON.stringify({ action: "CLOCK_IN", lat: 1.5, lng: 2.5, photo }),
    }, {});
    return { status: res.status, body: await res.json() };
  };
  const rows = () => db.read("attendance_records");
  for (const photo of [undefined, "not a photo", "data:image/jpeg;base64," + "A".repeat(600_001)]) {
    const r = await punch(photo);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "PHOTO_REQUIRED");
  }
  assert.equal(rows().length, 0, "nothing was read or written for a refused punch");
  assert.equal((await punch("data:image/jpeg;base64,QQ==")).body.success, true);
});
