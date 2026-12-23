// ---------------------------------------------------------------------------
// mcp-attachments.ts — propose_attachment (owner 2026-12-17, PR L): the AI
// attaches ONE photo or PDF the person gave it to ONE record, through that
// record's own upload route and only after the person's Approve in Hookka.
//
//   pod      a delivery order's POD photo   POST /api/delivery-orders/:id/pod-photos (JSON dataUrl, images only)
//   pv       a payment voucher attachment   POST /api/accounting/payment-vouchers/:id/attachments (multipart)
//   po       a purchase order file          POST /api/files (multipart, resourceType PO)
//   pi       a purchase invoice file        POST /api/files (multipart, resourceType PI)
//   so       a sales order file             POST /api/files (multipart, resourceType SO)
//   invoice  an invoice file                POST /api/files (multipart, resourceType INVOICE)
//   product  a product file                 POST /api/files (multipart, resourceType PRODUCT)
//   case     a service case file            POST /api/files (multipart, resourceType SERVICE_CASE)
//   jv       a journal attachment           POST /api/accounting/journals/:id/attachments (multipart)
//   opb      an other-party bill attachment POST /api/accounting/other-party-bills/:billNo/attachments (multipart)
//   meeting  a meeting file                 POST /api/meetings/meetings/:id/files (multipart field "files")
//
// The upload routes stay NEVER in the write catalog: a generic propose_change
// can never reach them. Only a request this file built (ChangeRequest.upload,
// server-made, never from the AI) passes the write fence, for exactly these
// path shapes, and the file is checked again there: allowlisted type,
// content that matches it (magic bytes), nothing executable, at most 5 MB.
// Tier is always high (the person's Approve in Hookka), the module's own
// switch and the route's own permission apply, and it is audited. The document
// is looked up by its number as the person and must match exactly one record.
// A stand-in never approves an attachment (mcp-delegation.ts).
// ---------------------------------------------------------------------------

import type { CatalogRoute, ChangeDeps, ChangePayload } from "./mcp-change";

type Obj = Record<string, unknown>;
type Built = { ok: true; payload: ChangePayload; warnings: string[] } | { ok: false; error: string; status: number };
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ATTACHMENT_MIME = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
const EXT: Record<string, string[]> = { "image/jpeg": ["jpg", "jpeg"], "image/png": ["png"], "image/webp": ["webp"], "application/pdf": ["pdf"] };
const EXECUTABLE_EXT = /\.(exe|dll|bat|cmd|com|scr|msi|ps1|sh|js|mjs|vbs|jar|apk|app|html?|svg|php|py|rb|pl|zip|7z|rar|docm|xlsm)$/i;

export type UploadSpec = {
  /** How the route takes the file: a JSON data URL (POD photos) or multipart field "file". */
  as: "dataUrl" | "multipart";
  fileName: string;
  mime: string;
  b64: string;
  /** Extra multipart fields (POST /api/files: resourceType, resourceId). */
  fields?: Record<string, string>;
  /** The multipart field the route reads the file from (meetings: "files"); default "file". */
  field?: "files";
};

export type AttachKey = "pod" | "pv" | "po" | "pi" | "so" | "invoice" | "product" | "case" | "jv" | "opb" | "meeting";

export type AttachTarget = {
  key: AttachKey;
  label: string;
  /** Where a number is looked up, as the person: a list (with ?search=) or, for meetings, the record itself. */
  list: string;
  /** Field holding the document number in that list. */
  numberKeys: string[];
  /** Module switch and audit resource. */
  module: string;
  /** Every permission the upload needs: the route's own, and the document's update where the route only checks files:create. */
  permissions: string[];
  imagesOnly?: boolean;
  path: (row: Obj) => string;
  /** The path shape a request for this target must have (the write fence). */
  pathRe: RegExp;
  as: UploadSpec["as"];
  field?: UploadSpec["field"];
  /** POST /api/files: the resourceType this target writes. */
  resourceType?: string;
  /** The single record, read by its number (meetings have no list to search). */
  record?: (num: string) => string | null;
};

const enc = (v: unknown) => encodeURIComponent(str(v));
const FILES = /^\/api\/files$/;
const fileTarget = (key: AttachKey, label: string, list: string, numberKeys: string[], module: string, resourceType: string, permissions: string[]): AttachTarget => ({
  key,
  label,
  list,
  numberKeys,
  module,
  permissions,
  path: () => "/api/files",
  pathRe: FILES,
  as: "multipart",
  resourceType,
});

