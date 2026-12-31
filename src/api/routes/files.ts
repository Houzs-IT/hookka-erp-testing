// ---------------------------------------------------------------------------
// Phase B.4 — File assets API.
//
// Storage backend: Supabase Storage (was Cloudflare R2 before the
// storage-supabase-migration refactor). The wrapper module retains the
// historic R2-flavoured names — putFile / getFile / signedDownloadUrl /
// deleteFile — so route logic didn't change shape, only the import path.
//
// Routes:
//   POST   /api/files                  — multipart upload; stores to Supabase
//                                        Storage + records the row in file_assets.
//   GET    /api/files                  — list (filter by resourceType,
//                                        resourceId).
//   GET    /api/files/:id              — fetch metadata.
//   GET    /api/files/:id/download     — 302 to a short-lived presigned
//                                        URL (or the /stream proxy if signing
//                                        fails).
//   GET    /api/files/:id/stream       — proxy stream the body. Used as
//                                        the fallback when presigned URLs
//                                        aren't available.
//   DELETE /api/files/:id              — removes the row + storage object.
//
// Behavior when Supabase Storage isn't configured:
//   Every route returns 503 with `{ ok: false, error: "file storage
//   unavailable" }`. Frontend can detect this and hide upload controls.
//
// Persistence note: the DB column is still named `r2Key` / `r2_key`. We
// kept the column name to avoid a data-migrating schema change for what
// is effectively just an opaque object identifier — its semantic meaning
// is "storage object key", and the underlying backend is now Supabase
// Storage. Renaming the column is tracked as a follow-up.
//
// The migrations live at:
//   migrations/0055_file_assets.sql           (D1 source-of-truth schema)
//   migrations-postgres/0055_file_assets.sql  (Supabase mirror)
// Both stay in sync — the SupabaseAdapter adapter routes camelCase queries to
// snake_case columns via column-rename-map.json (see lib/supabase-compat.ts).
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { getOrgId } from "../lib/tenant";
import {
  SupabaseStorageNotConfiguredError,
  putFile,
  getFile,
  signedDownloadUrl,
  withDownloadName,
  deleteFile,
  StorageRefusedError,
  storageNamePart,
} from "../lib/supabase-storage";
import { requirePermission, requireAnyRead, hasAnyRead } from "../lib/rbac";
import { fileAreas, isAccountingFile } from "../lib/file-areas";
import { emitAudit } from "../lib/audit";
import { servedType } from "../lib/served-file";
import {
  flowFileResource,
  isFlowDoc,
  FLOW_DOC_RESOURCE,
  groupLineFiles,
  normalizeFileRow,
} from "../../lib/flow-files";
import { resolveFlowLineScope, loadFilesForRefs } from "../lib/flow-line-files";
import { capList } from "../lib/list-cap";
import {
  denyForeignRecord,
  foreignRecordIds,
  isCustomerScoped,
  type RecordKind,
} from "../lib/customer-scope";

const app = new Hono<Env>();

// A file follows its record: the salesperson scope (lib/customer-scope.ts) of
// the customer, or of the document it is attached to. Types not listed here
// (products, equipment, purchasing ...) belong to no customer.
const RECORDS_BY_TYPE: Record<string, readonly RecordKind[]> = {
  CUSTOMER_CONSENT: ["customer"],
  SO: ["sales_order"],
  SO_LINE: ["sales_order_line"],
  DO: ["delivery_order"],
  DO_PRE_DELIVERY: ["delivery_order"],
  DO_POST_DELIVERY: ["delivery_order"],
  DO_LINE: ["delivery_order_line"],
  INVOICE: ["invoice"],
  INVOICE_LINE: ["invoice_line"],
  DR: ["delivery_return"],
  DR_LINE: ["delivery_return_line"],
  SERVICE_CASE: ["service_case"],
  // A service order is a service_orders row, or an SO marked as one.
  SERVICE_ORDER: ["service_order", "sales_order"],
  PRODUCTION_ORDER: ["production_order"],
};

