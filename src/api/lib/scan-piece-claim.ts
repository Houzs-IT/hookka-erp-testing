// Scan-complete slot fill + job-card rollup, shared by the three scan handlers
// (/scan-complete, /scan-complete-dept, /scan-complete-shared).
//
// BUG-2026-11-30-692. Each handler read piece_pics, checked
// `!slot.pic1Id` in memory, then wrote `UPDATE piece_pics … WHERE id = ?`. Two
// workers scanning the last open piece in the same second both saw it open:
// the later write replaced the first worker's PIC (and the minutes the payslip
// splits by PIC), and both requests ran the completion cascade. Every write
// below carries its precondition in the WHERE clause, so the database decides
// the race and a loser can never overwrite a winner.
import {
  ensureJobCardCompletedAt,
  observedCompletionAt,
  readCompletedAt,
  reconcileCompletedAt,
} from "./job-card-completed-at";
import { whenSaved } from "./saved-whole";
import { bumpWorkers } from "./worker-pack-version";
import type { JobCardRow, PiecePicRow } from "../routes/production-orders/_helpers";

const TERMINAL_SQL = "('COMPLETED','TRANSFERRED')";
export const changed = (res: { meta?: { changes?: number } } | null | undefined): boolean =>
  Number(res?.meta?.changes ?? 0) > 0;

/**
 * Take an open PIC place on one piece for this worker: PIC1 if it is still
 * empty, else PIC2 when PIC1 is a different worker and PIC2 is empty.
 * Returns the place this scan took, or 0 when it took none (the piece is
 * already this worker's, or both places belong to other people).
 */
export async function claimPieceSlot(
  db: D1Database,
  slotId: PiecePicRow["id"],
  worker: { id: string; name: string },
  nowIso: string,
): Promise<0 | 1 | 2> {
  const pic1 = await db
    .prepare(
      `UPDATE piece_pics SET pic1Id = ?, pic1Name = ?, completedAt = ?, lastScanAt = ?
        WHERE id = ? AND (pic1Id IS NULL OR pic1Id = '')`,
    )
    .bind(worker.id, worker.name, nowIso, nowIso, slotId)
    .run();
  if (changed(pic1)) return 1;
  const pic2 = await db
    .prepare(
      `UPDATE piece_pics SET pic2Id = ?, pic2Name = ?, lastScanAt = ?
        WHERE id = ? AND (pic2Id IS NULL OR pic2Id = '')
          AND pic1Id IS NOT NULL AND pic1Id <> '' AND pic1Id <> ?`,
    )
    .bind(worker.id, worker.name, nowIso, slotId, worker.id)
    .run();
  return changed(pic2) ? 2 : 0;
}

export type ScanRollup = {
  /** The card as it now stands, for scan events / sheet sync / the reply. */
  mergedJc: JobCardRow;
  /**
   * The card as it stood before THIS scan's write, for recordScanEvents. A
   * loser of the completion race gets the winner's row here, so its events
   * show only its own PIC change, not a second completion.
   */
  eventsBefore: JobCardRow;
  /** True only for the ONE request whose write moved the card to COMPLETED. */
  jcJustCompleted: boolean;
  slotList: PiecePicRow[];
  /** Distinct people on the card's pieces, in slot order. */
  piecePeople: { id: string; name: string }[];
};

// Card-level PIC1/PIC2 = the DISTINCT people who scanned the pieces (Wei Siang
// 2026-06-07), recomputed every scan so the card shows who did the work.
export async function readPiecePeople(db: D1Database, jcId: string) {
  const allSlots = await db
    .prepare("SELECT * FROM piece_pics WHERE jobCardId = ?")
    .bind(jcId)
    .all<PiecePicRow>();
  const slotList = allSlots.results ?? [];
  const piecePeople: { id: string; name: string }[] = [];
  for (const s of slotList) {
    for (const person of [
      { id: s.pic1Id, name: s.pic1Name },
      { id: s.pic2Id, name: s.pic2Name },
    ]) {
      if (person.id && !piecePeople.some((p) => p.id === person.id)) {
        piecePeople.push({ id: person.id, name: person.name ?? "" });
      }
    }
  }
  return { slotList, piecePeople };
}

