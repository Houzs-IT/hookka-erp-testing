// Finishing a card, broken off at every statement in turn, and then tried again as the
// phone (or the office, or the five-minute job) does it. Whatever broke and wherever:
// in the end every table must hold what an undisturbed run leaves behind.
import assert from "node:assert/strict";
import { all, one, order, T1 } from "../_work-order-db.mjs";
import { onShift, openPackDb, packApp, today } from "../_worker-pack-db.mjs";
import { completePartialScans } from "../../src/api/lib/complete-partial-scans.ts";
import { finishFibreLeft } from "../../src/api/lib/fibre-with-packing.ts";
import { finishOrdersLeft } from "../../src/api/lib/finish-left-orders.ts";
import { runSync } from "./_sync.mjs";

const SOFA = { code: "5531-2A(LHF)", size: "28" };
const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const PILLOW = { code: "5543-LONG PILLOW" };
const YESTERDAY = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);

// --- a line to the database that can break ------------------------------------
const lost = () => Object.assign(new Error("write CONNECTION_CLOSED db:5432"), { code: "CONNECTION_CLOSED" });
const refused = () => Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
/** `refused`: the database refuses statement number `at`, once.
 *  `lost`: statement `at` is carried out, but its answer and everything after it is lost. */
export function breakable(db) {
  const client = db.sql;
  const line = { log: [], mode: null, at: 0, dead: false, wrote: new Set() };
  const step = async (sql, run) => {
    if (line.dead) throw lost();
    line.log.push(sql);
    for (const t of tablesIn(sql)) line.wrote.add(t);
    const now = line.mode && line.log.length === line.at;
    if (now && line.mode === "refused") throw refused();
    const out = await run();
    if (now) { line.dead = true; throw lost(); }
    return out;
  };
  const inside = (tx) => ({
    unsafe: (sql, args) => step(sql, () => tx.unsafe(sql, args)),
    savepoint: (fn) => tx.savepoint((s) => fn(inside(s))),
  });
  db.sql = {
    unsafe: (sql, args) => step(sql, () => client.unsafe(sql, args)),
    begin: async (fn) => {
      if (line.dead) throw lost();
      const out = await client.begin(async (tx) => {
        const answer = await fn(inside(tx));
        // COMMIT is a statement like any other: refused, nothing of it is kept.
        line.log.push("COMMIT");
        if (line.mode === "refused" && line.log.length === line.at) throw refused();
        return answer;
      });
      if (line.mode === "lost" && line.log.length === line.at) { line.dead = true; throw lost(); }
      return out;
    },
  };
  line.reset = (mode = null, at = 0) => Object.assign(line, { log: [], mode, at, dead: false });
  return line;
}

// --- the factory ---------------------------------------------------------------
export function openFactory() {
  const db = openPackDb();
  db.raw.exec("INSERT INTO rack_locations (id, rack, position) VALUES ('floor', 'Floor', '1')");
  db.raw.exec("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm9', 'STUFF', 'Stuff', 'S.FIBRE', 'KG', 90000, 'ACTIVE', 1)");
  db.raw.exec("INSERT INTO rm_batches (id, rm_id, source, received_date, original_qty, remaining_qty, unit_cost_sen, created_at) VALUES ('b8', 'rm9', 'OPENING', '2026-01-01', 3, 3, 40, ''), ('b9', 'rm9', 'OPENING', '2026-01-02', 80000, 80000, 50, '')");
  // Every step takes a material of its own.
  for (const { id, w } of all(db, "SELECT id, wip_components AS w FROM bom_templates WHERE product_code IN (?, ?, ?)", SOFA.code, BED.code, PILLOW.code)) {
    const tree = JSON.parse(w);
    const walk = (n) => {
      if (n.processes.length) n.materials = [{ code: "STUFF", name: "Stuff", inventoryCode: "STUFF", qty: 1 }];
      n.children.forEach(walk);
    };
    tree.forEach(walk);
    db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(tree), id);
  }
  return db;
}
export const cardOf = (db, po, dept, type) =>
  one(db, `SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = ? ${type ? `AND wip_type = '${type}'` : ""} ORDER BY id LIMIT 1`, po, dept);
/** Everything on the order is done since yesterday, but the cards of these departments. */
export async function doneBut(db, id, items, open) {
  const pos = await order(db, id, "2027-01-01", [].concat(items));
  for (const po of pos) {
    db.raw.prepare(`UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code NOT IN (${open.map(() => "?").join(", ")})`).run(YESTERDAY, po, ...open);
  }
  return pos;
}
const phone = (db, po, route, body, how) => packApp(db, how)("POST", `/api/production-orders/${po}/${route}`, { workerId: "w1", ...body }, T1);

