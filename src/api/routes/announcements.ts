// ============================================================
// Announcements — office posts that every worker sees on their phone.
//
// Two audiences share ONE table (`announcements`, snake_case):
//   • ADMIN (office, dashboard) — create / list-all / deactivate / delete.
//     Gated by requirePermission (SUPER_ADMIN / ADMIN bypass everything).
//   • WORKER (mobile portal) — read-only list of currently-ACTIVE
//     (is_active && not expired) announcements, newest first. Gated by the
//     same X-Worker-Token the rest of /api/worker/* uses.
//
// v1 is deliberately tiny: NO push, NO per-worker read table. The worker app
// tracks "seen" announcement ids in localStorage for the unread dot.
//
// Mounted at BOTH:
//   /api/announcements        → admin endpoints (in worker.ts, after auth)
//   /api/worker/announcements → worker read endpoint (in worker.ts route)
// This file exports two sub-apps so each mount carries only the right auth.
//
// ── Schema self-apply (load-bearing) ───────────────────────────────────────
// Hookka deploys do NOT replay migrations-postgres/*.sql — the migration file
// (0186_announcements.sql) is INERT on prod. The table reaches prod ONLY via
// the runtime `CREATE TABLE IF NOT EXISTS` below, awaited at the TOP of every
// handler before the first read/write. Same pattern as ensurePendingMigrations
// in sales-orders.ts / ensureAttendanceGeo in attendance-read.ts.
// ============================================================
import { todayYmdMY } from "../../lib/utils";
import { employedOnParams, employedOnSql } from "../../lib/employment";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { DEFAULT_ORG_ID, tryGetOrgId } from "../lib/tenant";
import { resolveWorkerToken } from "./worker-auth";
import {
  translateAnnouncement,
  type AnnouncementTranslations,
} from "../lib/translate-announcement";
// Web Push fan-out (additive). After a notice is created we fire a push to the
// subscribed worker devices, RESPECTING the same targeting the worker GET uses.
// Best-effort: wrapped in try/catch so a push failure NEVER faults the create.
import { sendPushToSubscribers } from "./push";
import {
  MAX_NOTICE_ORDERS,
  ackAlertLink,
  buildOrderNotice,
  mytDayStartIso,
  orderNoticeCategory,
  orderNoticeLink,
  pruneOrderNotice,
  readOrderPriority,
  type OrderPriority,
} from "../../lib/order-notification";
import { capList } from "../lib/list-cap";
import { memoizeSelfApply, runSelfApply } from "../lib/self-apply";
import { ensureNotificationsUserColumn } from "./it-support";
import { withCoveringFabCut } from "./production-orders/_helpers";
import type { SequenceCard } from "../lib/sequence-lock";

// ---- runtime schema self-apply (idempotent, once per isolate) ----
let _announcementsMig: Promise<void> | null = null;
function ensureAnnouncementsTable(db: D1Database): Promise<void> {
  // A best-effort step below that fails sets this, so the round is not
  // remembered and the next call retries it (the old memo-null self-heal).
  let retryNextCall = false;
  return memoizeSelfApply(
    () => _announcementsMig,
    (p) => { if (!retryNextCall) _announcementsMig = p; },
    async () => {
      // Through runSelfApply so what is already there sends no DDL: every
      // ALTER TABLE takes an ACCESS EXCLUSIVE lock, even a no-op, and each cold
      // request runs this round (BUG-2026-11-24-556). The table and its index
      // are required, so a real failure throws, as before.
      await runSelfApply(db, "announcements", [
        `CREATE TABLE IF NOT EXISTS announcements (
           id           TEXT PRIMARY KEY,
           org_id       TEXT NOT NULL DEFAULT 'hookka',
           title        TEXT NOT NULL,
           body         TEXT NOT NULL DEFAULT '',
           is_active    BOOLEAN NOT NULL DEFAULT TRUE,
           expires_at   TIMESTAMPTZ,
           created_by   TEXT,
           created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
           updated_at   TIMESTAMPTZ
         )`,
        `CREATE INDEX IF NOT EXISTS idx_announcements_org_active_created
           ON announcements (org_id, is_active, created_at DESC)`,
      ]);
      // The rest is best-effort: a failure does not stop the request, but the
      // round is not remembered, so the next call retries it. The migration
      // files are inert on prod; these are the load-bearing copies.
      try {
        await runSelfApply(db, "announcements", [
          // Worker-portal translations, one JSON blob: { en:{title,body}, ms, zh, my } (2026-06-23).
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS translations JSONB",
          // Per-worker read receipt, one row per (announcement, worker) on "Got it"
          // (2026-06-24). The worker GET reads this worker's acked ids by worker_id.
          `CREATE TABLE IF NOT EXISTS announcement_acks (
             announcement_id TEXT NOT NULL,
             worker_id       TEXT NOT NULL,
             acked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
             PRIMARY KEY (announcement_id, worker_id)
           )`,
          `CREATE INDEX IF NOT EXISTS idx_announcement_acks_worker
             ON announcement_acks (worker_id)`,
          // "Remind": a notice reminded after a worker's last ack pops again (2026-06-24).
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ",
          // Attachments manifest [ { fileId, name, mime } ], TEXT so the SQLite mirror matches (0192).
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS attachments TEXT",
          // Audience: ALL | DEPTS | WORKERS | MIXED, plus JSON arrays of dept codes / worker ids (0194).
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS target_type TEXT NOT NULL DEFAULT 'ALL'",
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS target_dept_codes TEXT",
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS target_worker_ids TEXT",
          // GENERAL | WARNING | SOP | LEARNING (2026-06-27).
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'GENERAL'",
          // Order notices (HK-0025): URGENT | OVERDUE | PRIORITY, and the order they name.
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS priority TEXT",
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS order_no TEXT",
          "ALTER TABLE announcements ADD COLUMN IF NOT EXISTS order_id TEXT",
        ]);
      } catch {
        retryNextCall = true;
      }
    },
  );
}

// The four announcement categories. GENERAL is the back-compat default.
type AnnouncementCategory = "GENERAL" | "WARNING" | "SOP" | "LEARNING";

// Normalize an arbitrary stored/incoming value (missing / unknown / lowercase)
// to a known category, uppercased, defaulting to GENERAL. Mirrors the FE helper
// in src/lib/announcement-category.ts so both sides agree.
function readCategory(v: unknown): AnnouncementCategory {
  const s = String(v ?? "").trim().toUpperCase();
  if (s === "WARNING" || s === "SOP" || s === "LEARNING") return s;
  return "GENERAL";
}

// One attached media file on an announcement. `fileId` points at the existing
// /api/files store; `name` is the original filename (for the PDF download
// label) and `mime` drives how the worker portal renders it (image/video/pdf).
export type AnnouncementAttachment = {
  fileId: string;
  name: string;
  mime: string;
};

