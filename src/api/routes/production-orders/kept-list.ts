// ---------------------------------------------------------------------------
// kept-list.ts: the stored copy of GET /api/production-orders, renewed order by order.
//
// One scan changes one order. Yet after every scan each open sheet was read, built and
// stored again as a whole: 2,000 orders, 40,000 cards, 14 MB, 3 to 5 seconds. The copy
// now carries a mark per order. A renewal asks the database for the marks (one
// statement), reads only the orders whose mark moved, and cuts the others out of the
// old copy byte for byte.
//
// A mark is made of `xmin`, Postgres' own stamp of a row's last change, of every row an
// order is shown from: the order, its cards, their pieces, its sales or consignment
// order, the other sofas of its set. It moves with every write, so no writer can be
// forgotten. What the order's own rows do not tell is in `common` (lead times, BOMs) or
// in the text of its dead stock marks. tests/pg/kept-list.test.mjs compares a renewed
// copy with one built from scratch, and fails when a build reads a table not covered here.
//
// If the marks cannot be read, the list is built whole and kept without them.
//
// A release may write a line differently. A copy from another release is therefore built
// whole behind the first answer, and one whose lines have other fields is not used at all.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../../worker";
import { PLANNING_PARTS, PLANNING_WORDS, packOrder, type PlanningPart } from "../../../lib/planning-list";
import { BUILD_COMMIT } from "../../build-stamp";
import { freshReads } from "../../lib/db-reads";
import { fetchBomWipComponentsByCode, fetchSofaSiblingsByGroupKey } from "../../lib/fabric-usage";
import { loadLeadTimes, type LeadTimeMap } from "../../lib/lead-times";
import { poListCacheVersion, predatesOwnPoWrite } from "../../lib/po-list-cache";
import { claimRefresh } from "../../lib/snapshot";
import { loadSpareLook, spareTexts, type SpareLook } from "../../lib/spare-wip-hooks";
import {
  attachCustomerSO, buildPoListBodyKey, deptCardNarrow, fetchPiecesDoneByOrders, groupJobCardsByPoId,
  poListBodyHash, poListBodyResponse, poListUnchanged, poListWhere, rowToMinimalPO, slimJobCardsToPlanningLite,
  type JobCardRow, type PoListFilter, type ProductionOrderRow,
} from "./_helpers";

/** Which list: `cards` false = orders only, `lite` = Planning's twelve fields per card,
 *  `planning` = only what one of its tabs reads (src/lib/planning-list.ts; comes with `lite`). */
export type KeptShape = { filter: PoListFilter; cards: boolean; lite: boolean; planning?: PlanningPart | null };

/** Stands behind the body in the stored value. `ends[i]` = where order i ends in the body. */
type Index = { ids: string[]; marks: string[]; ends: number[]; common: string; builtAt: number };
/** v = list version and at = time it was last compared with the database, c = release that
 *  built it whole, f = the fields of its lines, n = length of the body before gzip, h = its hash. */
type Meta = { v: string; at: number; c: string; f: string; n: number; h: string };
type Kept = { body: Uint8Array; index: Index | null; meta: Meta };

/** A copy compared with the database longer ago than this is never shown as it is. */
const SHOWN_FOR_MS = 300_000;
/** An order's line is carried over for an hour at most, then the list is built whole. */
const CARRIED_FOR_MS = 3_600_000;
const KEPT_FOR_S = 3 * 86_400; // over a weekend
const FEW_ORDERS = 300;

/** Raise it when attachCustomerSO puts a new field on a line: `fieldsOf` sees rowToMinimalPO's only. */
const LINE_SHAPE = "v5";

const HEAD = '{"success":true,"data":[';
const enc = new TextEncoder();

/** Metres are shown on Fab Cut cards: on the Fab Cut sheet and the Overview only. */
const showsMetres = ({ filter, cards, lite }: KeptShape) => cards && !lite && (!filter.deptFilter || filter.deptFilter === "FAB_CUT");

/** The fields this release writes, as a hash: a page that reads a new one must not be handed
 *  lines without it (BUG-2026-09-23-196). */
