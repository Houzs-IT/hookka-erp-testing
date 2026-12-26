// ---------------------------------------------------------------------------
// mcp-change-history.ts — the AI connector's change_history (owner 2026-12-13
// audit trail; same tool name and reply shape as the Houzs connector, Houzs PR
// 6515): a document's history by its number — WHEN (Malaysia time), WHO, WHAT
// changed (field: from -> to), newest first.
//
// Permission: the document itself is opened first, as the signed-in person,
// through the same module gate the other tools use; only then its history, from
// /api/audit-events (which checks `<resource>:read` again). No right to the
// document, no history. Money / salary keys are removed by the connector's
// redactor BEFORE the before/after objects are turned into changes, so a hidden
// amount never reappears as a `from` / `to` value.
// ---------------------------------------------------------------------------
import { pickDocument } from "./mcp-document";
import { parseFetchId } from "./mcp-quick";
import { sameValue } from "./audit-diff";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (v == null ? "" : String(v).trim());
const enc = encodeURIComponent;

/** A history stream: the audit resource it is kept under, read with that resource's read right. */
type Stream = { resource: string; label: string };
type Kind = { word: string; detail: string; streams: Stream[] };

export const HISTORY_KINDS: Record<string, Kind> = {
  sales_order: { word: "Sales order", detail: "/api/sales-orders", streams: [{ resource: "sales-orders", label: "" }] },
  service_order: { word: "Service order", detail: "/api/sales-orders", streams: [{ resource: "sales-orders", label: "" }] },
  production_order: { word: "Production order", detail: "/api/production-orders", streams: [{ resource: "production-orders", label: "" }] },
  delivery_order: { word: "Delivery order", detail: "/api/delivery-orders", streams: [{ resource: "delivery-orders", label: "" }] },
  purchase_order: { word: "Purchase order", detail: "/api/purchase-orders", streams: [{ resource: "purchase-orders", label: "" }] },
  grn: { word: "Goods received note", detail: "/api/grn", streams: [{ resource: "grn", label: "" }] },
  invoice: { word: "Invoice", detail: "/api/invoices", streams: [{ resource: "invoices", label: "" }] },
  purchase_invoice: { word: "Purchase invoice", detail: "/api/purchase-invoices", streams: [{ resource: "purchase-invoices", label: "" }] },
  employee: {
    word: "Employee",
    detail: "/api/workers",
    streams: [
      { resource: "workers", label: "employee record / salary" },
      { resource: "attendance", label: "attendance" },
      { resource: "payslips", label: "payslips" },
    ],
  },
};

/** A stored time as parseable ISO: Postgres "YYYY-MM-DD HH:MM:SS+00" and zone-less times are UTC. */
function isoOf(raw: unknown): string {
  let s = str(raw);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) s = s.replace(" ", "T");
  if (/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += "Z";
  return s.replace(/([+-]\d{2})$/, "$1:00");
}

/** An ISO / Postgres time as Malaysia time (UTC+8, no daylight saving), "YYYY-MM-DD HH:MM MYT". */
export function malaysiaTime(raw: unknown): string {
  const ms = Date.parse(isoOf(raw));
  if (!Number.isFinite(ms)) return "";
  return `${new Date(ms + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ")} MYT`;
}

/** One audit_events row (as /api/audit-events serves it) as the reader wants it. */
export function historyEntry(row: unknown, stream = ""): Obj {
  const r = obj(row);
  const before = r.before === null || r.before === undefined ? null : obj(r.before);
  const after = r.after === null || r.after === undefined ? null : obj(r.after);
  const out: Obj = {
    when: malaysiaTime(r.ts),
    who: str(r.actorUserName) || str(r.actorUserId) || (str(r.source) === "cron" || str(r.source) === "system" ? "System" : "not recorded"),
    action: str(r.action),
  };
  if (str(r.actorRole)) out.role = str(r.actorRole);
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changes = keys
    .filter((k) => !(before && after && !(k in after)) && !sameValue((before ?? {})[k], (after ?? {})[k]))
    .map((k) => ({ field: k, from: before ? (before[k] ?? null) : null, to: after ? (after[k] ?? null) : null }));
  if (changes.length) out.changes = changes;
  if (str(r.source) && str(r.source) !== "ui") out.source = str(r.source);
  if (stream) out.about = stream;
  out._ts = str(r.ts);
  return out;
}

/** The sales order's own status timeline (so_status_changes), as entries. */
export function statusEntries(detailBody: unknown): Obj[] {
  const b = obj(detailBody);
  return arr(b.statusHistory ?? obj(b.data).statusHistory).map((x) => {
    const r = obj(x);
    const out: Obj = {
      when: malaysiaTime(r.timestamp),
      who: str(r.changedBy) || "not recorded",
      action: "status",
      changes: [{ field: "status", from: str(r.fromStatus) || null, to: str(r.toStatus) || null }],
    };
    if (str(r.notes)) out.note = str(r.notes);
    out._ts = str(r.timestamp);
    return out;
  });
}

/**
 * A sales order status move is written twice when the SO route also journals it
 * (so_status_changes + audit_events): keep the journal entry, drop the timeline
 * echo within a minute that moved to the same status.
 */
export function dropEchoedStatus(entries: Obj[]): Obj[] {
  const statusTo = (e: Obj) => arr(e.changes).map(obj).find((c) => c.field === "status")?.to;
  const journal = entries.filter((e) => e.action !== "status" && statusTo(e) != null);
  return entries.filter((e) => {
    if (e.action !== "status") return true;
    const t = Date.parse(isoOf(e._ts));
    return !journal.some((j) => statusTo(j) === statusTo(e) && Math.abs((Date.parse(isoOf(j._ts)) || 0) - t) <= 60_000);
  });
}