type FileCtxAny = Parameters<typeof foreignRecordIds>[0];

/** 404 when the file's record is another salesperson's, else null. */
async function foreignFile(
  c: FileCtxAny,
  resourceType: string | null | undefined,
  resourceId: string | null | undefined,
): Promise<Response | null> {
  for (const kind of RECORDS_BY_TYPE[resourceType ?? ""] ?? []) {
    const denied = await denyForeignRecord(c, kind, String(resourceId ?? ""));
    if (denied) return denied;
  }
  return null;
}

/** A file list without the rows on another salesperson's records. */
async function withoutForeignFiles(c: FileCtxAny, rows: FileAssetRow[]): Promise<FileAssetRow[]> {
  if (!isCustomerScoped(c)) return rows;
  const hidden = new Set<string>();
  for (const [type, kinds] of Object.entries(RECORDS_BY_TYPE)) {
    const ids = rows.filter((r) => r.resourceType === type).map((r) => r.resourceId);
    if (ids.length === 0) continue;
    for (const kind of kinds) {
      for (const id of await foreignRecordIds(c, kind, ids)) hidden.add(`${type}\u0000${id}`);
    }
  }
  return rows.filter((r) => !hidden.has(`${r.resourceType}\u0000${r.resourceId}`));
}

// Upload size guard — 50 MB ceiling. Sized for typical PDF/PNG
// attachments; anything bigger should go through a presigned-PUT direct
// upload (Phase B.4 finish).
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

// Allowlist of MIME types we accept. Adding here is a deliberate decision —
// HTML/SVG/JS would let an attacker host script in the same origin if
// they tricked a victim into opening the /stream URL inline. The list
// covers everything the existing UI uploads (POD photos, BOM PDFs,
// service-case attachments).
const ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "application/pdf",
  // Video (announcement tutorials / clips). MP4 & MOV share the ISO-BMFF ftyp
  // box; WebM is EBML; both are brand/magic-byte checked in sniffMime below.
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/3gpp",
]);

// Magic-byte signatures for the allowed MIME types. We enforce that the
// declared `file.type` matches what the bytes actually look like so a
// malicious client can't upload an HTML payload labelled as image/png.
function sniffMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  )
    return "image/png";
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  // GIF87a / GIF89a: 47 49 46 38 (37|39) 61
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  )
    return "image/gif";
  // WebP: RIFF....WEBP — 52 49 46 46 ?? ?? ?? ?? 57 45 42 50
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  // PDF: %PDF — 25 50 44 46
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  )
    return "application/pdf";
  // WebM (EBML header): 1A 45 DF A3
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  )
    return "video/webm";
  // ISO Base Media: an "ftyp" box at bytes 4-7 covers BOTH HEIC/HEIF still
  // images AND MP4 / MOV / 3GP video. Disambiguate by the major brand at
  // bytes 8-11 (previously every ftyp file was mislabelled image/heic, which
  // is why video uploads — declared video/mp4 — failed the type match).
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(
      bytes[8],
      bytes[9],
      bytes[10],
      bytes[11],
    );
    if (/^(heic|heix|hevc|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand))
      return "image/heic";
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("3gp")) return "video/3gpp";
    // isom / iso2 / mp41 / mp42 / avc1 / M4V / dash / … → MP4 family.
    return "video/mp4";
  }
  return null;
}

// Map of which sniffed MIME values are acceptable substitutes for a
// declared MIME — handles benign mismatches like client declaring
// image/jpg vs sniffer returning image/jpeg.
function mimeMatches(declared: string, sniffed: string): boolean {
  if (declared === sniffed) return true;
  if (declared === "image/jpg" && sniffed === "image/jpeg") return true;
  if (declared === "image/heif" && sniffed === "image/heic") return true;
  // A .mov may be declared video/quicktime but carry a generic MP4 ftyp brand
  // (or the reverse) — accept any pairing within the MP4/MOV family.
  if (
    (declared === "video/quicktime" || declared === "video/mp4") &&
    (sniffed === "video/mp4" || sniffed === "video/quicktime")
  )
    return true;
  if (declared === "video/3gpp" && sniffed === "video/mp4") return true;
  return false;
}