export function withPeople(jc: JobCardRow, slotCount: number, piecePeople: { id: string; name: string }[]): JobCardRow {
  if (slotCount === 0) return { ...jc };
  return {
    ...jc,
    pic1Id: piecePeople[0]?.id ?? null,
    pic1Name: piecePeople[0]?.name ?? "",
    pic2Id: piecePeople[1]?.id ?? null,
    pic2Name: piecePeople[1]?.name ?? "",
  };
}

/**
 * Re-read the card's slots, roll them up onto the job card and write it.
 * `startCard` says whether this scan moves a WAITING card to IN_PROGRESS (the
 * three handlers decide that differently). `write: false` (a scan that filled
 * nothing) leaves the card untouched and never completes it — the shared-QR
 * fan-out probes every compartment card of its dept that way, and a probe
 * must not complete a card its scan never filled. A card is COMPLETED as soon
 * as ONE piece has a PIC1 (owner 2026-12-26, SO-2611-282 back-cushion pair
 * stuck at 1/2: one sticker scan finishes the whole WIP, as the schedule
 * barcode always has; pieces nobody scanned keep blank records, and a later
 * scan of their sticker still writes the real person through the wasDone
 * branch). The status write is guarded on the card not being done yet, so of
 * two racing scans only one sees jcJustCompleted and runs the completion
 * cascade. The other still records its PIC on the card.
 */
/**
 * Finished cards on which one piece has a name and another one has none. One
 * scan finishes the whole card (owner 2026-12-26) and leaves the pieces nobody
 * scanned blank, so the person who made the other piece can still put their name
 * on it, as they could before that rule. A card with no name at all (finished in
 * the office, filled from stock) or with every piece named takes no more names.
 */
export async function halfNamedCards(
  db: D1Database,
  p: { productionOrderId: string; dept: string; wipKey?: string },
): Promise<JobCardRow[]> {
  const named = (is: "<>" | "=") =>
    `EXISTS (SELECT 1 FROM piece_pics pp WHERE pp.jobCardId = jc.id AND COALESCE(pp.pic1Id, '') ${is} '')`;
  const res = await db
    .prepare(
      `SELECT jc.* FROM job_cards jc
        WHERE jc.productionOrderId = ? AND jc.departmentCode = ? AND jc.status = 'COMPLETED'
          ${p.wipKey ? "AND jc.wipKey = ?" : ""}
          AND ${named("<>")} AND ${named("=")}`,
    )
    .bind(...[p.productionOrderId, p.dept, ...(p.wipKey ? [p.wipKey] : [])])
    .all<JobCardRow>();
  return res.results ?? [];
}

