// ---------------------------------------------------------------------------
// mcp-document.ts — pure helpers for get_document (owner 2026-12-12: "send me
// SO-2611-011" returns the document's data AND the PDF file itself, attached
// to the reply as an MCP embedded resource, plus the 15-minute link for
// clients that cannot show an attachment).
// ---------------------------------------------------------------------------

/** Search kinds get_document opens: documents, plus records that carry files (products, customers, suppliers). */
export const DOCUMENT_KINDS: ReadonlySet<string> = new Set([
  "sales_order", "service_order", "delivery_order", "invoice", "consignment_note", "purchase_order",
  "purchase_invoice", "grn", "production_order", "service_case", "journal_entry", "delivery_return",
  "credit_note", "debit_note", "purchase_return", "stock_adjustment", "payment_receipt",
  "official_receipt", "payment_voucher",
  // Records with files of their own (owner 2026-12-12: product photos, a customer's signed consent).
  "product", "customer", "supplier",
]);

/** Attach PDFs up to this size; above it the reply carries only the link. */
export const EMBED_MAX_BYTES = 8 * 1024 * 1024;

export type DocumentHit = { kind: string; id: string; label: string; url: string };

const norm = (s: string): string => s.trim().toUpperCase().replace(/\s+/g, "");

/** The search hit whose number IS `number` (case / space-insensitive); a document kind only. */
export function pickDocument(searchBody: unknown, number: string, origin = ""): DocumentHit | null {
  const groups = (searchBody as { data?: { groups?: unknown } } | null)?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const want = norm(number);
  for (const g of groups as Array<{ kind?: unknown; items?: unknown }>) {
    const kind = String(g.kind ?? "");
    if (!DOCUMENT_KINDS.has(kind) || !Array.isArray(g.items)) continue;
    for (const it of g.items as Array<{ id?: unknown; label?: unknown; href?: unknown }>) {
      const label = String(it.label ?? "");
      if (it.id == null || norm(label) !== want) continue;
      const href = String(it.href ?? "");
      return { kind, id: String(it.id), label, url: href.startsWith("/") ? origin + href : href };
    }
  }
  return null;
}

const LINE_KEYS = ["items", "lines", "lineItems"];
const DIGEST_MAX_LINES = 60;

