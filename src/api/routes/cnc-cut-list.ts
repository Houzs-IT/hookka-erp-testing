// ---------------------------------------------------------------------------
// /api/cnc-cut-list — HK-0036 .plt data for the Fab Cut Print Schedule.
//
// Grouping is client-side (src/pages/production/cut-groups.ts); the stamp is
// the Sent tick. This file serves the Layout / Metres lookups and the bedframe
// .plt files: bytes in Supabase Storage (hookka-files), metadata in
// cnc_plt_markers, keys never sent to the client (same as cnc-templates.ts).
// ERP never sends anything to the cutter software; a human presses Send.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import { memoizeSelfApply } from "../lib/self-apply";
import {
  SupabaseStorageNotConfiguredError,
  DEFAULT_BUCKET,
  putFile,
  getFile,
  signedDownloadUrl,
  withDownloadName,
  deleteFile,
} from "../lib/supabase-storage";
import {
  ensureCutListTables,
  fabCutCardIds,
  listCutMarkers,
  listPltLayouts,
  parseMetresFromName,
} from "../lib/cnc-cut-list";

const app = new Hono<Env>();

let tablesReady: Promise<void> | null = null;
app.use("*", async (c, next) => {
  await memoizeSelfApply(
    () => tablesReady,
    (p) => { tablesReady = p; },
    () => ensureCutListTables(c.var.DB),
  );
  await next();
});

const userIdOf = (c: unknown) =>
  (c as { get: (k: string) => string | undefined }).get("userId") ?? null;

const storageDown = (c: { json: (b: unknown, s: 503) => Response }) =>
  c.json({ success: false, error: "File storage unavailable." }, 503);

// GET /layouts — what the Fab Cut Print Schedule needs for its Layout /
// Metres columns: sofa library layouts (.plt templates) + attached bedframe
// .plt files with their cards.
app.get("/layouts", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const [layouts, markers] = await Promise.all([
    listPltLayouts(c.var.DB, orgId),
    listCutMarkers(c.var.DB, orgId),
  ]);
  return c.json({ success: true, data: { layouts, markers } });
});

