// Every timed job has a rule for a maintenance (src/api/lib/system-upgrade-jobs.ts). A new one without it fails here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { TIMED_JOBS, CATCH_UP_TICK } from "../src/api/lib/system-upgrade-jobs.ts";

const read = (f) => readFileSync(f, "utf8");
const JOB = /\/api\/(?:internal\/[a-z0-9-]+(?:\/[a-z0-9-]+)?|[a-z-]+\/(?:trigger|clock-reminder))(?![\w/-])/g;
const without = (s) => s.replace(/^\s*(#|\/\/).*$/gm, "");

test("every address called by a timer or a workflow, or registered as an internal job, is classified", () => {
  const sources = [
    ...readdirSync(".github/workflows").map((f) => `.github/workflows/${f}`),
    ...readdirSync("agent-heartbeat-worker/src").map((f) => `agent-heartbeat-worker/src/${f}`),
  ];
  const called = new Set(sources.flatMap((f) => without(read(f)).match(JOB) ?? []));
  for (const m of read("src/api/worker.ts").matchAll(/app\.post\(\s*"(\/api\/internal\/[^"]+)"/g)) called.add(m[1]);
  assert.ok(called.size > 15, `found only ${called.size}`);
  assert.deepEqual([...called].filter((p) => !(p in TIMED_JOBS)).sort(), []);
});

test("the catch-up rides on a job that the live timer sends every 5 minutes", () => {
  assert.equal(TIMED_JOBS[CATCH_UP_TICK], "repeats");
  assert.match(read("agent-heartbeat-worker/src/jobs.ts"), new RegExp(CATCH_UP_TICK));
});

test("the gate is the first thing of the request, before the review copy and the app", () => {
  const entry = read("functions/api/[[route]].ts");
  const [gate, review, app] = ["await systemUpgradeGate(", "answerFromReview(ctx", "const answer = await app.fetch("].map((s) => entry.indexOf(s));
  assert.ok(gate > 0 && gate < review && review < app);
});

test("mail-sync says that it sends again, and stops quietly during maintenance", () => {
  const sync = read("mail-sync/sync.mjs");
  assert.match(sync, /"x-sent-again": "1"/);
  assert.match(sync, /instanceof UnderMaintenance\) throw e;/);
});