function scalars(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === "" || v === undefined) continue;
    if (typeof v === "string" && (v.startsWith("data:") || v.length > 2000)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

/** A document's key data: its scalar header fields plus its lines (scalar fields, first 60). */
export function documentDigest(body: unknown): Record<string, unknown> | null {
  const raw = body && typeof body === "object" && "data" in body ? (body as { data: unknown }).data : body;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  const out = scalars(doc);
  for (const key of LINE_KEYS) {
    const lines = doc[key];
    if (!Array.isArray(lines)) continue;
    out[key] = lines.slice(0, DIGEST_MAX_LINES).map((l) => (l && typeof l === "object" ? scalars(l as Record<string, unknown>) : l));
    if (lines.length > DIGEST_MAX_LINES) out[`${key}Shown`] = `${DIGEST_MAX_LINES} of ${lines.length}`;
  }
  return out;
}

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The PDF as an MCP embedded resource (application/pdf blob); `uri` = its download link. */
export function pdfResource(uri: string, bytes: Uint8Array): { type: "resource"; resource: { uri: string; mimeType: string; blob: string } } {
  return { type: "resource", resource: { uri, mimeType: "application/pdf", blob: base64(bytes) } };
}

/** Where a document's uploaded files live: file_assets types (+ its line files for a flow document). */
export const FILE_SOURCES: Record<string, { types: string[]; flow?: string; pod?: boolean }> = {
  sales_order: { types: ["SO"] },
  service_order: { types: ["SO"] },
  delivery_order: { types: ["DO", "DO_PRE_DELIVERY", "DO_POST_DELIVERY"], flow: "DO", pod: true },
  invoice: { types: ["INVOICE"], flow: "INVOICE" },
  purchase_order: { types: ["PO"], flow: "PO" },
  grn: { types: ["GRN", "grn"], flow: "GRN" },
  purchase_invoice: { types: ["PI"], flow: "PI" },
  delivery_return: { types: ["DR"], flow: "DR" },
  service_case: { types: ["SERVICE_CASE"] },
  payment_voucher: { types: ["payment_voucher"] },
  production_order: { types: ["PRODUCTION_ORDER"] },
  product: { types: ["PRODUCT", "modular"] },
  customer: { types: ["CUSTOMER_CONSENT"] },
  supplier: { types: ["SUPPLIER"] },
};

/** One uploaded file of a document: a stored file (by id) or an inline data URL. */
export type FileRef = { name: string; mimeType: string; size: number; fileId?: string; dataUrl?: string };

/** One file on demand (get_file): above this it goes out as a link only. */
export const FILE_EMBED_MAX_BYTES = 15 * 1024 * 1024;

const fileKey = (f: FileRef): string => (f.fileId ? `f${f.fileId}` : `d${f.name}`);

/** The id get_file takes: the owning record plus the file, so the record is re-read before the file is served. */
export function fileRefId(kind: string, recordId: string, f: FileRef): string {
  return `${kind}:${recordId}:${fileKey(f)}`;
}

export function parseFileRefId(raw: unknown): { kind: string; recordId: string; key: string } | null {
  const m = /^([a-z_]{2,40}):([A-Za-z0-9._-]{1,80}):([fd][A-Za-z0-9._ -]{1,160})$/.exec(String(raw ?? "").trim());
  return m ? { kind: m[1], recordId: m[2], key: m[3] } : null;
}

/** The file of this record's list that the id names (null: not this record's file). */
export function findFile(refs: FileRef[], key: string): FileRef | null {
  return refs.find((f) => fileKey(f) === key) ?? null;
}

/** get_document's list: what each file is, never its bytes. */
export function fileList(kind: string, recordId: string, refs: FileRef[]): { fileId: string; name: string; mimeType: string; sizeKB: number }[] {
  return refs.map((f) => ({ fileId: fileRefId(kind, recordId, f), name: f.name, mimeType: f.mimeType, sizeKB: Math.round(f.size / 1024) }));
}

function rowsOf(body: unknown): Record<string, unknown>[] {
  const d = body && typeof body === "object" && "data" in body ? (body as { data: unknown }).data : body;
  return Array.isArray(d) ? (d.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : [];
}

/** file_assets rows (GET /api/files reply) -> refs. */
export function refsFromFileRows(body: unknown): FileRef[] {
  return rowsOf(body).map((r) => ({
    fileId: String(r.id ?? ""),
    name: String(r.filename ?? r.id ?? "file"),
    mimeType: String(r.contentType ?? r.content_type ?? "application/octet-stream") || "application/octet-stream",
    size: Number(r.sizeBytes ?? r.size_bytes ?? 0) || 0,
  })).filter((r) => r.fileId);
}

/** GET /api/files/flow-lines reply -> each line's OWN files (carried-down ones belong to the upstream document). */
export function refsFromLineFiles(body: unknown): FileRef[] {
  const d = body && typeof body === "object" && "data" in body ? (body as { data: unknown }).data : null;
  if (!d || typeof d !== "object") return [];
  const out: FileRef[] = [];
  for (const line of Object.values(d as Record<string, { own?: unknown }>)) out.push(...refsFromFileRows({ data: line?.own }));
  return out;
}

const DATA_URL = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i;

/** Data-URL photos held on the record itself (service-case issue photos, a signature, DO POD photos). */
export function refsFromDataUrls(prefix: string, value: unknown): FileRef[] {
  const out: FileRef[] = [];
  const push = (key: string, s: unknown, i: number | null) => {
    if (typeof s !== "string") return;
    const m = DATA_URL.exec(s);
    if (!m) return;
    const ext = m[1].split("/")[1].replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
    out.push({ name: `${prefix}${key}${i === null ? "" : `-${i + 1}`}.${ext}`, mimeType: m[1].toLowerCase(), size: Math.floor(((s.length - m[0].length) * 3) / 4), dataUrl: s });
  };
  if (Array.isArray(value)) {
    value.forEach((v, i) => push("photo", v && typeof v === "object" ? (v as { dataUrl?: unknown }).dataUrl : v, i));
    return out;
  }
  if (!value || typeof value !== "object") return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(v)) v.forEach((x, i) => push(k, x, i));
    else push(k, v, null);
  }
  return out;
}

export function decodeDataUrl(s: string): Uint8Array {
  const b64 = s.slice(s.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The same file listed twice (doc + line, two types) counts once. */
export function dedupeRefs(refs: FileRef[]): FileRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const k = r.fileId ? `f:${r.fileId}` : `d:${r.name}:${r.size}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** An attached file as an MCP content item: images as `image`, anything else as an embedded resource. */
export function fileContent(uri: string, mimeType: string, bytes: Uint8Array):
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } } {
  return mimeType.startsWith("image/") ? { type: "image", data: base64(bytes), mimeType } : { type: "resource", resource: { uri, mimeType, blob: base64(bytes) } };
}
