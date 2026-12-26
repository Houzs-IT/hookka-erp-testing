// ---------------------------------------------------------------------------
// meetings.test.mjs — /api/meetings is a proxy to the Houzs IT Hub's meeting rooms.
//
// What must hold, driven through the real route with the hub and users faked:
//   1. The person is the SESSION's user, described from the users table; nothing
//      in the request changes who books.
//   2. "May change rooms" is decided here (meeting-rooms:update) and refused here.
//   3. A booking conflict (409) reaches the page with its body intact.
//   4. A guest reaches only the hub's /public routes and can send only the booking fields (never a host).
//   5. Not connected / hub down are statuses, never an empty calendar.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const { default: meetings, publicMeetings, directoryPeople } = await import("../src/api/routes/meetings.ts");

const ENV = { IT_HUB_URL: "https://hub.example/", IT_HUB_API_KEY: "hub_hk_test-key" };
const USERS = { "user-aina": { email: "aina@hookka.test", displayName: "Aina", department: "Sales" } };

const db = { prepare: () => ({ bind: (id) => ({ first: async () => USERS[id] ?? null }) }) };

function appAs(userId, role = "SALES", env = ENV) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (userId) c.set("userId", userId);
    c.set("userRole", role);
    c.set("DB", db);
    await next();
  });
  app.route("/api/meetings", meetings);
  app.route("/api/public/meetings", publicMeetings);
  return { request: (path, init) => app.request(path, init, env) };
}

function fakeHub(t, answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body });
    return answer(String(url), init);
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("the calendar is asked as the session's user, described from the users table", async (t) => {
  const calls = fakeHub(t, () => json({ meetings: [] }));
  const res = await appAs("user-aina").request("/api/meetings/calendar?from=2026-11-23T00:00:00Z&to=2026-11-30T00:00:00Z&reporter=user-boss");
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, "https://hub.example/api/v1/sys/meetings/calendar?from=2026-11-23T00%3A00%3A00Z&to=2026-11-30T00%3A00%3A00Z");
  assert.equal(calls[0].headers.get("Authorization"), "Bearer hub_hk_test-key");
  assert.equal(calls[0].headers.get("X-Reporter-Id"), "user-aina");
  assert.equal(calls[0].headers.get("X-Person-Name"), "Aina");
  assert.equal(calls[0].headers.get("X-Person-Email"), "aina@hookka.test");
  assert.equal(calls[0].headers.get("X-Person-Company"), "Hookka");
  assert.equal(calls[0].headers.get("X-Person-Department"), "Sales");
});

test("an admin may change rooms; a salesperson is refused here, before the hub", async (t) => {
  const calls = fakeHub(t, () => json({ ok: true, id: 1 }, 201));
  const refused = await appAs("user-aina", "SALES").request("/api/meetings/rooms", { method: "POST", body: JSON.stringify({ name: "Boardroom", seats: 12 }), headers: { "Content-Type": "application/json" } });
  assert.equal(refused.status, 403);
  assert.equal(calls.length, 0);
  const ok = await appAs("user-aina", "ADMIN").request("/api/meetings/rooms", { method: "POST", body: JSON.stringify({ name: "Boardroom", seats: 12 }), headers: { "Content-Type": "application/json" } });
  assert.equal(ok.status, 201);
  assert.equal(calls[0].headers.get("X-Can-Manage-Rooms"), "1");
});

test("a booking conflict reaches the page with its whole body", async (t) => {
  const conflict = { error: "conflict", conflict: { room: null, people: [{ key: "ivy@hookka.test", meeting: { id: 3, title: "Supplier call", start: 1, end: 2 } }], rules: [] }, suggestTime: "2026-11-24T07:00:00.000Z", suggestRooms: [] };
  fakeHub(t, () => json(conflict, 409));
  const res = await appAs("user-aina").request("/api/meetings/meetings", { method: "POST", body: JSON.stringify({ title: "x" }), headers: { "Content-Type": "application/json" } });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), conflict);
});

test("guest links page by cursor: ?cursor=<id> is passed on, nextCursor comes back, anything else asks page one", async (t) => {
  const calls = fakeHub(t, () => json({ links: [{ id: 40 }], nextCursor: 40 }));
  const res = await appAs("user-aina").request("/api/meetings/links?cursor=57");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { links: [{ id: 40 }], nextCursor: 40 });
  assert.equal(calls[0].url, "https://hub.example/api/v1/sys/meetings/links?cursor=57");
  await appAs("user-aina").request("/api/meetings/links?cursor=57%26x%3D1");
  await appAs("user-aina").request("/api/meetings/links");
  assert.equal(calls[1].url, "https://hub.example/api/v1/sys/meetings/links");
  assert.equal(calls[2].url, "https://hub.example/api/v1/sys/meetings/links");
});