/** Several cards on one sticker are read in no fixed order, and the first takes what is
 *  left of the oldest batch: the totals are the same, the rows are not. */
const oneBatch = (db) => db.raw.exec("DELETE FROM rm_batches WHERE id = 'b8'");

/** Every way a card is finished. `prepare` answers how it is done; it is done again
 *  as long as it answers 500 or more. */
export const WAYS = {
  "a schedule barcode": async (db) => {
    const [po] = await doneBut(db, "o1", SOFA, ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "UPHOLSTERY", "PACKING"]);
    onShift(db, "w1", "WOOD_CUT");
    const card = cardOf(db, po, "WOOD_CUT");
    return { cards: [card.id], go: () => phone(db, po, "scan-complete", { jobCardId: card.id, completeWholeCard: true }) };
  },
  "the Packing sticker that finishes the order, its Fibre with it": async (db) => {
    const [po] = await doneBut(db, "o1", SOFA, ["FIBRE", "PACKING"]);
    onShift(db, "w1", "PACKING");
    const cards = [cardOf(db, po, "PACKING").id, cardOf(db, po, "FIBRE").id];
    return { cards, go: () => phone(db, po, "scan-complete", { jobCardId: cards[0] }) };
  },
  "Foam Bonding, with its cutting": async (db) => {
    const [po] = await doneBut(db, "o1", SOFA, ["FOAM_CUTTING", "FOAM", "UPHOLSTERY", "PACKING"]);
    onShift(db, "w1", "FOAM");
    const cards = ["FOAM", "FOAM_CUTTING"].map((d) => cardOf(db, po, d, "SOFA_ARMREST").id);
    return { cards, go: () => phone(db, po, "scan-complete", { jobCardId: cards[0] }) };
  },
  "the sticker of a whole department": async (db) => {
    const [po] = await doneBut(db, "o1", BED, ["FAB_CUT", "FAB_SEW", "FOAM", "UPHOLSTERY", "PACKING"]);
    onShift(db, "w1", "FAB_CUT");
    const cards = all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'FAB_CUT'", po).map((r) => r.id);
    return { cards, go: () => phone(db, po, "scan-complete-dept", { deptCode: "FAB_CUT" }) };
  },
  "the sewing sticker": async (db) => {
    const [po] = await doneBut(db, "o1", SOFA, ["FAB_SEW", "FIBRE", "UPHOLSTERY", "PACKING"]);
    db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW' WHERE id = 'w1'");
    onShift(db, "w1", "FAB_SEW");
    oneBatch(db);
    const cards = all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'FAB_SEW'", po).map((r) => r.id);
    return { cards, go: () => phone(db, po, "scan-complete-shared", {}) };
  },
  "the sewing sticker, its material in two batches": async (db) => {
    const [po] = await doneBut(db, "o1", SOFA, ["FAB_SEW", "FIBRE", "UPHOLSTERY", "PACKING"]);
    db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW' WHERE id = 'w1'");
    onShift(db, "w1", "FAB_SEW");
    const cards = all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'FAB_SEW'", po).map((r) => r.id);
    return { cards, turned: true, go: () => phone(db, po, "scan-complete-shared", {}) };
  },
  "the upholstery sticker of the last part": async (db) => {
    const [po] = await doneBut(db, "o1", BED, ["UPHOLSTERY"]);
    db.raw.exec("UPDATE workers SET department_code = 'UPHOLSTERY' WHERE id = 'w1'");
    onShift(db, "w1", "UPHOLSTERY");
    const last = cardOf(db, po, "UPHOLSTERY", "DIVAN");
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code = 'UPHOLSTERY' AND id <> ?").run(YESTERDAY, po, last.id);
    return { cards: [last.id], go: () => phone(db, po, "scan-complete-shared", { wipKey: last.wip_key, pieceNo: 1 }) };
  },
  "the carton of pillows": async (db) => {
    const pos = await doneBut(db, "o1", [PILLOW, PILLOW], ["PACKING"]);
    onShift(db, "w1", "PACKING");
    oneBatch(db);
    const cards = pos.map((po) => cardOf(db, po, "PACKING").id);
    return { cards, go: () => phone(db, pos[0], "scan-complete", { jobCardId: cards[0] }) };
  },
  "one date typed in the office": async (db) => {
    const [po] = await doneBut(db, "o1", BED, ["UPHOLSTERY"]);
    const last = cardOf(db, po, "UPHOLSTERY", "DIVAN");
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code = 'UPHOLSTERY' AND id <> ?").run(YESTERDAY, po, last.id);
    return { cards: [last.id], go: () => packApp(db)("PATCH", `/api/production-orders/${po}`, { jobCardId: last.id, status: "COMPLETED", completedDate: today(), pic1Id: "w1" }) };
  },
  "the clean-up of a half scanned card": async (db) => {
    const [po] = await doneBut(db, "o1", BED, ["UPHOLSTERY"]);
    const last = cardOf(db, po, "UPHOLSTERY", "DIVAN");
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code = 'UPHOLSTERY' AND id <> ?").run(YESTERDAY, po, last.id);
    db.raw.prepare("DELETE FROM piece_pics WHERE job_card_id = ?").run(last.id);
    db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, completed_at, last_scan_at) VALUES (?, 1, 'w1', 'Ali', ?, ?)").run(last.id, `${today()}T01:00:00Z`, `${today()}T01:00:00Z`);
    return { cards: [last.id], go: () => completePartialScans(db, "hookka", true).then(() => ({ status: 200 }), (e) => ({ status: 503, body: String(e) })) };
  },
};

