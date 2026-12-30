// A change history follows the same field rules as the record: the real routes,
// invented roles, records and figures. The entry itself, its date and its person
// always stay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";
import auditEvents from "../src/api/routes/audit-events.ts";
import { hasEntryRule, hasFieldRules, historyForReader } from "../src/api/lib/history-fields.ts";

const DDL = `
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
CREATE TABLE roles (id TEXT, name TEXT);
CREATE TABLE permissions (id TEXT, resource TEXT, action TEXT);
CREATE TABLE role_permissions (roleId TEXT, permissionId TEXT);
CREATE TABLE email_threads (id TEXT, org_id TEXT, mailbox_address TEXT);
CREATE TABLE email_addresses (id TEXT, org_id TEXT, address TEXT, assigned_user_id TEXT, assigned_dept TEXT, active INTEGER);
CREATE TABLE email_address_access (address_id TEXT, org_id TEXT, user_id TEXT);
CREATE TABLE mail_user_scope (org_id TEXT, user_id TEXT, level TEXT);
`;
// Every hidden figure is 77xxx, everything a reader keeps is not.
const ENTRIES = {
  product: ["products", "update", { name: "Bed A", costPriceSen: 77001, basePriceSen: 77002, seatHeightPrices: [{ height: "28", priceSen: 77003 }] }, { name: "Bed B", costPriceSen: 77004, base_price_sen: 77005, nested: { price1Sen: 77006 } }],
  standard: ["products", "set-standard-cost", null, { id: "sc1", labourSen: 77011, materialSen: 77012, totalSen: 77013, tier: "T1" }],
  customerProduct: ["customer-products", "update", { "Price from 2026-01-01.basePriceSen": 77021, notes: "old" }, { "Price from 2026-01-01.basePriceSen": 77022, notes: "new" }],
  productionOrder: ["production-orders", "update", { status: "PENDING", unitPriceSen: 77031 }, { status: "ACTIVE", unitPriceSen: 77032, costCategory: "REPAIR" }],
  worker: ["workers", "update", { name: "Test One", "Salary from 2026-01-01.basicSalarySen": 77041 }, { name: "Test Two", basic_salary_sen: 77042 }],
  stockTake: ["stock-take", "update", { FABRIC: "770.51" }, { FABRIC: "770.52" }],
};
/** What a role holds besides the read right of the records above. */
const ROLES = {
  ZZ_PLAIN: [],
  ZZ_COST: ["product-costing"],
  ZZ_LEDGER: ["cost-ledger"],
  ZZ_PRICE: ["product-pricing"],
  ZZ_SELLS: ["sales-orders"],
  ZZ_PAY: ["payroll"],
  ZZ_BOOKS: ["accounting"],
};
const RECORDS = ["products", "customer-products", "production-orders", "workers", "inventory"];

function database(entries = ENTRIES, roles = ROLES, tables = {}) {
  const d = sqliteD1(DDL, {
    ...tables,
    audit_events: Object.entries(entries).map(([id, [resource, action, before, after, on = "x1", by = "u9"]], i) => ({
      id, orgId: "hookka", actorUserId: by, actorUserName: "Test Person", resource, resourceId: on, action,
      beforeJson: before && JSON.stringify(before), afterJson: JSON.stringify(after), source: "ui", ts: `2026-02-0${i + 1}T04:00:00.000Z`,
    })),
  });
  const known = new Map();
  for (const [role, extra] of Object.entries(roles)) {
    d.insert("roles", { id: role, name: role });
    for (const resource of roles === ROLES ? [...RECORDS, ...extra] : extra) {
      if (!known.has(resource)) {
        known.set(resource, `p-${resource}`);
        d.insert("permissions", { id: `p-${resource}`, resource, action: "read" });
      }
      d.insert("role_permissions", { roleId: role, permissionId: known.get(resource) });
    }
  }
  // SQLite has no casts; on real Postgres (npm run test:pg) the statement runs as written.
  const DB = process.env.PG_TEST_URL ? d.DB : new Proxy(d.DB, {
    get: (t, k) => (k === "prepare" ? (sql) => t.prepare(sql.replaceAll("::timestamptz", "")) : Reflect.get(t, k)),
  });
  return DB;
}
async function reply(role, path, DB = database(), status = 200) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    c.set("userRole", role);
    c.set("userId", "u1");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", auditEvents);
  const res = await app.request(path, {}, {}, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(res.status, status, `${role} ${path}`);
  return res.json();
}
const ask = async (...args) => (await reply(...args)).data;
const FEED = "/feed?mode=feed&from=2026-02-01&to=2026-02-28";
const history = async (role) => {
  const one = [];
  for (const resource of new Set(Object.values(ENTRIES).map((e) => e[0]))) {
    if (resource !== "stock-take") one.push(...(await ask(role, `/?resource=${resource}&resourceId=x1`)));
  }
  return { "one record": one, "the feed": await ask(role, FEED) };
};
const figures = (row) => (JSON.stringify([row.before, row.after]).match(/770\d\d|770\.\d\d/g) ?? []).length;
const all = Object.fromEntries(Object.entries(ENTRIES).map(([id, [, , b, a]]) => [id, figures({ before: b, after: a })]));