export const ATTACH_TARGETS: Record<AttachKey, AttachTarget> = {
  pod: {
    key: "pod",
    label: "POD photo on a delivery order",
    list: "/api/delivery-orders",
    numberKeys: ["doNo", "doNumber", "deliveryOrderNo", "number"],
    module: "delivery-orders",
    permissions: ["delivery-orders:update"],
    imagesOnly: true,
    path: (r) => `/api/delivery-orders/${enc(r.id)}/pod-photos`,
    pathRe: /^\/api\/delivery-orders\/[^/]+\/pod-photos$/,
    as: "dataUrl",
  },
  pv: {
    key: "pv",
    label: "attachment on a payment voucher",
    list: "/api/accounting/payment-vouchers",
    numberKeys: ["pvNo", "number"],
    module: "accounting",
    permissions: ["accounting:update"],
    path: (r) => `/api/accounting/payment-vouchers/${enc(r.id)}/attachments`,
    pathRe: /^\/api\/accounting\/payment-vouchers\/[^/]+\/attachments$/,
    as: "multipart",
  },
  po: fileTarget("po", "file on a purchase order", "/api/purchase-orders", ["poNo", "poNumber", "number"], "purchase-orders", "PO", ["purchase-orders:update"]),
  pi: fileTarget("pi", "file on a purchase invoice", "/api/purchase-invoices", ["piNo", "supplierInvoiceNo", "number"], "purchase-invoices", "PI", ["purchase-invoices:update"]),
  so: fileTarget("so", "file on a sales order", "/api/sales-orders", ["companySOId", "soNo", "number"], "sales-orders", "SO", ["files:create", "sales-orders:update"]),
  invoice: fileTarget("invoice", "file on an invoice", "/api/invoices", ["invoiceNo", "number"], "invoices", "INVOICE", ["invoices:update"]),
  product: fileTarget("product", "file on a product", "/api/products", ["code", "productCode"], "products", "PRODUCT", ["files:create", "products:update"]),
  case: fileTarget("case", "file on a service case", "/api/service-cases", ["caseNo", "number"], "service-cases", "SERVICE_CASE", ["files:create", "service-cases:update"]),
  jv: {
    key: "jv",
    label: "attachment on a journal",
    list: "/api/accounting/journals",
    numberKeys: ["entryNo", "number"],
    module: "accounting",
    permissions: ["accounting:update"],
    path: (r) => `/api/accounting/journals/${enc(r.id)}/attachments`,
    pathRe: /^\/api\/accounting\/journals\/[^/]+\/attachments$/,
    as: "multipart",
  },
  opb: {
    key: "opb",
    label: "attachment on an other-party bill",
    list: "/api/accounting/other-party-bills",
    numberKeys: ["billNo"],
    module: "accounting",
    permissions: ["accounting:update"],
    path: (r) => `/api/accounting/other-party-bills/${enc(r.billNo)}/attachments`,
    pathRe: /^\/api\/accounting\/other-party-bills\/[^/]+\/attachments$/,
    as: "multipart",
  },
  meeting: {
    key: "meeting",
    label: "file on a meeting",
    list: "/api/meetings/meetings",
    numberKeys: ["id"],
    module: "meetings",
    permissions: [],
    path: (r) => `/api/meetings/meetings/${enc(r.id)}/files`,
    pathRe: /^\/api\/meetings\/meetings\/\d{1,12}\/files$/,
    as: "multipart",
    field: "files",
    record: (n) => (/^\d{1,12}$/.test(n) ? `/api/meetings/meetings/${n}` : null),
  },
};

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The first bytes of a base64 string. */
function head(b64: string, n: number): number[] {
  const take = b64.slice(0, Math.ceil((n * 4) / 3) + 4).replace(/=+$/, "");
  const bin = atob(take.slice(0, take.length - (take.length % 4)));
  return [...bin].slice(0, n).map((ch) => ch.charCodeAt(0));
}

/** What the content is, by its first bytes. */
export function sniff(b64: string): string | null {
  let h: number[];
  try {
    h = head(b64, 16);
  } catch {
    return null;
  }
  const at = (i: number, ...bytes: number[]) => bytes.every((b, k) => h[i + k] === b);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x25, 0x50, 0x44, 0x46)) return "application/pdf";
  return null;
}