/** The same once more, now scanned on the worker's own phone: those cards are saved in
 *  one go (lib/scan-together.ts), the office's one by one. */
for (const [way, route, body] of [
  ["a schedule barcode", "scan-complete", (card) => ({ jobCardId: card.id, completeWholeCard: true })],
  ["the sticker of a whole department", "scan-complete-dept", { deptCode: "FAB_CUT" }],
  ["the sewing sticker", "scan-complete-shared", {}],
  ["the sewing sticker, its material in two batches", "scan-complete-shared", {}],
  ["the upholstery sticker of the last part", "scan-complete-shared", (card) => ({ wipKey: card.wip_key, pieceNo: 1 })],
]) {
  WAYS[`${way}, on their phone`] = async (db) => {
    const made = await WAYS[way](db);
    const card = one(db, "SELECT * FROM job_cards WHERE id = ?", made.cards[0]);
    return { ...made, go: () => phone(db, card.production_order_id, route, typeof body === "function" ? body(card) : body, { workerOnly: true }) };
  };
}

// --- what the tables hold --------------------------------------------------------
/** Not part of the work: the change log of requests, and versions that only have to go up. */
const ASIDE = /^(audit_events|audit_dlq|worker_pack_version|worker_tokens|\w*snapshot\w*|worker_pack)$/;
const tablesIn = (sql) => [...sql.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+"?([a-z_]+)"?/gi)].map((m) => m[1].toLowerCase());
/** The carton of several orders stands on the Floor once, in the name of whichever order came first. */
const boxless = (table, rows) => (table === "rack_items" ? rows.map((r) => ({ ...r, production_order_id: null })) : rows);
const rowsOf = (db, tables) =>
  runSync(db.database, tables.map((t) => `SELECT '${t}' AS name, json_agg(x)::text AS rows FROM ${t} x`).join(" UNION ALL "))
    .results.filter((r) => r.rows).map((r) => [r.name, boxless(r.name, JSON.parse(r.rows))]);

/** What these tables hold now, without what is not part of the work. */
export const tablesNow = (db, tables) => Object.fromEntries(rowsOf(db, tables.filter((t) => !ASIDE.test(t))));

/** The material taken, per batch: the same whichever card came first, as the single rows are not. */
const perBatch = (tables) => {
  const { cost_ledger = [], ...rest } = tables;
  const taken = {};
  for (const r of cost_ledger.filter((x) => x.type === "RM_ISSUE")) {
    const sum = (taken[r.batch_id] ??= { batch_id: r.batch_id, qty: 0, cost: 0 });
    sum.qty += Number(r.qty);
    sum.cost += Number(r.total_cost_sen);
  }
  const others = cost_ledger.filter((x) => x.type !== "RM_ISSUE");
  return { ...rest, ...(others.length > 0 && { cost_ledger: others }), taken: Object.values(taken) };
};

/** Keeps a copy of every table; `restore` puts back those something wrote to. */
export function keep(db, line) {
  const tables = all(db, "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'").map((r) => r.t).filter((t) => !t.startsWith("hk_was_"));
  runSync(db.database, `CREATE SCHEMA keep; ${tables.map((t) => `CREATE TABLE keep.${t} AS TABLE public.${t}`).join("; ")}`);
  /** The tables something wrote to; the others are as they were. */
  const wrote = () => tables.filter((t) => line.wrote.has(t));
  const restore = () => runSync(db.database, wrote().map((t) => `DELETE FROM ${t}; INSERT INTO ${t} SELECT * FROM keep.${t}`).join("; "));
  return { restore, wrote };
}