export async function rollupScannedCard(
  db: D1Database,
  jc: JobCardRow,
  opts: { nowIso: string; today: string; startCard: boolean; write?: boolean },
): Promise<ScanRollup> {
  // completed_at reaches prod only through this self-apply (memoised).
  await ensureJobCardCompletedAt(db);
  let { slotList, piecePeople } = await readPiecePeople(db, jc.id);
  // One scanned piece completes the whole card (whole-WIP rule above);
  // write:false probes must never complete a card their scan did not fill.
  const anyPieceDone = slotList.some((s) => !!s.pic1Id);
  const wasDone = jc.status === "COMPLETED" || jc.status === "TRANSFERRED";

  let mergedJc: JobCardRow = withPeople(jc, slotList.length, piecePeople);
  let eventsBefore: JobCardRow = jc;
  let jcJustCompleted = false;
  if (anyPieceDone && !wasDone && opts.write !== false) {
    mergedJc.status = "COMPLETED";
    mergedJc.completedDate = opts.today;
    // The scan IS the observation: keep the whole instant beside the date.
    mergedJc.completedAt = observedCompletionAt(opts.nowIso);
    mergedJc.overdue = "COMPLETED";
    jcJustCompleted = true;
  } else if (jc.status === "WAITING" && opts.startCard) {
    mergedJc.status = "IN_PROGRESS";
  }
  if (opts.write === false && !jcJustCompleted) {
    return { mergedJc: jc, eventsBefore, jcJustCompleted, slotList, piecePeople };
  }

  let wroteStatus = false;
  if (!wasDone) {
    const res = await db
      .prepare(
        // completedAt travels with completedDate in every statement that writes
        // the date — the two must never be able to disagree.
        `UPDATE job_cards SET status = ?, completedDate = ?, completedAt = ?, overdue = ?,
           pic1Id = ?, pic1Name = ?, pic2Id = ?, pic2Name = ?, updated_at = NOW()
         WHERE id = ? AND status NOT IN ${TERMINAL_SQL}`,
      )
      .bind(
        mergedJc.status,
        mergedJc.completedDate,
        // Dual-keyed read: binding the bare field would erase a stored instant.
        readCompletedAt(mergedJc),
        mergedJc.overdue,
        mergedJc.pic1Id,
        mergedJc.pic1Name ?? "",
        mergedJc.pic2Id,
        mergedJc.pic2Name ?? "",
        mergedJc.id,
      )
      .run();
    wroteStatus = changed(res);
  }
  if (!wroteStatus) {
    // The card was already done (before this scan, or by a racing scan just
    // now): leave its status alone and only refresh who is on it.
    jcJustCompleted = false;
    if (!wasDone) {
      // Lost the race. The winner's write is committed, and so is every slot
      // claim before it, so re-read both: our first slot read may predate a
      // co-signer's claim, and writing it would drop their PIC from the card.
      ({ slotList, piecePeople } = await readPiecePeople(db, jc.id));
      const fresh = await db
        .prepare("SELECT * FROM job_cards WHERE id = ?")
        .bind(jc.id)
        .first<JobCardRow>();
      if (fresh) eventsBefore = fresh;
      mergedJc = withPeople(fresh ?? jc, slotList.length, piecePeople);
    }
    await db
      .prepare(
        `UPDATE job_cards SET pic1Id = ?, pic1Name = ?, pic2Id = ?, pic2Name = ?, updated_at = NOW()
         WHERE id = ?`,
      )
      .bind(
        mergedJc.pic1Id,
        mergedJc.pic1Name ?? "",
        mergedJc.pic2Id,
        mergedJc.pic2Name ?? "",
        mergedJc.id,
      )
      .run();
  }
  // Everybody whose minutes this write changes: the people on the pieces (a
  // second person halves the first one's share) and whoever the card named
  // before. Here and not in the handlers, so no scan path can miss it.
  const people = [...piecePeople.map((p) => p.id), jc.pic1Id, jc.pic2Id, mergedJc.pic1Id, mergedJc.pic2Id];
  await whenSaved(db, (saved) => bumpWorkers(saved, people));
  return { mergedJc, eventsBefore, jcJustCompleted, slotList, piecePeople };
}

/** The instant beside a date typed in the office: now, if the date is today. */
export const observedOn = (date: string, nowIso: string): string | null =>
  reconcileCompletedAt(date, observedCompletionAt(nowIso)) ?? null;

/**
 * claimPieceSlot + rollupScannedCard for whole cards nobody has worked on yet,
 * as statements for ONE transaction (lib/scan-bulk.ts, which runs the sequence
 * lock first). The first worker is PIC1 and the second, if any, PIC2 on every
 * piece, or only on the `scanned` ones: the other pieces are done with nobody's
 * name on them (owner 2026-12-26). A piece taken by another scan meanwhile
 * refuses the whole transaction through `abortIf`.
 */