/** The entries a role is shown with every figure, and what is left of the others. */
async function check(role, whole, left = {}) {
  for (const [where, rows] of Object.entries(await history(role))) {
    assert.equal(rows.length, where === "the feed" ? 6 : 5, `${role}, ${where}: no entry is lost`);
    for (const row of rows) {
      const at = `${role}, ${where}, ${row.id}`;
      assert.equal(row.actorUserName, "Test Person", at);
      assert.match(row.ts, /^2026-02-0/, at);
      assert.equal(figures(row), whole.includes(row.id) ? all[row.id] : (left[row.id] ?? 0), at);
    }
  }
}

test("each figure is shown with the right the record asks for, and only then", needsSqlite, async () => {
  await check("ZZ_PLAIN", []);
  await check("ZZ_COST", ["standard"], { product: 2 });
  await check("ZZ_LEDGER", ["standard"], { product: 2 });
  await check("ZZ_PRICE", ["customerProduct", "productionOrder"], { product: 4 });
  await check("ZZ_SELLS", ["productionOrder"]);
  await check("ZZ_PAY", ["worker"]);
  await check("ZZ_BOOKS", ["stockTake"]);
});

test("a reader with every right gets the entries as they are stored", needsSqlite, async () => {
  for (const role of ["SUPER_ADMIN", "ADMIN"]) {
    for (const rows of Object.values(await history(role))) {
      for (const row of rows) assert.deepEqual([row.before, row.after], ENTRIES[row.id].slice(2), `${role} ${row.id}`);
    }
  }
});

test("what is no figure stays readable", needsSqlite, async () => {
  const rows = Object.fromEntries((await ask("ZZ_PLAIN", FEED)).map((r) => [r.id, r]));
  assert.deepEqual(rows.product.before, { name: "Bed A" });
  assert.deepEqual(rows.product.after, { name: "Bed B", nested: {} });
  assert.deepEqual(rows.standard.after, { id: "sc1", tier: "T1" });
  assert.deepEqual(rows.customerProduct.after, { notes: "new" });
  assert.deepEqual(rows.productionOrder.after, { status: "ACTIVE", costCategory: "REPAIR" });
  assert.deepEqual(rows.worker.after, { name: "Test Two", payHidden: true });
  assert.equal(rows.stockTake.after, null);
});

test("an entry with nothing to leave out carries no mark", needsSqlite, async () => {
  const entry = [null, { workerIds: [1], count: 1 }];
  for (const [where, row] of Object.entries(await both("workers", entry, []))) assert.deepEqual([row.before, row.after], entry, where);
});

test("the feed's document search answers from what the reader is shown", needsSqlite, async () => {
  const found = async (role, text) => (await ask(role, `${FEED}&document=${text}`)).map((r) => r.id);
  assert.deepEqual(await found("ZZ_PLAIN", "770.51"), []);
  assert.deepEqual(await found("ZZ_BOOKS", "770.51"), ["stockTake"]);
  assert.deepEqual(await found("ZZ_PLAIN", "sc1"), ["standard"]);
  assert.equal((await found("ZZ_PLAIN", "x1")).length, 6);
});

test("an entry that could not be read back carries no raw text, and other records are untouched", async () => {
  const c = { get: (k) => (k === "userRole" ? "ZZ_NONE" : undefined), env: {}, var: { DB: { prepare: () => ({ bind() { return this; }, all: async () => ({ results: [] }) }) } }, req: { method: "GET" } };
  const order = { resource: "sales-orders", before: { totalSen: 500 }, after: { totalSen: 600 } };
  const [broken, same] = await historyForReader(c, [{ resource: "products", before: { __unparseable: true, raw: "costPriceSen 77" }, after: null }, order]);
  assert.deepEqual(broken.before, { __unparseable: true });
  assert.equal(same, order);
});