export type Read =
  | { ok: true; status: number; value: unknown }
  | { ok: false; status: number; message: string; note: string };
export type ChangeHistoryDeps = {
  read(path: string, query?: Record<string, unknown>): Promise<Read>;
  /** /api/audit-events, gated on `resource` read (a path the generic reader refuses). */
  readHistory(resource: string, resourceId: string, limit: number): Promise<Read>;
};
export type ChangeHistoryReply = { text: string; isError: boolean; status: number; note: string; target: string };

const DEFAULT_LIMIT = 100;

/** The employee search hit whose name or number is exactly `q`. */
function pickEmployee(searchBody: unknown, q: string): { kind: string; id: string } | null {
  const want = q.trim().toUpperCase().replace(/\s+/g, "");
  for (const g of arr(obj(obj(searchBody).data).groups)) {
    const gg = obj(g);
    if (str(gg.kind) !== "employee") continue;
    for (const it of arr(gg.items)) {
      const i = obj(it);
      const names = [str(i.label), ...arr(i.sub).map(str)].map((x) => x.toUpperCase().replace(/\s+/g, ""));
      if (str(i.id) && names.includes(want)) return { kind: "employee", id: str(i.id) };
    }
  }
  return null;
}

/** change_history: open the document as the person, then its history, newest first. */
export async function runChangeHistory(deps: ChangeHistoryDeps, numberOrId: string, limitIn: unknown): Promise<ChangeHistoryReply> {
  const target = `history:${numberOrId}`.slice(0, 200);
  const fail = (text: string, status: number, note: string): ChangeHistoryReply => ({ text, isError: true, status, note, target });
  if (!numberOrId || numberOrId.length > 80) return fail("Give a document number, e.g. SO-2611-011, a delivery order or production order number, or an id from search.", 400, "");
  const limit = Number.isInteger(Number(limitIn)) && Number(limitIn) > 0 ? Math.min(Number(limitIn), 500) : DEFAULT_LIMIT;

  let kind = "";
  let id = "";
  const direct = parseFetchId(numberOrId);
  if (direct && HISTORY_KINDS[direct.kind]) {
    kind = direct.kind;
    id = direct.rowId;
  } else {
    const found = await deps.read("/api/search", { q: numberOrId, limit: 8 });
    if (!found.ok) return fail(found.message, found.status, found.note);
    const hit = pickDocument(found.value, numberOrId) ?? pickEmployee(found.value, numberOrId);
    if (!hit) return fail(`Nothing numbered "${numberOrId}" that you can open. (Search only returns what your role may open.)`, 404, "not found");
    kind = hit.kind;
    id = hit.id;
  }
  const k = Object.prototype.hasOwnProperty.call(HISTORY_KINDS, kind) ? HISTORY_KINDS[kind] : null;
  if (!k) {
    const kept = Object.values(HISTORY_KINDS).map((x) => x.word.toLowerCase());
    return fail(`No change history is kept for this kind of record (${kind.replace(/_/g, " ")}). Kept for: ${[...new Set(kept)].join(", ")}.`, 400, "no history kind");
  }
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return fail("That id cannot be read.", 400, "bad id");

  const doc = await deps.read(`${k.detail}/${enc(id)}`);
  if (!doc.ok) {
    const denied = doc.status === 401 || doc.status === 403;
    return fail(denied ? `You do not have permission to open this ${k.word.toLowerCase()}, so its history is not shown.` : doc.message, doc.status, doc.note);
  }

  const notShown: string[] = [];
  let entries: Obj[] = [];
  for (const s of k.streams) {
    const h = await deps.readHistory(s.resource, id, limit);
    if (!h.ok) {
      if (k.streams.length === 1) return fail(h.status === 403 ? `You do not have permission to read this ${k.word.toLowerCase()}'s history.` : h.message, h.status, h.note);
      notShown.push(`${s.label} (${h.status === 403 ? "no permission" : h.message})`);
      continue;
    }
    entries.push(...arr(obj(h.value).data).map((r) => historyEntry(r, k.streams.length > 1 ? s.label : "")));
  }
  if (kind === "sales_order" || kind === "service_order") entries.push(...statusEntries(doc.value));

  entries = dropEchoedStatus(entries);
  entries.sort((a, b) => (Date.parse(isoOf(b._ts)) || 0) - (Date.parse(isoOf(a._ts)) || 0));
  const total = entries.length;
  entries = entries.slice(0, limit).map(({ _ts, ...rest }) => rest);
  const data = obj(obj(doc.value).data);
  const number = str(data.companySOId ?? data.doNo ?? data.poNo ?? data.grnNo ?? data.invoiceNo ?? data.empNo ?? data.name) || numberOrId;
  const out: Obj = {
    document: `${k.word} ${number}`,
    times: "Malaysia time (MYT, UTC+8), newest first",
    count: entries.length,
    entries,
  };
  if (total > limit) out.more = `First ${limit} of ${total}; pass a larger limit (up to 500) for more.`;
  if (!entries.length) out.empty = "No change has been recorded for this document.";
  if (notShown.length) out.notShown = notShown;
  return { text: JSON.stringify(out), isError: false, status: 200, note: `entries ${entries.length}`, target: `${target} -> ${kind}:${id}`.slice(0, 200) };
}