const fieldsOf = ({ filter, cards, lite, planning }: KeptShape): Promise<string> => {
  if (planning) return poListBodyHash(LINE_SHAPE + JSON.stringify([planning, PLANNING_PARTS[planning], PLANNING_WORDS]));
  const filled = (departmentCode: string) => new Proxy({}, { get: (_, key) => (key === "departmentCode" ? departmentCode : "") });
  const dept = filter.deptFilter ?? null;
  const cardsOfBoth = cards ? [filled(dept ?? "any"), filled("another")] : [];
  const line = rowToMinimalPO(
    filled("") as ProductionOrderRow, [], undefined, null, null, null, null, dept, null, new Map([["", cardsOfBoth as JobCardRow[]]]),
  );
  if (lite) slimJobCardsToPlanningLite([line]);
  return poListBodyHash(LINE_SHAPE + JSON.stringify(line));
};

const stamp = (row: string) => `bit_xor(hashtextextended(${row}.id || ':' || ${row}.xmin::text, 0))`;
const setOf = (row: string) => `COALESCE(NULLIF(${row}.salesOrderId, ''), ${row}.consignmentOrderId)`;
const setNoOf = (row: string) => `COALESCE(NULLIF(${row}.companySOId, ''), ${row}.companyCOId)`;

/** The orders of the list, in its order, each with its mark. */
export function keptMarksSql(orgId: string, shape: KeptShape): { sql: string; binds: unknown[] } {
  const { filter, cards, lite } = shape;
  const { poWhereSql, poWhereBinds } = poListWhere(orgId, filter);
  const dept = filter.deptFilter ?? null;
  const parts: { name: string; sql: string; on: string }[] = [];
  /** Every sofa of the sets these orders belong to. */
  const sofas = (name: string, key: (row: string) => string) => parts.push({
    name,
    sql: `SELECT ${key("po")} AS k, ${stamp("po")} AS m FROM production_orders po
           WHERE po.itemCategory = 'SOFA' AND ${key("po")} IN (SELECT ${key("o")} FROM o WHERE o.itemCategory = 'SOFA') GROUP BY 1`,
    on: `o.itemCategory = 'SOFA' AND ${name}.k = ${key("o")}`,
  });
  sofas("s", setOf);
  if (cards) {
    parts.push({
      name: "c",
      sql: `SELECT jc.productionOrderId AS k, ${stamp("jc")} AS m FROM job_cards jc JOIN o ON o.id = jc.productionOrderId GROUP BY 1`,
      on: "c.k = o.id",
    });
  }
  if (cards && !lite) {
    parts.push({
      name: "p",
      sql: `SELECT jc.productionOrderId AS k, ${stamp("pp")} AS m FROM piece_pics pp JOIN job_cards jc ON jc.id = pp.jobCardId
              JOIN o ON o.id = jc.productionOrderId${dept ? " WHERE jc.departmentCode = ?" : ""} GROUP BY 1`,
      on: "p.k = o.id",
    });
  }
  if (showsMetres(shape)) sofas("g", setNoOf);
  return {
    sql: `WITH o AS MATERIALIZED (
        SELECT id, xmin::text AS x, salesOrderId, consignmentOrderId, companySOId, companyCOId, itemCategory, created_at
          FROM production_orders WHERE ${poWhereSql}),
      ${parts.map((p) => `${p.name} AS (${p.sql})`).join(",\n      ")}
      SELECT o.id, hashtextextended(concat(o.x, ':', so.xmin::text, ':', co.xmin::text${parts.map((p) => `, ':', ${p.name}.m`).join("")}), 0)::text AS mark
        FROM o LEFT JOIN sales_orders so ON so.id = o.salesOrderId LEFT JOIN consignment_orders co ON co.id = o.consignmentOrderId
        ${parts.map((p) => `LEFT JOIN ${p.name} ON ${p.on}`).join("\n        ")}
       ORDER BY o.created_at DESC, o.id DESC`,
    binds: [...poWhereBinds, ...(cards && !lite && dept ? [dept] : [])],
  };
}

/** Everything the lines are built from that is not read order by order. */
type Shared = { leadTimes: LeadTimeMap | null; spare: SpareLook | null };
type State = Shared & { ids: string[]; marks: string[] | null; common: string };

