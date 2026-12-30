// Store-review copy stand-ins (src/api/lib/review-stand-ins.ts): they call
// nothing outside, answer only a signed-in user of the copy, and the live site
// never runs them. The database half is tests/pg/store-review.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync, readdirSync } from "node:fs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const stand = await import("../src/api/lib/review-stand-ins.ts");
const review = await import("../src/api/lib/review-app.ts");

const ORIGIN = "https://erp.example.test";
const COOKIE = "hookka_session=abc; hookka_csrf=pair";
const req = (path, { method = "GET", headers = {}, body, form } = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method,
    headers: { cookie: COOKIE, "x-csrf-token": "pair", ...(body && { "content-type": "application/json" }), ...headers },
    body: form ?? (body && JSON.stringify(body)),
  });

/** The stand-ins' own table in memory; every other statement answers empty. */
function fakeQuery() {
  const kept = new Map();
  return async (text, params = []) => {
    if (!text.includes("review_stand_ins")) return [];
    const [a, b, c] = params;
    if (text.includes("'seeded'")) {
      if (kept.has(`seeded ${a}`)) return [];
      kept.set(`seeded ${a}`, "1");
      return [{ id: a }];
    }
    if (text.startsWith("INSERT")) kept.set(`${a} ${b}`, c);
    if (text.startsWith("DELETE")) kept.delete(`${a} ${b}`);
    if (text.startsWith("SELECT")) return [...kept].filter(([k]) => k.startsWith(`${a} `)).map(([, data]) => ({ data }));
    return [];
  };
}

const USER = { id: "demo-user", email: "reviewer@store-review.invalid", role: "SUPER_ADMIN", displayName: "Store Reviewer" };
const sent = [];
const send = async (r) => {
  const path = new URL(r.url).pathname;
  sent.push(path);
  if (path === "/api/auth/me") return Response.json({ success: true, data: { user: USER } });
  if (path === "/api/auth/me/permissions") return Response.json({ success: true, permissions: ["*"] });
  if (path === "/api/mail-center/visibility") return Response.json({ level: "personal", sendable: [{ address: "store.reviewer@hookka.com" }] });
  if (path === "/api/mcp-admin/me") return Response.json({ success: true, data: { connectorUrl: `${ORIGIN}/api/mcp`, connections: [] } });
  if (path === "/api/announcements") return Response.json({ success: true, data: { id: "ann-1", title: "Demo", body: "Demo" } }, { status: 201 });
  return Response.json({ success: true });
};

const CLAIMED = [
  ["GET", "/api/meetings/status"], ["GET", "/api/meetings/bootstrap"], ["GET", "/api/meetings/calendar"], ["GET", "/api/meetings/mine"],
  ["GET", "/api/meetings/unread-count"], ["GET", "/api/meetings/log"], ["GET", "/api/meetings/links"], ["GET", "/api/meetings/meetings/1"],
  ["POST", "/api/meetings/meet-link"], ["POST", "/api/meetings/meetings/1/start"], ["POST", "/api/meetings/meetings/1/cancel"],
  ["GET", "/api/it-support/tickets"], ["GET", "/api/it-support/tickets/DEMO-1"], ["GET", "/api/it-support/unread-count"], ["POST", "/api/it-support/tickets/DEMO-1/confirm"],
  ["GET", "/api/mail-center/visibility"], ["GET", "/api/mail-center/threads"], ["GET", "/api/mail-center/addresses"],
  ["POST", "/api/mail-center/compose", { to: ["a@store-review.invalid"], text: "Demo" }],
  ["GET", "/api/admin/health/kpis"], ["GET", "/api/admin/health/errors-hourly"], ["GET", "/api/admin/health/security-events"],
  ["POST", "/api/scan-po/extract"], ["POST", "/api/scan-supplier/extract"], ["POST", "/api/scan-po/samples/demo-sample-1/confirm"],
  ["POST", "/api/scan-finance/extract"], ["POST", "/api/scan-finance/petty-cash-listing"], ["POST", "/api/scan-queue/batch/b1/work"],
  ["POST", "/api/assistant/chat", { messages: [] }],
  ["GET", "/api/mcp-admin/me"], ["GET", "/api/mcp-admin/me/approvals"], ["GET", "/api/mcp-admin/me/approvals/count"],
  ["POST", "/api/mcp-admin/me/approvals/demo-approval-1/approve"],
  ["POST", "/api/mcp-admin/me/approvals/bulk", { action: "reject", ids: ["demo-approval-2"] }],
  ["POST", "/api/mcp-admin/me/revoke", { tokenId: "demo-connection-1" }],
  ["POST", "/api/announcements", { title: "Demo", body: "Demo" }],
];

