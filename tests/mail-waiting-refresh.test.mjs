// mail-waiting-refresh.test.mjs: HK-0182. After I read an email, the Mail Center
// menu badge must re-read /waiting-count at once, not wait for the 1-minute poll.
// refreshMailWaiting() (src/lib/mail-waiting.ts) forces a new request, and when a
// poll is already on the way (it may have left before the read) it sends one more
// after that poll, so the badge never keeps the count from before the read.
import test from "node:test";
import assert from "node:assert/strict";

const { refreshMailWaiting } = await import("../src/lib/mail-waiting.ts");

test("a refresh during a poll sends one more request after it", async () => {
  const answers = [];
  globalThis.fetch = () =>
    new Promise((resolve) => answers.push((count) => resolve({ ok: true, json: async () => ({ count }) })));

  const first = refreshMailWaiting(); // the poll, left before the read
  await Promise.resolve();
  assert.equal(answers.length, 1);
  const second = refreshMailWaiting(); // the read happened: refresh
  answers[0](1); // the poll answers with the old count
  await first;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(answers.length, 2, "a second request goes out after the old poll");
  answers[1](0);
  await second;
});

test("a refresh with nothing on the way asks again even inside the 15 s window", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { ok: true, json: async () => ({ count: 0 }) };
  };
  await refreshMailWaiting();
  await refreshMailWaiting();
  assert.equal(calls, 2);
});