/** Executable or script content, whatever it is called. */
export function looksExecutable(b64: string): boolean {
  let h: number[];
  try {
    h = head(b64, 8);
  } catch {
    return true;
  }
  const s = String.fromCharCode(...h);
  return s.startsWith("MZ") || s.startsWith("\x7fELF") || s.startsWith("#!") || s.startsWith("PK\x03\x04") || s.startsWith("\xca\xfe\xba\xbe") || /^\s*</.test(s);
}

/** The whole file (at most 5 MB, checked before this is called). */
function bytesOf(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Bytes after the end of the image, other than zero padding: a file hidden behind a photo. */
const trailing = (b: Uint8Array, end: number) => b.subarray(end).some((x) => x !== 0);

/** PNG: walk the chunks to IEND; nothing may follow it. */
function pngProblem(b: Uint8Array): string | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 8;
  while (i + 12 <= b.length) {
    const len = v.getUint32(i);
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const next = i + 12 + len;
    if (next > b.length) return "the PNG is cut short";
    if (type === "IEND") return trailing(b, next) ? "data is hidden after the end of the PNG" : null;
    i = next;
  }
  return "the PNG has no end marker";
}

/** JPEG: walk the segments and scans to EOI (FFD9); nothing may follow it (Android "motion photos" carry a video there). */
function jpegProblem(b: Uint8Array): string | null {
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return "the JPEG is damaged";
    const m = b[i + 1];
    if (m === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (m === 0xd9) return trailing(b, i + 2) ? "data is hidden after the end of the JPEG" : null;
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    if (i + 3 >= b.length) break;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2) return "the JPEG is damaged";
    i += 2 + len;
    if (m === 0xda) {
      // Entropy-coded scan data: runs to the next marker that is not a stuffed 00 or a restart marker.
      while (i + 1 < b.length && !(b[i] === 0xff && b[i + 1] !== 0x00 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7))) i += 1;
    }
  }
  return "the JPEG has no end marker";
}

/** WebP: the RIFF size must cover the whole file. */
function webpProblem(b: Uint8Array): string | null {
  const size = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(4, true);
  const end = 8 + size + (size % 2);
  if (end > b.length) return "the WebP is cut short";
  return trailing(b, end) ? "data is hidden after the end of the WebP" : null;
}

/**
 * PDF: no active content. A PDF that runs JavaScript, starts an action on open, has
 * per-page / per-field actions, launches a program or carries embedded files is refused.
 * Names are compared after #xx decoding (/J#61vaScript = /JavaScript). Objects packed in
 * compressed object streams are not inflated here; the ERP's own viewer does not run PDF scripts.
 */
const PDF_ACTIVE = /\/(JavaScript|JS|OpenAction|AA|Launch|EmbeddedFile|EmbeddedFiles|RichMedia|SubmitForm|ImportData|GoToE|GoToR|XFA)(?![A-Za-z0-9])/;
function pdfProblem(b: Uint8Array): string | null {
  let text = "";
  for (let i = 0; i < b.length; i += 0x8000) text += String.fromCharCode(...b.subarray(i, i + 0x8000));
  const names = text.replace(/\/[^\s/<>[\]()]*/g, (n) => n.replace(/#([0-9a-fA-F]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))));
  const hit = PDF_ACTIVE.exec(names);
  return hit ? `the PDF contains active content (/${hit[1]}); print it to a plain PDF or send a photo` : null;
}

/** The content checks past the first bytes, by type. */
export function contentProblem(mime: string, b64: string): string | null {
  let b: Uint8Array;
  try {
    b = bytesOf(b64);
  } catch {
    return "the file is not valid base64";
  }
  if (mime === "image/png") return pngProblem(b);
  if (mime === "image/jpeg") return jpegProblem(b);
  if (mime === "image/webp") return webpProblem(b);
  if (mime === "application/pdf") return pdfProblem(b);
  return "unknown type";
}

/** A safe file name: no path, plain characters, the type's own extension. */
export function safeFileName(raw: unknown, mime: string): string {
  const base = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  let name = base.replace(/[^\w .()-]/g, "_").replace(/\s+/g, " ").trim().slice(0, 90) || "attachment";
  const exts = EXT[mime] ?? [];
  const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1] ?? "").toLowerCase();
  if (!exts.includes(ext)) name = `${name.replace(/\.[A-Za-z0-9]{1,5}$/, "")}.${exts[0] ?? "bin"}`;
  return name;
}