test("every answer of the history route goes through the field rules", () => {
  const src = readFileSync(new URL("../src/api/routes/audit-events.ts", import.meta.url), "utf8");
  assert.equal((src.match(/safeParse\(r\.beforeJson\)/g) ?? []).length, (src.match(/await historyForReader\(c, data\)/g) ?? []).length);
});

// ---------------------------------------------------------------------------
// The AI connector writes its entries under the module names of
// mcp-write-catalog.json, with the fields the write sent.
// ---------------------------------------------------------------------------
const VIA = { via: "ai-connector", confirmationId: "c1", tool: "propose_change", calls: ["PUT /x"] };
/** resource: [before, after, after as shown without the right, any one of these rights shows it all]. */
const CONNECTOR = {
  bom: [
    { labourCost: 77101, materialCost: 77102, totalCost: 77103, totalMinutes: 40 },
    { labourCost: 77104, materialCost: 77105, totalCost: 77106, totalMinutes: 45, tree: { name: "Frame", qty: 2 } },
    { totalMinutes: 45, tree: { name: "Frame", qty: 2 } },
    ["product-costing", "cost-ledger"],
  ],
  "fabric-tracking": [
    { price: 77111, priceTier: "PRICE_1" },
    { price: 77112, priceTier: "PRICE_2", sofaPriceTier: "PRICE_3" },
    { priceTier: "PRICE_2", sofaPriceTier: "PRICE_3" },
    ["fabrics", "inventory", "product-pricing", "purchase-orders"],
  ],
  "maintenance-config": [
    null,
    { scope: "master", config: { legs: [{ name: "Tall", priceSen: 77121 }], fees: { surcharge: 77122 } } },
    { scope: "master", config: { legs: [{ name: "Tall" }], fees: {} } },
    ["product-pricing"],
  ],
  "three-pl-vehicles": [
    { plateNo: "ZZ 1", ratePerTripSen: 77131 }, { plateNo: "ZZ 2", ratePerTripSen: 77132 }, { plateNo: "ZZ 2" },
    ["drivers", "lorries", "delivery-orders", "consignment-notes"],
  ],
  "three-pl-state-rates": [
    null, { providerId: "p1", rates: [{ state: "KUL", ratePerExtraDropSen: 77141 }] }, { providerId: "p1", rates: [{ state: "KUL" }] },
    ["drivers", "lorries", "delivery-orders", "consignment-notes"],
  ],
  "service-orders": [
    { notes: "old" }, { fgBatchId: "b1", unitCostSen: 77151, notes: "new" }, { fgBatchId: "b1", notes: "new" }, ["inventory", "stock-movements"],
  ],
  dashboard: [{ valuationRm: 77161 }, { valuationRm: 77162, day: "2026-02-01" }, { day: "2026-02-01" }, ["accounting"]],
  "cn-packing-lists": [null, { cnIds: ["77171"], totalUnits: 3 }, null, ["consignment-notes"]],
  files: [null, { filename: "77181.pdf", resourceType: "payment_voucher" }, null, ["accounting"]],
};
/** Both reads of one entry by a role that holds the record's own read and these rights. */
async function both(resource, entry, rights, { role = `ZZ_${[resource, ...rights].join("_")}`.toUpperCase(), id = "x1", tables } = {}) {
  const perms = [resource, ...(resource === "cn-packing-lists" ? ["delivery-orders"] : []), ...rights];
  const db = () => database({ one: [resource, "update", ...entry] }, { [role]: perms }, tables);
  const record = await ask(role, `/?resource=${resource}&resourceId=${id}`, db());
  const feed = await ask(role, FEED, db());
  for (const rows of [record, feed]) {
    assert.equal(rows.length, 1, `${resource}: the entry stays`);
    assert.equal(rows[0].actorUserName, "Test Person");
  }
  return { record: record[0], feed: feed[0] };
}

