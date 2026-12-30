// ---------------------------------------------------------------------------
// retry-parked-history.mjs — give a parked audit_dlq row its tries back.
//
// WHY. The replay sweeper (src/api/lib/audit-replay.ts) stops retrying a row
// after 10 tries and leaves it "for a person" — and the one row parked today
// died on 2026-06-04 with a TRANSIENT fault (the database connection closed
// mid-write). Ten tries were spent while that fault was live; nothing has
// tried since. Resetting attempts to 0 hands the row back to the 15-minute
// replay cron: if the fault was transient, the history record writes and the
// health card's "1 not saved" goes green on its own; if it fails again, the
// card lists the FRESH error, which settles why it fails — either way the
// question answers itself without anyone hand-writing a history row.
//
// WHAT IT TOUCHES. Only audit_dlq.attempts, only on rows that are parked
// (replayed_at IS NULL AND attempts >= 10). Payload, error fields and
// replayed_at are untouched; nothing is deleted.
//
// REVERSAL: not needed in substance (the sweeper re-parks a still-failing row
// after 10 more tries, ~2.5 h of ticks). To re-park at once:
//   UPDATE audit_dlq SET attempts = 10 WHERE replayed_at IS NULL AND attempts < 10
//   (only if run straight after this script; otherwise match the ids printed).
//
// RE-RUN: idempotent. A row the sweeper replayed has replayed_at set and is
// not matched; a second run while rows are mid-retry finds attempts < 10 and
// reports 0. Exit 0 on every legitimate answer.
//
// PUBLIC LOG RULE: this repo's Actions logs are public — ids, kinds, counts
// and dates only; error_message is never printed (it can carry internal
// hostnames).
//
// USAGE (via .github/workflows/retry-parked-history.yml)
//   plan:  node scripts/retry-parked-history.mjs
//   apply: node scripts/retry-parked-history.mjs --apply --i-have-read-the-report
// ---------------------------------------------------------------------------
import postgres from "postgres";
import { prodUrl } from "./_db.mjs";

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const CONFIRMED = argv.includes("--i-have-read-the-report");

if (APPLY && !CONFIRMED) {
  console.error("apply needs --i-have-read-the-report — refusing");
  process.exit(1);
}

const sql = postgres(prodUrl(), { ssl: "require", max: 1, prepare: false });
try {
  const parked = await sql`
    SELECT id, error_kind, attempts, attempted_at
      FROM audit_dlq
     WHERE replayed_at IS NULL AND attempts >= 10
     ORDER BY attempted_at`;
  console.log(`parked rows (given up after 10 tries): ${parked.length}`);
  for (const r of parked) {
    console.log(`  id ${r.id}  ${r.error_kind}  attempts=${r.attempts}  first failed ${String(r.attempted_at).slice(0, 10)}`);
  }
  if (parked.length === 0) {
    console.log("nothing is parked — nothing to do. exit 0");
    process.exit(0);
  }
  if (!APPLY) {
    console.log("PLAN ONLY — nothing written. The replay cron will pick these up within 15 minutes of an apply.");
    process.exit(0);
  }

  const ids = parked.map((r) => r.id);
  const res = await sql`UPDATE audit_dlq SET attempts = 0 WHERE id = ANY(${ids}) AND replayed_at IS NULL`;
  console.log(`reset attempts on ${res.count} row(s)`);

  // Fresh connection, row-by-row shape check: every id is still unreplayed
  // (this script must not fake a replay) and now carries attempts = 0.
  const fresh = postgres(prodUrl(), { ssl: "require", max: 1, prepare: false });
  try {
    const after = await fresh`SELECT id, attempts, replayed_at FROM audit_dlq WHERE id = ANY(${ids})`;
    const wrong = [];
    for (const id of ids) {
      const now = after.find((r) => r.id === id);
      if (!now) wrong.push(`id ${id}: row vanished`);
      else if (now.replayed_at !== null) continue; // the cron beat us to it — that is the goal, not an error
      else if (Number(now.attempts) !== 0) wrong.push(`id ${id}: attempts=${now.attempts}, expected 0`);
    }
    if (wrong.length > 0) {
      console.error(`VERIFICATION FAILED on ${wrong.length} row(s):`);
      for (const w of wrong) console.error(`  ${w}`);
      process.exit(1);
    }
    console.log("verified on a fresh connection: every row is back in the sweeper's reach.");
    console.log("Watch the health card: it goes green when the replay lands, or lists the fresh error if it fails again.");
  } finally {
    await fresh.end();
  }
} finally {
  await sql.end();
}