test("every claimed screen is answered with no outside call", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("outside call"); });
  const q = fakeQuery();
  for (const [method, path, body] of CLAIMED) {
    const res = await stand.standIn(req(path, { method, body }), path, send, q);
    assert.ok(res, `${method} ${path} went to the app`);
    assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("a ticket raised in the copy is kept there", async () => {
  const q = fakeQuery();
  const form = new FormData();
  form.set("title", "Demo ticket");
  form.append("files", new File(["x"], "demo.png", { type: "image/png" }));
  const made = await (await stand.standIn(req("/api/it-support/tickets", { method: "POST", form }), "/api/it-support/tickets", send, q)).json();
  const path = `/api/it-support/tickets/${made.data.code}`;
  const got = await (await stand.standIn(req(path), path, send, q)).json();
  assert.equal(got.data.ticket.title, "Demo ticket");
  assert.equal(got.data.events[0].attachments[0].filename, "demo.png");
});

test("AI answers say they are a demo", async () => {
  const q = fakeQuery();
  for (const path of ["/api/assistant/chat", "/api/scan-po/extract", "/api/scan-supplier/extract", "/api/scan-finance/extract", "/api/scan-finance/petty-cash-listing"]) {
    const res = await stand.standIn(req(path, { method: "POST", body: {} }), path, send, q);
    assert.ok((await res.text()).includes(stand.DEMO), path);
  }
});

test("nobody signed out, and no change without the CSRF pair", async () => {
  let kept = 0;
  const q = async () => { kept++; return []; };
  const refusing = async () => Response.json({ success: false }, { status: 401 });
  for (const [method, path, body] of CLAIMED) {
    assert.equal((await stand.standIn(req(path, { method, body }), path, refusing, q)).status, 401, path);
    if (method === "GET") continue;
    assert.equal((await stand.standIn(req(path, { method, body, headers: { "x-csrf-token": "wrong" } }), path, send, q)).status, 403, path);
  }
  assert.equal(kept, 0);
});

test("System Health reads are Super Admin only, and nothing else there is answered", async () => {
  const other = async () => Response.json({ success: true, data: { user: { ...USER, role: "ADMIN" } } });
  const path = "/api/admin/health/kpis";
  assert.equal((await stand.standIn(req(path), path, other, fakeQuery())).status, 403);
  for (const p of ["/api/admin/health", "/api/admin/health/", "/api/admin/health/rest-page-ceiling", "/api/admin/health/kpis/x", "/api/admin/health/constructor"]) {
    assert.equal(stand.isStandInRead("GET", p), false, p);
  }
  assert.equal(stand.isStandInRead("POST", path), false);
});

/** A signed-in user holding exactly `permissions`. */
const holding = (permissions) => async (r) =>
  new URL(r.url).pathname === "/api/auth/me/permissions" ? Response.json({ success: true, permissions }) : send(r);

/** A request each NEEDS line matches. */
const sample = ({ path }) => path.source.slice(1, -1).replaceAll("\\/", "/").replace("[^/]+", "b1").replace("\\d+", "1");

test("a stand-in refuses a caller without the real route's permission", async () => {
  assert.ok(stand.NEEDS.length);
  for (const line of stand.NEEDS) {
    const { method, need } = line;
    const path = sample(line);
    assert.match(path, line.path);
    const [resource] = need.split(":");
    let kept = 0;
    const q = async () => { kept++; return []; };
    for (const held of [[], [`${resource}:read`], ["*:read"]]) {
      const res = await stand.standIn(req(path, { method, body: method === "GET" ? undefined : {} }), path, holding(held), q);
      assert.equal(res.status, 403, `${method} ${path} with ${held}`);
      assert.equal((await res.json()).missingPermission, need);
    }
    assert.equal(kept, 0, path);
    for (const held of [[need], [`${resource}:*`]]) {
      const res = await stand.standIn(req(path, { method, body: method === "GET" ? undefined : {} }), path, holding(held), fakeQuery());
      assert.notEqual(res.status, 403, `${method} ${path} with ${held}`);
    }
  }
});

test("no answer about the rights grants nothing", async () => {
  const busy = async (r) =>
    new URL(r.url).pathname === "/api/auth/me/permissions" ? Response.json({ success: false }, { status: 503 }) : send(r);
  const path = "/api/scan-finance/extract";
  assert.equal((await stand.standIn(req(path, { method: "POST", body: {} }), path, busy, fakeQuery())).status, 503);
});

test("the meetings page offers room management only to who may", async () => {
  const path = "/api/meetings/bootstrap";
  for (const [held, canManage] of [[[], false], [["meeting-rooms:update"], true]]) {
    assert.equal((await (await stand.standIn(req(path), path, holding(held), fakeQuery())).json()).canManage, canManage);
  }
});

test("each permission is the one the real route asks for", () => {
  const source = (file) => readFileSync(`src/api/routes/${file}.ts`, "utf8");
  /** The route's own code, from its app.<verb>("...") line to the next route. */
  const handlerOf = (file, verb, route) => {
    const text = source(file);
    const at = text.indexOf(`app.${verb}("${route}"`);
    assert.ok(at >= 0, `${file} ${verb} ${route}`);
    const next = text.indexOf("\napp.", at + 1);
    return text.slice(at, next < 0 ? undefined : next);
  };
  for (const line of stand.NEEDS) {
    const [, , file, ...rest] = sample(line).split("/");
    const route = `/${rest.join("/")}`.replace("/b1", "/:batchId").replace("/threads/:batchId", "/threads/:id").replace("/demo-sample-1", "/:id").replace("/rooms/1", "/rooms/:id");
    const code = handlerOf(file, line.method.toLowerCase(), route);
    const [resource, action] = line.need.split(":");
    if (file === "meetings") {
      assert.ok(code.includes('hub.headers["X-Can-Manage-Rooms"] !== "1"'), route);
      assert.ok(source(file).includes(`hasPermission(c, "${resource}", "${action}")`), route);
    } else {
      assert.ok(code.includes(`requirePermission(c, "${resource}", "${action}")`), `${line.method} ${file}${route}`);
    }
  }
});

test("the demo mailbox goes to the signed-in reviewer, and only while nobody has it", async () => {
  const written = [];
  const q = async (text, params) => { written.push([text, params]); return []; };
  await stand.standIn(req("/api/mail-center/addresses"), "/api/mail-center/addresses", send, q);
  const [text, params] = written.find(([t]) => t.startsWith("UPDATE email_addresses"));
  assert.match(text, /WHERE id = 'rv-mailbox-1' AND assigned_user_id IS NULL/);
  assert.deepEqual(params, [USER.id]);
});

test("a sent message keeps its Bcc and its attachment names", async () => {
  for (const path of ["/api/mail-center/compose", "/api/mail-center/threads/demo-thread-1/reply"]) {
    const written = [];
    const q = async (text, params) => {
      written.push([text, params]);
      return text.startsWith("SELECT mailbox_address") ? [{ box: "store.reviewer@hookka.com", subject: "Demo", email: "a@store-review.invalid" }] : [];
    };
    const body = { to: ["a@store-review.invalid"], bcc: ["b@store-review.invalid"], subject: "Demo", text: "Demo", attachments: [{ filename: "demo.png", contentBase64: "eHl6" }] };
    assert.ok((await stand.standIn(req(path, { method: "POST", body }), path, send, q)).ok, path);
    const [, message] = written.find(([t]) => t.includes("INSERT INTO email_messages"));
    assert.equal(message.at(-1), JSON.stringify(body.bcc), path);
    const [, file] = written.find(([t]) => t.includes("INSERT INTO email_attachments"));
    assert.equal(file[2], message[0], path);
    assert.deepEqual([file[3], file[4]], ["demo.png", 3], path);
  }
});

test("requests the app can serve are left to it", async () => {
  for (const [method, path] of [["GET", "/api/customers"], ["GET", "/api/auth/me"], ["GET", "/api/mail-center/threads/demo-thread-1"], ["POST", "/api/scan-queue/upload"], ["POST", "/api/mcp-admin/me/approvals/real-1/approve"], ["GET", "/api/announcements"], ["POST", "/api/agents/run-now"]]) {
    assert.equal(await stand.standIn(req(path, { method }), path, send, fakeQuery()), null, path);
  }
});

test("through the door: closed paths stay closed, health reads never reach the app", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("outside call"); });
  const reached = [];
  const app = { fetch: async (r) => { reached.push(new URL(r.url).pathname); return send(r); } };
  const handle = review.reviewHandler(app, async () => [], 1000, async () => true, fakeQuery);
  const env = { HYPERDRIVE: { connectionString: "x" }, SESSION_CACHE: {} };
  const call = (path, init) => handle(req(path, { ...init, headers: { cookie: "hookka_session=rv_abc; hookka_csrf=pair" } }), env, {});
  assert.equal((await call("/api/admin/health/kpis")).status, 200);
  assert.deepEqual(reached, ["/api/auth/me"]);
  for (const path of ["/api/admin/health", "/api/admin/health/rest-page-ceiling", "/api/mcp", "/api/mail-center/inbound", "/api/it-support/hub-events", "/api/public/meetings"]) {
    assert.equal((await call(path)).status, 403, path);
  }
});

test("the live site cannot reach a stand-in: only the review Worker loads them", () => {
  const importers = (name) =>
    ["src", "functions", "review-worker/src"].flatMap((dir) =>
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((f) => /\.(ts|tsx)$/.test(f))
        .map((f) => `${dir}/${f.replaceAll("\\", "/")}`)
        .filter((f) => new RegExp(`(from\\s+|import\\(\\s*)["'][^"']*\\/${name}["']`).test(readFileSync(f, "utf8"))));
  assert.deepEqual(importers("review-stand-ins"), ["src/api/lib/review-app.ts"]);
  assert.deepEqual(importers("review-app"), ["review-worker/src/index.ts"]);
});
