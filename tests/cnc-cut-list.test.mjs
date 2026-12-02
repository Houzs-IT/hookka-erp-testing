// ---------------------------------------------------------------------------
// cnc-cut-list.test.mjs — HK-0036 CNC cutting on the Fab Cut Print Schedule.
//
// Seams (HK-0036 rework note, rounds 11-16, 2026-11-30):
//   1. parseMetresFromName — the trailing "NNMTR" the ETMark operator types
//      into a .plt file name is the fabric metres used.
//   2. groupForCutting / layoutFor (Print Schedule "Group by colour" and the
//      Layout / Metres columns) — one block = one nesting job: BEDFRAME by
//      colour, SOFA by model + colour, due date ascending in a block.
//   3. fabCutCardIds / listCutMarkers — a bedframe .plt is attached to the
//      cards the user ticked, and only to this org's Fab Cut cards.
// All fixtures are made up (the repo is public).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";

const { parseMetresFromName, stripMetresSuffix, ensureCutListTables, fabCutCardIds, listCutMarkers, listPltLayouts } =
  await import("../src/api/lib/cnc-cut-list.ts");
const { groupForCutting, layoutFor, groupMarkers } = await import("../src/pages/production/cut-groups.ts");

// ── 1. NNMTR parser ─────────────────────────────────────────────────────────
test("metres come from the trailing NNMTR in the file name", () => {
  assert.equal(parseMetresFromName("(B) DEMO-01 13-11 46MTR.plt"), 46);
  assert.equal(parseMetresFromName("9999 2S 10MTR.plt"), 10);
  assert.equal(parseMetresFromName("9999 2S 12.5mtr.PLT"), 12.5);
  assert.equal(parseMetresFromName("9999 2S 8 MTR.plt"), 8);
  assert.equal(parseMetresFromName("9999 2S 30MTR"), 30);
});

test("no trailing NNMTR → blank (null), never a guess", () => {
  assert.equal(parseMetresFromName("9999 2S.plt"), null);
  assert.equal(parseMetresFromName("46MTR copy.plt"), null);
  assert.equal(parseMetresFromName("MTR.plt"), null);
  assert.equal(parseMetresFromName(""), null);
});

test("stripping NNMTR lets a sofa .plt join its template row by name", () => {
  assert.equal(stripMetresSuffix("9999 2S 30' 12MTR"), "9999 2S 30'");
  assert.equal(stripMetresSuffix("9999 2S 8.5 MTR"), "9999 2S");
  assert.equal(stripMetresSuffix("9999 2S"), "9999 2S");
});

// ── 2. Print Schedule grouping + layout columns ─────────────────────────────
const row = (o) => ({
  jobCardId: o.id,
  category: o.cat,
  model: o.model ?? "",
  productCode: o.code ?? o.model ?? "",
  size: o.size ?? "",
  colour: o.fab ?? "",
  dueDate: o.due ?? "",
  soId: o.so ?? o.id,
});

test("one block per nesting job: bedframe by colour, sofa by model + colour", () => {
  const groups = groupForCutting([
    row({ id: "a", cat: "BEDFRAME", fab: "FAB-RED", model: "B100" }),
    row({ id: "e", cat: "SOFA", fab: "FAB-BLUE", model: "S500" }),
    row({ id: "b", cat: "BEDFRAME", fab: "FAB-RED", model: "B200" }),
    row({ id: "c", cat: "SOFA", fab: "FAB-RED", model: "S500" }),
    row({ id: "d", cat: "SOFA", fab: "FAB-RED", model: "S600" }),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.label, g.rows.map((r) => r.jobCardId).join("")]),
    [
      ["BEDFRAME · FAB-RED", "ab"],
      ["SOFA · S500 · FAB-BLUE", "e"],
      ["SOFA · S500 · FAB-RED", "c"],
      ["SOFA · S600 · FAB-RED", "d"],
    ],
  );
});

test("rows sort by due date inside a block; undated rows go last", () => {
  const [g] = groupForCutting([
    row({ id: "late", cat: "BEDFRAME", fab: "F1", due: "2026-12-05" }),
    row({ id: "none", cat: "BEDFRAME", fab: "F1", due: "" }),
    row({ id: "early", cat: "BEDFRAME", fab: "F1", due: "2026-12-01" }),
  ]);
  assert.deepEqual(g.rows.map((r) => r.jobCardId), ["early", "late", "none"]);
});

test("a sofa row shows its library layout (product + size) and metres as written", () => {
  const layouts = [{ productCode: "S500-2A", sizeLabel: "2 S", name: "S500 2S", metres: 10 }];
  const r1 = row({ id: "s1", cat: "SOFA", model: "S500", code: "S500-2A", size: "2S" });
  const r2 = row({ id: "s2", cat: "SOFA", model: "S500", code: "S500-2A", size: "3S" });
  assert.deepEqual(layoutFor(r1, layouts, []), { name: "S500 2S", metres: 10 });
  assert.equal(layoutFor(r2, layouts, []), null);
});

