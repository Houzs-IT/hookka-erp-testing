// ---------------------------------------------------------------------------
// mcp-attachments.ts — propose_attachment (owner 2026-12-17, PR L): the AI
// attaches ONE photo or PDF the person gave it to ONE record, through that
// record's own upload route and only after the person's Approve in Hookka.
//
//   pod  a delivery order's POD photo   POST /api/delivery-orders/:id/pod-photos (JSON dataUrl, images only)
//   pv   a payment voucher attachment   POST /api/accounting/payment-vouchers/:id/attachments (multipart)
//   po   a purchase order file          POST /api/files (multipart, resourceType PO)
//   pi   a purchase invoice file        POST /api/files (multipart, resourceType PI)
//
// The upload routes stay NEVER in the write catalog: a generic propose_change
// can never reach them. Only a request this file built (ChangeRequest.upload,
// server-made, never from the AI) passes the write fence, for exactly these
// four path shapes, and the file is checked again there: allowlisted type,
// content that matches it (magic bytes), nothing executable, at most 5 MB.
// Tier is always high (the person's Approve in Hookka), the module's own
// switch and the route's own permission apply, and it is audited.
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
};

export type AttachTarget = {
  key: "pod" | "pv" | "po" | "pi";
  label: string;
  /** Where a number is looked up, as the person. */
  list: string;
  /** Field holding the document number in that list. */
  numberKeys: string[];
  /** Module switch and audit resource. */
  module: string;
  /** The permission the upload route itself checks. */
  permission: string;
  imagesOnly?: boolean;
  path: (id: string) => string;
  as: UploadSpec["as"];
  fields?: (id: string) => Record<string, string>;
  page: (id: string) => string;
};

