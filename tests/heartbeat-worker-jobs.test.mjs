// The timer worker (agent-heartbeat-worker): each job fires once per slot, only
// on its minutes, and one failure does not stop the others.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../agent-heartbeat-worker/src/index.ts";
import { JOBS, jobsDueAt } from "../agent-heartbeat-worker/src/jobs.ts";

const DAY = Date.UTC(2026, 11, 25);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

/** The times of one UTC day at which each job is due, asked minute by minute. */
function day() {
  const times = Object.fromEntries(JOBS.map((j) => [j.name, []]));
  for (let m = 0; m < 24 * 60; m++) {
    for (const j of jobsDueAt(new Date(DAY + m * 60_000))) times[j.name].push(hhmm(DAY + m * 60_000));
  }
  return times;
}

test("a day has each job once per slot and nothing on other minutes", () => {
  const times = day();
  assert.equal(times["waiting mails"].length, 288);
  assert.equal(times["scan queue"].length, 96);
  assert.equal(times["health report"].length, 288);
  assert.equal(times["daily reports"].length, 96);
  assert.equal(times["audit replay"].length, 48);
  assert.ok(times["waiting mails"].every((t) => Number(t.slice(3)) % 5 === 0));
  assert.ok(times["scan queue"].every((t) => Number(t.slice(3)) % 15 === 0));
  assert.ok(times["audit replay"].every((t) => Number(t.slice(3)) % 30 === 0));
  assert.deepEqual(times["automatic clock-out"], ["16:30", "18:00"]);
  assert.deepEqual(times["quality checks"], ["04:00", "08:00"]);
  assert.deepEqual(times["clock-in reminder"], ["00:00"]);
  assert.deepEqual(times["clock-out reminder"], ["10:00"]);
  assert.deepEqual(jobsDueAt(new Date(DAY + 61_000)), []);
});

test("the floor history and the payroll drafts run at night, after the clock-outs, one payroll month at a time", async (t) => {
  const times = day();
  assert.deepEqual(times["floor history"], ["18:15"]);
  assert.deepEqual(times["payroll drafts, last month"], ["19:00", "21:00"]);
  assert.deepEqual(times["payroll drafts, this month"], ["19:05", "21:05"]);
  assert.ok(times["floor history"][0] > times["automatic clock-out"].at(-1));
  const sent = async (hour, minute, path) => {
    const { calls, failed } = await tick(t, "*/5 * * * *", DAY + (hour * 60 + minute) * 60_000);
    t.mock.restoreAll();
    assert.deepEqual(failed, []);
    return to(calls, path).map((c) => c.init.body);
  };
  assert.deepEqual(await sent(18, 15, "/api/internal/floor-live-snapshot"), ["{}"]);
  assert.deepEqual(await sent(19, 0, "/api/internal/payroll-draft-refresh"), ['{"which":"previous"}']);
  assert.deepEqual(await sent(19, 5, "/api/internal/payroll-draft-refresh"), ['{"which":"current"}']);
});

const ENV = { CRON_SECRET: "c".repeat(32), PUSH_CRON_SECRET: "p".repeat(32), ERP_URL: "https://test.example/" };

/** Run one tick with a fake fetch; returns the calls and what was rejected. */
async function tick(t, cron, time, env = ENV, reply = () => 200) {
  const calls = [];
  const logs = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), init });
    const status = reply(String(url));
    if (status === 0) throw new Error("timed out");
    return new Response("{}", { status });
  });
  for (const level of ["log", "warn", "error"]) t.mock.method(console, level, (line) => logs.push(String(line)));
  const waiting = [];
  await worker.scheduled({ cron, scheduledTime: time }, env, { waitUntil: (p) => waiting.push(p) });
  const failed = (await Promise.allSettled(waiting)).filter((r) => r.status === "rejected");
  return { calls, logs, failed: failed.map((r) => r.reason.message) };
}

const to = (calls, path) => calls.filter((c) => c.url === `https://test.example${path}`);

test("the 5-minute cron sends what is due at the slot's time, with the right header", async (t) => {
  const { calls, failed } = await tick(t, "*/5 * * * *", DAY);
  assert.deepEqual(failed, []);
  const [mails] = to(calls, "/api/internal/process-email-outbox");
  assert.equal(mails.init.method, "POST");
  assert.equal(mails.init.body, "{}");
  assert.equal(mails.init.headers["content-type"], "application/json");
  assert.equal(mails.init.headers["x-cron-secret"], ENV.CRON_SECRET);
  assert.ok(mails.init.signal);
  const [reminder] = to(calls, "/api/push/clock-reminder");
  assert.equal(reminder.init.body, '{"kind":"IN"}');
  assert.equal(reminder.init.headers["x-push-secret"], ENV.PUSH_CRON_SECRET);
  assert.equal(reminder.init.headers["x-cron-secret"], undefined);
});

test("the 30-minute cron does not run the table", async (t) => {
  const { calls } = await tick(t, "*/30 * * * *", DAY);
  assert.equal(calls.filter((c) => c.url.startsWith("https://test.example")).length, 0);
});

test("the list warm starts once on the half hour: from the 5-minute cron only", async (t) => {
  // No WARM_LISTS_URL in ENV, so the call goes to the default address.
  const warm = (calls) => calls.filter((c) => c.url.endsWith("/api/internal/warm-lists")).length;
  const half = await tick(t, "*/30 * * * *", DAY);
  assert.equal(warm(half.calls), 0);
  assert.equal(half.calls.filter((c) => c.url.endsWith("/api/internal/agents/heartbeat")).length, 1);
  t.mock.restoreAll();
  const five = await tick(t, "*/5 * * * *", DAY);
  assert.equal(warm(five.calls), 1);
  assert.equal(five.calls.filter((c) => c.url.endsWith("/api/internal/agents/heartbeat")).length, 0);
});

test("one failing job does not stop the others, and the tick fails with its name", async (t) => {
  const { calls, failed, logs } = await tick(t, "*/5 * * * *", DAY, ENV, (url) =>
    url.endsWith("process-email-outbox") ? 500 : url.endsWith("scan-queue-sweep") ? 0 : 200,
  );
  assert.equal(calls.filter((c) => c.url.startsWith("https://test.example")).length, 6);
  assert.equal(failed.length, 1);
  assert.match(failed[0], /waiting mails: 500/);
  assert.match(failed[0], /scan queue: timed out/);
  assert.ok(logs.some((l) => /failed: waiting mails: 500/.test(l)));
});

test("without the push secret the reminder is skipped and the tick still passes", async (t) => {
  const { calls, failed, logs } = await tick(t, "*/5 * * * *", DAY, { ...ENV, PUSH_CRON_SECRET: undefined });
  assert.equal(to(calls, "/api/push/clock-reminder").length, 0);
  assert.deepEqual(failed, []);
  assert.ok(logs.some((l) => /clock-in reminder skipped/.test(l)));
});

test("the worker's crons and the workflows agree with the table", () => {
  const toml = readFileSync("agent-heartbeat-worker/wrangler.toml", "utf8");
  assert.match(toml, /crons = \["\*\/30 \* \* \* \*", "\*\/5 \* \* \* \*"\]/);
  assert.match(toml, /^ERP_URL = "https:\/\/erp\.hookka\.com"/m);
  assert.doesNotMatch(readFileSync(".github/workflows/push-clock-reminder.yml", "utf8"), /^ {2}schedule:/m);
});
