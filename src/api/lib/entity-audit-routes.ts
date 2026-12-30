// ---------------------------------------------------------------------------
// entity-audit-routes.ts — which writes the generic recorder (entity-audit.ts)
// watches, and what it reads around each one (owner 2026-12-13 audit trail).
//
// Sales orders, purchase orders and GRNs already journal inside their routes
// (emitAudit), so they are not watched again here. Each hook names the exact
// path + method; a path it does not list is not watched.
//
//   resource            resourceId    what is followed
//   production-orders   PO id         the PO row, its job cards, each piece slot
//   delivery-orders     DO id         the DO row, its lines, POD photo count
//   attendance          worker id     punch row, working-hour lines, hour deductions (by date)
//   payslips            worker id     the worker's payslip for the period
//   workers             worker id     effective-dated salary rows
//   payroll             "pay-rules"   pay rule versions
//   service-cases       case id       the case row (fields and status)
//   customer-products   cp id         the customer's price rows for that product
//   organisations       org id        the organisation row
//   customers           customer id   the customer row
//   suppliers           supplier id   the supplier row
//   customers (KYC)     customer id   the onboarding / KYC card saved from the customer page
//   consignment-orders  CO id         the CO row (edits, hub, confirm / cancel)
//   employee-advances   advance id    the advance row (money advanced to staff)
//   kv-config           key           the stored setting
// ---------------------------------------------------------------------------
import type { Context, Hono } from "hono";
import type { Env } from "../worker";
import { todayYmdMY } from "../../lib/utils";
import { diffTracked, watchWrites, workerActor, writeChanges, type Tracked, type Watch, type WatchPlan } from "./entity-audit";
import { attendanceRows } from "./attendance-read";
import { joinedReads } from "./db-reads";

type Obj = Record<string, unknown>;
type DB = D1Database;

const db = (c: Context<Env>): DB => c.var.DB;
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const pick = (r: Obj, ...keys: string[]) => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return undefined;
};

async function rows(d: DB, sql: string, ...binds: unknown[]): Promise<Obj[]> {
  const res = await d.prepare(sql).bind(...binds).all<Obj>();
  return (res.results ?? []) as Obj[];
}

async function body(c: Context<Env>): Promise<Obj> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Obj) : {};
  } catch {
    return {};
  }
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD = /^\d{4}-\d{2}$/;

// ── production orders + job cards + piece slots ─────────────────────────────