async function readState(db: D1Database, orgId: string, shape: KeptShape): Promise<State> {
  const full = shape.cards && !shape.lite;
  const { sql, binds } = keptMarksSql(orgId, shape);
  const [rows, boms, leadTimes, spare] = await Promise.all([
    db.prepare(sql).bind(...binds).all<{ id: string; mark: string }>().then((r) => r.results ?? [], (err) => {
      console.error("[kept list] the marks could not be read, building the whole list", err);
      return null;
    }),
    showsMetres(shape)
      ? db.prepare(`SELECT ${stamp("bt")}::text AS mark FROM bom_templates bt`).first<{ mark: string | null }>().catch(() => null)
      : null,
    full ? loadLeadTimes(db).catch(() => null) : null,
    full
      ? loadSpareLook(db, (marks) => [...marks.values()]).catch((err) => {
          console.error("[spare-wip] marks could not be read", err);
          return null;
        })
      : null,
  ]);
  const common = JSON.stringify([boms?.mark ?? null, leadTimes]);
  if (rows) {
    const texts = spare ? spareTexts(spare) : new Map<string, string>();
    return { ids: rows.map((r) => r.id), marks: rows.map((r) => `${r.mark}${texts.get(r.id) ?? ""}`), common, leadTimes, spare };
  }
  const { poWhereSql, poWhereBinds } = poListWhere(orgId, shape.filter);
  const ids = await db
    .prepare(`SELECT id FROM production_orders WHERE ${poWhereSql} ORDER BY created_at DESC, id DESC`)
    .bind(...poWhereBinds)
    .all<{ id: string }>();
  return { ids: (ids.results ?? []).map((r) => r.id), marks: null, common, leadTimes, spare };
}

/** What PLANNING_PARTS reads of a card, and what its cards are put in order by. */
const PLANNING_CARD_COLUMNS =
  "id, productionOrderId, sequence, wipKey, departmentCode, status, dueDate, completedDate, estMinutes, wipQty, wipLabel, pic1Id, pic1Name, pic2Id, pic2Name";