type FileAssetRow = {
  id: string;
  resourceType: string;
  resourceId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  r2Key: string;
  uploadedBy: string | null;
  uploadedAt: string;
  orgId: string;
};

function genId(): string {
  return `fa-${crypto.randomUUID().slice(0, 12)}`;
}

/**
 * Build the storage object key. Format:
 *   <orgId>/<resourceType>/<resourceId>/<id>-<filename>
 *
 * orgId-prefixed so even an admin tool that walks the bucket can't
 * cross-list tenants by accident; resourceType+resourceId are the
 * folder hierarchy a future admin browser surfaces; the id+filename
 * tail keeps deletes idempotent and lets ops see what they're about
 * to delete from the bucket listing.
 */
function buildKey(parts: {
  orgId: string;
  resourceType: string;
  resourceId: string;
  id: string;
  filename: string;
}): string {
  // Strip any path traversal hijinks from filename — only keep basename.
  const basename = parts.filename.split(/[\\/]/).pop() || "file";
  // The id keeps the key unique; the tail keeps a long name's extension.
  return `${parts.orgId}/${parts.resourceType}/${parts.resourceId}/${parts.id}-${storageNamePart(basename).slice(-200)}`;
}

// ---------------------------------------------------------------------------
// storeUploadedFile — the ONE upload path (validation → storage → file_assets
// row → audit). POST /api/files below is a thin wrapper; document routes that
// own their own attachment rules (Payment Vouchers: no files on a cancelled
// voucher, evidence locked after Check) call this after their own guards so
// the MIME allowlist + magic-byte sniff can never be bypassed by a second
// upload path. Returns the stored row, or the HTTP status + message to send.
// ---------------------------------------------------------------------------
export type StoredFile = {
  id: string; resourceType: string; resourceId: string; filename: string; contentType: string;
  sizeBytes: number; r2Key: string; uploadedBy: string | null; uploadedAt: string; orgId: string;
};
type FileCtx = Parameters<typeof emitAudit>[0];

// What the person is told, and what the error log keeps (no file name in it).
function uploadFailure(err: unknown, stored: boolean): { status: 413 | 500 | 503; error: string; reason: string } {
  const detail = err instanceof Error ? err.message : String(err);
  if (stored) {
    return { status: 500, error: "The file could not be saved to the record. Please try again.", reason: `upload failed: database: ${detail}` };
  }
  if (err instanceof StorageRefusedError) {
    const reason = `upload failed: file store ${err.code} ${err.reason}`;
    if (err.code === 413) {
      return { status: 413, error: "This file is larger than the file store accepts. Make it smaller and upload it again.", reason };
    }
    if (err.code === 429 || err.code >= 500) {
      return { status: 503, error: "The file store is busy. Wait a moment and upload it again.", reason };
    }
    return { status: 500, error: "The file store would not take this file. Please tell IT the time this happened.", reason };
  }
  return { status: 503, error: "The file store did not answer. Wait a moment and upload it again.", reason: `upload failed: ${detail}` };
}