/** "FAB_CUT", "UPHOLSTERY Headboard"; a repeat gets its card id so two cards never share a label. */
export function jobCardLabels(cards: Obj[]): Map<string, string> {
  const base = (r: Obj) => [str(pick(r, "departmentCode", "department_code")) || "JOB CARD", str(pick(r, "wipLabel", "wip_label"))].filter(Boolean).join(" ");
  const count = new Map<string, number>();
  for (const r of cards) count.set(base(r), (count.get(base(r)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const r of cards) {
    const id = str(r.id);
    const b = base(r);
    out.set(id, (count.get(b) ?? 0) > 1 ? `${b} [${id.slice(-6)}]` : b);
  }
  return out;
}

export function productionOrderWatch(d: DB, poId: string, includeOrderRow = true): Watch {
  return {
    resource: "production-orders",
    load: async () => {
      const [po, cards, pieces] = await Promise.all([
        includeOrderRow ? rows(d, "SELECT * FROM production_orders WHERE id = ?", poId) : Promise.resolve([]),
        rows(d, "SELECT * FROM job_cards WHERE productionOrderId = ?", poId),
        rows(d, "SELECT * FROM piece_pics WHERE jobCardId IN (SELECT id FROM job_cards WHERE productionOrderId = ?)", poId),
      ]);
      return trackOrder(poId, po, cards, pieces);
    },
  };
}

/** The same rows for many orders, three reads in all (/bulk-patch). */
export function productionOrdersWatch(d: DB, poIds: string[]): Watch {
  return {
    resource: "production-orders",
    load: async () => {
      const ph = poIds.map(() => "?").join(", ");
      // Never from Hyperdrive's cache, and one trip: this runs before and after every save.
      const read = joinedReads(d);
      const [po, cards, pieces] = (
        await read.batch<Obj>([
          read.prepare(`SELECT * FROM production_orders WHERE id IN (${ph})`).bind(...poIds),
          read.prepare(`SELECT * FROM job_cards WHERE productionOrderId IN (${ph})`).bind(...poIds),
          read
            .prepare(`SELECT * FROM piece_pics WHERE jobCardId IN (SELECT id FROM job_cards WHERE productionOrderId IN (${ph}))`)
            .bind(...poIds),
        ])
      ).map((res) => (res.results ?? []) as Obj[]);
      const orderOf = new Map(cards.map((r) => [str(r.id), str(pick(r, "productionOrderId", "production_order_id"))]));
      const byOrder = (list: Obj[], key: (r: Obj) => string) => {
        const out = new Map<string, Obj[]>(poIds.map((id) => [id, []]));
        for (const r of list) out.get(key(r))?.push(r);
        return out;
      };
      const orders = byOrder(po, (r) => str(r.id));
      const cardsBy = byOrder(cards, (r) => orderOf.get(str(r.id)) ?? "");
      const piecesBy = byOrder(pieces, (r) => orderOf.get(str(pick(r, "jobCardId", "job_card_id"))) ?? "");
      return poIds.flatMap((id) => trackOrder(id, orders.get(id) ?? [], cardsBy.get(id) ?? [], piecesBy.get(id) ?? []));
    },
  };
}

function trackOrder(poId: string, po: Obj[], cards: Obj[], pieces: Obj[]): Tracked[] {
  const labels = jobCardLabels(cards);
  const out: Tracked[] = po.map((r) => ({ key: "po", group: poId, label: null, fields: r }));
  for (const r of cards) out.push({ key: `jc:${str(r.id)}`, group: poId, label: labels.get(str(r.id)) ?? str(r.id), fields: r });
  for (const r of pieces) {
    const jc = str(pick(r, "jobCardId", "job_card_id"));
    const no = str(pick(r, "pieceNo", "piece_no"));
    out.push({
      key: `piece:${jc}:${no}`,
      group: poId,
      label: `${labels.get(jc) ?? jc} piece ${no}`,
      fields: r,
      createFields: ["pic1Name", "pic2Name", "completedAt"],
    });
  }
  return out;
}

// ── delivery orders ──────────────────────────────────────────────────────────

export function deliveryOrderWatch(d: DB, doId: string): Watch {
  return {
    resource: "delivery-orders",
    load: async () => {
      const [order, lines, pod] = await Promise.all([
        rows(d, "SELECT * FROM delivery_orders WHERE id = ?", doId),
        rows(d, "SELECT * FROM delivery_order_items WHERE deliveryOrderId = ?", doId),
        rows(d, "SELECT COUNT(*) AS n FROM delivery_pod_photos WHERE do_id = ?", doId).catch(() => [] as Obj[]),
      ]);
      if (!order.length) return [];
      const out: Tracked[] = [{ key: "do", group: doId, label: null, fields: order[0] }];
      for (const r of lines) {
        const label = `Line ${str(pick(r, "poNo", "po_no")) || str(pick(r, "productCode", "product_code")) || str(r.id)}`;
        out.push({ key: `line:${str(r.id)}`, group: doId, label, fields: r, createFields: ["productCode", "quantity"] });
      }
      if (pod.length) out.push({ key: "pod", group: doId, label: null, fields: { podPhotoCount: Number(pod[0].n ?? 0) } });
      return out;
    },
  };
}

// ── service cases, customer selling prices (AI Connector round 5: these routes wrote no audit) ──

export function serviceCaseWatch(d: DB, caseId: string): Watch {
  return {
    resource: "service-cases",
    load: async () => (await rows(d, "SELECT * FROM service_cases WHERE id = ?", caseId)).map((r) => ({ key: "case", group: caseId, label: null, fields: r })),
  };
}

export function customerPriceWatch(d: DB, cpId: string): Watch {
  return {
    resource: "customer-products",
    load: async () =>
      (await rows(d, "SELECT * FROM customer_product_prices WHERE customerProductId = ?", cpId)).map((r) => ({
        key: `price:${str(r.id)}`,
        group: cpId,
        label: `Price from ${str(pick(r, "effectiveFrom", "effective_from"))}`,
        fields: r,
        createFields: ["effectiveFrom", "basePriceSen", "price1Sen", "notes"],
      })),
  };
}

// ── single-row master data ────────────────

/** One table row by primary key, journaled field by field (create / update / delete). */
export function rowWatch(d: DB, resource: string, table: string, keyCol: string, id: string): Watch {
  return {
    resource,
    load: async () => (id ? (await rows(d, `SELECT * FROM ${table} WHERE ${keyCol} = ?`, id)).map((r) => ({ key: "row", group: id, label: null, fields: r })) : []),
  };
}

// ── attendance (by worker + date) and payroll ────────────────────────────────

/** The has-photo flags under the photo columns' own names, as the journal's own "[photo]" mark. */
function photoMarks(r: Obj): Obj {
  if (!("hasclockinphoto" in r)) return r;
  const { hasclockinphoto, hasclockoutphoto, ...rest } = r;
  return { ...rest, clockinphoto: hasclockinphoto ? "[photo]" : null, clockoutphoto: hasclockoutphoto ? "[photo]" : null };
}

export function attendanceWatch(d: DB, workerId: string, dates: string[]): Watch {
  const days = [...new Set(dates.filter((x) => YMD.test(x)))];
  return {
    resource: "attendance",
    load: async () => {
      if (!workerId || !days.length) return [];
      const ph = days.map(() => "?").join(",");
      const [punches, hours, deductions] = await Promise.all([
        attendanceRows<Obj>(d, `WHERE employeeId = ? AND date IN (${ph})`, workerId, ...days),
        rows(d, `SELECT * FROM working_hour_entries WHERE workerId = ? AND date IN (${ph})`, workerId, ...days),
        rows(d, `SELECT * FROM payroll_hour_deductions WHERE workerId = ? AND date IN (${ph})`, workerId, ...days).catch(() => [] as Obj[]),
      ]);
      const out: Tracked[] = [];
      for (const r of punches) {
        out.push({ key: `att:${str(r.date)}`, group: workerId, label: str(r.date), fields: photoMarks(r), createFields: ["clockIn", "clockOut", "status"] });
      }
      for (const r of hours) {
        const dept = [str(pick(r, "departmentCode", "department_code")), str(r.category)].filter(Boolean).join("/");
        out.push({ key: `whe:${str(r.id)}`, group: workerId, label: `${str(r.date)} hours ${dept || str(r.id)}`, fields: r, createFields: ["hours"] });
      }
      for (const r of deductions) {
        out.push({ key: `ded:${str(r.id)}`, group: workerId, label: `${str(r.date)} hours deducted`, fields: r, createFields: ["hours", "note"] });
      }
      return out;
    },
  };
}

/**
 * The journal entry of a phone punch, written behind its reply: the same entry a
 * watch around the route would write, without its seven questions in front of it.
 * `was`: today's row before the punch, null when there was none, its names in small
 * letters. `work`: what the punch set off. It runs in here because its hours and
 * dock belong into the entry; it runs whatever happens to the journal.
 */
export async function journalPunch(
  c: Context<Env>,
  punch: { workerId: string; name: string; empNo: string | null; date: string; action: string; was: Obj | null },
  work: (() => Promise<unknown>) | null,
): Promise<void> {
  const watch = attendanceWatch(db(c), punch.workerId, [punch.date, yesterdayYmd(punch.date)]);
  const look = () =>
    watch.load().catch((e) => {
      console.warn("[entity-audit] read failed resource=attendance:", e);
      return null;
    });
  // The punch is in it, its hours and its dock are not yet.
  const punched = await look();
  if (work) await work();
  const after = work ? await look() : punched;
  if (!punched || !after) return;
  const was = punch.was && photoMarks(punch.was);
  const before = punched.flatMap((r) => {
    if (r.key !== `att:${punch.date}`) return [r];
    if (!was) return [];
    const fields = Object.fromEntries(Object.entries(r.fields).map(([k, v]) => [k, k.toLowerCase() in was ? was[k.toLowerCase()] : v]));
    return [{ ...r, fields }];
  });
  await writeChanges(c, diffTracked(watch.resource, before, after, punch.action), workerActor(punch.workerId, punch.name, punch.empNo), "scan");
}

export function payslipWatch(d: DB, period: string): Watch {
  return {
    resource: "payslips",
    load: async () => {
      if (!PERIOD.test(period)) return [];
      const list = await rows(d, "SELECT * FROM payslips WHERE period = ?", period);
      return list.map((r) => ({
        key: `ps:${str(pick(r, "employeeId", "employee_id"))}`,
        group: str(pick(r, "employeeId", "employee_id")),
        label: `${period} payslip`,
        fields: r,
        createFields: ["grossPaySen", "totalDeductionsSen", "netPaySen", "status"],
      }));
    },
  };
}

export function salaryHistoryWatch(d: DB, workerId: string): Watch {
  return {
    resource: "workers",
    load: async () => {
      const list = await rows(d, "SELECT * FROM worker_salary_history WHERE workerId = ?", workerId);
      return list.map((r) => {
        const from = str(pick(r, "effectiveFrom", "effective_from"));
        return { key: `sal:${from}`, group: workerId, label: `Salary from ${from}`, fields: r, createFields: ["basicSalarySen", "note"] };
      });
    },
  };
}

export function payRulesWatch(d: DB): Watch {
  return {
    resource: "payroll",
    load: async () => {
      const list = await rows(d, "SELECT * FROM pay_rule_versions");
      return list.map((r) => ({
        key: `rule:${str(r.id)}`,
        group: "pay-rules",
        label: `Pay rules from ${str(pick(r, "effectiveFrom", "effectivefrom", "effective_from"))}`,
        fields: r,
        createFields: ["rulesjson", "rulesJson", "note"],
      }));
    },
  };
}

// ── the hooks ────────────────────────────────────────────────────────────────

const yesterdayYmd = (today: string) => new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Mounts every watcher. Call after the auth / tenant middleware and before the routes. */
export function registerEntityAudit(app: Hono<Env>): void {
  const plan = (fn: (c: Context<Env>) => Promise<WatchPlan | null> | WatchPlan | null) => async (c: Context<Env>) => fn(c);

  // Production orders: office edits (PO fields, job-card status / PIC / dates / rack / sent) …
  app.use("/api/production-orders/:id", watchWrites(["PUT", "PATCH"], plan((c) => ({ watches: [productionOrderWatch(db(c), c.req.param("id") ?? "")] }))));
  app.use("/api/production-orders/bulk-patch", watchWrites(["POST"], async (c) => {
    const patches = (await body(c)).patches;
    const ids = [...new Set((Array.isArray(patches) ? patches : []).map((p) => str((p as Obj | null)?.poId)).filter(Boolean))];
    return ids.length ? { watches: [productionOrdersWatch(db(c), ids)] } : null;
  }));
  // … worker and office scans (stage completions, per piece) …
  for (const p of ["scan-complete", "scan-complete-dept", "scan-complete-shared"]) {
    app.use(`/api/production-orders/:id/${p}`, watchWrites(["POST"], plan((c) => ({ watches: [productionOrderWatch(db(c), c.req.param("id") ?? "")], action: "scan", source: "scan" }))));
  }
  // … hold / resume / cancel / uncancel journal the PO status themselves; follow the job cards they move.
  for (const p of ["hold", "resume", "cancel", "uncancel"]) {
    app.use(`/api/production-orders/:id/${p}`, watchWrites(["POST"], plan((c) => ({ watches: [productionOrderWatch(db(c), c.req.param("id") ?? "", false)], action: p }))));
  }
  // Rack from the worker app: the card's PO.
  app.use("/api/worker/packing-rack", watchWrites(["POST"], async (c) => {
    const jcId = str((await body(c)).jobCardId);
    if (!jcId) return null;
    const jc = await db(c).prepare("SELECT productionOrderId FROM job_cards WHERE id = ?").bind(jcId).first<Obj>();
    const poId = str(jc && pick(jc, "productionOrderId", "production_order_id"));
    return poId ? { watches: [productionOrderWatch(db(c), poId)], action: "rack", source: "scan" } : null;
  }));

  // Delivery orders: every PUT (status, driver, lorry, dates, lines, POD), POD photos, customer notices.
  app.use("/api/delivery-orders/:id", watchWrites(["PUT"], plan((c) => ({ watches: [deliveryOrderWatch(db(c), c.req.param("id") ?? "")] }))));
  // POST /api/delivery-orders/bulk-status watches each order around its own save, inside the route.
  app.use("/api/delivery-orders/:id/pod-photos", watchWrites(["POST"], plan((c) => ({ watches: [deliveryOrderWatch(db(c), c.req.param("id") ?? "")], action: "pod-photo" }))));
  app.use("/api/delivery-orders/:id/pod-photos/:photoId", watchWrites(["DELETE"], plan((c) => ({ watches: [deliveryOrderWatch(db(c), c.req.param("id") ?? "")], action: "pod-photo" }))));
  for (const p of ["notify-customer", "resend-notice"]) {
    app.use(`/api/delivery-orders/:id/${p}`, watchWrites(["POST"], plan((c) => ({ watches: [deliveryOrderWatch(db(c), c.req.param("id") ?? "")], action: p }))));
  }
  // The driver's QR link (no login): one DO, or every DO of a packing list.
  app.use("/api/public/do-qr/:token/advance", watchWrites(["POST"], async (c) => {
    const token = str(c.req.param("token")).trim();
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) return null;
    const d = db(c);
    let ids: string[] = [];
    const one = await d.prepare("SELECT id FROM delivery_orders WHERE qrtoken = ?").bind(token).first<Obj>().catch(() => null);
    if (one?.id) ids = [str(one.id)];
    else {
      const pl = await d.prepare("SELECT do_ids FROM packing_lists WHERE qrtoken = ?").bind(token).first<Obj>().catch(() => null);
      try {
        const v = JSON.parse(str(pl && pick(pl, "doIds", "do_ids")) || "[]");
        ids = Array.isArray(v) ? v.map(str).filter(Boolean) : [];
      } catch {
        ids = [];
      }
    }
    if (!ids.length) return null;
    return {
      watches: ids.slice(0, 50).map((id) => deliveryOrderWatch(d, id)),
      action: "driver-scan",
      source: "scan",
      publicActor: `Driver QR link, no login (token ...${token.slice(-6)})`,
    };
  }));

  // Attendance: office punch, worker self punch, punch removal, working hours, hour deductions.
  app.use("/api/attendance", watchWrites(["POST"], async (c) => {
    const b = await body(c);
    const workerId = str(b.employeeId);
    const date = str(b.date) || todayYmdMY();
    return workerId ? { watches: [attendanceWatch(db(c), workerId, [date])], action: str(b.action).toLowerCase() || "punch" } : null;
  }));
  app.use("/api/attendance/:id", watchWrites(["DELETE"], async (c) => {
    const r = await db(c).prepare("SELECT employeeId, date FROM attendance_records WHERE id = ?").bind(c.req.param("id") ?? "").first<Obj>();
    return r ? { watches: [attendanceWatch(db(c), str(pick(r, "employeeId", "employee_id")), [str(r.date)])] } : null;
  }));
  // The phone punch (POST /api/worker/clock) journals itself behind its reply: journalPunch above.
  const byWorkerDate = async (c: Context<Env>): Promise<WatchPlan | null> => {
    const b = await body(c);
    let workerId = str(b.workerId);
    let date = str(b.date);
    if (!workerId && b.attendanceId) {
      const r = await db(c).prepare("SELECT employeeId, date FROM attendance_records WHERE id = ?").bind(str(b.attendanceId)).first<Obj>();
      workerId = str(r && pick(r, "employeeId", "employee_id"));
      date = str(r?.date);
    }
    return workerId && YMD.test(date) ? { watches: [attendanceWatch(db(c), workerId, [date])] } : null;
  };
  app.use("/api/working-hour-entries", watchWrites(["POST"], byWorkerDate));
  app.use("/api/working-hour-entries/bulk", watchWrites(["POST"], byWorkerDate));
  app.use("/api/working-hour-entries/punch", watchWrites(["DELETE"], async (c) => {
    const workerId = str(c.req.query("workerId"));
    const date = str(c.req.query("date"));
    return workerId && YMD.test(date) ? { watches: [attendanceWatch(db(c), workerId, [date])], action: "remove-punch" } : null;
  }));
  app.use("/api/working-hour-entries/:id", watchWrites(["PUT", "DELETE"], async (c) => {
    const id = c.req.param("id") ?? "";
    if (id === "punch" || id === "bulk") return null;
    const r = await db(c).prepare("SELECT workerId, date FROM working_hour_entries WHERE id = ?").bind(id).first<Obj>();
    return r ? { watches: [attendanceWatch(db(c), str(pick(r, "workerId", "worker_id")), [str(r.date)])] } : null;
  }));
  app.use("/api/payroll-hour-deductions", watchWrites(["POST"], byWorkerDate));
  app.use("/api/payroll-hour-deductions/:id", watchWrites(["DELETE"], async (c) => {
    const r = await db(c).prepare("SELECT workerId, date FROM payroll_hour_deductions WHERE id = ?").bind(c.req.param("id") ?? "").first<Obj>();
    return r ? { watches: [attendanceWatch(db(c), str(pick(r, "workerId", "worker_id")), [str(r.date)])] } : null;
  }));

  // Service case fields + status, customer selling price history.
  app.use("/api/service-cases/:id", watchWrites(["PUT"], plan((c) => ({ watches: [serviceCaseWatch(db(c), c.req.param("id") ?? "")] }))));
  app.use("/api/service-cases/:id/status", watchWrites(["PUT"], plan((c) => ({ watches: [serviceCaseWatch(db(c), c.req.param("id") ?? "")], action: "status" }))));
  app.use("/api/customer-products/:cpId/prices", watchWrites(["POST"], plan((c) => ({ watches: [customerPriceWatch(db(c), c.req.param("cpId") ?? "")], action: "price" }))));

  // Organisations, staff advances and settings, one row each.
  app.use("/api/organisations/:id", watchWrites(["PATCH", "DELETE"], plan((c) => ({ watches: [rowWatch(db(c), "organisations", "organisations", "id", c.req.param("id") ?? "")] }))));
  app.use("/api/customers/:id", watchWrites(["PUT", "DELETE"], plan((c) => ({ watches: [rowWatch(db(c), "customers", "customers", "id", c.req.param("id") ?? "")] }))));
  app.use("/api/suppliers/:id", watchWrites(["PUT", "DELETE"], plan((c) => ({ watches: [rowWatch(db(c), "suppliers", "suppliers", "id", c.req.param("id") ?? "")] }))));
  // The customer page's KYC / onboarding card (notes, consent, TIN asked) saves
  // to its own table; journal it under the same customer so one panel tells all.
  app.use("/api/customer-crm/onboarding", watchWrites(["PUT"], async (c) => {
    const customerId = str((await body(c)).customerId);
    if (!customerId) return null;
    return {
      watches: [{
        resource: "customers",
        load: async () => (await rows(db(c), "SELECT * FROM customer_onboarding WHERE customer_id = ?", customerId)).map((r) => ({ key: "onboarding", group: customerId, label: "Onboarding / KYC", fields: r })),
      }],
      action: "onboarding",
    };
  }));
  app.use("/api/consignment-orders/:id", watchWrites(["PUT", "DELETE"], plan((c) => ({ watches: [rowWatch(db(c), "consignment-orders", "consignment_orders", "id", c.req.param("id") ?? "")] }))));
  app.use("/api/consignment-orders/:id/hub", watchWrites(["PATCH"], plan((c) => ({ watches: [rowWatch(db(c), "consignment-orders", "consignment_orders", "id", c.req.param("id") ?? "")], action: "hub" }))));
  for (const coAct of ["confirm", "cancel"] as const)
    app.use(`/api/consignment-orders/:id/${coAct}`, watchWrites(["POST"], plan((c) => ({ watches: [rowWatch(db(c), "consignment-orders", "consignment_orders", "id", c.req.param("id") ?? "")], action: coAct }))));
  app.use("/api/employee-advances/:id", watchWrites(["PUT", "DELETE"], plan((c) => ({ watches: [rowWatch(db(c), "employee-advances", "employee_advances", "id", c.req.param("id") ?? "")] }))));
  app.use("/api/kv-config/:key", watchWrites(["PUT"], plan((c) => ({ watches: [rowWatch(db(c), "kv-config", "kv_config", "key", c.req.param("key") ?? "")] }))));

  // Payroll: generate / regenerate and status flips, per worker's payslip.
  app.use("/api/payslips", watchWrites(["POST", "PUT"], async (c) => {
    const period = str((await body(c)).period);
    return PERIOD.test(period) ? { watches: [payslipWatch(db(c), period)], action: c.req.method === "POST" ? "generate" : "status" } : null;
  }));
  // Salary and pay-rule changes.
  app.use("/api/workers/:id/salary-history", watchWrites(["POST"], plan((c) => ({ watches: [salaryHistoryWatch(db(c), c.req.param("id") ?? "")], action: "salary" }))));
  app.use("/api/workers/:id/salary-history/:rowId", watchWrites(["DELETE"], plan((c) => ({ watches: [salaryHistoryWatch(db(c), c.req.param("id") ?? "")], action: "salary" }))));
  app.use("/api/pay-rules", watchWrites(["POST"], plan((c) => ({ watches: [payRulesWatch(db(c))], action: "pay-rules" }))));
  app.use("/api/pay-rules/:id", watchWrites(["DELETE"], plan((c) => ({ watches: [payRulesWatch(db(c))], action: "pay-rules" }))));
}