// Coerce arbitrary request/DB input into a clean attachments array. Tolerates a
// parsed array OR a JSON string (the PG driver may hand TEXT back either way),
// drops any entry missing a fileId, and trims/normalizes the three fields.
function normalizeAttachments(raw: unknown): AnnouncementAttachment[] {
  let arr: unknown = raw;
  if (typeof arr === "string") {
    const s = arr.trim();
    if (!s) return [];
    try {
      arr = JSON.parse(s);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: AnnouncementAttachment[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const fileId = String(o.fileId ?? "").trim();
    if (!fileId) continue;
    out.push({
      fileId,
      name: String(o.name ?? "").trim(),
      mime: String(o.mime ?? "").trim(),
    });
  }
  return out;
}

// The Postgres driver transforms snake_case columns to camelCase ON READ
// (db-pg toCamel), so a `SELECT *` hands back isActive/expiresAt/createdAt/…,
// NOT is_active/… . Declare BOTH and read dual-keyed (camelCase first,
// snake_case fallback) — the #1 Hookka read-gotcha. Without this the worker
// GET drops every row and the admin list shows everything as Hidden.
type AnnouncementRow = {
  id: string;
  org_id?: string;
  orgId?: string;
  title: string;
  body: string;
  is_active?: boolean | number | null;
  isActive?: boolean | number | null;
  expires_at?: string | null;
  expiresAt?: string | null;
  created_by?: string | null;
  createdBy?: string | null;
  created_at?: string | null;
  createdAt?: string | null;
  updated_at?: string | null;
  updatedAt?: string | null;
  // Last time the office tapped "Remind" on this notice. The worker GET
  // compares it against this worker's ack time to decide whether to re-pop.
  reminded_at?: string | null;
  remindedAt?: string | null;
  // Auto-translation blob. The PG driver may hand it back as a parsed object
  // OR as a JSON string depending on the column type/path, and the toCamel
  // folder leaves the all-lowercase `translations` key as-is — but we still
  // read it dual-keyed defensively (translations / translations_json).
  translations?: AnnouncementTranslations | string | null;
  translations_json?: AnnouncementTranslations | string | null;
  // Media manifest — a JSON string (TEXT column) of {fileId,name,mime} entries.
  // The toCamel folder leaves the all-lowercase `attachments` key as-is, but we
  // read dual-keyed defensively just like translations above.
  attachments?: string | unknown[] | null;
  attachments_json?: string | unknown[] | null;
  // Targeting (snake_case columns; the PG driver folds them to camelCase on
  // read → declare both and read dual-keyed). target_dept_codes /
  // target_worker_ids are JSON string arrays (TEXT); target_type is one of
  // ALL | DEPTS | WORKERS | MIXED.
  target_type?: string | null;
  targetType?: string | null;
  target_dept_codes?: string | string[] | null;
  targetDeptCodes?: string | string[] | null;
  target_worker_ids?: string | string[] | null;
  targetWorkerIds?: string | string[] | null;
  // Category — GENERAL | WARNING | SOP | LEARNING. A single lowercase-word
  // column, so the PG driver hands it back as `category` unchanged; declared
  // dual-keyed defensively. Missing/unknown normalizes to GENERAL on read.
  category?: string | null;
  // Order notice (HK-0025) — all null on an ordinary announcement.
  priority?: string | null;
  order_no?: string | null;
  orderNo?: string | null;
  order_id?: string | null;
  orderId?: string | null;
};

// Targeting kinds. ALL = everyone (the back-compat default); the others narrow
// the audience to departments and/or specific workers.
type TargetType = "ALL" | "DEPTS" | "WORKERS" | "MIXED";

function isActiveFlag(v: boolean | number | null): boolean {
  // Postgres returns a real boolean; the SQLite/d1-compat path can hand back
  // 0/1. Treat anything truthy-by-DB-convention as active.
  return v === true || v === 1;
}

function notExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return true;
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return true; // unparseable → don't hide it
  return t > Date.now();
}

// True when the office reminded this notice AFTER the worker last acked it — in
// which case the popup gate should treat it as un-acked again (re-pop). A
// missing/unparseable remindedAt means "never reminded" → not reminded-since.
// A missing ackedAt means the worker never acked → handled by the caller
// (already absent from the acked set), so we conservatively return false here.
function isRemindedSince(
  remindedAt: string | null,
  ackedAt: string | null,
): boolean {
  if (!remindedAt) return false;
  const r = Date.parse(remindedAt);
  if (Number.isNaN(r)) return false;
  if (!ackedAt) return false;
  const a = Date.parse(ackedAt);
  if (Number.isNaN(a)) return false;
  return r > a;
}

// Normalize the stored translations value to a parsed object (or null). The PG
// driver may return JSONB as a real object OR as a JSON string; tolerate both.
function readTranslations(
  r: AnnouncementRow,
): AnnouncementTranslations | null {
  const raw = r.translations ?? r.translations_json ?? null;
  if (raw == null) return null;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw) as AnnouncementTranslations;
    } catch {
      return null;
    }
  }
  return raw;
}