export const ATTACH_TARGETS: Record<AttachTarget["key"], AttachTarget> = {
  pod: {
    key: "pod",
    label: "POD photo on a delivery order",
    list: "/api/delivery-orders",
    numberKeys: ["doNo", "doNumber", "deliveryOrderNo", "number"],
    module: "delivery-orders",
    permission: "delivery-orders:update",
    imagesOnly: true,
    path: (id) => `/api/delivery-orders/${encodeURIComponent(id)}/pod-photos`,
    as: "dataUrl",
    page: (id) => `/delivery/${encodeURIComponent(id)}`,
  },
  pv: {
    key: "pv",
    label: "attachment on a payment voucher",
    list: "/api/accounting/payment-vouchers",
    numberKeys: ["pvNo", "number"],
    module: "accounting",
    permission: "accounting:update",
    path: (id) => `/api/accounting/payment-vouchers/${encodeURIComponent(id)}/attachments`,
    as: "multipart",
    page: (id) => `/accounting/payment-vouchers/${encodeURIComponent(id)}`,
  },
  po: {
    key: "po",
    label: "file on a purchase order",
    list: "/api/purchase-orders",
    numberKeys: ["poNo", "poNumber", "number"],
    module: "purchase-orders",
    permission: "purchase-orders:update",
    path: () => "/api/files",
    as: "multipart",
    fields: (id) => ({ resourceType: "PO", resourceId: id }),
    page: (id) => `/procurement/${encodeURIComponent(id)}`,
  },
  pi: {
    key: "pi",
    label: "file on a purchase invoice",
    list: "/api/purchase-invoices",
    numberKeys: ["piNo", "supplierInvoiceNo", "number"],
    module: "purchase-invoices",
    permission: "purchase-invoices:update",
    path: () => "/api/files",
    as: "multipart",
    fields: (id) => ({ resourceType: "PI", resourceId: id }),
    page: (id) => `/purchase-invoices/${encodeURIComponent(id)}`,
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
  if (real !== m && !(m === "image/jpeg" && real === "image/jpeg")) return `The file is a ${real}, not the ${m} it says it is.`;
  return null;
}

/** The target an upload request's path belongs to (the four shapes above), or null. */
export function attachTargetOfPath(path: string, upload: UploadSpec | undefined): AttachTarget | null {
  const p = path.split("?")[0];
  if (/^\/api\/delivery-orders\/[^/]+\/pod-photos$/.test(p) && upload?.as === "dataUrl") return ATTACH_TARGETS.pod;
  if (/^\/api\/accounting\/payment-vouchers\/[^/]+\/attachments$/.test(p) && upload?.as === "multipart" && !upload.fields) return ATTACH_TARGETS.pv;
  if (p === "/api/files" && upload?.as === "multipart") {
    const t = upload.fields?.resourceType;
    const keys = Object.keys(upload.fields ?? {}).sort().join(",");
    if (keys !== "resourceId,resourceType" || !upload.fields?.resourceId) return null;
    if (t === "PO") return ATTACH_TARGETS.po;
    if (t === "PI") return ATTACH_TARGETS.pi;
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
  form.set("file", new File([bytes], u.fileName, { type: u.mime }));
  for (const [k, v] of Object.entries(u.fields ?? {})) form.set(k, v);
  return { form };
}

export const PROPOSE_ATTACHMENT_TOOL = {
  name: "propose_attachment",
  title: "Attach a photo or PDF to a record (needs the person's Approve in Hookka)",
  description:
    "Attach ONE photo or PDF the person gave you to ONE record: a delivery order's POD photo (target pod), a payment voucher (pv), a purchase order (po) or a purchase invoice (pi). Send the file as base64 with its type: image/jpeg, image/png, image/webp or application/pdf (a POD takes photos only), at most 5 MB. Programs, archives, web pages and anything whose content does not match its type are refused. High-risk: nothing is attached until the person approves it in Hookka. Never deletes or replaces a file.",
  inputSchema: {
    type: "object",
    properties: {
      target: { type: "string", enum: ["pod", "pv", "po", "pi"], description: "pod = delivery order POD photo, pv = payment voucher, po = purchase order, pi = purchase invoice" },
      number: { type: "string", description: "The document number, e.g. DO-2612-001, PV-2612-004, PO-2612-010, PI-2612-003" },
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
  return { method: "POST", path: path.split("?")[0], module: t.module, file: "src/api/lib/mcp-attachments.ts", permissions: [t.permission], bodyKeys: [], readsBody: true, bodyPassedOn: false, beforePath: null, audit: "route", tier: "high", reason: "", label: t.label };
}

/** propose_attachment: find the record as the person, check the file, build ONE high-tier upload request. */
export async function buildAttachment(deps: ChangeDeps, args: Obj): Promise<Built> {
  const bad = (error: string, status = 400): Built => ({ ok: false, error, status });
  const key = str(args.target) as AttachTarget["key"];
  const t = Object.prototype.hasOwnProperty.call(ATTACH_TARGETS, key) ? ATTACH_TARGETS[key] : null;
  if (!t) return bad("target must be pod, pv, po or pi.");
  const mime = str(args.mime_type).toLowerCase();
  const b64 = str(args.base64).replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const fileName = safeFileName(args.file_name, mime);
  const err = attachmentFileError(mime, b64, args.file_name ?? fileName, t.imagesOnly);
  if (err) return bad(err);
  const number = str(args.number).slice(0, 80);
  if (!number) return bad("Give the document number.");
  const r = await deps.read(t.list, { search: number });
  if (r.status === 403) return bad(`You don't have access to ${t.module}.`, 403);
  const rows = Array.isArray(obj(r.body).data) ? (obj(r.body).data as unknown[]).map(obj) : [];
  const hit = rows.find((x) => t.numberKeys.some((k) => str(x[k]).toLowerCase() === number.toLowerCase()) || str(x.id) === number);
  if (!hit || !str(hit.id)) return bad(`No ${t.label.replace(/^.* on an? /, "")} ${number} that you can open.`, 404);
  const id = str(hit.id);
  if (/^(CANCELLED|VOID)$/i.test(str(hit.status))) return bad(`${number} is ${str(hit.status)}: it takes no attachments.`, 409);
  const upload: UploadSpec = { as: t.as, fileName, mime, b64, ...(t.fields ? { fields: t.fields(id) } : {}) };
  const kb = Math.round((Math.floor((b64.length * 3) / 4)) / 1024);
  return {
    ok: true,
    payload: {
      name: "propose_attachment",
      module: t.module,
      tier: "high",
      requests: [{ method: "POST", path: t.path(id), body: {}, upload }],
      docs: [{ resource: t.module, id, number, readPath: "", fields: [{ label: "attachment added", get: "", intended: `${fileName} (${mime}, ${kb} KB)`, before: null }] }],
      title: `Attach ${fileName} (${mime}, ${kb} KB) as the ${t.label} ${number}. Nothing is replaced or removed.`,
    },
    warnings: [],
  };
}
