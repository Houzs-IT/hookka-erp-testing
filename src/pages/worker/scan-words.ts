// What the Scan screen says and decides about one sticker. One place for the
// single scan and for the scanned list ("Scan many"), so both give one answer.
import { asSequenceLockRefusal, blockedParts } from "@/lib/sequence-unlock";
import { workerError } from "@/lib/worker-i18n";
import { deptLabel } from "@/lib/status-labels";
import type { BatchAnswer } from "./scan-batch";
import { oneScanFinishes } from "./scan-call";

type T = (id: string) => string;
type Slot = { pic1Id?: string | null; pic2Id?: string | null };
type Card = Slot & { id?: string; departmentCode: string; status?: string; piecePics?: Slot[] };
export type Piece = { pieceNo: number; totalPieces: number };

/** What the server tells the phone about the worker's day (api/lib/scan-gate.ts):
 *  the department they are in, the departments they may still finish cards of
 *  after punch-out, and whether they are an outsource worker. */
export type PhoneDay = {
  currentDept?: string;
  okDepts?: string[];
  /** What a shared Sew / Upholstery sticker completes when this person scans it. */
  sharedDept?: string;
  outsource?: boolean;
};

export function readPhoneDay(v: unknown): PhoneDay {
  const d = (v ?? {}) as Record<string, unknown>;
  return {
    ...(typeof d.currentDept === "string" ? { currentDept: d.currentDept } : {}),
    ...(Array.isArray(d.okDepts) ? { okDepts: d.okDepts.map(String) } : {}),
    ...(typeof d.sharedDept === "string" ? { sharedDept: d.sharedDept } : {}),
    ...(d.outsource === true ? { outsource: true } : {}),
  };
}

/** Punched out: whose cards can still be completed today, or that none can. */
const punchedOutText = (t: T, okDepts: readonly string[]): string =>
  okDepts.length > 0
    ? t("scan.punchedOutDepts").replace("{depts}", okDepts.map((d) => deptLabel(d)).join(", "))
    : t("scan.punchedOutNoDept");

/** A scan the server refused, in the worker's words. */
export function refusalText(
  t: T,
  a: { code?: string; error?: string; okDepts?: string[]; currentDept?: string; cardDept?: string },
): string {
  switch (a.code) {
    case "PUNCH_IN_FIRST":
      return t("scan.deptNeedPunchIn");
    case "DEPT_SCAN_FIRST":
      return t("scan.needDeptScan");
    case "WRONG_DEPT": {
      if (!a.currentDept || !a.cardDept) return workerError(t, a.error);
      const fill = (text: string) =>
        text.replaceAll("{current}", deptLabel(a.currentDept!)).replaceAll("{sticker}", deptLabel(a.cardDept!));
      return `${fill(t("scan.wrongDeptBody"))} ${fill(t("scan.wrongDeptHowTo"))}`;
    }
    case "PUNCHED_OUT":
      return punchedOutText(t, a.okDepts ?? []);
    case "NOT_ISSUED_TO_YOU":
      return t("scan.notIssuedToYou");
    case "ISSUED_TO_OTHER":
      return t("scan.issuedToOther");
    default:
      return workerError(t, a.error);
  }
}

/** Already finished: by this worker, or by somebody else. */
export const doneText = (t: T, mine: boolean | undefined): string => t(mine ? "scan.alreadyDone" : "scan.doneAlready");

/** What became of one line of the scanned list. */
export function lineText(t: T, a: BatchAnswer): string {
  if (a.ok) return a.pending ? t("scan.sentForApproval") : a.already ? doneText(t, a.mine) : `${t("scan.complete")} ✓`;
  const locked = asSequenceLockRefusal(a);
  if (!locked?.blockedBy.length) return refusalText(t, a);
  // The line names its own order; a step on another one says which.
  const names = blockedParts(locked.blockedBy).map((p) => {
    const depts = [...new Set(p.steps.map((x) => deptLabel(x.departmentCode)))].join(", ");
    const what = p.part || p.code;
    const where = p.steps[0].elsewhere && p.orderNo ? ` · ${p.orderNo}` : "";
    return `${what ? `${what} (${depts})` : depts}${where}`;
  });
  return `${t("scan.blockedFinishFirst")} ${names.join(", ")}`;
}

/**
 * May this worker finish a card of this department now? The server decides again
 * on Complete; this only tells them before they tap. Outsource workers are not
 * asked for a department, and an unknown department is never held back.
 */
export function wrongDept(
  t: T,
  day: PhoneDay,
  cardDept: string,
): { kind: "error"; message: string } | { kind: "deptBlock"; currentDept: string; stickerDept: string } | null {
  const sticker = cardDept.trim().toUpperCase();
  if (!sticker || day.outsource) return null;
  if (day.okDepts) {
    return day.okDepts.includes(sticker) ? null : { kind: "error", message: punchedOutText(t, day.okDepts) };
  }
  const current = (day.currentDept ?? "").trim().toUpperCase();
  return current && current !== sticker ? { kind: "deptBlock", currentDept: current, stickerDept: sticker } : null;
}

/** The line about the pieces: "2 pieces · one scan finishes all", or which piece this is. */
export function pieceNote(t: T, piece: Piece, dept: string, outsource?: boolean): string {
  return piece.totalPieces > 1 && oneScanFinishes(dept, outsource)
    ? t("scan.oneScanAll").replace("{n}", String(piece.totalPieces))
    : t("scan.pieceOf").replace("{i}", String(piece.pieceNo)).replace("{n}", String(piece.totalPieces));
}

const isDone = (card: Card): boolean => card.status === "COMPLETED" || card.status === "TRANSFERRED";
const holds = (slot: Slot | undefined, workerId: string): boolean => slot?.pic1Id === workerId || slot?.pic2Id === workerId;

/** Sew and Upholstery share one sticker, and its route takes a name only while a
 *  piece of the row is still blank. The old "FG-" sticker shows one card and may
 *  complete the other one, so nothing can be said about it here. */
const closedForNames = (card: Card): boolean =>
  (card.departmentCode === "FAB_SEW" || card.departmentCode === "UPHOLSTERY") &&
  !/^FG-/.test(card.id ?? "") &&
  !!card.piecePics?.length &&
  card.piecePics.every((p) => !!p.pic1Id);

/**
 * Why there is nothing left for this worker to complete on the scanned sticker,
 * or null. The blank second sticker of a row they finished counts as done;
 * somebody else can still scan it, to put their own name on the piece they made.
 */
export function nothingLeft(
  t: T,
  card: Card,
  slot: Slot | null | undefined,
  o: { workerId?: string; piece?: Piece; outsource?: boolean },
): string | null {
  const at = slot ?? undefined;
  if (o.workerId && holds(at, o.workerId)) return t("scan.alreadyDone");
  if (at?.pic1Id && at.pic2Id) return t("scan.bothSlotsFilled");
  // An outsource worker hands back every sticker, also of a finished card.
  if (!isDone(card) || o.outsource) return null;
  if (closedForNames(card)) return t("scan.doneAlready");
  if (!o.workerId || !o.piece || at?.pic1Id || !oneScanFinishes(card.departmentCode)) return null;
  const mine = holds(card, o.workerId) || (card.piecePics ?? []).some((p) => holds(p, o.workerId!));
  return mine ? t("scan.rowDone").replace("{n}", String(o.piece.totalPieces)) : null;
}