test("a bedframe row shows the .plt attached to it; metres stay on the block", () => {
  const markers = [{ id: "m1", fileName: "(B) DEMO 46MTR.plt", metres: 46, jobCardIds: ["b1", "b2"] }];
  const b1 = row({ id: "b1", cat: "BEDFRAME", fab: "F1" });
  const b3 = row({ id: "b3", cat: "BEDFRAME", fab: "F1" });
  assert.deepEqual(layoutFor(b1, [], markers), { name: "(B) DEMO 46MTR.plt", metres: null });
  assert.equal(layoutFor(b3, [], markers), null);
  assert.deepEqual(groupMarkers([b1, b3], markers), { names: ["(B) DEMO 46MTR.plt"], metres: 46 });
  assert.deepEqual(groupMarkers([b3], markers), { names: [], metres: null });
});

// ── 3. .plt marker cards + layouts (node:sqlite) ────────────────────────────
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* older Node */
}
const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const toCamel = (s) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
const camelRow = (r) => (r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [toCamel(k), v])) : null);

async function freshDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE job_cards (id TEXT PRIMARY KEY, org_id TEXT, department_code TEXT);
    CREATE TABLE cnc_templates (id TEXT PRIMARY KEY, org_id TEXT, product_code TEXT,
      size_label TEXT, display_name TEXT, plt_key TEXT, plt_metres REAL);
    INSERT INTO job_cards VALUES ('c1','org1','FAB_CUT'), ('c2','org1','FAB_CUT'),
      ('c3','org1','FAB_SEW'), ('c4','org2','FAB_CUT');
  `);
  const stmt = (sql) => {
    let bound = [];
    const api = {
      bind(...a) {
        bound = a;
        return api;
      },
      async first() {
        return camelRow(db.prepare(sql).get(...bound));
      },
      async all() {
        return { results: db.prepare(sql).all(...bound).map(camelRow) };
      },
      async run() {
        db.prepare(sql).run(...bound);
        return {};
      },
    };
    return api;
  };
  const wrapped = { raw: db, prepare: (sql) => stmt(sql) };
  await ensureCutListTables(wrapped);
  return wrapped;
}

test("a .plt attaches only to this org's Fab Cut cards", needsSqlite, async () => {
  const db = await freshDb();
  assert.deepEqual((await fabCutCardIds(db, "org1", ["c1", "c2", "c3", "c4", "nope"])).sort(), ["c1", "c2"]);
  assert.deepEqual(await fabCutCardIds(db, "org1", []), []);
});

test("markers list back with their cards, newest first, per org", needsSqlite, async () => {
  const db = await freshDb();
  const ins = db.raw.prepare(
    `INSERT INTO cnc_plt_markers (id, org_id, sent_at, colour, job_card_ids, file_name, storage_key,
       metres, size_bytes, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  ins.run("m1", "org1", "2026-11-30T01:00:00Z", "F1", '["c1","c2"]', "a 46MTR.plt", "k1", 46, "2026-11-30T02:00:00Z");
  ins.run("m2", "org1", "2026-11-30T01:00:00Z", "F2", '["c3"]', "b.plt", "k2", null, "2026-11-30T03:00:00Z");
  ins.run("m3", "org2", "2026-11-30T01:00:00Z", "F1", '["c4"]', "c.plt", "k3", 5, "2026-11-30T04:00:00Z");
  const list = await listCutMarkers(db, "org1");
  assert.deepEqual(
    list.map((m) => [m.id, m.colour, m.jobCardIds, m.metres]),
    [
      ["m2", "F2", ["c3"], null],
      ["m1", "F1", ["c1", "c2"], 46],
    ],
  );
  assert.equal("storageKey" in list[0], false, "storage keys never go to the client");
});

test("sofa layouts are the library templates that carry a .plt", needsSqlite, async () => {
  const db = await freshDb();
  db.raw.exec(`INSERT INTO cnc_templates VALUES
    ('t1','org1','S500','2S','S500 2S','cnc-templates/S500/x.plt',10),
    ('t2','org1','S500','3S','S500 3S','',NULL),
    ('t3','org2','S500','2S','other','k',3)`);
  assert.deepEqual(await listPltLayouts(db, "org1"), [
    { productCode: "S500", sizeLabel: "2S", name: "S500 2S", metres: 10 },
  ]);
});

test("a downloaded .plt keeps its uploaded name, not the marker id", async () => {
  const { withDownloadName } = await import("../src/api/lib/supabase-storage.ts");
  assert.equal(
    withDownloadName("https://x/object/sign/b/k?token=t", "(B) DEMO 46MTR.plt"),
    "https://x/object/sign/b/k?token=t&download=(B)%20DEMO%2046MTR.plt",
  );
  assert.equal(withDownloadName("https://x/k", ""), "https://x/k?download=download");
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/api/routes/cnc-cut-list.ts", import.meta.url), "utf8");
  assert.match(src, /c\.redirect\(withDownloadName\(url, m\.fileName\), 302\)/);
  const tpl = readFileSync(new URL("../src/api/routes/cnc-templates.ts", import.meta.url), "utf8");
  assert.match(tpl, /c\.redirect\(withDownloadName\(url, filename\), 302\)/, "template library downloads keep their name too");
});