/** Hands over the line of each of these orders as the list sends it. An order that is gone has none. */
async function readOrders(
  db: D1Database, orgId: string, shape: KeptShape, ids: string[], shared: Shared, take: (id: string, line: Uint8Array) => void,
): Promise<void> {
  const { filter, cards, lite, planning } = shape;
  const dept = filter.deptFilter ?? null;
  const narrow = planning && dept ? { sql: " AND jc.departmentCode = ?", binds: [dept] } : deptCardNarrow(dept);
  const metres = async (rows: ProductionOrderRow[]) => {
    const few = ids.length <= FEW_ORDERS;
    const sofas = rows.filter((r) => r.itemCategory === "SOFA");
    const siblings = await fetchSofaSiblingsByGroupKey(
      db, orgId, few ? [...new Set(sofas.map((r) => r.companySOId || r.companyCOId || "").filter(Boolean))] : undefined,
    );
    const products = [...rows, ...[...siblings.byGroupKey.values()].flat()].map((r) => r.productCode ?? "").filter(Boolean);
    return { siblings, boms: await fetchBomWipComponentsByCode(db, few ? [...new Set(products)] : undefined) };
  };
  let once: Awaited<ReturnType<typeof metres>> | null = null;
  const size = cards ? 500 : 3000;
  for (let i = 0; i < ids.length; i += size) {
    const part = ids.slice(i, i + size);
    const holes = part.map(() => "?").join(",");
    const [rows, jobCards, pieces] = await Promise.all([
      db.prepare(`SELECT * FROM production_orders WHERE orgId = ? AND id IN (${holes})`).bind(orgId, ...part).all<ProductionOrderRow>(),
      cards
        ? db.prepare(`SELECT ${planning ? PLANNING_CARD_COLUMNS : "*"} FROM job_cards jc WHERE jc.orgId = ? AND jc.productionOrderId IN (${holes})${narrow.sql}`)
            .bind(orgId, ...part, ...narrow.binds).all<JobCardRow>()
        : null,
      cards && !lite ? fetchPiecesDoneByOrders(db, orgId, part) : new Map<string, number>(),
    ]);
    const orderRows = rows.results ?? [];
    if (showsMetres(shape)) once ??= await metres(orderRows);
    const byOrder = groupJobCardsByPoId(jobCards?.results ?? []);
    const orders = orderRows.map((r) =>
      rowToMinimalPO(
        r, [], pieces, shared.leadTimes, once?.boms ?? null, once?.siblings.byGroupKey ?? null,
        once?.siblings.baseModelByProductCode ?? null, dept, null, byOrder,
      ),
    );
    // Of Planning's parts only the tracker shows what the sales order says.
    if (!planning || planning === "tracker") await attachCustomerSO(db, orders, shared.spare);
    if (lite && !planning) slimJobCardsToPlanningLite(orders);
    for (const o of orders) take(o.id, enc.encode(JSON.stringify(planning ? packOrder(planning, o, dept) : o)));
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The list as the database has it now, from `old` where its orders have not moved.
 *  `whole` reads every order all the same and reports a line that differs from the old one. */
async function renew(
  c: Context<Env>, orgId: string, shape: KeptShape, old: Kept | null, whole: boolean,
): Promise<{ kept: Kept; value: Uint8Array }> {
  const db = freshReads(c.var.DB);
  const at = Date.now();
  // The version BEFORE the marks, the marks before the orders. A write in between leaves
  // the copy newer than it says and the next poll looks again; the other way round it
  // would pass for up to date (BUG-2026-10-16-295).
  const v = await poListCacheVersion(c, orgId);
  const state = await readState(db, orgId, shape);
  const { ids, marks } = state;

  const was = old?.index && marks && old.index.common === state.common ? old.index : null;
  const place = new Map(was?.ids.map((id, i) => [id, i]));
  /** The old line of an order whose mark has not moved. */
  const carried = ids.map((id, i): Uint8Array | null => {
    const k = place.get(id);
    if (k === undefined || !was || !old || was.marks[k] !== marks![i]) return null;
    return old.body.subarray(k === 0 ? HEAD.length : was.ends[k - 1] + 1, was.ends[k]);
  });
  const row = new Map(ids.map((id, i) => [id, i]));
  const lines = carried.slice();
  const missed: string[] = [];
  await readOrders(db, orgId, shape, whole ? ids : ids.filter((_, i) => !carried[i]), state, (id, line) => {
    const i = row.get(id)!;
    const before = carried[i];
    if (before && sameBytes(before, line)) return; // one of the two is enough in memory
    if (before) missed.push(id);
    lines[i] = line;
  });
  if (missed.length > 0) {
    // One saved while the orders were being read has another mark by now. The rest is a gap in the marks.
    const now = await readState(db, orgId, shape);
    const gaps = missed.filter((id) => now.marks?.[now.ids.indexOf(id)] === marks![row.get(id)!]);
    if (gaps.length > 0) console.error(`[kept list] ${gaps.length} orders changed without their mark moving, first ${gaps[0]}`);
  }

  const index: Index = { ids: [], marks: [], ends: [], common: state.common, builtAt: whole || !was ? at : was.builtAt };
  let end = HEAD.length;
  lines.forEach((line, i) => {
    if (!line) return; // deleted since the marks were read
    end += (index.ids.length > 0 ? 1 : 0) + line.length;
    index.ids.push(ids[i]);
    index.marks.push(marks?.[i] ?? "");
    index.ends.push(end);
  });
  const tail = enc.encode(`],"total":${index.ids.length}}`);
  const behind = marks ? enc.encode(`\n${JSON.stringify(index)}`) : new Uint8Array(0);
  const n = end + tail.length;
  const value = new Uint8Array(n + behind.length);
  value.set(enc.encode(HEAD));
  let to = HEAD.length;
  for (const line of lines) {
    if (!line) continue;
    if (to > HEAD.length) value[to++] = 44; // ","
    value.set(line, to);
    to += line.length;
  }
  value.set(tail, end);
  value.set(behind, n);
  const body = value.subarray(0, n);
  const meta: Meta = { v, at, c: whole || !was ? BUILD_COMMIT : old!.meta.c, f: await fieldsOf(shape), n, h: await poListBodyHash(body) };
  return { kept: { body, index: marks ? index : null, meta }, value };
}

// Stored as gzip: the store takes 25 MB per value and the Overview is close to that.
async function store(kv: KVNamespace, key: string, { kept, value }: { kept: Kept; value: Uint8Array }): Promise<void> {
  const small = await new Response(new Response(value as BodyInit).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  await kv.put(key, small, { expirationTtl: KEPT_FOR_S, metadata: kept.meta });
}

const unzipped = (stream: ReadableStream) => stream.pipeThrough(new DecompressionStream("gzip") as TransformStream<Uint8Array, Uint8Array>);

async function unpack(stream: ReadableStream, meta: Meta): Promise<Kept> {
  const bytes = new Uint8Array(await new Response(unzipped(stream)).arrayBuffer());
  const index = bytes.length > meta.n ? (JSON.parse(new TextDecoder().decode(bytes.subarray(meta.n + 1))) as Index) : null;
  return { body: bytes.subarray(0, meta.n), index, meta };
}

/** Passes the first `n` bytes on and drops the rest. */
function firstBytes(n: number): TransformStream<Uint8Array, Uint8Array> {
  let left = n;
  return new TransformStream({
    transform(chunk, ctl) {
      ctl.enqueue(chunk.length > left ? chunk.subarray(0, left) : chunk);
      left -= chunk.length;
      if (left <= 0) ctl.terminate();
    },
  });
}

function afterAnswer(c: Context<Env>): ((p: Promise<unknown>) => void) | null {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? ctx.waitUntil.bind(ctx) : null;
  } catch {
    return null; // outside a Worker
  }
}

/** Lines are carried over from another release, or for longer than an hour. */
const dueWhole = ({ index, meta }: Kept) => !!index && (meta.c !== BUILD_COMMIT || Date.now() - index.builtAt > CARRIED_FOR_MS);

// Several people poll the same sheet: one renewal at a time.
export const renewals = new Map<string, number>();

function renewBehindAnswer(c: Context<Env>, orgId: string, key: string, shape: KeptShape): void {
  const kv = c.env.SESSION_CACHE!;
  const later = afterAnswer(c);
  const done = later && claimRefresh(renewals, key);
  if (!later || !done) return;
  later((async () => {
    try {
      const got = await kv.getWithMetadata<Meta>(key, "stream");
      const old = got.value && got.metadata?.f === (await fieldsOf(shape)) ? await unpack(got.value, got.metadata) : null;
      await store(kv, key, await renew(c, orgId, shape, old, !old?.index || dueWhole(old)));
    } catch (err) {
      console.error("[kept list] renewal failed", err);
    } finally {
      done();
    }
  })());
}

/**
 * GET /api/production-orders for everybody who may see every order. The key carries no
 * user: a list narrowed to one salesperson's customers must never come here.
 */
export async function keptPoList(
  c: Context<Env>, orgId: string, keyUrl: URL, shape: KeptShape, ifVersion: string | undefined,
): Promise<Response> {
  const kv = c.env.SESSION_CACHE!;
  const key = buildPoListBodyKey(orgId, keyUrl);
  const ifNoneMatch = c.req.header("If-None-Match");
  const [version, fields, got] = await Promise.all([
    poListCacheVersion(c, orgId),
    fieldsOf(shape),
    kv.getWithMetadata<Meta>(key, "stream").catch((err) => {
      console.error("[kept list] could not be read", err);
      return null;
    }),
  ]);
  let old: Kept | null = null;
  if (got?.value && got.metadata?.f === fields) {
    const meta = got.metadata;
    const upToDate = meta.v === version && meta.c === BUILD_COMMIT;
    if (Date.now() - meta.at < SHOWN_FOR_MS && (upToDate || !(await predatesOwnPoWrite(c, orgId, meta.v)))) {
      if (!upToDate) renewBehindAnswer(c, orgId, key, shape);
      const xCache = upToDate ? "HIT" : "STALE";
      const short = poListUnchanged(ifNoneMatch, meta.h, xCache, ifVersion);
      if (!short) return poListBodyResponse(undefined, unzipped(got.value).pipeThrough(firstBytes(meta.n)), meta.h, xCache);
      void got.value.cancel().catch(() => {}); // 8 seconds later nothing has changed: the rows are not read at all
      return short;
    }
    old = await unpack(got.value, meta).catch((err) => {
      console.error("[kept list] could not be read", err);
      return null;
    });
  }
  // Somebody is waiting: only what moved is read, a build that is due as a whole follows behind.
  const made = await renew(c, orgId, shape, old, !old?.index);
  const stored = store(kv, key, made)
    .then(() => { if (dueWhole(made.kept)) renewBehindAnswer(c, orgId, key, shape); })
    .catch((err) => console.error("[kept list] could not be stored", err));
  const later = afterAnswer(c);
  if (later) later(stored);
  else await stored;
  return poListBodyResponse(ifNoneMatch, made.kept.body, made.kept.meta.h, "MISS", ifVersion);
}
