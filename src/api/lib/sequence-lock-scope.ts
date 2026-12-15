// sequence-lock-scope — WHICH of the BOM's dependencies the lock enforces, and
// WHO may release it. Kept out of sequence-lock.ts on purpose: that file is the
// BOM-derived rule and must never name a department (tests/sequence-lock.test.mjs
// "no hardcoded department order lives here"). This file names departments, but
// only to switch edges ON — the order itself still comes from the BOM.
import { sequenceBlockers, type SequenceBlocker, type SequenceCard } from "./sequence-lock";

// ---------------------------------------------------------------------------
// Which upstream departments the lock ENFORCES today (owner 2026-12-15).
//
// 「我已经弄好 fabric cutting、sewing 和 wood cutting 了，这三个部门要 100%
//   跟着流程」 — the owner cleaned the scan records of these three, so only a
// step that is waiting on one of them is held back. The step right after Fab
// Cut, Fab Sew or Wood Cut cannot complete until that step is done; a step that
// waits only on Foam, Webbing, Framing etc. is not held yet, because those
// departments' records are not trusted yet and the lock would block real work.
//
// The DEPENDENCY GRAPH is still the BOM's (sequenceBlockers above, untouched);
// this only chooses which of its edges are switched on. Adding a department is
// one line here once its records are clean — the UI padlock, the server gate,
// the write-time guard and the race re-check all read this same filter.
// ---------------------------------------------------------------------------
export const SEQUENCE_LOCK_ENFORCED_UPSTREAM: ReadonlySet<string> = new Set([
  "FAB_CUT",
  "FAB_SEW",
  "WOOD_CUT",
]);

/** `sequenceBlockers`, limited to the departments the lock enforces today. */
export function enforcedSequenceBlockers(
  card: SequenceCard,
  allCards: SequenceCard[],
): SequenceBlocker[] {
  return sequenceBlockers(card, allCards).filter((b) =>
    SEQUENCE_LOCK_ENFORCED_UPSTREAM.has(String(b.departmentCode ?? "").toUpperCase()),
  );
}

/**
 * The ERP roles that may release the lock and read the unlock report (owner
 * 2026-12-15). Workers and operator leaders on the worker portal are not here:
 * the release must come from someone other than the bench that wants to skip.
 * Read by the server gate (canSequenceUnlock) AND the desktop, which only uses
 * it to hide the "Unlock report" button — the server still decides.
 */
export const SEQUENCE_UNLOCK_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "ADMIN",
  "OFFICE",
  "PRODUCTION",
]);
