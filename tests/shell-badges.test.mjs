// One badge read a minute instead of five (GET /api/shell/badges), a bell list
// that is paged, an unread count taken in the database, and "Mark all read"
// that covers the rows no screen has loaded.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* older Node: the database cases skip */
}
const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const { default: notifications } = await import("../src/api/routes/notifications.ts");
const { default: shell } = await import("../src/api/routes/shell.ts");

const camel = (s) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE notifications (
    id TEXT PRIMARY KEY, type TEXT, title TEXT, message TEXT, severity TEXT,
    isRead INTEGER NOT NULL DEFAULT 0, link TEXT, created_at TEXT, orgId TEXT, userId TEXT)`);
  const add = db.prepare("INSERT INTO notifications VALUES (?, 'SYSTEM', ?, '', ?, ?, NULL, ?, 'hookka', ?)");
  // 60 unread and 1 read for me, 1 unread for a colleague.
  for (let i = 0; i < 60; i++) {
    const severity = i < 2 ? "CRITICAL" : i < 5 ? "WARNING" : "INFO";
    add.run(`n${i}`, `n${i}`, severity, 0, `2026-01-01T00:${String(i).padStart(2, "0")}:00Z`, "me");
  }
  add.run("old-read", "old", "INFO", 1, "2025-12-01T00:00:00Z", "me");
  add.run("theirs", "theirs", "INFO", 0, "2026-02-01T00:00:00Z", "colleague");
  db.exec("CREATE TABLE users (id TEXT, email TEXT, displayName TEXT, department TEXT)");
  return {
    raw: db,
    prepare(sql) {
      let bound = [];
      const api = {
        bind: (...a) => ((bound = a), api),
        all: async () => ({
          results: db.prepare(sql).all(...bound).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [camel(k), v]))),
        }),
        first: async () => (await api.all()).results[0] ?? null,
        run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...bound).changes) } }),
      };
      return api;
    },
  };
}

function mount(db, userId, env = {}) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userId", userId);
    c.set("userRole", "ADMIN");
    await next();
  });
  app.route("/api/notifications", notifications);
  app.route("/api/shell", shell);
  return (path, init) => app.request(path, init, env);
}

test("the list is paged only when asked; without a limit it is still every row, as a plain array", needsSqlite, async () => {
  const ask = mount(makeDb(), "me");
  const all = await (await ask("/api/notifications")).json();
  assert.equal(all.length, 61);
  const page = await (await ask("/api/notifications?limit=50")).json();
  assert.equal(page.length, 50);
  assert.equal(page[0].id, "n59");
  assert.equal((await (await ask("/api/notifications?limit=all")).json()).length, 61);
});

test("the unread count is counted in the database, and Mark all read reaches the rows no page holds", needsSqlite, async () => {
  const db = makeDb();
  const ask = mount(db, "me");
  const counts = async () => (await (await ask("/api/shell/badges?only=notifications")).json()).notifications;
  assert.deepEqual(await counts(), { total: 60, critical: 2, warning: 3, info: 55, latest: "2026-01-01T00:59:00Z" });

  const put = await ask("/api/notifications", { method: "PUT", body: JSON.stringify({ all: true }) });
  assert.deepEqual(await put.json(), { updated: 60 });
  assert.equal((await counts()).total, 0);
  assert.equal(db.raw.prepare("SELECT isRead FROM notifications WHERE id = 'theirs'").get().isRead, 0);
});

test("one reply carries every badge; a slow or broken count is null and the rest still arrive", needsSqlite, async () => {
  const real = globalThis.fetch;
  const asked = [];
  let slow = false;
  globalThis.fetch = (url) => {
    asked.push(String(url));
    if (slow && String(url).includes("/tickets/unread-count")) return new Promise(() => {});
    if (String(url).includes("/meetings/unread")) return Promise.resolve(Response.json({ unread: 2 }));
    if (String(url).includes("/tickets/unread-count")) return Promise.resolve(Response.json({ unread: 3 }));
    return Promise.resolve(Response.json({ mail: [] }));
  };
  const hubAsks = (part) => asked.filter((u) => u.endsWith(part)).length;
  try {
    const env = { IT_HUB_URL: "https://hub.test", IT_HUB_API_KEY: "test-key" };
    const ask = mount(makeDb(), "me", env);
    // No mail or AI tables in this database: those two fail on their own.
    const body = await (await ask("/api/shell/badges")).json();
    assert.equal(body.notifications.total, 60);
    assert.equal(body.meetings, 2);
    assert.equal(body.it, 3);
    assert.equal(body.mail, null);
    assert.equal(body.aiApprovals, null);
    // Meeting reminder emails still go out on the back of this poll.
    assert.equal(hubAsks("/meetings/mail/claim"), 1);

    // The hub is asked once a minute per person, unless the caller says the number just changed.
    await ask("/api/shell/badges");
    assert.equal(hubAsks("/meetings/unread"), 1);
    await ask("/api/shell/badges?only=meetings&fresh=1");
    assert.equal(hubAsks("/meetings/unread"), 2);

    // A late answer is kept for the next read.
    let answerLate;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url) =>
      String(url).includes("/tickets/unread-count") ? new Promise((r) => (answerLate = r)) : realFetch(url);
    const askLate = mount(makeDb(), "late-hub", env);
    assert.equal((await (await askLate("/api/shell/badges?only=it")).json()).it, null);
    answerLate(Response.json({ unread: 7 }));
    await new Promise((r) => setImmediate(r));
    assert.equal((await (await askLate("/api/shell/badges?only=it")).json()).it, 7);
    globalThis.fetch = realFetch;

    slow = true;
    const late = await (await mount(makeDb(), "someone-else", env)("/api/shell/badges")).json();
    assert.equal(late.it, null);
    assert.equal(late.meetings, 2);
  } finally {
    globalThis.fetch = real;
  }
});

test("a request without a limit is bounded; limit=all still reads everything", needsSqlite, async () => {
  const db = makeDb();
  const add = db.raw.prepare("INSERT INTO notifications VALUES (?, 'SYSTEM', 't', '', 'INFO', 1, NULL, '2024-01-01T00:00:00Z', 'hookka', 'me')");
  for (let i = 0; i < 500; i++) add.run(`bulk${i}`);
  const ask = mount(db, "me");
  const unpaged = await (await ask("/api/notifications")).json();
  assert.equal(unpaged.length, 500);
  assert.equal(unpaged[0].id, "n59");
  assert.equal((await (await ask("/api/notifications?limit=abc")).json()).length, 500);
  assert.equal((await (await ask("/api/notifications?limit=all")).json()).length, 561);
});

test("the hub cache runs out before the screen's next minute read", needsSqlite, async () => {
  const real = globalThis.fetch;
  let asks = 0;
  globalThis.fetch = async () => (asks++, Response.json({ unread: asks }));
  mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  try {
    const ask = mount(makeDb(), "minute-user", { IT_HUB_URL: "https://hub.test", IT_HUB_API_KEY: "test-key" });
    const it = async () => (await (await ask("/api/shell/badges?only=it")).json()).it;
    assert.equal(await it(), 1);
    mock.timers.tick(59_500); // the first answer took half a second
    assert.equal(await it(), 2);
  } finally {
    mock.timers.reset();
    globalThis.fetch = real;
  }
});

test("on screen: one request and one timer for every badge; a hidden tab asks only for the bell", async () => {
  const listeners = () => ({ addEventListener() {}, removeEventListener() {} });
  const saved = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch };
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  globalThis.window = { ...listeners(), setInterval, clearInterval };
  globalThis.document = { ...listeners(), visibilityState: "visible" };
  const urls = [];
  let reply = { notifications: { total: 4, latest: "x" }, mail: 1, meetings: 2, it: 3, aiApprovals: 5 };
  globalThis.fetch = async (url) => (urls.push(url), Response.json(reply));
  const settle = () => new Promise((r) => setImmediate(r));
  try {
    const store = await import("../src/lib/shell-badges.ts");
    let seen = 0;
    const stops = [store.subscribeShellBadges(() => seen++), store.subscribeShellBadges(() => {})];
    await settle();
    assert.deepEqual(urls, ["/api/shell/badges"]);
    assert.equal(seen, 1);

    mock.timers.tick(60_000);
    await settle();
    assert.equal(urls.length, 2);

    document.visibilityState = "hidden";
    mock.timers.tick(60_000);
    await settle();
    assert.equal(urls.length, 2, "nobody needs a hidden tab");
    stops.push(store.subscribeShellBadges(() => {}, true));
    await settle();
    urls.length = 0;
    mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(urls, ["/api/shell/badges?only=notifications"]);
    stops.forEach((s) => s());
    urls.length = 0;
    mock.timers.tick(180_000);
    assert.deepEqual(urls, []);

    const known = store.mergeBadges(
      { notifications: { total: 4, critical: 0, warning: 0, info: 0, latest: "x" }, mail: 1, meetings: 2, it: 3, aiApprovals: 5, loaded: true },
      { mail: 0, meetings: null, it: null },
    );
    assert.deepEqual([known.mail, known.meetings, known.it, known.notifications.total], [0, 2, 3, 4]);
  } finally {
    mock.timers.reset();
    Object.assign(globalThis, saved);
  }
});