test("a guest sends only the booking fields, as a guest", async (t) => {
  const calls = fakeHub(t, () => json({ ok: true, token: "a".repeat(64) }, 201));
  const res = await appAs(null).request("/api/public/meetings/links/hk-0123456789/book", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ start: "2026-11-24T02:00:00Z", end: "2026-11-24T03:00:00Z", roomId: 9, name: "Mr Lee", phone: "012", email: "lee@example.com", company: "Lee", department: "", title: "Intro", people: 3, host: "boss", attendees: ["x@y"] }),
  });
  assert.equal(res.status, 201);
  assert.equal(calls[0].url, "https://hub.example/api/v1/sys/meetings/public/links/hk-0123456789/book");
  assert.equal(calls[0].headers.get("X-Reporter-Id"), "guest");
  assert.deepEqual(Object.keys(JSON.parse(calls[0].body)).sort(), ["company", "department", "email", "end", "name", "people", "phone", "roomId", "start", "title"]);
});

test("a guest reads one day of a link through /public only", async (t) => {
  const calls = fakeHub(t, () => json({ day: "2026-11-24", open: true, rooms: [] }));
  const res = await appAs(null).request("/api/public/meetings/links/hk-0123456789/day?day=2026-11-24");
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, "https://hub.example/api/v1/sys/meetings/public/links/hk-0123456789/day?day=2026-11-24");
  assert.equal(calls[0].headers.get("X-Reporter-Id"), "guest");
  assert.equal((await appAs(null).request("/api/public/meetings/links/hk-0123456789/day?day=soon")).status, 400);
});

test("a malformed link code never reaches the hub", async (t) => {
  const calls = fakeHub(t, () => json({}));
  const res = await appAs(null).request("/api/public/meetings/links/..%2Fcalendar");
  assert.equal(res.status, 404);
  assert.equal(calls.length, 0);
});

test("not connected and hub down are statuses, not an empty calendar", async (t) => {
  const off = await appAs("user-aina", "SALES", {}).request("/api/meetings/bootstrap");
  assert.equal(off.status, 503);
  fakeHub(t, () => { throw new Error("connect timeout"); });
  const down = await appAs("user-aina").request("/api/meetings/mine");
  assert.equal(down.status, 502);
});

test("the hub refusing our key is not passed on as the user's session expiring", async (t) => {
  fakeHub(t, () => json({ error: "Invalid API key" }, 401));
  const res = await appAs("user-aina").request("/api/meetings/mine");
  assert.equal(res.status, 502);
});

test("the badge never answers with a server error: unknown, then the last number it had", async (t) => {
  t.mock.method(console, "warn", () => {});
  let up = false;
  fakeHub(t, (url) => {
    if (!url.endsWith("/unread")) return json({ mail: [] });
    return up ? json({ unread: 2 }) : json({ error: "boom" }, 500);
  });
  const app = appAs("user-aina");
  const ask = async () => {
    const res = await app.request("/api/meetings/unread-count");
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.deepEqual(await ask(), { state: "unknown" });
  up = true;
  assert.deepEqual(await ask(), { count: 2 });
  up = false;
  assert.deepEqual(await ask(), { state: "unknown", count: 2 });
});

test("the staff list keeps active users, named, as Hookka", () => {
  const people = directoryPeople([
    { id: "u1", email: "a@hookka.test", displayName: "Aina", department: "Sales", isActive: 1 },
    { id: "u2", email: "b@hookka.test", displayName: null, department: null, isActive: 1 },
    { id: "u3", email: "gone@hookka.test", displayName: "Gone", isActive: 0 },
  ]);
  assert.deepEqual(people, [
    { id: "u1", name: "Aina", email: "a@hookka.test", company: "Hookka", department: "Sales" },
    { id: "u2", name: "b@hookka.test", email: "b@hookka.test", company: "Hookka", department: "" },
  ]);
});

// Carres #3 / R&D 2026-11-27: the hub serves back the type the uploader declared.
test("a meeting file opens inline only as png / jpeg / pdf; anything else is a download", async (t) => {
  let answer = new Response("x");
  fakeHub(t, () => answer);
  const get = () => appAs("user-aina").request("/api/meetings/meetings/7/files/9");
  answer = new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html", "Content-Disposition": 'inline; filename="a.html"' } });
  let res = await get();
  assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(res.headers.get("Content-Disposition"), 'attachment; filename="a.html"');
  answer = new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
  res = await get();
  assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
  assert.equal(res.headers.get("Content-Disposition"), "attachment");
  answer = new Response("%PDF", { headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="q.pdf"' } });
  res = await get();
  assert.equal(res.headers.get("Content-Type"), "application/pdf");
  assert.equal(res.headers.get("Content-Disposition"), 'inline; filename="q.pdf"');
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
});

test("one network can book at most 10 times in 15 minutes; the 11th never reaches the hub", async (t) => {
  const calls = fakeHub(t, () => json({ ok: true, token: "a".repeat(64) }, 201));
  const kv = new Map();
  const env = { ...ENV, SESSION_CACHE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } } };
  const book = (ip) => appAs(null, "SALES", env).request("/api/public/meetings/links/hk-0123456789/book", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ start: "2026-11-24T02:00:00Z", end: "2026-11-24T03:00:00Z", roomId: 9, name: "Mr Lee", email: "lee@example.com" }),
  });
  for (let i = 0; i < 10; i++) assert.equal((await book("203.0.113.7")).status, 201);
  const res = await book("203.0.113.7");
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /Too many bookings/);
  assert.equal(calls.filter((x) => x.url.endsWith("/book")).length, 10);
  assert.equal((await book("198.51.100.2")).status, 201, "another network is not blocked");
});