// Parse a stored JSON string-array (target dept codes / worker ids). Tolerates
// a JSON string OR an already-parsed array (the PG driver may hand TEXT back
// either way); returns a clean string[] (possibly empty), dropping blanks.
function readStringArray(
  v: string | string[] | null | undefined,
): string[] {
  if (v == null) return [];
  let arr: unknown = v;
  if (typeof v === "string") {
    if (!v.trim()) return [];
    try {
      arr = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr.filter((x): x is string => typeof x === "string" && x.length > 0);
}

// Normalize the stored/incoming target_type to a known kind, defaulting to ALL.
function readTargetType(r: AnnouncementRow): TargetType {
  const t = String(r.targetType ?? r.target_type ?? "ALL").toUpperCase();
  return t === "DEPTS" || t === "WORKERS" || t === "MIXED" ? t : "ALL";
}

// Public (worker-facing) shape — camelCase for the frontend. Same shape the
// admin list uses so one TS type covers both pages.
function toPublic(r: AnnouncementRow) {
  return {
    id: r.id,
    title: r.title,
    body: r.body ?? "",
    isActive: isActiveFlag(r.isActive ?? r.is_active ?? null),
    expiresAt: r.expiresAt ?? r.expires_at ?? null,
    createdAt: r.createdAt ?? r.created_at ?? null,
    createdBy: r.createdBy ?? r.created_by ?? null,
    // When the office last tapped "Remind" on this notice (or null). The worker
    // popup gate uses this to decide the ONE legitimate re-pop: a notice the
    // worker already tapped "Got it" on re-pops only when remindedAt is newer
    // than the worker's local ack timestamp. Surfacing it lets the device make
    // that call itself, so a fire-and-forget ack POST that lags or fails can no
    // longer cause a spurious re-pop (the device never deletes its own ack just
    // because the server's ackedIds hasn't caught up).
    remindedAt: r.remindedAt ?? r.reminded_at ?? null,
    // All four translations (or null). The worker FE picks the one matching
    // the worker's chosen portal language, falling back to title/body above.
    translations: readTranslations(r),
    // Media attachments (image/video/PDF). Always an array (empty when none) so
    // both the worker portal and the admin list can map over it directly.
    attachments: normalizeAttachments(r.attachments ?? r.attachments_json ?? null),
    // Targeting — the office list shows a "To: …" summary off these; the worker
    // GET filters on them before a notice ever reaches a phone.
    targetType: readTargetType(r),
    targetDeptCodes: readStringArray(
      r.targetDeptCodes ?? r.target_dept_codes ?? null,
    ),
    targetWorkerIds: readStringArray(
      r.targetWorkerIds ?? r.target_worker_ids ?? null,
    ),
    // Category — normalized (uppercase, unknown/missing → GENERAL) so the office
    // list + worker portal always get one of the four known values.
    category: readCategory(r.category),
    // Order notice (HK-0025): null / null / null on an ordinary announcement.
    priority: readOrderPriority(r.priority) as OrderPriority | null,
    orderNo: r.orderNo ?? r.order_no ?? null,
    orderId: r.orderId ?? r.order_id ?? null,
  };
}

// Derive the canonical target_type from which target lists are non-empty.
// Empty both → ALL (everyone); only depts → DEPTS; only workers → WORKERS;
// both → MIXED. The worker GET can then short-circuit on ALL.
function deriveTargetType(deptCodes: string[], workerIds: string[]): TargetType {
  const hasDepts = deptCodes.length > 0;
  const hasWorkers = workerIds.length > 0;
  if (hasDepts && hasWorkers) return "MIXED";
  if (hasDepts) return "DEPTS";
  if (hasWorkers) return "WORKERS";
  return "ALL";
}

function genId(): string {
  return `ann-${crypto.randomUUID().slice(0, 12)}`;
}

// ============================================================
// ADMIN sub-app — mounted at /api/announcements (after authMiddleware).
// Every mutation is gated by requirePermission; SUPER_ADMIN/ADMIN bypass.
// ============================================================
const admin = new Hono<Env>();

// Resolve the active org for an admin request, defaulting to 'hookka' for the
// single-tenant install (matches the column default + the worker side).
function adminOrgId(c: Context<Env>): string {
  return tryGetOrgId(c) ?? DEFAULT_ORG_ID;
}

// GET /api/announcements — list ALL (active + inactive) for the office to
// manage. Newest first.
admin.get("/", async (c) => {
  const denied = await requirePermission(c, "announcements", "read");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  // Capped at the newest 300 (it grows forever); a cut list says so through
  // X-List-Truncated like every other capped list (list-cap.ts).
  const res = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE org_id = ? ORDER BY created_at DESC, id DESC LIMIT 301",
  )
    .bind(orgId)
    .all<AnnouncementRow>();
  const rows = capList(c, res.results, 300);
  // "Sent by" for the notification history: created_by holds a user id.
  const senderIds = [
    ...new Set(
      rows
        .map((r) => r.createdBy ?? r.created_by)
        .filter((v): v is string => !!v),
    ),
  ];
  const nameById = new Map<string, string>();
  if (senderIds.length > 0) {
    const u = await c.var.DB.prepare(
      `SELECT id, displayName FROM users WHERE orgId = ? AND id IN (${senderIds.map(() => "?").join(",")})`,
    )
      .bind(orgId, ...senderIds)
      .all<{ id: string; displayName?: string | null }>();
    for (const x of u.results ?? []) {
      if (x.displayName) nameById.set(x.id, x.displayName);
    }
  }
  return c.json({
    success: true,
    data: rows.map((r) => ({
      ...toPublic(r),
      createdByName: nameById.get(r.createdBy ?? r.created_by ?? "") ?? null,
    })),
  });
});

// GET /api/announcements/:id/acks — read-receipt for one announcement. Splits
// the notice's audience (ACTIVE workers it targets, see audienceRoster) into
// who has acknowledged it (with the ack time) and who hasn't. Gated by the same
// `read` permission as the list. Read the join columns dual-keyed because the
// PG driver folds acked_at → ackedAt on read.
admin.get("/:id/acks", async (c) => {
  const denied = await requirePermission(c, "announcements", "read");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  const id = c.req.param("id");
  // Confirm the announcement exists for this org (404 otherwise) so the office
  // never sees a phantom read-receipt for a deleted/foreign id.
  const ann = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .first<AnnouncementRow>();
  if (!ann) {
    return c.json({ success: false, error: "Announcement not found" }, 404);
  }
  // The "everyone who should have read this" side.
  const roster = await audienceRoster(c.var.DB, ann);
  // This announcement's ack rows → worker_id → acked_at (dual-keyed read).
  const ackRes = await c.var.DB.prepare(
    "SELECT worker_id, acked_at FROM announcement_acks WHERE announcement_id = ?",
  )
    .bind(id)
    .all<{
      worker_id?: string;
      workerId?: string;
      acked_at?: string | null;
      ackedAt?: string | null;
    }>();
  const ackedAtByWorker = new Map<string, string | null>();
  for (const a of ackRes.results ?? []) {
    const wid = a.workerId ?? a.worker_id;
    if (wid) ackedAtByWorker.set(wid, a.ackedAt ?? a.acked_at ?? null);
  }
  const acked: Array<{
    id: string;
    name: string;
    empNo: string;
    ackedAt: string | null;
  }> = [];
  const pending: Array<{ id: string; name: string; empNo: string }> = [];
  for (const w of roster) {
    const name = w.name ?? "";
    const empNo = w.empNo ?? "";
    if (ackedAtByWorker.has(w.id)) {
      acked.push({ id: w.id, name, empNo, ackedAt: ackedAtByWorker.get(w.id) ?? null });
    } else {
      pending.push({ id: w.id, name, empNo });
    }
  }
  // Sort acked newest-first so the most recent reads sit at the top.
  acked.sort((x, y) => {
    const tx = x.ackedAt ? Date.parse(x.ackedAt) : 0;
    const ty = y.ackedAt ? Date.parse(y.ackedAt) : 0;
    return (Number.isNaN(ty) ? 0 : ty) - (Number.isNaN(tx) ? 0 : tx);
  });
  return c.json({
    success: true,
    data: {
      total: roster.length,
      ackedCount: acked.length,
      acked,
      pending,
    },
  });
});

// GET /api/announcements/erp-users — the ERP users the Overview "Send
// Notification" dialog can pick (HK-0154): active users of this org. Gated like
// the send itself, so a sender needs no users:read to fill the picker.
admin.get("/erp-users", async (c) => {
  const denied = await requirePermission(c, "announcements", "create");
  if (denied) return denied;
  const res = await c.var.DB.prepare(
    "SELECT id, email, displayName FROM users WHERE isActive = 1 AND (orgId = ? OR orgId IS NULL)",
  )
    .bind(adminOrgId(c))
    .all<{ id: string; email: string | null; displayName?: string | null; display_name?: string | null }>();
  const data = (res.results ?? [])
    .map((u) => ({
      id: u.id,
      name: u.displayName ?? u.display_name ?? u.email ?? u.id,
      email: u.email ?? "",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return c.json({ success: true, data });
});

// One bell row per ERP user (HK-0154) — the top-bar bell and the /m Updates
// tab both read /api/notifications. An order notice gets a per-day id per user,
// so a retry or double click is a no-op; returns how many users got a NEW row.
async function notifyErpUsers(
  c: Context<Env>,
  orgId: string,
  userIds: string[],
  n: { title: string; text: string; priority: OrderPriority | null; orderId: string | null; link?: string | null },
): Promise<number> {
  const db = c.var.DB;
  await ensureNotificationsUserColumn(db);
  const base = n.priority && n.orderId
    ? `ordnote-${mytDayStartIso()}-${n.priority}-${n.orderId}`
    : genId();
  const ids = userIds.map((u) => `${base}-${u}`);
  const seen = await db
    .prepare(`SELECT id FROM notifications WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: string }>();
  const already = new Set((seen.results ?? []).map((r) => String(r.id)));
  const fresh = userIds.filter((_, i) => !already.has(ids[i]));
  if (fresh.length === 0) return 0;
  const severity = n.priority && orderNoticeCategory(n.priority) === "WARNING" ? "WARNING" : "INFO";
  const nowIso = new Date().toISOString();
  await db.batch(
    fresh.map((u) =>
      db
        .prepare(
          `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
           VALUES (?, 'PRODUCTION', ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .bind(`${base}-${u}`, n.title, n.text, severity, n.link ?? null, nowIso, orgId, u),
    ),
  );
  return fresh.length;
}

// POST /api/announcements — create. Body: { title, body?, expiresAt? }
admin.post("/", async (c) => {
  const denied = await requirePermission(c, "announcements", "create");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  const body = await c.req.json().catch(() => ({}));
  let title = String((body as { title?: unknown }).title ?? "").trim();
  let text = String((body as { body?: unknown }).body ?? "").trim();
  // Order notice (HK-0025): the client sends priority + orderIds (+ note); the
  // server looks the orders up by id AND org and builds the text itself, so a
  // client cannot name an order it does not own or spoof its number.
  const priority = readOrderPriority((body as { priority?: unknown }).priority);
  // ERP users (HK-0154) get a bell row, not the worker-phone announcement. When
  // they are the ONLY audience no announcement is written: an empty worker
  // target would mean ALL workers.
  const reqUserIds = [
    ...new Set(readStringArray((body as { targetUserIds?: unknown }).targetUserIds as string[] | undefined)),
  ];
  const usersOnly =
    reqUserIds.length > 0 &&
    readStringArray((body as { targetDeptCodes?: unknown }).targetDeptCodes as string[] | undefined).length === 0 &&
    readStringArray((body as { targetWorkerIds?: unknown }).targetWorkerIds as string[] | undefined).length === 0;
  let orderNo: string | null = null;
  let orderId: string | null = null;
  let orderLink: string | null = null;
  if (priority) {
    const ids = [
      ...new Set(
        readStringArray(
          (body as { orderIds?: unknown }).orderIds as string[] | undefined,
        ),
      ),
    ];
    if (ids.length === 0 || ids.length > MAX_NOTICE_ORDERS) {
      return c.json(
        {
          success: false,
          error: `Select 1 to ${MAX_NOTICE_ORDERS} orders per notification`,
        },
        400,
      );
    }
    const found = await c.var.DB.prepare(
      `SELECT po.id, po.poNo, po.productName, po.productCode, po.status,
              po.targetEndDate,
              (SELECT so.hookkaExpectedDD FROM sales_orders so
                WHERE so.id = po.salesOrderId) AS hookkaExpectedDD,
              (SELECT so.customerPOId FROM sales_orders so
                WHERE so.id = po.salesOrderId) AS customerPOId
         FROM production_orders po
        WHERE po.orgId = ? AND po.id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(orgId, ...ids)
      .all<Record<string, string | null>>();
    const byId = new Map((found.results ?? []).map((r) => [String(r.id), r]));
    const missing = ids.filter((i) => !byId.has(i));
    if (missing.length > 0) {
      return c.json(
        { success: false, error: `Order not found: ${missing.join(", ")}` },
        404,
      );
    }
    const orders = ids.map((i) => byId.get(i)!);
    const built = buildOrderNotice({
      priority,
      orders: orders.map((r) => ({
        poNo: String(r.poNo ?? ""),
        model: String(r.productName || r.productCode || ""),
        requiredDate: String(r.hookkaExpectedDD || r.targetEndDate || ""),
        customerPO: String(r.customerPOId ?? r.customerpoid ?? r.customer_po_id ?? ""),
      })),
      note: String((body as { note?: unknown }).note ?? "").slice(0, 300),
    });
    title = built.title;
    text = built.body;
    orderNo = orders.map((r) => r.poNo).join(", ");
    orderId = ids.slice().sort().join(",");
    orderLink = orderNoticeLink(orders.map((r) => ({ id: String(r.id), poNo: String(r.poNo ?? "") })));
    // Dedupe: the same orders + priority already sent today (Malaysia day) -> 409, so a
    // retry / double click never re-alerts the floor. (ERP-user rows dedupe by id.)
    const dup = usersOnly ? null : await c.var.DB.prepare(
      `SELECT id FROM announcements
        WHERE org_id = ? AND priority = ? AND order_id = ? AND created_at >= ?
        LIMIT 1`,
    )
      .bind(orgId, priority, orderId, mytDayStartIso())
      .first<{ id: string }>();
    if (dup) {
      return c.json(
        {
          success: false,
          error: "This notification was already sent today for these orders",
        },
        409,
      );
    }
  }
  if (!title) {
    return c.json({ success: false, error: "Title is required" }, 400);
  }
  if (reqUserIds.length > 200) {
    return c.json({ success: false, error: "Pick at most 200 ERP users" }, 400);
  }
  if (reqUserIds.length > 0) {
    // Only active users of this org — checked before anything is written.
    const ok = await c.var.DB.prepare(
      `SELECT id FROM users WHERE isActive = 1 AND (orgId = ? OR orgId IS NULL)
          AND id IN (${reqUserIds.map(() => "?").join(",")})`,
    )
      .bind(orgId, ...reqUserIds)
      .all<{ id: string }>();
    const known = new Set((ok.results ?? []).map((r) => String(r.id)));
    const missing = reqUserIds.filter((u) => !known.has(u));
    if (missing.length > 0) {
      return c.json({ success: false, error: `User not found: ${missing.join(", ")}` }, 400);
    }
  }
  if (usersOnly) {
    const notified = await notifyErpUsers(c, orgId, reqUserIds, { title, text, priority, orderId, link: orderLink });
    if (notified === 0) {
      return c.json(
        { success: false, error: "This notification was already sent today for these orders" },
        409,
      );
    }
    return c.json({ success: true, data: { notifiedUsers: notified } }, 201);
  }
  // Optional expiry — accept an ISO/date string; store it verbatim when it
  // parses, else reject (reject-don't-normalize). Empty/absent → never expires.
  const rawExpiry = (body as { expiresAt?: unknown }).expiresAt;
  let expiresAt: string | null = null;
  if (rawExpiry != null && String(rawExpiry).trim() !== "") {
    const t = Date.parse(String(rawExpiry));
    if (Number.isNaN(t)) {
      return c.json({ success: false, error: "Invalid expiry date" }, 400);
    }
    expiresAt = new Date(t).toISOString();
  }
  // Optional media manifest — image/video/PDF already uploaded via /api/files.
  // Normalized (drops malformed entries); stored as a JSON string (null when
  // none) so the column stays empty for text-only notices.
  const attachments = normalizeAttachments(
    (body as { attachments?: unknown }).attachments,
  );
  // Optional targeting. The composer passes targetDeptCodes / targetWorkerIds
  // (empty when "All"); we derive the canonical target_type from which lists are
  // non-empty. Absent both → ALL (back-compat: everyone sees it).
  const reqDeptCodes = readStringArray(
    (body as { targetDeptCodes?: unknown }).targetDeptCodes as
      | string
      | string[]
      | null
      | undefined,
  );
  const reqWorkerIds = readStringArray(
    (body as { targetWorkerIds?: unknown }).targetWorkerIds as
      | string
      | string[]
      | null
      | undefined,
  );
  const targetType = deriveTargetType(reqDeptCodes, reqWorkerIds);
  // Category — GENERAL | WARNING | SOP | LEARNING; default/invalid → GENERAL.
  // Order notice (HK-0025): URGENT / OVERDUE are always WARNING so the phone
  // highlights them whatever category the client sent.
  const category =
    priority && orderNoticeCategory(priority) === "WARNING"
      ? "WARNING"
      : readCategory((body as { category?: unknown }).category);
  const userId =
    (c as unknown as { get: (k: string) => string | undefined }).get(
      "userId",
    ) ?? null;
  const id = genId();
  const nowIso = new Date().toISOString();
  // Translate the notice into all four worker-portal languages ONCE on POST,
  // best-effort: a Claude failure / missing key returns null and we still
  // INSERT (workers then see the original text). Await before INSERT so the
  // row lands fully translated; the call is short + rare so blocking is fine.
  const translations = await translateAnnouncement({
    title,
    body: text,
    apiKey: c.env.ANTHROPIC_API_KEY,
  });
  await c.var.DB.prepare(
    `INSERT INTO announcements
       (id, org_id, title, body, is_active, expires_at, created_by, created_at,
        translations, attachments, target_type, target_dept_codes, target_worker_ids,
        category, priority, order_no, order_id)
     VALUES (?, ?, ?, ?, TRUE, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      orgId,
      title,
      text,
      expiresAt,
      userId,
      nowIso,
      translations ? JSON.stringify(translations) : null,
      attachments.length ? JSON.stringify(attachments) : null,
      targetType,
      reqDeptCodes.length ? JSON.stringify(reqDeptCodes) : null,
      reqWorkerIds.length ? JSON.stringify(reqWorkerIds) : null,
      category,
      priority,
      orderNo,
      orderId,
    )
    .run();
  const row = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ?",
  )
    .bind(id)
    .first<AnnouncementRow>();
  // Web Push fan-out (additive, best-effort). Push the new notice to every
  // subscribed worker device that the notice is targeted at — ALL → no filter;
  // DEPTS/WORKERS/MIXED → pass the same dept/worker lists the worker GET filters
  // on (sendPushToSubscribers resolves dept codes → worker ids and intersects).
  // Wrapped in try/catch so a push error can NEVER block or fault the create.
  try {
    await sendPushToSubscribers(c.var.DB, c.env, {
      title,
      body: text || title,
      url: "/worker",
      tag: `ann-${id}`,
      // ALL → leave both undefined (everyone). Otherwise pass whichever lists
      // are non-empty so the helper narrows to the same audience the worker
      // GET would show this notice to.
      targetDeptCodes: reqDeptCodes.length ? reqDeptCodes : undefined,
      targetWorkerIds: reqWorkerIds.length ? reqWorkerIds : undefined,
    });
  } catch (err) {
    // Best-effort only — log and move on. The announcement is already created.
    console.error("[announcements] push fan-out failed (non-fatal):", err);
  }
  if (reqUserIds.length > 0) {
    // Best-effort like the push: the announcement already exists.
    try {
      await notifyErpUsers(c, orgId, reqUserIds, { title, text, priority, orderId, link: orderLink });
    } catch (err) {
      console.error("[announcements] ERP-user bell rows failed (non-fatal):", err);
    }
  }
  return c.json({ success: true, data: row ? toPublic(row) : null }, 201);
});

// PATCH /api/announcements/:id — toggle active (deactivate/reactivate) or edit.
// Body: { isActive?, title?, body?, expiresAt? }
admin.patch("/:id", async (c) => {
  const denied = await requirePermission(c, "announcements", "update");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  const id = c.req.param("id");
  const existing = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .first<AnnouncementRow>();
  if (!existing) {
    return c.json({ success: false, error: "Announcement not found" }, 404);
  }
  const body = await c.req.json().catch(() => ({}));
  const sets: string[] = [];
  const binds: unknown[] = [];
  // Track whether title/body changed so we re-translate; if either changes we
  // re-run the whole pair (translation always needs both). Seed from the
  // existing row so a title-only edit still re-translates against the old body.
  let textChanged = false;
  let nextTitle = existing.title;
  let nextText = existing.body ?? "";
  if ("isActive" in (body as object)) {
    sets.push("is_active = ?");
    binds.push((body as { isActive?: unknown }).isActive ? true : false);
  }
  if (typeof (body as { title?: unknown }).title === "string") {
    const title = String((body as { title: string }).title).trim();
    if (!title) {
      return c.json({ success: false, error: "Title is required" }, 400);
    }
    sets.push("title = ?");
    binds.push(title);
    nextTitle = title;
    textChanged = true;
  }
  if (typeof (body as { body?: unknown }).body === "string") {
    const text = String((body as { body: string }).body).trim();
    sets.push("body = ?");
    binds.push(text);
    nextText = text;
    textChanged = true;
  }
  // Replace the media manifest when the body carries `attachments` (a full
  // array — the composer always sends the complete current set). Absent key =
  // leave the existing attachments untouched.
  if ("attachments" in (body as object)) {
    const next = normalizeAttachments(
      (body as { attachments?: unknown }).attachments,
    );
    sets.push("attachments = ?");
    binds.push(next.length ? JSON.stringify(next) : null);
  }
  // Re-target when the body carries EITHER targeting list (the composer sends
  // the full current set). We rewrite all three columns together so the derived
  // target_type stays consistent: re-reading the OTHER list from the body if
  // present, else from the existing row, so a depts-only edit doesn't wipe a
  // previously-set worker list (and vice-versa).
  if (
    "targetDeptCodes" in (body as object) ||
    "targetWorkerIds" in (body as object)
  ) {
    const nextDepts =
      "targetDeptCodes" in (body as object)
        ? readStringArray(
            (body as { targetDeptCodes?: unknown }).targetDeptCodes as
              | string
              | string[]
              | null
              | undefined,
          )
        : readStringArray(
            existing.targetDeptCodes ?? existing.target_dept_codes ?? null,
          );
    const nextWorkers =
      "targetWorkerIds" in (body as object)
        ? readStringArray(
            (body as { targetWorkerIds?: unknown }).targetWorkerIds as
              | string
              | string[]
              | null
              | undefined,
          )
        : readStringArray(
            existing.targetWorkerIds ?? existing.target_worker_ids ?? null,
          );
    sets.push("target_type = ?");
    binds.push(deriveTargetType(nextDepts, nextWorkers));
    sets.push("target_dept_codes = ?");
    binds.push(nextDepts.length ? JSON.stringify(nextDepts) : null);
    sets.push("target_worker_ids = ?");
    binds.push(nextWorkers.length ? JSON.stringify(nextWorkers) : null);
  }
  // Category edit — only when the body carries `category`. Normalized to one of
  // the four known values (default/invalid → GENERAL). Absent key = unchanged.
  if ("category" in (body as object)) {
    sets.push("category = ?");
    binds.push(readCategory((body as { category?: unknown }).category));
  }
  if ("expiresAt" in (body as object)) {
    const raw = (body as { expiresAt?: unknown }).expiresAt;
    if (raw == null || String(raw).trim() === "") {
      sets.push("expires_at = ?");
      binds.push(null);
    } else {
      const t = Date.parse(String(raw));
      if (Number.isNaN(t)) {
        return c.json({ success: false, error: "Invalid expiry date" }, 400);
      }
      sets.push("expires_at = ?");
      binds.push(new Date(t).toISOString());
    }
  }
  if (sets.length === 0) {
    return c.json({ success: true, data: toPublic(existing) });
  }
  // Re-translate when the title or body changed (the only fields that affect
  // translations). Best-effort, same posture as POST: a failure stores null
  // and the worker FE falls back to the freshly-edited original text.
  if (textChanged) {
    const retranslated = await translateAnnouncement({
      title: nextTitle,
      body: nextText,
      apiKey: c.env.ANTHROPIC_API_KEY,
    });
    sets.push("translations = ?");
    binds.push(retranslated ? JSON.stringify(retranslated) : null);
  }
  sets.push("updated_at = ?");
  binds.push(new Date().toISOString());
  binds.push(id, orgId);
  await c.var.DB.prepare(
    `UPDATE announcements SET ${sets.join(", ")} WHERE id = ? AND org_id = ?`,
  )
    .bind(...binds)
    .run();
  const row = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ?",
  )
    .bind(id)
    .first<AnnouncementRow>();
  return c.json({ success: true, data: row ? toPublic(row) : null });
});

// POST /api/announcements/:id/remind — re-surface the notice to the workers who
// haven't acknowledged it. The worker app has NO push, so "remind" just stamps
// reminded_at on the announcement; the (now server-driven) worker popup treats
// a notice reminded AFTER a worker's ack as un-acked again, so it re-pops on
// that worker's next app open. A never-acked worker already sees the popup, so
// remind is idempotent and sends NOTHING external. Returns the un-acked count
// so the office can show "re-popped for N" and chase them in person. Gated by
// the `update` permission (same as hide/edit).
admin.post("/:id/remind", async (c) => {
  const denied = await requirePermission(c, "announcements", "update");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  const id = c.req.param("id");
  const ann = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .first<AnnouncementRow>();
  if (!ann) {
    return c.json({ success: false, error: "Announcement not found" }, 404);
  }
  // Scope (owner 2026-06-27): "all" forces a fresh acknowledgment from the
  // WHOLE roster — it wipes the read-receipts so every worker (acked included)
  // becomes un-acked again and definitively re-pops. "unacked" (default) leaves
  // the acked workers' receipts intact and re-pops only those who haven't tapped
  // "Got it" yet. Body is optional → no/!json body keeps the default.
  let scope: "all" | "unacked" = "unacked";
  try {
    const body = (await c.req.json().catch(() => null)) as {
      scope?: unknown;
    } | null;
    if (body && body.scope === "all") scope = "all";
  } catch {
    /* no body / not json → default unacked */
  }
  // Count the un-acked audience (the same split the acks endpoint uses).
  const rosterIds = (await audienceRoster(c.var.DB, ann)).map((w) => w.id);
  const ackRes = await c.var.DB.prepare(
    "SELECT worker_id FROM announcement_acks WHERE announcement_id = ?",
  )
    .bind(id)
    .all<{ worker_id?: string; workerId?: string }>();
  const ackedSet = new Set<string>();
  for (const a of ackRes.results ?? []) {
    const wid = a.workerId ?? a.worker_id;
    if (wid) ackedSet.add(wid);
  }
  const unackedCount = rosterIds.filter((wid) => !ackedSet.has(wid)).length;
  // "Remind all" → wipe the read-receipts so EVERY worker re-pops and the office
  // tracks the re-acknowledgment from a clean 0-of-N.
  if (scope === "all") {
    await c.var.DB.prepare(
      "DELETE FROM announcement_acks WHERE announcement_id = ?",
    )
      .bind(id)
      .run();
  }
  // Bump reminded_at so the worker gate re-pops for anyone whose ack predates
  // it (and the never-acked already see it). One stamp, no per-worker fan-out.
  await c.var.DB.prepare(
    "UPDATE announcements SET reminded_at = ? WHERE id = ? AND org_id = ?",
  )
    .bind(new Date().toISOString(), id, orgId)
    .run();
  // After "all" the whole roster is pending again; "unacked" returns the split.
  const pendingCount = scope === "all" ? rosterIds.length : unackedCount;
  return c.json({ success: true, pendingCount, scope });
});

// DELETE /api/announcements/:id — hard delete (row count is tiny; the soft
// "deactivate" path above is PATCH isActive=false).
admin.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "announcements", "delete");
  if (denied) return denied;
  await ensureAnnouncementsTable(c.var.DB);
  const orgId = adminOrgId(c);
  const id = c.req.param("id");
  await c.var.DB.prepare(
    "DELETE FROM announcements WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .run();
  // Clean up the read-receipt rows so a future announcement that reuses the id
  // (it won't — ids are random — but defensively) can't inherit stale acks.
  await c.var.DB.prepare(
    "DELETE FROM announcement_acks WHERE announcement_id = ?",
  )
    .bind(id)
    .run();
  return c.json({ success: true });
});

// ============================================================
// WORKER sub-app — mounted at /api/worker/announcements.
// Worker-token authed (same as the rest of the worker portal). Read-only,
// returns only the ACTIVE + not-expired rows, newest first.
// ============================================================
const worker = new Hono<Env>();

// Default-protect: every route in this worker sub-app requires a valid worker
// token (the worker-portal convention — worker-auth-default-protect.test.mjs),
// so a future handler added here can't accidentally ship unauthenticated. We
// stash the resolved workerId on the context so the ack handler below doesn't
// have to re-resolve it (the same token → the same workers.id).
worker.use("*", async (c, next) => {
  const id = await resolveWorkerToken(c.var.DB, c.req.header("x-worker-token"));
  if (!id) return c.json({ success: false, error: "Not authenticated" }, 401);
  (c as unknown as { set: (k: string, v: unknown) => void }).set(
    "workerId",
    id,
  );
  await next();
});

// Read the workerId the middleware stashed. Always present here because the
// middleware 401s before any handler runs without a valid token.
function workerIdOf(c: Context<Env>): string {
  return (
    (c as unknown as { get: (k: string) => string | undefined }).get(
      "workerId",
    ) ?? ""
  );
}

// Cap on the past/archive list so a worker phone never pulls an unbounded
// history. The office row count is tiny, but keep it bounded anyway.
const PAST_ANNOUNCEMENTS_LIMIT = 30;

// Resolve THIS worker's department code set (uppercased) so the GET can filter
// targeted notices before they reach the phone. The `workers` table predates
// the snake_case rule, so it's queried with bare camelCase names (matches
// worker.ts). departmentCodes is the multi-dept JSON array (e.g. an Operator
// Leader); fall back to the single departmentCode. A worker matches a DEPTS
// notice if ANY of their codes is targeted.
async function workerDeptCodes(
  db: D1Database,
  workerId: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!workerId) return out;
  const row = await db
    .prepare("SELECT departmentCode, departmentCodes FROM workers WHERE id = ?")
    .bind(workerId)
    .first<{
      departmentCode?: string | null;
      departmentCodes?: string | null;
    }>();
  return row ? deptCodesOf(row) : out;
}

function deptCodesOf(row: {
  departmentCode?: string | null;
  departmentCodes?: string | null;
}): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.add(v.trim().toUpperCase());
  };
  add(row.departmentCode);
  if (row.departmentCodes) {
    try {
      const arr = JSON.parse(row.departmentCodes);
      if (Array.isArray(arr)) for (const x of arr) add(x);
    } catch {
      /* fall back to the single code already added */
    }
  }
  return out;
}