/** Every check on the file; the error a person reads, or null. Run at propose time and again in the write fence. */
export function attachmentFileError(mime: unknown, b64: unknown, fileName: unknown, imagesOnly = false): string | null {
  const m = String(mime ?? "").toLowerCase().trim();
  if (!(ATTACHMENT_MIME as readonly string[]).includes(m)) return `Only JPEG, PNG, WebP photos or PDF files can be attached (got ${m.slice(0, 40) || "no type"}).`;
  if (imagesOnly && !m.startsWith("image/")) return "A POD takes photos only (JPEG, PNG or WebP).";
  if (EXECUTABLE_EXT.test(String(fileName ?? ""))) return "That file name is a program or script type; it cannot be attached.";
  const data = String(b64 ?? "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  if (!data || !B64.test(data)) return "The file must be sent as base64.";
  const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  if (bytes > MAX_ATTACHMENT_BYTES) return `The file is ${Math.ceil(bytes / 1048576)} MB; at most 5 MB can be attached.`;
  if (bytes < 16) return "The file is empty.";
  if (looksExecutable(data)) return "That file is a program, archive or web page, not a photo or PDF; it cannot be attached.";
  const real = sniff(data);
  if (!real) return "The file is not a readable photo or PDF.";
  if (real !== m) return `The file is a ${real}, not the ${m} it says it is.`;
  const bad = contentProblem(m, data);
  if (bad) return `That file cannot be attached: ${bad}.`;
  return null;
}

/** The target an upload request's path belongs to (the shapes above), or null. */
export function attachTargetOfPath(path: string, upload: UploadSpec | undefined): AttachTarget | null {
  if (!upload) return null;
  const p = path.split("?")[0];
  for (const t of Object.values(ATTACH_TARGETS)) {
    if (!t.pathRe.test(p) || upload.as !== t.as || upload.field !== t.field) continue;
    if (!t.resourceType) {
      if (!upload.fields) return t;
      continue;
    }
    const keys = Object.keys(upload.fields ?? {}).sort().join(",");
    if (keys === "resourceId,resourceType" && upload.fields?.resourceId && upload.fields.resourceType === t.resourceType) return t;
  }
  return null;
}

/** The write fence for an upload request: one of the four shapes, a file that passes every check. */
export function uploadRequestError(method: string, path: string, upload: UploadSpec | undefined): string | null {
  if (!upload) return "not an upload";
  if (method.toUpperCase() !== "POST") return "an attachment is a POST";
  const t = attachTargetOfPath(path, upload);
  if (!t) return `${shortPath(path)} is not an attachment route the AI connector may use`;
  return attachmentFileError(upload.mime, upload.b64, upload.fileName, t.imagesOnly);
}

const shortPath = (p: string) => p.split("?")[0].slice(0, 80);

/** The request body the route reads (JSON) or the multipart form, built only at write time. */
export function uploadBody(u: UploadSpec): { json?: unknown; form?: FormData } {
  const data = u.b64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  if (u.as === "dataUrl") return { json: { dataUrl: `data:${u.mime};base64,${data}` } };
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const form = new FormData();
  form.set(u.field ?? "file", new File([bytes], u.fileName, { type: u.mime }));
  for (const [k, v] of Object.entries(u.fields ?? {})) form.set(k, v);
  return { form };
}

export const PROPOSE_ATTACHMENT_TOOL = {
  name: "propose_attachment",
  title: "Attach a photo or PDF to a record (needs the person's Approve in Hookka)",
  description:
    "Attach ONE photo or PDF the person gave you to ONE record: a delivery order's POD photo (target pod), a payment voucher (pv), a purchase order (po), a purchase invoice (pi), a sales order (so), an invoice (invoice), a product (product, by product code), a service case (case), a journal (jv), an other-party bill (opb) or a meeting (meeting, by its id). Send the file as base64 with its type: image/jpeg, image/png, image/webp or application/pdf (a POD takes photos only), at most 5 MB. Programs, archives, web pages and anything whose content does not match its type are refused. High-risk: nothing is attached until the person approves it in Hookka. Never deletes or replaces a file.",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", enum: Object.keys(ATTACH_TARGETS), description: "pod = delivery order POD photo, pv = payment voucher, po = purchase order, pi = purchase invoice, so = sales order, invoice = invoice, product = product, case = service case, jv = journal, opb = other-party bill, meeting = meeting" },
      number: { type: "string", description: "The document number, e.g. DO-2612-001, PV-2612-004, PO-2612-010, PI-2612-003, SO-2612-020, INV-2612-005, a product code, a case number, a journal number, an other-party bill number, or a meeting's id" },
      file_name: { type: "string", description: "The file's name, e.g. pod.jpg" },
      mime_type: { type: "string", enum: [...ATTACHMENT_MIME] },
      base64: { type: "string", description: "The file's content, base64 (a data: URL prefix is accepted)" },
    },
    required: ["target", "number", "mime_type", "base64"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

/** The route the write fence uses for an upload request (the catalog keeps the raw route never). */
export function uploadRoute(method: string, path: string, upload: UploadSpec): CatalogRoute | null {
  const t = attachTargetOfPath(path, upload);
  if (!t || method.toUpperCase() !== "POST") return null;
  return { method: "POST", path: path.split("?")[0], module: t.module, file: "src/api/lib/mcp-attachments.ts", permissions: [...t.permissions], bodyKeys: [], readsBody: true, bodyPassedOn: false, beforePath: null, audit: "route", tier: "high", reason: "", label: t.label };
}

/** propose_attachment: find the record as the person, check the file, build ONE high-tier upload request. */
export async function buildAttachment(deps: ChangeDeps, args: Obj): Promise<Built> {
  const bad = (error: string, status = 400): Built => ({ ok: false, error, status });
  const key = str(args.target) as AttachTarget["key"];
  const t = Object.prototype.hasOwnProperty.call(ATTACH_TARGETS, key) ? ATTACH_TARGETS[key] : null;
  if (!t) return bad(`target must be one of ${Object.keys(ATTACH_TARGETS).join(", ")}.`);
  const mime = str(args.mime_type).toLowerCase();
  const b64 = str(args.base64).replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const fileName = safeFileName(args.file_name, mime);
  const err = attachmentFileError(mime, b64, args.file_name ?? fileName, t.imagesOnly);
  if (err) return bad(err);
  const number = str(args.number).slice(0, 80);
  if (!number) return bad("Give the document number.");
  const what = t.label.replace(/^.* on an? /, "");
  let hits: Obj[];
  if (t.record) {
    const path = t.record(number);
    if (!path) return bad(`Give the ${what}'s id (digits).`);
    const r = await deps.read(path);
    if (r.status === 403) return bad(`You don't have access to ${t.module}.`, 403);
    const b = obj(r.body);
    const rec = obj(b.meeting ?? b.data ?? b);
    hits = r.status === 200 && str(rec.id) === number ? [rec] : [];
  } else {
    const r = await deps.read(t.list, { search: number });
    if (r.status === 403) return bad(`You don't have access to ${t.module}.`, 403);
    const rows = Array.isArray(obj(r.body).data) ? (obj(r.body).data as unknown[]).map(obj) : [];
    const same = (x: Obj) => t.numberKeys.some((k) => str(x[k]).toLowerCase() === number.toLowerCase()) || str(x.id) === number;
    hits = rows.filter(same);
    const ids = new Set(hits.map((x) => str(x.id)));
    if (ids.size > 1) return bad(`${number} matches ${ids.size} ${what}s: give the exact number of one.`, 409);
  }
  const hit = hits[0];
  if (!hit || !str(hit.id)) return bad(`No ${what} ${number} that you can open.`, 404);
  const id = str(hit.id);
  const state = str(hit.lifecycleState);
  if (/^(CANCELL?ED|VOID|VOIDED|REVERSED)$/i.test(str(hit.status)) || (state && !/^ACTIVE$/i.test(state))) return bad(`${number} is ${str(hit.status) || state}: it takes no attachments.`, 409);
  const upload: UploadSpec = { as: t.as, fileName, mime, b64, ...(t.resourceType ? { fields: { resourceType: t.resourceType, resourceId: id } } : {}), ...(t.field ? { field: t.field } : {}) };
  const kb = Math.round((Math.floor((b64.length * 3) / 4)) / 1024);
  return {
    ok: true,
    payload: {
      name: "propose_attachment",
      module: t.module,
      tier: "high",
      requests: [{ method: "POST", path: t.path(hit), body: {}, upload }],
      docs: [{ resource: t.module, id, number, readPath: "", fields: [{ label: "attachment added", get: "", intended: `${fileName} (${mime}, ${kb} KB)`, before: null }] }],
      title: `Attach ${fileName} (${mime}, ${kb} KB) as the ${t.label} ${number}. Nothing is replaced or removed.`,
    },
    warnings: [],
  };
}