test("an entry written through the AI connector follows its record's own rule, in both reads", needsSqlite, async () => {
  for (const [resource, [before, after, left, rights]] of Object.entries(CONNECTOR)) {
    const entry = [before, { ...after, ...VIA }];
    for (const [where, row] of Object.entries(await both(resource, entry, []))) {
      assert.deepEqual(row.after, left && { ...left, ...VIA }, `${resource}, ${where}`);
      assert.doesNotMatch(JSON.stringify(row), /77\d{3}/, `${resource}, ${where}`);
    }
    for (const right of rights) {
      for (const [where, row] of Object.entries(await both(resource, entry, [right]))) {
        assert.deepEqual([row.before, row.after], entry, `${resource} with ${right}, ${where}`);
      }
    }
  }
});

test("a BOM template keeps what its page shows, and a file with no area named keeps its entry", needsSqlite, async () => {
  const template = [{ version: "1" }, { version: "2", wipComponents: [{ code: "W1", totalCost: 5 }] }];
  const rows = await ask("ZZ_TEMPLATE", FEED, database({ one: ["bom-templates", "update", ...template] }, { ZZ_TEMPLATE: ["bom"] }));
  assert.deepEqual(rows.map((r) => [r.before, r.after]), [template]);
  for (const row of Object.values(await both("files", [null, VIA], []))) assert.deepEqual(row.after, VIA);
});

test("mail follows the reader's own mailboxes; labels are open to every Mail Center reader", needsSqlite, async () => {
  const tables = {
    email_threads: [{ id: "t1", org_id: "hookka", mailbox_address: "One@example.test" }, { id: "t2", org_id: "hookka", mailbox_address: "two@example.test" }],
    email_addresses: [
      { id: "a1", org_id: "hookka", address: "one@example.test", assigned_user_id: "u1", active: 1 },
      { id: "a2", org_id: "hookka", address: "two@example.test", assigned_user_id: "u2", active: 1 },
    ],
  };
  const sent = { subject: "Test", text: "77191", to: ["x@example.test"], ...VIA };
  const see = async (after, id, by, extra = {}) => {
    const { record, feed } = await both("mail-center", [null, after, id, by], [], { id, tables: { ...tables, ...extra } });
    assert.deepEqual(record.after, feed.after);
    return record.after;
  };
  assert.deepEqual(await see(sent, "t1", "u9"), sent);
  assert.deepEqual(await see(sent, "t2", "u9"), VIA);
  assert.deepEqual(await see(sent, "t2", "u1"), sent, "what the reader sent themselves");
  assert.deepEqual(await see(sent, "unknown", "u9"), VIA);
  assert.deepEqual(await see(sent, "t2", "u9", { mail_user_scope: [{ org_id: "hookka", user_id: "u1", level: "company" }] }), sent);
  const label = { name: "Urgent", color: "#B45309", ...VIA };
  assert.deepEqual(await see(label, "l1", "u9"), label);
});

test("a mailbox setting is shown to the Super Admin, and an address also to whoever the address list shows it to", needsSqlite, async () => {
  const tables = {
    email_threads: [{ id: "t2", org_id: "hookka", mailbox_address: "two@example.test" }],
    email_addresses: [
      { id: "a1", org_id: "hookka", address: "One@example.test", assigned_user_id: "u1", active: 1 },
      { id: "a2", org_id: "hookka", address: "two@example.test", assigned_user_id: "u2", active: 1 },
    ],
  };
  const company = { mail_user_scope: [{ org_id: "hookka", user_id: "u1", level: "company" }] };
  const see = async (role, after, id, extra = {}) => {
    const { record, feed } = await both("mail-center", [null, { ...after, ...VIA }, id], [], { id, ...(role && { role }), tables: { ...tables, ...extra } });
    assert.deepEqual(record.after, feed.after);
    return Object.keys(record.after).some((k) => !(k in VIA));
  };
  const address = { assignedUserId: "u3", active: true };
  const access = { addressId: "a2", userId: "u3" };
  const level = { level: "department", userId: "u3" };
  for (const [entry, id] of [[address, "a2"], [access, "(unknown)"], [level, "u3"]]) {
    assert.equal(await see("SUPER_ADMIN", entry, id), true);
    assert.equal(await see("ADMIN", entry, id), false);
    assert.equal(await see(null, entry, id), false);
    assert.equal(await see(null, entry, id, company), entry === address, "the address list is open to the whole-company level, the other two are not");
  }
  for (const role of ["ADMIN", null]) {
    assert.equal(await see(role, address, "a1"), true);
    assert.equal(await see(role, { address: "one@example.test", label: "Sales" }, "(unknown)"), true);
    assert.equal(await see(role, { address: "two@example.test", label: "Sales" }, "(unknown)"), false);
  }
  // A mail stays with its mailbox, for the Super Admin as well.
  assert.equal(await see("SUPER_ADMIN", { subject: "Test", text: "77192" }, "t2"), false);
  assert.equal(await see("SUPER_ADMIN", { assignedToUserId: "u3", status: "closed" }, "t2"), false);
});