// The office read-receipt audience: ACTIVE workers this notice targets, by the
// same workerCanSee rule the phone uses. Before this it was every ACTIVE worker,
// so a notice sent to 1 person read "1 of 39" (HK-0025, prod 19 Oct). The
// workers table predates the snake_case rule → bare camelCase column names.
async function audienceRoster(
  db: D1Database,
  ann: AnnouncementRow,
): Promise<Array<{ id: string; empNo?: string | null; name?: string | null }>> {
  const res = await db
    .prepare(
      // Employed today by the one rule (owner 2026-11-21).
      `SELECT id, empNo, name, departmentCode, departmentCodes FROM workers WHERE ${employedOnSql("")} ORDER BY name ASC`,
    ).bind(...employedOnParams(todayYmdMY()))
    .all<{
      id: string;
      empNo?: string | null;
      name?: string | null;
      departmentCode?: string | null;
      departmentCodes?: string | null;
    }>();
  return (res.results ?? []).filter((w) =>
    workerCanSee(ann, w.id, deptCodesOf(w)),
  );
}

// A worker sees a notice iff it targets ALL, OR one of their dept codes is in
// target_dept_codes, OR their id is in target_worker_ids. Dept codes compared
// case-insensitively (worker codes are uppercased in workerDeptCodes; we upper
// the targeted codes here too).
function workerCanSee(
  r: AnnouncementRow,
  workerId: string,
  myDeptCodes: Set<string>,
): boolean {
  const type = readTargetType(r);
  if (type === "ALL") return true;
  const depts = readStringArray(
    r.targetDeptCodes ?? r.target_dept_codes ?? null,
  );
  if (depts.some((d) => myDeptCodes.has(d.toUpperCase()))) return true;
  const ids = readStringArray(
    r.targetWorkerIds ?? r.target_worker_ids ?? null,
  );
  if (ids.includes(workerId)) return true;
  return false;
}

