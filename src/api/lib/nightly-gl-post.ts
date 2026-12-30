// The nightly ledger safety net (POST /api/internal/nightly-pi-gl-backfill):
// forgotten purchase invoices, cancelled invoices without their reversal
// (BUG-2026-07-23-002) and other-party bills without their entry
// (BUG-2026-07-23-003). All three are safe to run again. A part that fails does
// not stop the others; the reply says of each whether it ran (plain booleans, so
// the public workflow log shows them).
import { backfillPiGlPostings } from "../routes/purchase-invoices";
import { sweepCancelledInvoiceReversals } from "../routes/invoices";
import { sweepOtherPartyBillGl } from "../routes/accounting";
import { moveDueDatesToTerm } from "./invoice-due";

async function part<T>(name: string, run: () => Promise<T>): Promise<{ ran: boolean; out: T | { error: string } }> {
  try {
    return { ran: true, out: await run() };
  } catch (e) {
    console.error(`[nightly-gl-selfheal] ${name} failed:`, e);
    return { ran: false, out: { error: String(e) } };
  }
}

export async function runNightlyGlPostings(db: D1Database, orgId: string) {
  const pi = await part("purchase invoice backfill", () => backfillPiGlPostings(db, orgId, {}));
  if (pi.ran && "failures" in pi.out && pi.out.failed > 0) {
    console.error("[nightly-pi-gl-backfill] some PIs failed to post:", pi.out.failures);
  }
  const cancel = await part("cancel-reversal sweep", () => sweepCancelledInvoiceReversals(db, true));
  const opb = await part("other-party-bill sweep", () => sweepOtherPartyBillGl(db, orgId, true));
  // Not a posting: unpaid sales invoices that still carry a due date of the old rule.
  const due = await part("due dates by credit term", () => moveDueDatesToTerm(db, orgId));
  return {
    // A failed invoice backfill still answers 500, as before: the workflow goes red.
    ok: pi.ran,
    ...(pi.ran ? pi.out : { error: "backfill failed" }),
    cancelSweep: cancel.out,
    opbSweep: opb.out,
    piBackfillRan: pi.ran,
    cancelSweepRan: cancel.ran,
    opbSweepRan: opb.ran,
    dueDates: due.out,
    dueDatesRan: due.ran,
  };
}