test("an amount is told by its name, in every spelling, and other words are left alone", needsSqlite, async () => {
  const plain = { chosen: "y", CHOSEN: "y", Loosen: "y", plateNo: "ZZ 1" };
  const entry = [null, { ...plain, ratePerTripSen: 77301, rate_per_trip_sen: 77302, RATE_PER_TRIP_SEN: 77303, ratepertripsen: 77304, "Rate.amountSen": 77305 }];
  for (const row of Object.values(await both("three-pl-vehicles", entry, []))) assert.deepEqual(row.after, plain);
});

test("a record kept as text follows the same rule inside", needsSqlite, async () => {
  const entry = [
    { config: '{ "legs": [{ "name": "Tall", "priceSen": 77321 }], "note": "x" }' },
    { config: '[{"name":"Low","surchargeSen":77322}]', list: '[ 1, 2 ]', note: "[draft] Tall", broken: '{"name":' },
  ];
  for (const row of Object.values(await both("maintenance-config", entry, []))) {
    assert.deepEqual(row.before, { config: '{"legs":[{"name":"Tall"}],"note":"x"}' });
    assert.deepEqual(row.after, { ...entry[1], config: '[{"name":"Low"}]', broken: "[unreadable]" });
  }
  for (const row of Object.values(await both("maintenance-config", entry, ["product-pricing"]))) assert.deepEqual([row.before, row.after], entry);
});

test("a file's area is read in both spellings", needsSqlite, async () => {
  for (const key of ["resourceType", "resource_type"]) {
    const entry = [null, { filename: "77311.pdf", [key]: "payment_voucher" }];
    for (const row of Object.values(await both("files", entry, []))) assert.equal(row.after, null, key);
    for (const row of Object.values(await both("files", entry, ["accounting"]))) assert.deepEqual(row.after, entry[1], key);
  }
});

test("a record that belongs to one person is shown to that person and to those who run it", needsSqlite, async () => {
  const card = { amountSen: 77201, mode: "SCORE" };
  const seen = async (resource, after, opts, by = "u9") => {
    const { record, feed } = await both(resource, [null, after, opts.id, by], [], opts);
    assert.deepEqual(record.after, feed.after);
    return record.after;
  };
  assert.equal(await seen("kpi", card, { id: "u2" }), null);
  assert.deepEqual(await seen("kpi", card, { id: "u1" }), card);
  assert.deepEqual(await seen("kpi", { userId: "u1", score: 4 }, { id: "k1" }), { userId: "u1", score: 4 });
  assert.equal(await seen("kpi", card, { id: "u2", role: "ADMIN" }), null);
  assert.deepEqual(await seen("kpi", card, { id: "u2", role: "SUPER_ADMIN" }), card);
  const note = { description: "77211" };
  for (const [resource, runs] of [["it-support", ["SUPER_ADMIN"]], ["content-reports", ["SUPER_ADMIN", "ADMIN"]]]) {
    assert.equal(await seen(resource, note, { id: "r1" }), null);
    assert.deepEqual(await seen(resource, note, { id: "r1" }, "u1"), note);
    for (const role of runs) assert.deepEqual(await seen(resource, note, { id: "r1", role }), note);
  }
});