// Order notices (URGENT / OVERDUE …) list production orders by id in
// `order_id` (comma-joined). Owner 2026-12-15: an order leaves a worker's
// notice once THAT WORKER'S department has finished its cards on it — Fab Sew
// stops seeing it when Fab Sew is done, Packing still sees it until Packing is
// done. When every order in the notice is finished for this worker, the notice
// is hidden for them. Fallback when the worker's departments have no card on
// the order (office staff, a product with no Foam step …; Fab Cut checks the
// merged set card first): the order leaves
// only when the whole production order is COMPLETED / CANCELLED.
// Worker home only: the office list and the archive keep the notice exactly as
// sent. An order id that no longer exists is left in (unknown is not "done").
const ORDER_DONE = new Set(["COMPLETED", "CANCELLED"]);
const CARD_DONE = new Set(["COMPLETED", "TRANSFERRED", "CANCELLED"]);
async function pruneFinishedOrderNotices(
  db: D1Database,
  rows: ReturnType<typeof toPublic>[],
  myDeptCodes: Set<string>,
): Promise<ReturnType<typeof toPublic>[]> {
  const idsOf = (r: ReturnType<typeof toPublic>) =>
    r.priority && r.orderId
      ? String(r.orderId).split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  const allIds = [...new Set(rows.flatMap(idsOf))];
  if (allIds.length === 0) return rows;
  const byId = new Map<string, { poNo: string; done: boolean }>();
  try {
    const marks = allIds.map(() => "?").join(",");
    const [poRes, jcRes] = await Promise.all([
      db
        .prepare(`SELECT id, poNo, status FROM production_orders WHERE id IN (${marks})`)
        .bind(...allIds)
        .all<{ id: string; poNo?: string; pono?: string; po_no?: string; status?: string }>(),
      myDeptCodes.size
        ? db
            .prepare(
              `SELECT productionOrderId, departmentCode, status FROM job_cards WHERE productionOrderId IN (${marks})`,
            )
            .bind(...allIds)
            .all<{
              productionOrderId?: string; productionorderid?: string; production_order_id?: string;
              departmentCode?: string; departmentcode?: string; department_code?: string;
              status?: string;
            }>()
        : Promise.resolve({ results: [] as never[] }),
    ]);
    // Per order: does this worker's department have cards, and are they all done?
    const mine = new Map<string, { any: boolean; open: boolean }>();
    const mark = (po: string, status: unknown) => {
      const m = mine.get(po) ?? { any: false, open: false };
      m.any = true;
      if (!CARD_DONE.has(String(status ?? "").toUpperCase())) m.open = true;
      mine.set(po, m);
    };
    const hasOwnFabCut = new Set<string>();
    for (const j of jcRes.results ?? []) {
      const po = String(j.productionOrderId ?? j.productionorderid ?? j.production_order_id ?? "");
      const dept = String(j.departmentCode ?? j.departmentcode ?? j.department_code ?? "").toUpperCase();
      if (!po || !myDeptCodes.has(dept)) continue;
      if (dept === "FAB_CUT") hasOwnFabCut.add(po);
      mark(po, j.status);
    }
    // Fab Cut is merged into ONE card per set + fabric that lives on the set's
    // first order only (see coveringFabCut), so a Fab Cut worker's sibling
    // orders carry no Fab Cut card of their own. Judge those by the merged
    // card that cut their fabric — the same match the sequence lock uses.
    if (myDeptCodes.has("FAB_CUT")) {
      for (const id of allIds) {
        if (hasOwnFabCut.has(id)) continue;
        const probe = [{ id: "__notice_probe__", departmentCode: "FAB_SEW" }] as SequenceCard[];
        const withFc = await withCoveringFabCut(db, id, probe);
        for (const fc of withFc) if (fc.id !== "__notice_probe__") mark(id, fc.status);
      }
    }
    for (const o of poRes.results ?? []) {
      const id = String(o.id);
      const m = mine.get(id);
      const poDone = ORDER_DONE.has(String(o.status ?? "").toUpperCase());
      byId.set(id, {
        poNo: String(o.poNo ?? o.pono ?? o.po_no ?? ""),
        done: poDone || (!!m && m.any && !m.open),
      });
    }
  } catch {
    return rows; // never let the cleanup break the worker home
  }
  const out: ReturnType<typeof toPublic>[] = [];
  for (const r of rows) {
    const ids = idsOf(r);
    if (ids.length === 0) {
      out.push(r);
      continue;
    }
    const doneNos = ids
      .map((i) => byId.get(i))
      .filter((o): o is { poNo: string; done: boolean } => !!o && o.done)
      .map((o) => o.poNo);
    if (doneNos.length === 0) {
      out.push(r);
      continue;
    }
    if (doneNos.length >= ids.length) continue; // every order finished → hide
    const base = pruneOrderNotice({ title: r.title, body: r.body ?? "" }, doneNos, ids.length);
    let translations = r.translations;
    if (translations) {
      const next = { ...translations };
      for (const k of Object.keys(next) as (keyof typeof next)[]) {
        const t = next[k];
        if (t) next[k] = pruneOrderNotice({ title: t.title ?? "", body: t.body ?? "" }, doneNos, ids.length);
      }
      translations = next;
    }
    out.push({ ...r, title: base.title, body: base.body, translations });
  }
  return out;
}

