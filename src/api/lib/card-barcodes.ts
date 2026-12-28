// ---------------------------------------------------------------------------
// card-barcodes — from the printed 10-digit code of a schedule line to its job
// card. The code is worked out from the card's id (lib/job-card-id.ts) and was
// kept nowhere, so each scan read every card the department ever had and worked
// all their codes out again.
//
// `job_card_barcodes` keeps the codes. The five-minute job adds the cards that
// are not in it yet; a scan reads it together with the few cards it does not hold
// yet, so a new card counts from the moment it is made. A code found in neither (or
// no table at all) is looked up among all cards of the department as before: a late
// or missing table makes a scan slower, never a card impossible to find.
// ---------------------------------------------------------------------------
import { deptOfBarcodeToken, deriveBarcodeToken } from "../../lib/job-card-id";
import { onceSelfApply } from "./self-apply";

type Card = { id: string; productionOrderId: string; departmentCode: string | null };

const ensureTable = onceSelfApply("card-barcodes", [
  `CREATE TABLE IF NOT EXISTS job_card_barcodes (
     job_card_id TEXT PRIMARY KEY,
     token TEXT NOT NULL
   )`,
  "CREATE INDEX IF NOT EXISTS idx_job_card_barcodes_token ON job_card_barcodes (token)",
]);

/**
 * The one job card a printed code belongs to, or null.
 *
 * Two cards of a department can fold to the same 8 digits. Then nobody can say
 * which one the paper belongs to, so the answer is none (BUG-2026-08-13-152):
 * "not found" is a bad day, somebody else's card is a wrong piece count.
 */
export async function cardOfBarcode(db: D1Database, code: string): Promise<Card | null> {
  const deptCode = deptOfBarcodeToken(code);
  if (!deptCode) return null;
  const claims = async (sql: string, ...values: string[]) =>
    ((await db.prepare(sql).bind(...values).all<Card>()).results ?? []).filter(
      (j) => deriveBarcodeToken(j.id, j.departmentCode ?? deptCode) === code,
    );
  // The second half: cards made since the last run. One of them may share the code
  // of a kept card, and then neither may be opened.
  const kept = await claims(
    `SELECT jc.id, jc.productionOrderId, jc.departmentCode
       FROM job_card_barcodes b JOIN job_cards jc ON jc.id = b.job_card_id
      WHERE b.token = ?
     UNION ALL
     SELECT jc.id, jc.productionOrderId, jc.departmentCode
       FROM job_cards jc
      WHERE jc.departmentCode = ?
        AND NOT EXISTS (SELECT 1 FROM job_card_barcodes b WHERE b.job_card_id = jc.id)`,
    code,
    deptCode,
  ).catch(() => []);
  // Every status: a finished card scanned again has to say "already done".
  // Three short columns only: with wipKey in it this list once broke the scan.
  const cards = kept.length > 0 ? kept : await claims("SELECT id, productionOrderId, departmentCode FROM job_cards WHERE departmentCode = ?", deptCode);
  if (cards.length > 1) console.warn("[card-barcodes] code is ambiguous — refusing to guess:", { code, count: cards.length });
  return cards.length === 1 ? cards[0] : null;
}

const CARDS_A_TIME = 2000;

/** Keeps the codes of the cards that have none yet, as far as the time allows. */
export async function addMissingBarcodes(db: D1Database, hasTime: () => boolean): Promise<{ added: number; complete: boolean }> {
  await ensureTable(db as Parameters<typeof ensureTable>[0]);
  let added = 0;
  while (hasTime()) {
    const cards = (await db.prepare(
      `SELECT jc.id, jc.departmentCode FROM job_cards jc
        WHERE jc.departmentCode IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM job_card_barcodes b WHERE b.job_card_id = jc.id)
        LIMIT ${CARDS_A_TIME}`,
    ).all<{ id: string; departmentCode: string }>()).results ?? [];
    if (cards.length === 0) return { added, complete: true };
    await db.prepare(
      `INSERT INTO job_card_barcodes (job_card_id, token) VALUES ${cards.map(() => "(?, ?)").join(", ")}
       ON CONFLICT (job_card_id) DO NOTHING`,
    ).bind(...cards.flatMap((j) => [j.id, deriveBarcodeToken(j.id, j.departmentCode)])).run();
    added += cards.length;
  }
  return { added, complete: false };
}
