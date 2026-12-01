// ---------------------------------------------------------------------------
// cnc-cut-list.ts — HK-0036: CNC fabric cutting on the Fab Cut Print Schedule.
//
// ERP does NOT make the cutter file. The chain is BUYI (.prj) → ETMark nests →
// .plt → xiao.exe "Send" → cutter, and a human presses Send. ERP's part:
//   * Print Schedule "Group by colour" + Layout / Metres columns (frontend,
//     src/pages/production/cut-groups.ts). The stamp is the existing Sent tick
//     (job_cards.distributed_at); there is no separate export batch.
//   * .plt files: sofa layouts live in the CNC template library (plt_key /
//     plt_metres on cnc_templates); a bedframe .plt is attached to the cards
//     the user ticked (same Sent time + colour) in cnc_plt_markers.
// Metres are the trailing "NNMTR" the operator types into the file name.
//
// PR 1641's cnc_cut_batches / cnc_cut_items / cnc_cut_markers are no longer
// self-applied or read (rework, YH 2026-11-30); they stay on staging, unused.
// ---------------------------------------------------------------------------

export type DbLike = {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      first<T = unknown>(): Promise<T | null>;
      run(): Promise<unknown>;
      all<T = unknown>(): Promise<{ results?: T[] }>;
    };
  };
};

/** Trailing "NNMTR" (optionally "NN MTR", decimals ok) before the extension. */
export function parseMetresFromName(name: string): number | null {
  const base = String(name ?? "").replace(/\.[^.\\/]*$/, "");
  const m = /(?:^|[^\d.])(\d+(?:\.\d+)?)\s*MTR\s*$/i.exec(base);
  return m ? Number(m[1]) : null;
}

/** A base name without its trailing "NNMTR"; unchanged when there is none. */
export function stripMetresSuffix(base: string): string {
  return base.replace(/\s*\d+(?:\.\d+)?\s*MTR\s*$/i, "").trimEnd() || base;
}

// ── table (runtime self-apply; migration 0261 is the record) ───────────────
export async function ensureCutListTables(db: DbLike): Promise<void> {
  const ddl = [
    // job_card_ids = JSON array of the cards this cut file covers.
    `CREATE TABLE IF NOT EXISTS cnc_plt_markers (
       id TEXT PRIMARY KEY, org_id TEXT NOT NULL, sent_at TEXT, colour TEXT NOT NULL DEFAULT '',
       job_card_ids TEXT NOT NULL DEFAULT '[]', file_name TEXT NOT NULL, storage_key TEXT NOT NULL,
       metres DOUBLE PRECISION, size_bytes INTEGER NOT NULL DEFAULT 0,
       uploaded_at TEXT NOT NULL, uploaded_by TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_cnc_plt_markers_org ON cnc_plt_markers (org_id, uploaded_at)`,
  ];
  for (const sql of ddl) await db.prepare(sql).bind().run();
}

/** The ids, of those given, that are this org's Fab Cut job cards. */
export async function fabCutCardIds(db: DbLike, orgId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const res = await db
    .prepare(
      `SELECT id FROM job_cards
        WHERE org_id = ? AND department_code = 'FAB_CUT' AND id IN (${ids.map(() => "?").join(",")})`,
    )
    .bind(orgId, ...ids)
    .all<{ id: string }>();
  return (res.results ?? []).map((r) => r.id);
}

export type CutMarker = {
  id: string;
  sentAt: string | null;
  colour: string;
  jobCardIds: string[];
  fileName: string;
  metres: number | null;
  sizeBytes: number;
  uploadedAt: string;
};

/** Recent bedframe .plt files with their cards, newest first. */
// shortcut: newest `limit` only (a few a day), page it if the Fab Cut tab ever needs older ones.
export async function listCutMarkers(db: DbLike, orgId: string, limit = 500): Promise<CutMarker[]> {
  const res = await db
    .prepare(
      `SELECT id, sent_at, colour, job_card_ids, file_name, metres, size_bytes, uploaded_at
         FROM cnc_plt_markers WHERE org_id = ? ORDER BY uploaded_at DESC LIMIT ?`,
    )
    .bind(orgId, limit)
    .all<Record<string, unknown>>();
  return (res.results ?? []).map((m) => {
    let cards: unknown = [];
    try {
      cards = JSON.parse(String(m.jobCardIds ?? "[]"));
    } catch {
      /* bad row → no cards */
    }
    return {
      id: String(m.id),
      sentAt: (m.sentAt as string) ?? null,
      colour: String(m.colour ?? ""),
      jobCardIds: Array.isArray(cards) ? cards.map(String) : [],
      fileName: String(m.fileName),
      metres: m.metres == null || m.metres === "" ? null : Number(m.metres),
      sizeBytes: Number(m.sizeBytes) || 0,
      uploadedAt: String(m.uploadedAt),
    };
  });
}

export type PltLayout = { productCode: string; sizeLabel: string; name: string; metres: number | null };

/** Sofa layouts: library templates that carry a .plt. */
export async function listPltLayouts(db: DbLike, orgId: string): Promise<PltLayout[]> {
  try {
    const res = await db
      .prepare(
        `SELECT COALESCE(product_code,'') AS product_code, COALESCE(size_label,'') AS size_label,
                COALESCE(display_name,'') AS display_name, plt_metres
           FROM cnc_templates
          WHERE org_id = ? AND plt_key IS NOT NULL AND plt_key <> ''`,
      )
      .bind(orgId)
      .all<{ productCode: string; sizeLabel: string; displayName: string; pltMetres: number | string | null }>();
    return (res.results ?? []).map((t) => ({
      productCode: t.productCode,
      sizeLabel: t.sizeLabel,
      name: t.displayName,
      metres: t.pltMetres == null || t.pltMetres === "" ? null : Number(t.pltMetres),
    }));
  } catch {
    return []; // library not set up / plt columns not self-applied yet
  }
}