worker.get("/", async (c) => {
  await ensureAnnouncementsTable(c.var.DB);
  const workerId = workerIdOf(c);
  // This worker's dept code set — needed by both the active and past branches
  // to filter targeted notices to the right audience.
  const myDeptCodes = await workerDeptCodes(c.var.DB, workerId);

  // ── Past/archive branch (additive) ──────────────────────────────────────
  // GET /api/worker/announcements?include=past returns the notices that have
  // DROPPED OUT of the live list — i.e. hidden (is_active=false) OR expired
  // (expires_at in the past). DELETED rows are hard-deleted from the table, so
  // they can never appear here. Read-only, newest first, capped. No ack/popup
  // data — the archive is purely re-readable history. The live (default) branch
  // below is untouched, so nothing about the existing worker home changes.
  if ((c.req.query("include") ?? "").toLowerCase() === "past") {
    // Archive = notices that have DROPPED OUT of the live list: hidden
    // (is_active=false) OR expired (expires_at in the past). Owner 2026-06-27:
    // an ACKED-but-still-active notice stays on the home banner (folded to its
    // title) — it does NOT come here until it expires. So acked-active rows are
    // deliberately NOT surfaced in the archive.
    // No LIMIT here: who may see a notice is decided below, and a cap before
    // that would drop notices meant for this worker.
    const pastRes = await c.var.DB.prepare(
      "SELECT * FROM announcements WHERE org_id = ? AND (is_active = FALSE OR expires_at <= ?) ORDER BY created_at DESC",
    )
      .bind(DEFAULT_ORG_ID, new Date().toISOString())
      .all<AnnouncementRow>();
    const past = (pastRes.results ?? []).filter(
      (r) =>
        workerCanSee(r, workerId, myDeptCodes) &&
        (!isActiveFlag(r.isActive ?? r.is_active ?? null) ||
          !notExpired(r.expiresAt ?? r.expires_at ?? null)),
    );
    return c.json({
      success: true,
      data: past.slice(0, PAST_ANNOUNCEMENTS_LIMIT).map(toPublic),
    });
  }

  // The worker portal is single-tenant against the default org (no org scope
  // exists anywhere on the worker side). The database leaves out what is hidden
  // or expired; the JS filter below stays for the audience and the exact second.
  // The time is cut to the minute so phones opening together send the same query
  // and the proxy can go on answering it from its cache.
  const res = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE org_id = ? AND is_active = TRUE AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC",
  )
    .bind(DEFAULT_ORG_ID, new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString())
    .all<AnnouncementRow>();
  const active = (res.results ?? []).filter(
    (r) =>
      isActiveFlag(r.isActive ?? r.is_active ?? null) &&
      notExpired(r.expiresAt ?? r.expires_at ?? null) &&
      workerCanSee(r, workerId, myDeptCodes),
  );
  // This worker's ack rows (id + when they acked). Drives the SERVER-side
  // popup gate: the phone re-pops any active notice this worker has NOT acked,
  // OR has acked but was reminded AFTER that ack (remind re-pop). Read
  // dual-keyed (PG folds snake→camel on read).
  const ackRes = active.length
    ? await c.var.DB.prepare(
        `SELECT announcement_id, acked_at FROM announcement_acks WHERE worker_id = ? AND announcement_id IN (${active.map(() => "?").join(",")})`,
      )
        .bind(workerId, ...active.map((r) => r.id))
        .all<{
          announcement_id?: string;
          announcementId?: string;
          acked_at?: string | null;
          ackedAt?: string | null;
        }>()
    : { results: [] };
  const ackedAtById = new Map<string, string | null>();
  for (const a of ackRes.results ?? []) {
    const id = a.announcementId ?? a.announcement_id;
    if (id) ackedAtById.set(id, a.ackedAt ?? a.acked_at ?? null);
  }
  // The ids the popup should treat as already-acknowledged: acked AND not
  // reminded-since. If reminded_at is newer than this worker's ack, the notice
  // is un-acked again so the popup re-shows (and a fresh tap re-stamps it).
  const ackedIds: string[] = [];
  for (const r of active) {
    if (!ackedAtById.has(r.id)) continue;
    const ackedAt = ackedAtById.get(r.id) ?? null;
    const remindedAt = r.remindedAt ?? r.reminded_at ?? null;
    if (isRemindedSince(remindedAt, ackedAt)) continue; // re-pop
    ackedIds.push(r.id);
  }
  return c.json({
    success: true,
    data: await pruneFinishedOrderNotices(c.var.DB, active.map(toPublic), myDeptCodes),
    // Server-driven popup gate: the phone seeds its ack set from this, falling
    // back to its localStorage cache only when this field is absent (offline).
    ackedIds,
  });
});