export function completeWholeCardsStatements(
  db: D1Database,
  p: {
    cards: { id: string; productionOrderId: string; pieces: number; hasSlots: boolean; scanned?: number[] }[];
    workers: { id: string; name: string }[];
    nowIso: string;
    today: string;
    /** Entered in the office: a date, no scan moment and no sticker. */
    byHand?: boolean;
    /** The sticker stands for the whole step, not for one piece: no piece is kept for it. */
    wholeStep?: boolean;
    abortIf: (condition: string, binds: unknown[]) => D1PreparedStatement;
  },
): D1PreparedStatement[] {
  const { cards, workers: [one, two], nowIso, today } = p;
  const marks = (list: unknown[]) => list.map(() => "?").join(", ");
  const ids = cards.map((c) => c.id);
  const old = cards.filter((c) => c.hasSlots);
  const pics = [one.id, one.name, two?.id ?? null, two?.name ?? ""];
  const at = p.byHand ? today : nowIso;
  const keeps = !p.byHand && !p.wholeStep;
  /** The pieces a sticker is kept for: the scanned ones, else the first. */
  const bound = (c: (typeof cards)[number]) => c.scanned ?? [1];
  const slots = cards
    .filter((c) => !c.hasSlots)
    .flatMap((c) =>
      Array.from({ length: c.pieces }, (_, i) => {
        const pieceNo = i + 1;
        if (c.scanned && !c.scanned.includes(pieceNo)) return [c.id, pieceNo, null, "", null, "", null, null, null];
        const key = bound(c).includes(pieceNo) && keeps ? `${c.productionOrderId}::${c.id}::${pieceNo}` : null;
        return [c.id, pieceNo, ...pics, at, at, key];
      }),
    );
  /** The piece rows of these cards: all of a card, or the numbers given for it. */
  const rows = (list: typeof cards, pieceNos: (c: (typeof cards)[number]) => number[] | undefined) => {
    const all = list.filter((c) => !pieceNos(c)).map((c) => c.id);
    const some = list.flatMap((c) => (pieceNos(c) ? [{ id: c.id, nos: pieceNos(c)! }] : []));
    return {
      sql: `(${[
        ...(all.length > 0 ? [`jobCardId IN (${marks(all)})`] : []),
        ...some.map((c) => `(jobCardId = ? AND pieceNo IN (${marks(c.nos)}))`),
      ].join(" OR ")})`,
      binds: [...all, ...some.flatMap((c) => [c.id, ...c.nos])] as unknown[],
    };
  };
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < slots.length; i += 200) {
    const part = slots.slice(i, i + 200);
    out.push(
      db
        .prepare(
          `INSERT INTO piece_pics (jobCardId, pieceNo, pic1Id, pic1Name, pic2Id, pic2Name, completedAt, lastScanAt, boundStickerKey)
           VALUES ${part.map((r) => `(${marks(r)})`).join(", ")} ON CONFLICT DO NOTHING`,
        )
        .bind(...part.flat()),
    );
  }
  if (old.length > 0) {
    const named = rows(old, (c) => c.scanned);
    out.push(
      db
        .prepare(
          `UPDATE piece_pics SET pic1Id = ?, pic1Name = ?, pic2Id = ?, pic2Name = ?, completedAt = ?, lastScanAt = ?
            WHERE ${named.sql} AND COALESCE(pic1Id, '') = '' AND COALESCE(pic2Id, '') = ''`,
        )
        .bind(...pics, at, at, ...named.binds),
    );
    const kept = rows(old, bound);
    if (keeps) out.push(
      db
        .prepare(
          `UPDATE piece_pics SET boundStickerKey =
                  (SELECT jc.productionOrderId || '::' || jc.id || '::' || piece_pics.pieceNo FROM job_cards jc WHERE jc.id = piece_pics.jobCardId)
            WHERE ${kept.sql}`,
        )
        .bind(...kept.binds),
    );
  }
  // Every piece holds what was just written: our names on ours, nobody's on the rest.
  const ours = rows(cards, (c) => c.scanned);
  out.push(
    p.abortIf(
      `EXISTS (SELECT 1 FROM piece_pics WHERE jobCardId IN (${marks(ids)}) AND (CASE WHEN ${ours.sql}
         THEN COALESCE(pic1Id, '') <> ? OR COALESCE(pic2Id, '') <> ?
         ELSE COALESCE(pic1Id, '') <> '' OR COALESCE(pic2Id, '') <> '' END))`,
      [...ids, ...ours.binds, one.id, two?.id ?? ""],
    ),
    db
      .prepare(
        `UPDATE job_cards SET status = 'COMPLETED', completedDate = ?, completedAt = ?, overdue = 'COMPLETED',
                pic1Id = ?, pic1Name = ?, pic2Id = ?, pic2Name = ?, updated_at = NOW()
          WHERE id IN (${marks(ids)}) AND status NOT IN ${TERMINAL_SQL}`,
      )
      .bind(today, p.byHand ? observedOn(today, nowIso) : observedCompletionAt(nowIso), ...pics, ...ids),
  );
  return out;
}