test("a document search counts its pages from what the reader finds", needsSqlite, async () => {
  const entries = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`e${n}`, n % 2
    ? ["fabric-tracking", "update", null, { price: "F-77", reorderPoint: n }, `f${n}`]
    : ["fabric-tracking", "update", null, { supplier: "F-77", reorderPoint: n }, `f${n}`]]));
  const page = async (rights, query) => {
    const role = `ZZ_SEARCH_${rights}`.toUpperCase();
    const r = await reply(role, `${FEED}&document=F-77&${query}`, database(entries, { [role]: ["fabric-tracking", ...rights] }));
    return [r.data.map((x) => x.id).join(), r.hasMore];
  };
  assert.deepEqual(await page([], "limit=1"), ["e6", true]);
  assert.deepEqual(await page([], "limit=1&page=2"), ["e4", true]);
  assert.deepEqual(await page([], "limit=1&page=3"), ["e2", false]);
  assert.deepEqual(await page([], "limit=3"), ["e6,e4,e2", false]);
  assert.deepEqual(await page(["fabrics"], "limit=3"), ["e6,e5,e4", true]);
  assert.deepEqual(await page(["fabrics"], "limit=3&page=2"), ["e3,e2,e1", false]);
  const hidden = Object.fromEntries(Object.entries(entries).filter(([, e]) => e[3].price));
  const none = await reply("ZZ_SEARCH_", `${FEED}&document=F-77&limit=1`, database(hidden, { ZZ_SEARCH_: ["fabric-tracking"] }));
  assert.deepEqual([none.data, none.hasMore], [[], false]);
});

/** The ids of one record's entries a reader opens, or 403. entries: id -> [after, action, by]. */
async function opened(resource, resourceId, entries, role, perms = []) {
  const name = role === "ZZ" ? `ZZ_OPEN_${[resource, ...perms].join("_")}`.toUpperCase() : role;
  const DB = () => database(Object.fromEntries(Object.entries(entries).map(([id, [after, action = "update", by = "u9"]]) => [id, [resource, action, null, after, resourceId, by]])), { [name]: [resource, ...perms] });
  const path = `/?resource=${resource}&resourceId=${encodeURIComponent(resourceId)}`;
  try {
    return (await ask(name, path, DB())).map((r) => r.id).sort().join();
  } catch {
    await reply(name, path, DB(), 403);
    return 403;
  }
}

test("accounts and settings open with the right of their own page", needsSqlite, async () => {
  const one = { a: [["x:read"]] };
  assert.equal(await opened("user-permissions", "u2", one, "SUPER_ADMIN"), "a");
  assert.equal(await opened("user-permissions", "u2", one, "ADMIN"), 403);
  assert.equal(await opened("user-permissions", "u2", one, "ZZ"), 403);
  // User accounts keep the right of their page, users:read.
  for (const role of ["SUPER_ADMIN", "ADMIN", "ZZ"]) assert.equal(await opened("users", "u2", one, role), "a");
  for (const resource of ["auth", "auth-totp", "auth-oauth", "connect-login", "assistant-sql", "assistant-tool", "assistant-attachment"]) {
    assert.equal(await opened(resource, "u2", one, "SUPER_ADMIN"), "a");
    assert.equal(await opened(resource, "u2", one, "ADMIN"), "");
    assert.equal(await opened(resource, "u1", one, "ZZ"), "a", "about oneself");
    assert.equal(await opened(resource, "x1", { a: [{ n: 1 }, "x", "u1"], b: [{ n: 2 }, "x", "u9"] }, "ADMIN"), "a", "one's own");
  }
  for (const [key, right] of [["board_report_2026-01", "accounting"], ["pnl_opening", "accounting"], ["forecast_pnl", "forecasts"], ["cashflow_forecast_2026", "forecasts"]]) {
    assert.equal(await opened("kv-config", key, one, "ZZ"), 403, key);
    assert.equal(await opened("kv-config", key, one, "ZZ", [right]), "a", key);
    assert.equal(await opened("kv-config", key, one, "ADMIN"), "a", key);
  }
  assert.equal(await opened("kv-config", "public_holidays", one, "ZZ"), "a");
});

test("a setting's options stay readable, what they add to the price follows its page", needsSqlite, async () => {
  const value = { legs: [{ name: "Tall", priceSen: 77401 }], note: "x" };
  const text = JSON.stringify(value);
  const read = async (key, perms) => {
    const name = `ZZ_KV_${perms.join("_")}`.toUpperCase();
    const DB = database({ a: ["kv-config", "update", { value: text }, { value: text, legs: value.legs, "legs.0.surchargeSen": 77402 }, key] }, { [name]: ["kv-config", ...perms] });
    return (await ask(name, `/?resource=kv-config&resourceId=${encodeURIComponent(key)}`, DB))[0];
  };
  for (const key of ["variants-config", "variants-config:c1"]) {
    const { before, after } = await read(key, []);
    assert.deepEqual(before, { value: '{"legs":[{"name":"Tall"}],"note":"x"}' });
    assert.deepEqual(after, { value: '{"legs":[{"name":"Tall"}],"note":"x"}', legs: [{ name: "Tall" }] });
    assert.deepEqual((await read(key, ["product-pricing"])).before, { value: text });
  }
  assert.deepEqual((await read("coa_stock_map", [])).before, { value: text });
});

