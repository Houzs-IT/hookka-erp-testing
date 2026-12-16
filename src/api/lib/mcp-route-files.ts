// ---------------------------------------------------------------------------
// mcp-route-files.ts — get_file for files that live behind a module's own
// download route, not in file_assets (mcp-gaps 2026-12-16): a meeting's files,
// an outbox email's attachments, an IT Support ticket's attachments.
//
// Same rule as every get_file: the record is read first, as the person,
// through the app's own route (its permission and scope checks run), the file
// must be on THAT record's list, and only then is the download route called —
// as the person again, so it checks a second time. The id names the record,
// so a file id from one record never opens another record's file.
// ---------------------------------------------------------------------------

import type { FileRef } from "./mcp-document";

export type RouteFileSpec = {
  /** GET that shows the record (its permission + scope checks run as the person). */
  record: (id: string) => string;
  /** The files that record lists: key = what the download route takes. */
  list: (body: unknown) => (FileRef & { key: string })[];
  /** The download route for one listed file. */
  download: (id: string, key: string) => string;
  /** What the record id looks like (checked before any read). */
  idRe: RegExp;
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

export const ROUTE_FILES: Record<string, RouteFileSpec> = {
  meeting: {
    idRe: /^[0-9]{1,12}$/,
    record: (id) => `/api/meetings/meetings/${id}`,
    list: (b) =>
      arr(obj(b).files).map((f) => {
        const r = obj(f);
        return { key: String(r.id ?? ""), name: String(r.file_name ?? "file"), mimeType: String(r.mime_type ?? "application/octet-stream"), size: num(r.size_bytes) };
      }).filter((f) => /^[0-9]{1,12}$/.test(f.key)),
    download: (id, key) => `/api/meetings/meetings/${id}/files/${key}`,
  },
  mail_outbox: {
    idRe: /^[A-Za-z0-9._-]{1,80}$/,
    record: (id) => `/api/mail-center/outbox/${id}`,
    list: (b) => {
      const d = obj(obj(b).data ?? b);
      return arr(d.attachmentNames).map((n, i) => ({ key: String(i), name: String(n || `attachment-${i + 1}`), mimeType: "application/octet-stream", size: 0 }));
    },
    download: (id, key) => `/api/mail-center/outbox/${id}/attachments/${key}/download`,
  },
  it_ticket: {
    idRe: /^[A-Za-z0-9-]{1,40}$/,
    record: (id) => `/api/it-support/tickets/${id}`,
    list: (b) =>
      arr(obj(b).events).flatMap((e) =>
        arr(obj(e).attachments).map((a) => {
          const r = obj(a);
          return { key: String(r.id ?? ""), name: String(r.filename ?? "file"), mimeType: String(r.mime ?? "application/octet-stream"), size: num(r.size) };
        }),
      ).filter((f) => /^[0-9]{1,12}$/.test(f.key)),
    download: (_id, key) => `/api/it-support/attachments/${key}`,
  },
};

/** The route-file id get_file takes: `<kind>:<recordId>:r<key>`. */
export function routeFileId(kind: string, recordId: string, key: string): string {
  return `${kind}:${recordId}:r${key}`;
}

export function parseRouteFileId(raw: unknown): { kind: string; recordId: string; key: string } | null {
  const m = /^([a-z_]{2,40}):([A-Za-z0-9._-]{1,80}):r([0-9]{1,12})$/.exec(String(raw ?? "").trim());
  if (!m || !ROUTE_FILES[m[1]] || !ROUTE_FILES[m[1]].idRe.test(m[2])) return null;
  return { kind: m[1], recordId: m[2], key: m[3] };
}

/** The listed file the id names, or null when it is not on this record (never another record's file). */
export function findRouteFile(kind: string, body: unknown, key: string): (FileRef & { key: string }) | null {
  const spec = ROUTE_FILES[kind];
  return spec ? spec.list(body).find((f) => f.key === key) ?? null : null;
}

/** A record's files as get_file ids (shown next to the record so the AI can ask for one). */
export function routeFileList(kind: string, recordId: string, body: unknown): { fileId: string; name: string; mimeType: string; sizeKB: number }[] {
  const spec = ROUTE_FILES[kind];
  if (!spec) return [];
  return spec.list(body).map((f) => ({ fileId: routeFileId(kind, recordId, f.key), name: f.name, mimeType: f.mimeType, sizeKB: Math.round(f.size / 1024) }));
}

/** The record path a route-file kind reads for this erp_get path, so erp_get can add the file ids. */
export function routeFileKindFor(path: string): { kind: string; recordId: string } | null {
  for (const [kind, spec] of Object.entries(ROUTE_FILES)) {
    const probe = spec.record("\u0000");
    const [pre, post] = probe.split("\u0000");
    if (path.startsWith(pre) && path.endsWith(post)) {
      const id = path.slice(pre.length, path.length - post.length);
      if (spec.idRe.test(id)) return { kind, recordId: id };
    }
  }
  return null;
}
