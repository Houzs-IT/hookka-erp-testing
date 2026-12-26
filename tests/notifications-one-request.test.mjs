// The bell and the side menu poll on the same minute mark: one request between
// them, and never a pre-write answer after a mark-read.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as feed from "../src/lib/notifications-feed.ts";

async function withFetch(run) {
  const real = globalThis.fetch;
  const pending = [];
  globalThis.fetch = () => new Promise((resolve) => pending.push((rows) => resolve(Response.json(rows))));
  try {
    await run(pending);
  } finally {
    globalThis.fetch = real;
  }
}

test("two callers at once share one request; the next one asks again", async () => {
  await withFetch(async (pending) => {
    const a = feed.tryLoadNotifications();
    const b = feed.tryLoadNotifications();
    assert.equal(pending.length, 1);
    pending[0]([{ id: "n1", isRead: false }]);
    assert.equal(await a, await b);

    const c = feed.tryLoadNotifications();
    assert.equal(pending.length, 2);
    pending[1]([]);
    assert.deepEqual(await c, []);
  });
});

test("a change does not get the answer of a request sent before it", async () => {
  await withFetch(async (pending) => {
    const before = feed.tryLoadNotifications();
    feed.notifyNotificationsChanged();
    const after = feed.tryLoadNotifications();
    assert.equal(pending.length, 2);
    pending[0]([{ id: "n1", isRead: false }]);
    await before;
    // The old request finishing must not drop the newer one.
    const joined = feed.tryLoadNotifications();
    assert.equal(pending.length, 2);
    pending[1]([{ id: "n1", isRead: true }]);
    assert.deepEqual(await joined, await after);
  });
});

test("the side menu reads through the shared feed", () => {
  const sidebar = readFileSync("src/components/layout/sidebar.tsx", "utf8");
  assert.match(sidebar, /tryLoadNotifications\(\)/);
  assert.doesNotMatch(sidebar, /fetch\("\/api\/notifications"/);
});