export async function storeUploadedFile(
  c: FileCtx,
  input: { file: File; resourceType: string; resourceId: string },
): Promise<{ ok: true; data: StoredFile } | { ok: false; status: 400 | 413 | 500 | 503; error: string }> {
  const { file, resourceType, resourceId } = input;
  if (!c.env.SUPABASE_PROJECT_REF || !c.env.SUPABASE_SERVICE_KEY) {
    return { ok: false, status: 503, error: "file storage unavailable" };
  }
  if (!resourceType || !resourceId) {
    return { ok: false, status: 400, error: "resourceType and resourceId are required" };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    // Human-readable — this string surfaces directly in an operator toast.
    return {
      ok: false, status: 413,
      error: `File is too large (${Math.round(file.size / 1048576)} MB) — maximum is ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB`,
    };
  }

  const declaredType = file.type || "application/octet-stream";
  const named = /^image\/(avif|bmp|x-ms-bmp|tiff)$/.exec(declaredType)?.[1];
  if (named) {
    const kind = named === "x-ms-bmp" ? "BMP" : named.toUpperCase();
    return { ok: false, status: 400, error: `${kind} pictures cannot be uploaded. Save it as JPG or PNG and upload it again.` };
  }
  if (!ALLOWED_MIME.has(declaredType)) {
    return { ok: false, status: 400, error: `file type not allowed: ${declaredType}` };
  }

  // Magic-byte sniff on the first 16 bytes. Reject if the declared type
  // doesn't match the actual content — closes the path where a malicious
  // client uploads HTML+JS labelled as image/png and later serves the
  // stream URL to a victim.
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const sniffed = sniffMime(head);
  if (!sniffed || !mimeMatches(declaredType, sniffed)) {
    return { ok: false, status: 400, error: "file content does not match declared type" };
  }

  const orgId = getOrgId(c);
  const id = genId();
  const filename = file.name || "upload";
  // Use the sniffed MIME for storage so a client lying about the type can't
  // poison the served Content-Type later.
  const contentType = sniffed;
  const r2Key = buildKey({ orgId, resourceType, resourceId, id, filename });
  const uploadedBy = (
    c.get as unknown as (k: string) => string | undefined
  )("userId") ?? null;
  const uploadedAt = new Date().toISOString();

  let stored = false;
  try {
    // Upload first, DB second — if the DB write fails we have an
    // orphan object in storage (cleanable by a sweeper job; cheaper than
    // an orphan DB row pointing at nothing).
    await putFile(c.env, r2Key, await file.arrayBuffer(), contentType);
    stored = true;

    await c.var.DB.prepare(
      `INSERT INTO file_assets
         (id, resourceType, resourceId, filename, contentType, sizeBytes,
          r2Key, uploadedBy, uploadedAt, orgId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        resourceType,
        resourceId,
        filename,
        contentType,
        file.size,
        r2Key,
        uploadedBy,
        uploadedAt,
        orgId,
      )
      .run();

    const data: StoredFile = { id, resourceType, resourceId, filename, contentType, sizeBytes: file.size, r2Key, uploadedBy, uploadedAt, orgId };
    // Sprint 2 task 5 — emit one audit_events row on every successful upload.
    // Snapshot only metadata; bytes live in storage and aren't audit-friendly.
    await emitAudit(c, {
      resource: "files",
      resourceId: id,
      action: "create",
      after: data,
    });
    return { ok: true, data };
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) {
      return { ok: false, status: 503, error: "file storage unavailable" };
    }
    console.error("[files/POST] upload failed:", err);
    // Best-effort cleanup of the storage object since we don't know if put
    // succeeded before the DB write blew up.
    try {
      await deleteFile(c.env, r2Key);
    } catch {
      // Already gone, or storage is transient — sweeper will catch it.
    }
    const failure = uploadFailure(err, stored);
    // The request timer writes this into the error log beside the status.
    c.error = new Error(failure.reason);
    return { ok: false, status: failure.status, error: failure.error };
  }
}

// removeStoredFile — the ONE delete path (storage object + row + audit);
// DELETE /api/files/:id and the document-owned attachment routes share it.
export async function removeStoredFile(
  c: FileCtx,
  id: string,
): Promise<{ ok: true } | { ok: false; status: 404 | 500; error: string }> {
  const orgId = getOrgId(c);
  const row = await c.var.DB.prepare(
    "SELECT * FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<FileAssetRow>();
  if (!row) return { ok: false, status: 404, error: "Not found" };

  try {
    await deleteFile(c.env, row.r2Key);
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) {
      // Without storage credentials we can't actually delete the bytes;
      // still drop the DB row so the user-facing list reflects the intent.
      // The orphan object will get pruned once storage is configured and
      // the sweeper runs.
      console.warn(
        "[files/DELETE] storage unavailable — dropping DB row only, leaving orphan key",
        row.r2Key,
      );
    } else {
      console.error("[files/DELETE] storage delete failed:", err);
      return { ok: false, status: 500, error: "delete failed" };
    }
  }

  await c.var.DB.prepare("DELETE FROM file_assets WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .run();

  // Sprint 2 task 5 — emit audit_events row on every successful delete.
  await emitAudit(c, {
    resource: "files",
    resourceId: id,
    action: "delete",
    before: row,
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Every file type maps to an area of the system (lib/file-areas.ts). Viewing
// needs `read` on that area. A flow document's file (PO, GRN, PI, DO, invoice,
// delivery return and their lines) is changed only with that document's
// `update`, accounting attachments only with accounting:update, the rest with
// files:create / files:delete plus the area's read. A type nobody mapped is
// refused; only an administrator can still open an old file of such a type.
// ---------------------------------------------------------------------------
const NOT_MAPPED = "This kind of file is not available. Ask your administrator.";

async function flowGate(
  c: Parameters<typeof requirePermission>[0],
  resourceType: string | null | undefined,
  action: "read" | "update",
): Promise<Response | null> {
  const resource = flowFileResource(resourceType);
  if (!resource) return null;
  return requirePermission(c, resource, action);
}

function isAdmin(c: Parameters<typeof requirePermission>[0]): boolean {
  const role = (c as unknown as { get: (k: string) => string | undefined }).get("userRole");
  return role === "SUPER_ADMIN" || role === "ADMIN";
}

async function readGate(
  c: Parameters<typeof requirePermission>[0],
  resourceType: string | null | undefined,
): Promise<Response | null> {
  const areas = fileAreas(resourceType);
  if (!areas) return isAdmin(c) ? null : c.json({ success: false, error: NOT_MAPPED }, 403);
  return requireAnyRead(c, areas);
}

/** What a change needs beyond the upload / delete permission already asked. */
async function areaWriteGate(
  c: Parameters<typeof requirePermission>[0],
  resourceType: string | null | undefined,
): Promise<Response | null> {
  if (flowFileResource(resourceType)) return null;
  if (!fileAreas(resourceType)) return c.json({ success: false, error: NOT_MAPPED }, 403);
  return isAccountingFile(resourceType)
    ? requirePermission(c, "accounting", "update")
    : readGate(c, resourceType);
}

// ---------------------------------------------------------------------------
// POST /api/files — multipart upload
// ---------------------------------------------------------------------------
app.post("/", async (c) => {
  if (!c.env.SUPABASE_PROJECT_REF || !c.env.SUPABASE_SERVICE_KEY) {
    return c.json({ success: false, error: "file storage unavailable" }, 503);
  }

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ success: false, error: "invalid multipart body" }, 400);
  }

  const file = form.get("file");
  const resourceType = String(form.get("resourceType") ?? "").trim();
  const resourceId = String(form.get("resourceId") ?? "").trim();

  // A flow document's file is gated on that document's update permission;
  // everything else on files:create as before.
  const denied = flowFileResource(resourceType)
    ? await flowGate(c, resourceType, "update")
    : await requirePermission(c, "files", "create");
  if (denied) return denied;
  // Missing fields are reported by the store below.
  const outside = resourceType ? await areaWriteGate(c, resourceType) : null;
  if (outside) return outside;
  const notMine = await foreignFile(c, resourceType, resourceId);
  if (notMine) return notMine;

  if (!(file instanceof File)) {
    return c.json({ success: false, error: "file field required" }, 400);
  }
  const stored = await storeUploadedFile(c, { file, resourceType, resourceId });
  if (!stored.ok) return c.json({ success: false, error: stored.error }, stored.status);
  return c.json({ success: true, data: stored.data });
});

// ---------------------------------------------------------------------------
// GET /api/files?resourceType=&resourceId=
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  const orgId = getOrgId(c);
  const resourceType = c.req.query("resourceType");
  const resourceId = c.req.query("resourceId");
  if (resourceType) {
    const denied = await readGate(c, resourceType);
    if (denied) return denied;
  }

  let sql = "SELECT * FROM file_assets WHERE orgId = ?";
  const binds: unknown[] = [orgId];
  if (resourceType) {
    sql += " AND resourceType = ?";
    binds.push(resourceType);
  }
  if (resourceId) {
    sql += " AND resourceId = ?";
    binds.push(resourceId);
  }
  sql += " ORDER BY uploadedAt DESC LIMIT 501";

  const res = await c.var.DB.prepare(sql)
    .bind(...binds)
    .all<FileAssetRow>();
  let data = capList(c, res.results, 500);
  if (!resourceType) {
    // Unfiltered list: drop the files this reader may not see.
    const allowed = new Map<string, boolean>();
    for (const r of data) {
      if (allowed.has(r.resourceType)) continue;
      const areas = fileAreas(r.resourceType);
      allowed.set(r.resourceType, areas ? await hasAnyRead(c, areas) : isAdmin(c));
    }
    data = data.filter((r) => allowed.get(r.resourceType) === true);
  }
  if (resourceType && resourceId) {
    const notMine = await foreignFile(c, resourceType, resourceId);
    if (notMine) return notMine;
  }
  data = await withoutForeignFiles(c, data);
  return c.json({ success: true, data });
});

// ---------------------------------------------------------------------------
// GET /api/files/flow-lines?doc=GRN&id=<grnId> — review C1-5. The files on
// every line of one flow document, plus the files carried down READ-ONLY from
// the lines it was made from (PO line → GRN line → PI line; SO line → DO line
// → invoice / return line). Gate: the document's read; a carried-down file is
// shown only when the reader may also read the document it sits on. Read-only.
// Registered before "/:id" so "flow-lines" is not taken for a file id.
// ---------------------------------------------------------------------------
app.get("/flow-lines", async (c) => {
  const doc = c.req.query("doc");
  const docId = (c.req.query("id") ?? "").trim();
  if (!isFlowDoc(doc) || !docId) {
    return c.json({ success: false, error: "doc and id are required" }, 400);
  }
  const denied = await requirePermission(c, FLOW_DOC_RESOURCE[doc], "read");
  if (denied) return denied;
  const notMine = await foreignFile(c, doc, docId);
  if (notMine) return notMine;
  const orgId = getOrgId(c);
  const scope = await resolveFlowLineScope(c.var.DB, orgId, doc, docId);
  if (!scope) return c.json({ success: false, error: "Not found" }, 404);

  const idsByType = new Map<string, string[]>([[scope.ownType, scope.lineIds]]);
  for (const refs of scope.upstream.values()) {
    for (const ref of refs) {
      const arr = idsByType.get(ref.type);
      if (arr) arr.push(ref.id);
      else idsByType.set(ref.type, [ref.id]);
    }
  }
  // Leave out the upstream types this reader may not read (e.g. a GRN clerk
  // without purchase-orders:read does not see the PO line's files).
  for (const type of [...idsByType.keys()]) {
    if (type === scope.ownType) continue;
    if (!(await hasAnyRead(c, fileAreas(type) ?? []))) idsByType.delete(type);
  }
  const rows = (await loadFilesForRefs(c.var.DB, orgId, idsByType)).map(normalizeFileRow);
  return c.json({
    success: true,
    data: groupLineFiles(scope.lineIds, scope.ownType, scope.upstream, rows),
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/files/:id/cover — mark this file as the cover photo for its
// resource. Used by the Products Catalog "Set as cover" action. The cover is
// the file with the lowest sort_order (clients sort by sort_order then date);
// we reset the resource's covers then stamp this one to 0 so there is exactly
// one. `sort_order` is an add-on snake_case column self-applied at runtime
// (migrations don't auto-run on deploy).
// ---------------------------------------------------------------------------
app.patch("/:id/cover", async (c) => {
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const row = await c.var.DB.prepare(
    "SELECT * FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<FileAssetRow>();
  if (!row) return c.json({ success: false, error: "Not found" }, 404);
  // BUG-2026-11-28-614: this was the only ungated file write — any signed-in
  // user could re-cover any product or document. Same gate as upload: a flow
  // document's file needs that document's update permission, anything else
  // files:create.
  const coverType =
    row.resourceType ?? (row as unknown as { resource_type?: string }).resource_type ?? "";
  const denied = flowFileResource(coverType)
    ? await flowGate(c, coverType, "update")
    : await requirePermission(c, "files", "create");
  if (denied) return denied;
  const outside = await areaWriteGate(c, coverType);
  if (outside) return outside;
  const notMine = await foreignFile(c, coverType, row.resourceId);
  if (notMine) return notMine;
  await c.var.DB.prepare(
    "ALTER TABLE file_assets ADD COLUMN IF NOT EXISTS sort_order INTEGER",
  ).run();
  await c.var.DB.batch([
    c.var.DB.prepare(
      "UPDATE file_assets SET sort_order = NULL WHERE orgId = ? AND resourceType = ? AND resourceId = ?",
    ).bind(orgId, row.resourceType, row.resourceId),
    c.var.DB.prepare("UPDATE file_assets SET sort_order = 0 WHERE id = ?").bind(id),
  ]);
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /api/files/:id — metadata
// ---------------------------------------------------------------------------
app.get("/:id", async (c) => {
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const row = await c.var.DB.prepare(
    "SELECT * FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<FileAssetRow>();
  if (!row) return c.json({ success: false, error: "Not found" }, 404);
  const denied = await readGate(c, row.resourceType);
  if (denied) return denied;
  const notMine = await foreignFile(c, row.resourceType, row.resourceId);
  if (notMine) return notMine;
  return c.json({ success: true, data: row });
});

// A "View" caller passes ?inline=1 to open the file in the tab. Honoured only
// for the upload allowlist (PDF / image / video) — never HTML/SVG, so a stale
// pre-allowlist row still downloads instead of rendering script same-origin.
export function wantsInline(flag: string | undefined, contentType: string | null | undefined): boolean {
  return flag === "1" && ALLOWED_MIME.has(String(contentType ?? "").toLowerCase());
}

// A product photo stays in the person's own browser for a week: nothing private is
// on it, and a file id never gets another picture (a new photo is a new file).
// Every other file is asked for again each time, with its rights check.
export const KEPT_PICTURE = "private, max-age=604800, immutable";
export function isProductPicture(resourceType: string | null | undefined, contentType: string | null | undefined): boolean {
  return ["modular", "PRODUCT"].includes(String(resourceType ?? ""))
    && /^image\//i.test(String(contentType ?? "")) && ALLOWED_MIME.has(String(contentType).toLowerCase());
}

// ---------------------------------------------------------------------------
// GET /api/files/:id/download — 302 to a presigned URL.
// ---------------------------------------------------------------------------
app.get("/:id/download", async (c) => {
  if (!c.env.SUPABASE_PROJECT_REF || !c.env.SUPABASE_SERVICE_KEY) {
    return c.json({ success: false, error: "file storage unavailable" }, 503);
  }
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const row = await c.var.DB.prepare(
    "SELECT * FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<FileAssetRow>();
  if (!row) return c.json({ success: false, error: "Not found" }, 404);
  const deniedRead = await readGate(c, row.resourceType);
  if (deniedRead) return deniedRead;
  const notMine = await foreignFile(c, row.resourceType, row.resourceId);
  if (notMine) return notMine;
  const inline = wantsInline(c.req.query("inline"), row.contentType);

  try {
    const url = await signedDownloadUrl(c.env, row.r2Key, 300);
    if (url) {
      // ?inline=1 (a "View" button): hand over the bare signed URL so the
      // browser renders the PDF / image in the tab instead of saving it.
      if (inline) return c.redirect(url, 302);
      // Force the browser to save with the real filename. Without this the
      // presigned URL serves the object under its storage key, so the file
      // downloaded as a raw UUID (e.g. "a8793c72-…") instead of its name.
      // Supabase signed URLs honour a `download` query param.
      return c.redirect(withDownloadName(url, row.filename), 302);
    }
    // Presigning unavailable on this runtime — fall through to stream proxy.
    return c.redirect(`/api/files/${id}/stream${inline ? "?inline=1" : ""}`, 302);
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) {
      return c.json({ success: false, error: "file storage unavailable" }, 503);
    }
    console.error("[files/download] failed:", err);
    return c.json({ success: false, error: "download failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/files/:id/stream — proxy stream (fallback when presigning is
// not available on this runtime).
// ---------------------------------------------------------------------------
app.get("/:id/stream", async (c) => {
  if (!c.env.SUPABASE_PROJECT_REF || !c.env.SUPABASE_SERVICE_KEY) {
    return c.json({ success: false, error: "file storage unavailable" }, 503);
  }
  const id = c.req.param("id");
  const orgId = getOrgId(c);
  const row = await c.var.DB.prepare(
    "SELECT * FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<FileAssetRow>();
  if (!row) return c.json({ success: false, error: "Not found" }, 404);
  const deniedRead = await readGate(c, row.resourceType);
  if (deniedRead) return deniedRead;
  const notMine = await foreignFile(c, row.resourceType, row.resourceId);
  if (notMine) return notMine;

  try {
    const obj = await getFile(c.env, row.r2Key);
    if (!obj) return c.json({ success: false, error: "Not found" }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": servedType(row.contentType),
        "Content-Length": String(row.sizeBytes),
        // Force download — browser doesn't try to render HTML/SVG inline
        // even if a stale row from before the upload allowlist landed
        // somehow stored such content. ?inline=1 relaxes this ONLY for an
        // allowlisted type (PDF / image / video — see wantsInline).
        "Content-Disposition": `${
          wantsInline(c.req.query("inline"), row.contentType) ? "inline" : "attachment"
        }; filename="${row.filename.replace(/"/g, "")}"`,
        // Belt-and-braces: tell the browser not to MIME-sniff in case the
        // upload validator missed a polyglot file.
        "X-Content-Type-Options": "nosniff",
        ...(isProductPicture(row.resourceType, row.contentType) ? { "Cache-Control": KEPT_PICTURE } : {}),
      },
    });
  } catch (err) {
    if (err instanceof SupabaseStorageNotConfiguredError) {
      return c.json({ success: false, error: "file storage unavailable" }, 503);
    }
    console.error("[files/stream] failed:", err);
    return c.json({ success: false, error: "stream failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/files/:id — removes row + R2 object
// ---------------------------------------------------------------------------
app.delete("/:id", async (c) => {
  // files:delete stays required for every file (an attachment is evidence —
  // removing one is an admin action, tests/rbac-files-attachable.test.mjs). A
  // flow document's file ALSO needs that document's update permission.
  const target = await c.var.DB.prepare(
    "SELECT resourceType, resourceId FROM file_assets WHERE id = ? AND orgId = ?",
  )
    .bind(c.req.param("id"), getOrgId(c))
    .first<{ resourceType?: string; resource_type?: string; resourceId?: string; resource_id?: string }>();
  const targetType = target?.resourceType ?? target?.resource_type ?? null;
  const denied =
    (await requirePermission(c, "files", "delete")) ??
    (await flowGate(c, targetType, "update")) ??
    (target ? await areaWriteGate(c, targetType) : null);
  if (denied) return denied;
  const notMine = await foreignFile(c, targetType, target?.resourceId ?? target?.resource_id);
  if (notMine) return notMine;
  const removed = await removeStoredFile(c, c.req.param("id"));
  if (!removed.ok) return c.json({ success: false, error: removed.error }, removed.status);
  return c.json({ success: true });
});

export default app;
