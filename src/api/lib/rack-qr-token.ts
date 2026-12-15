// ---------------------------------------------------------------------------
// rack-qr-token.ts — the unguessable token printed in a rack's public QR.
//
// HK-02 (security audit 2026-12-15): the public rack scan page (/r/<x>) used the
// plain rack_locations.id as its only credential. Ids are guessable ("Rack 1",
// "Rack 2", …), so anyone on the internet could list every rack's contents
// (customer name + customer PO) and POST stock-in moves with no login.
//
// The fix mirrors the other public QR flows (do-qr-token.ts, jobcard-qr-token.ts):
// each rack gets a random 64-hex `qr_token`, minted LAZILY by the AUTHED
// POST /api/warehouse/rack-qr-tokens (the print paths call it), and the public
// routes resolve a rack ONLY by that token. A bare rack id no longer opens
// anything on the public surface.
//
// Column name: snake_case `qr_token` (new column → snake_case, no
// column-rename-map entry). Migration 0264 records it; the runtime self-apply
// below is what actually lands it on each environment.
// ---------------------------------------------------------------------------

import { runSelfApply, memoizeSelfApply, selfApplyForRead } from "./self-apply";

/** 64 lowercase hex chars — the only shape a rack QR token can take. */
export const RACK_QR_TOKEN_RE = /^[0-9a-f]{64}$/;

export function isRackQrToken(value: string | null | undefined): boolean {
  return RACK_QR_TOKEN_RE.test(String(value ?? ""));
}

export function newRackQrToken(): string {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, "");
}

let rackQrColumnEnsured: Promise<void> | null = null;
export function ensureRackQrTokenColumn(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => rackQrColumnEnsured,
    (p) => {
      rackQrColumnEnsured = p;
    },
    async () => {
      await runSelfApply(db, "rack-qr-token", [
        "ALTER TABLE rack_locations ADD COLUMN IF NOT EXISTS qr_token TEXT",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_rack_locations_qr_token ON rack_locations (qr_token)",
      ]);
    },
  );
}

export type RackByToken = { id: string; rack: string };

/**
 * Resolve a rack from its public QR token. Anything that is not a 64-hex token
 * (a bare rack id, an empty string, a guess) returns null WITHOUT a lookup, so
 * the public routes can never be driven by a rack id again.
 */
export async function findRackByQrToken(
  db: D1Database,
  token: string,
): Promise<RackByToken | null> {
  const t = String(token ?? "").trim().toLowerCase();
  if (!isRackQrToken(t)) return null;
  await selfApplyForRead("rack-qr-token", () => ensureRackQrTokenColumn(db));
  const row = await db
    .prepare("SELECT id, rack FROM rack_locations WHERE qr_token = ? LIMIT 1")
    .bind(t)
    .first<RackByToken>();
  return row ?? null;
}

/**
 * Create-if-missing, claimed atomically (UPDATE … WHERE qr_token IS NULL) so two
 * parallel prints cannot mint diverging tokens; the loser re-reads the winner.
 * Returns null when the rack does not exist or the token could not be persisted
 * (never an unpersisted token: that would print a dead QR).
 */
export async function getOrCreateRackQrToken(
  db: D1Database,
  rackId: string,
): Promise<string | null> {
  await ensureRackQrTokenColumn(db);
  const read = () =>
    db
      .prepare("SELECT qr_token FROM rack_locations WHERE id = ?")
      .bind(rackId)
      .first<{ qr_token: string | null }>();
  const row = await read();
  if (!row) return null;
  if (row.qr_token) return row.qr_token;
  await db
    .prepare(
      "UPDATE rack_locations SET qr_token = ? WHERE id = ? AND (qr_token IS NULL OR qr_token = '')",
    )
    .bind(newRackQrToken(), rackId)
    .run();
  const after = await read();
  return after?.qr_token || null;
}

/**
 * Replace a rack's public QR token (HK-02 review): the old printed QR stops
 * working at once, a new one must be printed. For a QR photo that has leaked.
 * Returns the new token, or null when the rack does not exist.
 */
export async function rotateRackQrToken(
  db: D1Database,
  rackId: string,
): Promise<string | null> {
  await ensureRackQrTokenColumn(db);
  const token = newRackQrToken();
  const row = await db
    .prepare("UPDATE rack_locations SET qr_token = ? WHERE id = ? RETURNING id")
    .bind(token, rackId)
    .first<{ id: string }>();
  return row ? token : null;
}