test("the AI connector's entries: its switches for everyone, a person's own for that person, the rest the Super Admin's", needsSqlite, async () => {
  const open = (id, after, role = "ZZ", by) => opened("ai-connector", id, { a: [after, "update", by] }, role);
  for (const id of ["actions", "action:x", "module:grn", "module-high:grn", "switch:mcp_module_grn", "alert-type:late"]) assert.equal(await open(id, { on: true }), "a", id);
  for (const [id, after] of [["u1", { access: true }], ["r1", { request: "u1" }], ["brief:u1", { on: true }], ["alert:late:u1", { on: true }], ["approval:x", { ownerId: "u1" }], ["delegation:x", { ownerId: "u2", delegateId: "u1" }], ["approval:x", { decidedFor: "u1" }]]) {
    assert.equal(await open(id, after), "a", id);
    const other = JSON.parse(JSON.stringify(after).replaceAll('"u1"', '"u3"'));
    assert.equal(await open(id.replace("u1", "u3"), other, "ADMIN"), "", id);
    assert.equal(await open(id.replace("u1", "u3"), other, "SUPER_ADMIN"), "a", id);
  }
  assert.equal(await open("undo:x", { approvalId: "y" }, "ZZ", "u1"), "a", "one's own action");
  assert.equal(await open("u1", { leakCheck: true }), "");
});

test("the agents' entries: how they are set, their runs and their rules, not what the Super Admin's pages hold", needsSqlite, async () => {
  const open = (action, role, perms) => opened("agents", "x1", { a: [{ n: 1 }, action] }, role, perms);
  for (const action of ["pause", "resume", "auto_on", "auto_off", "gate", "phase", "kill-all", "kill-all-off", "run-now", "teach", "teach-retire"]) {
    for (const role of ["ADMIN", "ZZ"]) assert.equal(await open(action, role), "a", `${role} ${action}`);
  }
  for (const action of ["config-approve", "config-reject", "rollback-last-batch"]) {
    for (const role of ["ADMIN", "ZZ"]) assert.equal(await open(action, role), "", `${role} ${action}`);
    assert.equal(await open(action, "SUPER_ADMIN"), "a", action);
  }
  for (const action of ["proposals-approve", "proposals-reject"]) {
    assert.equal(await open(action, "ZZ"), "", action);
    assert.equal(await open(action, "ZZ", ["production-orders"]), "a", action);
  }
});