// POST /markers — attach a bedframe .plt to the cards the user ticked (same
// Sent time + colour). multipart: file, jobCardIds (JSON array), sentAt,
// colour, metres (optional; else the "NNMTR" in the name).
app.post("/markers", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ success: false, error: "Invalid multipart body." }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return c.json({ success: false, error: "Choose a .plt file." }, 400);
  }
  const fileName = file.name.split(/[\\/]/).pop() || "marker.plt";
  if (!/\.plt$/i.test(fileName)) {
    return c.json({ success: false, error: "Only .plt files can be uploaded here." }, 400);
  }
  let asked: unknown = [];
  try {
    asked = JSON.parse(String(form.get("jobCardIds") ?? "[]"));
  } catch {
    /* handled below */
  }
  const wanted = Array.isArray(asked) ? [...new Set(asked.map(String))] : [];
  if (wanted.length === 0) return c.json({ success: false, error: "Tick at least one card." }, 400);
  if (wanted.length > 500) return c.json({ success: false, error: "At most 500 cards per cut file." }, 400);
  const jobCardIds = await fabCutCardIds(c.var.DB, orgId, wanted);
  if (jobCardIds.length !== wanted.length) {
    return c.json({ success: false, error: "Some cards are not Fab Cut cards of this company." }, 400);
  }
  const metresRaw = String(form.get("metres") ?? "").trim();
  const metres = metresRaw === "" ? parseMetresFromName(fileName) : Number(metresRaw);
  if (metres !== null && !(Number.isFinite(metres) && metres >= 0)) {
    return c.json({ success: false, error: "Metres must be a number of 0 or more." }, 400);
  }
  const sentAt = String(form.get("sentAt") ?? "").trim() || null;
  const colour = String(form.get("colour") ?? "").trim();

  const id = `mk-${crypto.randomUUID().slice(0, 12)}`;
  const key = `cnc-cut-markers/${orgId}/${id}.plt`;
  try {
    await putFile(c.env, DEFAULT_BUCKET, key, await file.arrayBuffer(), "application/octet-stream");
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) return storageDown(c);
    throw err;
  }
  try {
    await c.var.DB.prepare(
      `INSERT INTO cnc_plt_markers (id, org_id, sent_at, colour, job_card_ids, file_name, storage_key,
              metres, size_bytes, uploaded_at, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, orgId, sentAt, colour, JSON.stringify(jobCardIds), fileName, key, metres, file.size,
        new Date().toISOString(), userIdOf(c))
      .run();
  } catch (err) {
    await deleteFile(c.env, DEFAULT_BUCKET, key).catch(() => {}); // no orphan bytes
    throw err;
  }
  await emitAudit(c, {
    resource: "cnc-cut-list",
    resourceId: id,
    action: "create",
    after: { sentAt, colour, cards: jobCardIds.length, fileName, metres, sizeBytes: file.size },
  });
  return c.json({ success: true, data: { id, fileName, metres, jobCardIds } }, 201);
});

async function markerRow(c: { var: { DB: Env["Variables"]["DB"] } }, orgId: string, id: string) {
  return c.var.DB.prepare(
    "SELECT id, file_name, storage_key, metres FROM cnc_plt_markers WHERE id = ? AND org_id = ?",
  )
    .bind(id, orgId)
    .first<{ id: string; fileName: string; storageKey: string; metres: number | null }>();
}

// GET /markers/:id/file — download (signed-URL 302, else streamed).
app.get("/markers/:id/file", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const m = await markerRow(c, getOrgId(c), c.req.param("id"));
  if (!m) return c.json({ success: false, error: "Marker not found." }, 404);
  try {
    const url = await signedDownloadUrl(c.env, DEFAULT_BUCKET, m.storageKey, 300);
    if (url) return c.redirect(withDownloadName(url, m.fileName), 302);
    const obj = await getFile(c.env, DEFAULT_BUCKET, m.storageKey);
    if (!obj) return c.json({ success: false, error: "File not found." }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${m.fileName.replace(/"/g, "")}"`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) return storageDown(c);
    throw err;
  }
});

// PATCH /markers/:id — fix the metres by hand ({ metres: number | null }).
app.patch("/markers/:id", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const body = (await c.req.json().catch(() => null)) as { metres?: unknown } | null;
  const raw = body?.metres;
  const metres = raw == null || raw === "" ? null : Number(raw);
  if (metres !== null && !(Number.isFinite(metres) && metres >= 0)) {
    return c.json({ success: false, error: "Metres must be a number of 0 or more." }, 400);
  }
  const m = await markerRow(c, orgId, c.req.param("id"));
  if (!m) return c.json({ success: false, error: "Marker not found." }, 404);
  await c.var.DB.prepare("UPDATE cnc_plt_markers SET metres = ? WHERE id = ? AND org_id = ?")
    .bind(metres, m.id, orgId)
    .run();
  await emitAudit(c, {
    resource: "cnc-cut-list",
    resourceId: m.id,
    action: "update",
    before: { metres: m.metres },
    after: { metres },
  });
  return c.json({ success: true, data: { id: m.id, metres } });
});

// DELETE /markers/:id — remove a wrongly uploaded marker (bytes + row).
app.delete("/markers/:id", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const m = await markerRow(c, orgId, c.req.param("id"));
  if (!m) return c.json({ success: false, error: "Marker not found." }, 404);
  try {
    await deleteFile(c.env, DEFAULT_BUCKET, m.storageKey);
  } catch (err) {
    if (!(err instanceof SupabaseStorageNotConfiguredError)) throw err;
  }
  await c.var.DB.prepare("DELETE FROM cnc_plt_markers WHERE id = ? AND org_id = ?")
    .bind(m.id, orgId)
    .run();
  await emitAudit(c, { resource: "cnc-cut-list", resourceId: m.id, action: "delete", before: { fileName: m.fileName } });
  return c.json({ success: true });
});

export default app;
