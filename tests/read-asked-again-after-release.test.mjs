// For about a minute after a release some requests end in an empty 500 that our
// program never wrote (src/lib/unanswered-read.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { askRead } from "../src/lib/unanswered-read.ts";

const empty = (status = 500) => new Response(null, { status });
const json = (status, body = {}) => Response.json(body, { status });
/** Answers in turn; says how often it was asked. */
const server = (...replies) => {
  const ask = async () => replies[Math.min(ask.times++, replies.length - 1)];
  ask.times = 0;
  return ask;
};

test("an empty 500 is asked again, and the caller only sees the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = async (ask, heard) => {
    let out;
    const p = askRead(ask, heard).then((r) => { out = r; });
    for (let i = 0; i < 20 && !out; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1500); }
    await p;
    return out;
  };
  const dropped = [];
  const once = server(empty(), json(200, { ok: true }));
  assert.deepEqual(await (await run(once, (s) => dropped.push(s))).json(), { ok: true });
  assert.deepEqual([once.times, dropped], [2, [500]]);

  const never = server(empty());
  assert.equal((await run(never)).status, 500);
  assert.equal(never.times, 3, "three times in all, then the page says it");

  const page = server(new Response("<html>", { status: 500, headers: { "content-type": "text/html" } }), json(200));
  assert.equal((await run(page)).status, 200);
});

test("an answer of our own program, or of a busy server, is not asked again here", async () => {
  for (const reply of [json(500, { error: "x" }), json(503), empty(503), empty(502), json(404), empty(404), empty(204), json(200)]) {
    const ask = server(reply);
    assert.equal(await askRead(ask), reply);
    assert.equal(ask.times, 1);
  }
  const broken = Object.assign(async () => { broken.times++; throw new TypeError("no line"); }, { times: 0 });
  await assert.rejects(askRead(broken), /no line/);
  assert.equal(broken.times, 1);
});

test("only reads go this way: a save is never sent twice by itself", () => {
  const src = readFileSync("src/lib/api-client.ts", "utf8");
  assert.match(src, /isApiRequest\(url\) && methodOf\(input, init\) === "GET"\s*\? await askRead\(/);
  assert.equal(src.match(/askRead\(/g).length, 1);
});