/** A database that counts the reads of the entries themselves. */
const counted = (DB, seen) => new Proxy(DB, {
  get: (t, k) => (k === "prepare" ? (sql) => (/beforeJson/.test(sql) && seen.push(sql), t.prepare(sql)) : Reflect.get(t, k)),
});
/** n entries, three to one moment; one in five shows the word, the others hold it in a hidden field. */
const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${String((i * 7919) % 100003).padStart(6, "0")}`, ["fabric-tracking", "update", null, i % 5 ? { price: "F-88" } : { supplier: "F-88" }, "f1"]]));
const sameMoments = (DB) => DB.prepare("UPDATE audit_events SET ts = '2026-02-0' || (1 + CAST(substr(id, 5, 1) AS INTEGER) % 3) || 'T04:00:00.000Z'").bind().run();

test("a search goes on from the last entry it read: no entry skipped or repeated when many share a moment", needsSqlite, async () => {
  const DB = database(many(1300), { ZZ_WALK: ["fabric-tracking"] });
  await sameMoments(DB);
  const stored = (await DB.prepare("SELECT id, afterJson FROM audit_events ORDER BY ts DESC, id DESC").bind().all()).results;
  const want = stored.filter((r) => (r.afterJson ?? r.after_json).includes("supplier")).map((r) => r.id);
  for (const limit of [7, 100, 259, 260]) {
    const got = [];
    for (let page = 1, more = true; more; page++) {
      const r = await reply("ZZ_WALK", `${FEED}&document=F-88&limit=${limit}&page=${page}`, DB);
      assert.equal(r.searchStoppedAt, undefined);
      if (r.hasMore) assert.equal(r.data.length, limit);
      got.push(...r.data.map((x) => x.id));
      more = r.hasMore;
    }
    assert.deepEqual(got, want, `limit ${limit}`);
  }
});

test("a search has an upper bound, says where it stopped, and a reader with nothing hidden has one read", needsSqlite, async () => {
  // 21,000 candidates, all in a hidden field, handed over by a stand-in for the entries' own table.
  const batches = [];
  const total = 21_000;
  const db = (role, perms) => {
    const DB = database({ one: ["fabric-tracking", "update", null, { price: "F-88" }] }, { [role]: perms });
    return new Proxy(DB, {
      get: (t, k) => (k !== "prepare" ? Reflect.get(t, k) : (sql) => {
        if (!/beforeJson/.test(sql)) return t.prepare(sql);
        let bound = [];
        return {
          bind(...b) { bound = b; return this; },
          all: async () => {
            assert.doesNotMatch(sql, /OFFSET/);
            const size = bound.at(-1);
            const from = /id < \?/.test(sql) ? total - Number(bound.at(-2)) : 0;
            batches.push(size);
            return { results: Array.from({ length: Math.min(size, total - from) }, (_, i) => ({ id: String(total - from - i - 1).padStart(6, "0"), resource: "fabric-tracking", resourceId: "f1", action: "update", beforeJson: null, afterJson: "{\"price\":\"F-88\"}", ts: "2026-02-05T04:00:00.000Z" })) };
          },
        };
      }),
    });
  };
  const r = await reply("ZZ_BOUND", `${FEED}&document=F-88&limit=100`, db("ZZ_BOUND", ["fabric-tracking"]));
  assert.deepEqual([r.data, r.hasMore, r.searchStoppedAt], [[], false, "2026-02-05T04:00:00.000Z"]);
  assert.deepEqual(batches, Array(40).fill(500));

  const seen = [];
  const DB = database(many(60), { ZZ_OPEN: ["fabric-tracking", "fabrics"] });
  await sameMoments(DB);
  const open = counted(DB, seen);
  const deep = await reply("ZZ_OPEN", `${FEED}&document=F-88&limit=10&page=6`, open);
  assert.deepEqual([deep.data.length, deep.hasMore, seen.length], [10, false, 1]);
});

// Compared with their own routes: these leave out nothing for a reader who may
// open the history. A new module is compared the same way, then gets a rule in
// history-fields.ts or a place here.
// ("meetings" is answered by the IT Hub, so its rule is not in this repo.)
const NOTHING_LEFT_OUT = new Set([
  "accounting", "admin", "announcements", "attendance", "bom-master-templates", "cash-flow",
  "cnc-templates", "component-boms", "consignment-notes", "consignment-orders", "consignments",
  "credit-notes", "customer-crm", "customer-maintenance", "customers", "debit-notes", "delivery-agent",
  "delivery-orders", "delivery-returns", "departments", "doc-import", "drivers", "e-invoices",
  "employee-advances", "equipment", "fg-units", "forecasts", "fx", "goods-in-transit", "grn", "inventory",
  "invoices", "leaves", "lorries", "maintenance-logs", "mdm", "meetings", "mrp",
  "notifications", "order-pieces", "org-chart", "organisations", "outsource-issues", "outsource-piece",
  "packing-lists", "party-aliases", "pay-rules", "payments", "payroll", "payroll-hour-deductions",
  "payslips", "price-history", "product-costing", "production-leadtimes", "purchase-invoices",
  "purchase-orders", "purchase-returns", "qc-inspections", "qc-pending", "qc-templates", "raw-materials",
  "rd-projects", "rd-team-members", "reports", "sales-leads", "sales-orders", "scan-finance", "scan-po",
  "scan-queue", "scan-supplier", "scheduling", "service-cases", "sofa-combos", "stock-adjustments",
  "stock-allocations", "stock-count", "stock-value", "supplier-materials", "supplier-payments", "suppliers",
  "three-pl-drivers", "three-way-match", "users", "warehouse", "wip-times",
  "worker-penalties", "working-hour-entries",
]);
test("every module the AI connector writes under has been compared with its own route", () => {
  const { routes } = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));
  const modules = new Set(routes.filter((r) => r.tier !== "never").map((r) => r.module));
  assert.deepEqual([...modules].filter((m) => (hasFieldRules(m) || hasEntryRule(m)) === NOTHING_LEFT_OUT.has(m)), []);
  assert.deepEqual([...NOTHING_LEFT_OUT].filter((m) => !modules.has(m)), []);
});