// POST /api/worker/announcements/:id/ack — record THIS worker's ack of one
// active announcement. Idempotent: ON CONFLICT DO NOTHING so a double-tap (or a
// retry after a flaky network) never errors and never moves the original
// acked_at. Same insert-claim posture as wip_cascade_log.
worker.post("/:id/ack", async (c) => {
  await ensureAnnouncementsTable(c.var.DB);
  const workerId = workerIdOf(c);
  const id = c.req.param("id");
  // Only allow acking a real, active, not-expired notice for the default org —
  // an ack against a hidden/expired/unknown id is a no-op success (the popup
  // would never have shown it). Guards the table from orphan rows.
  const row = await c.var.DB.prepare(
    "SELECT * FROM announcements WHERE id = ? AND org_id = ?",
  )
    .bind(id, DEFAULT_ORG_ID)
    .first<AnnouncementRow>();
  if (
    !row ||
    !isActiveFlag(row.isActive ?? row.is_active ?? null) ||
    !notExpired(row.expiresAt ?? row.expires_at ?? null)
  ) {
    return c.json({ success: true, acked: false });
  }
  const ins = await c.var.DB.prepare(
    `INSERT INTO announcement_acks (announcement_id, worker_id, acked_at)
     VALUES (?, ?, ?)
     ON CONFLICT (announcement_id, worker_id) DO NOTHING`,
  )
    .bind(id, workerId, new Date().toISOString())
    .run();
  // HK-0154: bell the ERP user who posted it, one row per worker. Only a NEW
  // ack row notifies, so a double-tap or retry never sends a second alert.
  const sender = row.createdBy ?? row.created_by ?? null;
  if (sender && Number((ins as { meta?: { changes?: number } })?.meta?.changes ?? 0) > 0) {
    try {
      const w = await c.var.DB.prepare("SELECT name, empNo FROM workers WHERE id = ?")
        .bind(workerId)
        .first<{ name?: string | null; empNo?: string | null; emp_no?: string | null }>();
      const empNo = w?.empNo ?? w?.emp_no ?? null;
      const who = w?.name ? (empNo ? `${w.name} (${empNo})` : w.name) : (empNo ?? workerId);
      await notifyErpUsers(c, row.orgId ?? row.org_id ?? DEFAULT_ORG_ID, [sender], {
        title: `Acknowledged: ${row.title}`,
        text: `${who} tapped "Got it".`,
        priority: null,
        orderId: null,
        link: ackAlertLink(row.orderNo ?? row.order_no, row.orderId ?? row.order_id),
      });
    } catch (e) {
      // Best-effort: the ack is already saved; a bell failure must not fail it.
      console.error("[announcements] ack notify failed", e);
    }
  }
  return c.json({ success: true, acked: true });
});

/**
 * One announcement as this reader sees it, or null. A worker (workerId) only by
 * the rule that puts it on their phone; the office (null) any of its own org.
 */
export async function announcementSeenBy(
  db: D1Database,
  id: string,
  orgId: string,
  workerId: string | null,
): Promise<{ text: string; createdBy: string | null } | null> {
  await ensureAnnouncementsTable(db);
  const row = await db
    .prepare("SELECT * FROM announcements WHERE id = ? AND org_id = ?")
    .bind(id, orgId)
    .first<AnnouncementRow>();
  if (!row) return null;
  if (workerId !== null && !workerCanSee(row, workerId, await workerDeptCodes(db, workerId))) return null;
  return { text: `${row.title} ${row.body ?? ""}`, createdBy: row.createdBy ?? row.created_by ?? null };
}

export { admin as announcementsAdmin, worker as announcementsWorker };
