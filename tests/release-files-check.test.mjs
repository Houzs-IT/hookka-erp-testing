// After a release Cloudflare could answer some requests with its own 404 for about a
// minute, and keep one under /assets/ for 3 minutes. The release's own look at the
// live site must not be the request that plants it there.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { check, settled, startFiles } from "../scripts/check-release-files.mjs";

const OWN = "https://abc.pages.test", LIVE = "https://erp.test";
const html = '<script type="module" src="/assets/index-a.js"></script><link href="/assets/shell-b.js"><link href="/assets/index-c.css"><link href="/assets/shell-b.js">';
const file = (type = "application/javascript") => new Response("x", { headers: { "content-type": type } });
const gone = () => new Response("Deployment Not Found", { status: 404, headers: { "content-type": "text/html" } });

/** A clock that only moves when somebody waits. */
function run(answer) {
  let t = 0;
  const asked = [];
  return {
    asked,
    opts: { now: () => t, pause: async (ms) => { t += ms; }, get: async (u) => { asked.push(u); return answer(u, t); } },
  };
}

test("every file the start page names is asked for once", () => {
  assert.deepEqual(startFiles(html), ["/assets/index-a.js", "/assets/shell-b.js", "/assets/index-c.css"]);
});

test("the live site is never asked for a file's real name, and no name twice", async () => {
  const r = run((u) => file(u.includes(".css") ? "text/css" : undefined));
  assert.equal((await check(html, OWN, LIVE, r.opts)).ok, true);
  const live = r.asked.filter((u) => u.startsWith(LIVE));
  assert.ok(live.length >= 3 && live.every((u) => /\?check=\d+-\d+$/.test(u)), live.join("\n"));
  assert.equal(new Set(live).size, live.length);
  assert.ok(r.asked.findIndex((u) => u.startsWith(LIVE)) >= 3, "the deployment's own address first");
});

test("a minute of 'not found' passes, and the message says how long", async () => {
  const r = run((u, t) => (u.startsWith(LIVE) && t < 50_000 ? gone() : file()));
  const { ok, text } = await check(html, OWN, LIVE, r.opts);
  assert.equal(ok, true);
  assert.match(text, /the last one after 45 s/);
});

test("a file that is not in the deployment stops it before the live site is asked", async () => {
  const r = run((u) => (u.includes("shell-b") ? gone() : file()));
  const { ok, text } = await check(html, OWN, LIVE, r.opts);
  assert.equal(ok, false);
  assert.match(text, /shell-b/);
  assert.ok(r.asked.every((u) => u.startsWith(OWN)));
});

test("the start page under a file's name, an error and a dropped line do not count as the file", async () => {
  for (const answer of [() => file("text/html"), () => new Response("", { status: 500 }), () => { throw new Error("dropped"); }]) {
    const r = run(answer);
    assert.equal((await settled(["/assets/a.js"], (f) => LIVE + f, { rounds: 1, limitMs: 20_000, ...r.opts })).ok, false);
  }
});

test("the longest it can take stays under its step's limit", async () => {
  // Every request hangs until its 10 s are over; the own address answers at the last moment.
  let t = 0, round = 0;
  const get = async (u) => {
    if (u.includes("index-a")) { t += 10_000; round++; }
    if (u.startsWith(OWN) && t > 40_000) return file(u.includes(".css") ? "text/css" : undefined);
    throw new Error("timed out");
  };
  assert.equal((await check(html, OWN, LIVE, { now: () => t, pause: async (ms) => { t += ms; }, get })).ok, false);
  const minutes = Number(/- name: Check that the new start-up files arrive[\s\S]*?timeout-minutes: (\d+)/.exec(readFileSync(".github/workflows/deploy.yml", "utf8"))[1]);
  assert.ok(round > 5 && t < minutes * 60_000, `${t} ms`);
});

test("a re-run of an older release carries the newest files, not the ones it saved the first time", () => {
  const wf = readFileSync(".github/workflows/deploy.yml", "utf8");
  const keys = [...wf.matchAll(/^ +key: (asset-history-.*)$/gm)].map((m) => m[1]);
  assert.equal(keys.length, 2);
  for (const k of keys) assert.match(k, /github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}$/);
  assert.match(wf, /restore-keys: \|\n +asset-history-\$\{\{ github\.ref_name \}\}-\n/);
});

test("the check runs for main only, after the files are saved", () => {
  const wf = readFileSync(".github/workflows/deploy.yml", "utf8");
  const at = wf.indexOf("- name: Check that the new start-up files arrive");
  const step = wf.slice(at, wf.indexOf("\n\n", at));
  assert.match(step, /if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(step, /check-release-files\.mjs "\$\{\{ steps\.publish\.outputs\.deployment-url \}\}" https:\/\/erp\.hookka\.com$/);
  assert.match(wf, /id: publish\n\s+uses: cloudflare\/wrangler-action@/);
  assert.ok(wf.indexOf("- name: Save assets for the next deploy") < at, "a red check must not lose the older files");
});