/** Saved, or "you did this one already" (the second try of a scan whose answer was lost). */
const done = ({ status, body }) => status === 200 || /^ALREADY_PIC[12]$/.test(body?.code);

/** Runs one way of finishing a card, undisturbed and broken at every statement after
 *  the first write. */
export async function everyBreak(way, { modes = ["refused", "lost"], jobs = true, every = 1 } = {}) {
  const db = openFactory();
  // `turned`: the table hands out the cards now in one order, now in the other.
  const { cards, go, turned } = await WAYS[way](db);
  const line = breakable(db);
  /** The jobs that run every five minutes. */
  const later = async () => {
    if (!jobs) return;
    await finishFibreLeft(db);
    await finishOrdersLeft(db);
  };
  const { restore: putBack, wrote } = keep(db, line);
  let runs = 0;
  const restore = () => {
    putBack();
    if (turned) runSync(db.database, `TRUNCATE job_cards; INSERT INTO job_cards SELECT * FROM keep.job_cards ORDER BY id ${runs++ % 2 ? "DESC" : "ASC"}`);
  };
  const look = () => {
    const tables = Object.fromEntries(rowsOf(db, wrote().filter((t) => !ASIDE.test(t))));
    return turned ? perBatch(tables) : tables;
  };
  const undisturbed = async () => {
    line.reset();
    const answer = await go();
    assert.equal(answer.status, 200, JSON.stringify(answer.body)?.slice(0, 900));
    const log = line.log.slice();
    await later();
    return { log, state: look() };
  };
  // Once before all, so what a new server sets up is there; twice to see what differs by itself.
  await undisturbed();
  restore();
  const one1 = await undisturbed();
  restore();
  const { log, state } = await undisturbed();
  const column = (rows, c) => rows.map((r) => JSON.stringify(r[c])).sort().join();
  // A column that differs between two undisturbed runs is a time or a random id.
  const same = Object.fromEntries(Object.entries(state).map(([t, rows]) => [t, Object.keys(rows[0]).filter((c) => column(rows, c) === column(one1.state[t] ?? [], c))]));
  const plain = (s) => Object.fromEntries(Object.entries(s).map(([t, rows]) => [t, rows.map((r) => JSON.stringify((same[t] ?? Object.keys(r)).map((c) => [c, r[c]]))).sort()]));
  const want = plain(state);
  assert.deepEqual(plain(one1.state), want);

  // Packing has no minutes of its own, so no labour.
  const paid = cards.filter((id) => state.labor_post_marks?.some((m) => m.job_card_id === id));
  const firstWrite = log.findIndex((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q)) + 1;
  const began = Date.now();
  const wrong = [];
  // What breaks here is meant to: hundreds of times, each with its log lines.
  const { error, warn } = console;
  console.error = console.warn = () => {};
  let broken = 0;
  for (const mode of modes) {
    for (let at = firstWrite; at <= log.length; at += every) {
      restore();
      line.reset(mode, at);
      const first = await go();
      if (first.status >= 500) broken++;
      line.reset();
      // A card that is done has its labour, whatever happens next.
      const half = paid.filter((id) => one(db, "SELECT status FROM job_cards WHERE id = ?", id).status === "COMPLETED" && all(db, "SELECT 1 AS x FROM labor_post_marks WHERE job_card_id = ?", id).length === 0);
      let last = first;
      for (let again = 0; last.status >= 500 && again < 3; again++) last = await go();
      await later();
      const got = plain(look());
      const off = Object.keys({ ...want, ...got }).filter((t) => JSON.stringify(got[t]) !== JSON.stringify(want[t]));
      if (off.length || half.length || !done(last) || (first.status >= 500 && first.status !== 503)) {
        const differ = (a, b) => (a ?? []).filter((r) => !(b ?? []).includes(r)).slice(0, 2);
        wrong.push({
          mode, at: `${at} of ${log.length}`, statement: log[at - 1].replace(/\s+/g, " ").slice(0, 110), answered: [first.status, last.status],
          half: half.length, off: off.map((t) => ({ [t]: { got: differ(got[t], want[t]), want: differ(want[t], got[t]) } })),
        });
      }
    }
  }
  Object.assign(console, { error, warn });
  console.log(way, log.length - firstWrite + 1, Date.now() - began);
  return { wrong, broken, statements: log.length - firstWrite + 1, state };
}
