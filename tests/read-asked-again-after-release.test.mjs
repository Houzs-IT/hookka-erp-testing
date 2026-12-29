// For about a minute after a release some requests end in an empty 500 that our
// program never wrote (src/lib/unanswered-read.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { askRead, askSave } from "../src/lib/unanswered-read.ts";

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

  const notFoundPage = () => new Response("<html>", { status: 404, headers: { "content-type": "text/html; charset=utf-8" } });
  const moving = server(notFoundPage(), json(200, { ok: true }));
  assert.equal((await run(moving)).status, 200);
  assert.equal(moving.times, 2);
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

test("a save is sent again only when Cloudflare had no program to give it to", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = async (ask) => {
    let out;
    const p = askSave(ask).then((r) => { out = r; });
    for (let i = 0; i < 20 && !out; i++) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(1500); }
    await p;
    return out;
  };
  const web = (status, title) => () => new Response(`<html><title>${title}</title>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  const gone = web(404, "Deployment Not Found");
  const once = server(gone(), gone(), json(201, { ok: true }));
  assert.equal((await run(once)).status, 201);
  assert.equal(once.times, 3);

  const never = async () => { never.times++; return gone(); };
  never.times = 0;
  const last = await run(never);
  assert.deepEqual([last.status, never.times], [404, 3]);
  assert.match(await last.text(), /Deployment/, "the caller can still read it");

  for (const reply of [empty(500), web(500, "Deployment Not Found")(), web(404, "Not here")(), json(404, { error: "Deployment Not Found" }), json(500), empty(503), json(200)]) {
    const ask = server(reply);
    assert.equal(await run(ask), reply);
    assert.equal(ask.times, 1, `${reply.status} may have been saved, or was refused`);
  }
});

test("a read and a save each go their own way", () => {
  const src = readFileSync("src/lib/api-client.ts", "utf8");
  assert.match(src, /isApiRequest\(url\) && methodOf\(input, init\) === "GET"\s*\? await askRead\(/);
  assert.match(src, /: isSave && !\(input instanceof Request\) && !\(init\?\.body instanceof ReadableStream\)\s*\? await askSave\(ask\)/);
  assert.equal(src.match(/askRead\(/g).length, 1);
});

test("the installed app opens a page again when the host says 404", () => {
  const sw = readFileSync("public/sw.js", "utf8");
  assert.match(sw, /openPage\(req\)\s*\.then/);
  assert.match(sw, /if \(res\.status !== 404\) return res;/);
});

test("the installed app waits and asks again for a page file the host cannot find yet", async () => {
  const sw = readFileSync("public/sw.js", "utf8");
  const part = (name) => new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`).exec(sw)[0];
  const file = (status, type) => new Response("x", { status, headers: { "content-type": type } });
  const run = async (...replies) => {
    const asked = [];
    const fetch = async (what, init) => { asked.push([typeof what === "string", init?.cache]); return replies[Math.min(asked.length - 1, replies.length - 1)](); };
    const get = new Function("fetch", "setTimeout", `${part("isBuildFile")}${part("getBuildFile")}return getBuildFile;`)(fetch, (go) => go());
    return [(await get({ url: "https://x/assets/a.js" })).status, asked];
  };
  const js = () => file(200, "text/javascript");
  const otherName = [true, "no-store"];
  const page = () => file(404, "text/html");
  assert.deepEqual(await run(js), [200, [[false, undefined]]]);
  const again = [true, "reload"];
  assert.deepEqual(await run(page, js), [200, [[false, undefined], again]]);
  assert.deepEqual(await run(page, page, () => file(404, "text/plain"), js), [200, [[false, undefined], again, otherName, otherName]]);
  const [status, asked] = await run(page);
  assert.deepEqual([status, asked.length], [404, 5], "then the page reloads by itself");
});
