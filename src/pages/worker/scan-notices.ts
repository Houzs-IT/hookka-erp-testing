// Everything that can stop a scan, as ONE card: what it is, in plain words, and
// the one thing to do next (owner 2026-12-26). The single scan, "Scan many", the
// camera and the production order sheet all take their words from here, so the
// same situation reads the same everywhere. No raw code, id or English server
// sentence reaches the worker when the reason is known.
import { asSequenceLockRefusal, blockedParts, type SequenceLockRefusal } from "@/lib/sequence-unlock";
import { workerError } from "@/lib/worker-i18n";
import { deptLabel } from "@/lib/status-labels";
import type { BatchAnswer } from "./scan-batch";
import { oneScanFinishes } from "./scan-call";
import type { Lost, PhoneDay, PieceInfo, T } from "./scan-types";

export type Notice = {
  /** wait = something comes first, or it is not yours. stop = do not work on it.
   *  ok = already done or saved, nothing to do. */
  tone: "wait" | "stop" | "ok";
  title: string;
  lines: string[];
  /** The big button. Left out = scan the next one. */
  button?: "scanDept" | "again" | "home" | "signIn";
  /** Offer the photo and the number under the card. */
  input?: true;
};

/** A scan the server refused. */
export type Refused = {
  code?: string;
  error?: string;
  okDepts?: string[];
  currentDept?: string;
  cardDept?: string;
};

type Slot = { pic1Id?: string | null; pic2Id?: string | null };
type Card = Slot & { id?: string; departmentCode: string; status?: string; piecePics?: Slot[] };

export const fill = (text: string, values: Record<string, string | number>): string =>
  text.replace(/\{([a-zA-Z]+)\}/g, (all, key: string) => (key in values ? String(values[key]) : all));

const code = (s: string | null | undefined) => (s ?? "").trim().toUpperCase();
const deptNames = (depts: readonly string[]) => [...new Set(depts.map((d) => deptLabel(d)))].join(", ");
const byWhom = (t: T, names: readonly string[] | undefined) =>
  names?.length ? [fill(t("scan.completedBy"), { who: names.join(" + ") })] : [];

// ---------- not your turn, not your department ----------

const wrongDeptNotice = (t: T, current: string, sticker: string): Notice => {
  const names = { current: deptLabel(current), sticker: deptLabel(sticker) };
  return {
    tone: "wait",
    title: fill(t("scan.wrongDeptTitle"), names),
    lines: [t("scan.wrongDeptBody"), t("scan.wrongDeptHowTo"), t("scan.wrongDeptLeave")].map((s) => fill(s, names)),
    button: "scanDept",
  };
};

/** Punched out: whose stickers still count today, and that this one does not. */
const punchedOutNotice = (t: T, okDepts: readonly string[], sticker?: string): Notice => ({
  tone: "wait",
  title: t("scan.punchedOutTitle"),
  lines: okDepts.length === 0
    ? [t("scan.punchedOutNoDept")]
    : [
        fill(t("scan.punchedOutDepts"), { depts: deptNames(okDepts) }),
        sticker ? fill(t("scan.punchedOutOther"), { sticker: deptLabel(sticker) }) : t("scan.punchedOutOffice"),
      ],
});

const firstNotice = (t: T, first: "PUNCH_IN_FIRST" | "DEPT_SCAN_FIRST"): Notice =>
  first === "PUNCH_IN_FIRST"
    ? { tone: "wait", title: t("scan.punchInTitle"), lines: [t("scan.deptNeedPunchIn")], button: "home" }
    : { tone: "wait", title: t("scan.deptFirstTitle"), lines: [t("scan.needDeptScan")], button: "scanDept" };

/**
 * May this worker finish a card of this department now? The server decides again
 * on Complete; this only tells them before they tap. Outsource workers are not
 * asked for a department, and an unknown department is never held back.
 */
export function wrongDept(t: T, day: PhoneDay, cardDept: string): Notice | null {
  if (day.outsource) return null;
  if (day.first) return firstNotice(t, day.first);
  const sticker = code(cardDept);
  if (!sticker) return null;
  if (day.okDepts) return day.okDepts.includes(sticker) ? null : punchedOutNotice(t, day.okDepts, sticker);
  const current = code(day.currentDept);
  return current && current !== sticker ? wrongDeptNotice(t, current, sticker) : null;
}

// ---------- do not work on it ----------

const say = (t: T, tone: Notice["tone"], title: string, body: string, more: Partial<Notice> = {}): Notice => ({
  tone, title: t(title), lines: [t(body)], ...more,
});
const onHold = (t: T) => say(t, "stop", "scan.holdTitle", "scan.holdBody");
const cancelled = (t: T) => say(t, "stop", "scan.cancelledTitle", "scan.cancelledBody");
const stopped = (t: T) => say(t, "stop", "scan.stoppedTitle", "scan.stoppedBody");

/** The order or the piece is stopped: said before anybody taps Complete. */
export function stoppedNotice(t: T, order: { status?: string }, card: { status?: string }): Notice | null {
  const [o, c] = [code(order.status), code(card.status)];
  if (o === "ON_HOLD") return onHold(t);
  if (o === "CANCELLED") return cancelled(t);
  return c === "BLOCKED" || c === "CANCELLED" ? stopped(t) : null;
}

// ---------- nothing left to do ----------

export const fromStockNotice = (t: T): Notice => say(t, "ok", "scan.nothingToScan", "scan.stepFromStock");

/** Already finished: by this worker, by somebody else, or by the two people it allows. */
export function doneNotice(t: T, o: { mine?: boolean; pieces?: number; by?: string[]; fullDept?: string } = {}): Notice {
  const what = o.fullDept
    ? fill(t("scan.sectionFull"), { dept: o.fullDept })
    : !o.mine
      ? t("scan.doneAlready")
      : (o.pieces ?? 1) > 1
        ? fill(t("scan.rowDone"), { n: o.pieces! })
        : t("scan.alreadyDone");
  return { tone: "ok", title: t("scan.doneTitle"), lines: [what, ...byWhom(t, o.by)] };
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
  o: { workerId?: string; piece?: PieceInfo; outsource?: boolean; wholeCard?: boolean },
): Notice | null {
  // The barcode of a line finishes whatever is still open on it, also when this
  // worker already signed one of its pieces.
  if (o.wholeCard && !isDone(card)) return null;
  const at = slot ?? undefined;
  if (o.workerId && holds(at, o.workerId)) return doneNotice(t, { mine: true });
  if (at?.pic1Id && at.pic2Id) return { ...doneNotice(t), lines: [t("scan.bothSlotsFilled")] };
  // An outsource worker hands back every sticker, also of a finished card.
  if (!isDone(card) || o.outsource) return null;
  if (closedForNames(card)) return doneNotice(t);
  if (!o.workerId || !o.piece || at?.pic1Id || !oneScanFinishes(card.departmentCode)) return null;
  const mine = holds(card, o.workerId) || (card.piecePics ?? []).some((p) => holds(p, o.workerId!));
  return mine ? doneNotice(t, { mine: true, pieces: o.piece.totalPieces }) : null;
}

// ---------- the sticker itself ----------

/** Read, but nothing in the system has this number. */
export function notFoundNotice(t: T, how: "sticker" | "typed" | "foreign"): Notice {
  if (how === "typed") return say(t, "wait", "scan.numberTitle", "scan.numberBody", { input: true });
  if (how === "foreign") return say(t, "wait", "scan.foreignTitle", "scan.foreignBody");
  return say(t, "wait", "scan.notFoundTitle", "scan.notFoundBody");
}

export const looseItemNotice = (t: T, name: string): Notice => ({
  tone: "wait", title: fill(t("scan.looseTitle"), { name }), lines: [t("scan.looseBody")],
});

export const cameraNotice = (t: T, blocked: boolean): Notice =>
  blocked
    ? say(t, "wait", "scan.cameraBlockedTitle", "scan.cameraDenied", { button: "again", input: true })
    : say(t, "wait", "scan.cameraFailTitle", "scan.cameraFail", { button: "again", input: true });

export const noCodeNotice = (t: T): Notice => say(t, "wait", "scan.noCodeTitle", "scan.decodeFail", { input: true });

// ---------- no answer ----------

/** No answer to a lookup. With no or slow internet the sticker is kept on the phone. */
export function lostNotice(t: T, why: Lost): Notice {
  if (why === "busy") return say(t, "wait", "scan.busyTitle", "scan.busyBody", { button: "again" });
  if (why === "signIn") return say(t, "wait", "scan.signInTitle", "scan.signInBody", { button: "signIn" });
  return say(t, "wait", why === "slow" ? "scan.slowTitle" : "scan.noLineTitle", "scan.noLineBody");
}

/** The same for a production order sheet, which is not kept on the phone. */
export function sheetLostNotice(t: T, why: Lost): Notice {
  const lost = lostNotice(t, why);
  return why === "line" || why === "slow" ? { ...lost, lines: [t("scan.notSentBody")], button: "again" } : lost;
}

/** Complete was tapped with no internet: the scan is on the phone and goes by itself. */
export const savedNotice = (t: T): Notice => say(t, "ok", "scan.savedTitle", "scan.savedBody");

/** Complete with no internet where nothing can wait on the phone (a rack, an unlock). */
export const notSentNotice = (t: T): Notice => say(t, "wait", "scan.notSentTitle", "scan.notSentBody", { button: "again" });

// ---------- what the server said ----------

/** A step locked by an earlier one: who has to scan first. */
export const blockedDepts = (refusal: SequenceLockRefusal): string =>
  deptNames(refusal.blockedBy.map((b) => b.departmentCode));

/** The same on one line of a list: "Left Arm (Webbing, Foam Bonding), Fabric Cutting". */
function lockedNotice(t: T, refusal: SequenceLockRefusal): Notice {
  // The line names its own order; a step on another one says which.
  const names = blockedParts(refusal.blockedBy).map((p) => {
    const depts = deptNames(p.steps.map((x) => x.departmentCode));
    const what = p.part || p.code;
    const where = p.steps[0].elsewhere && p.orderNo ? ` · ${p.orderNo}` : "";
    return `${what ? `${what} (${depts})` : depts}${where}`;
  });
  return {
    tone: "wait",
    title: t("scan.blockedTitle"),
    lines: [`${t("scan.blockedFinishFirst")} ${names.join(", ")}`, fill(t("scan.blockedTell"), { depts: blockedDepts(refusal) })],
  };
}

/** A scan the server refused, in the worker's words. `dept` = the department of the sticker. */
export function refusalNotice(t: T, a: Refused, dept?: string): Notice {
  switch (a.code) {
    case "PUNCH_IN_FIRST":
    case "DEPT_SCAN_FIRST":
      return firstNotice(t, a.code);
    case "WRONG_DEPT":
      if (a.currentDept && a.cardDept) return wrongDeptNotice(t, a.currentDept, a.cardDept);
      break;
    case "PUNCHED_OUT":
      return punchedOutNotice(t, a.okDepts ?? [], a.cardDept ?? dept);
    case "PO_ON_HOLD":
      return onHold(t);
    case "PO_CANCELLED":
    case "SHEET_CANCELLED":
      return cancelled(t);
    case "JC_NOT_PACKABLE":
      return stopped(t);
    case "STEP_FROM_STOCK":
    case "DEAD_STOCK":
      return fromStockNotice(t);
    case "ALREADY_PIC1":
    case "ALREADY_PIC2":
      return doneNotice(t, { mine: true });
    case "PIC_FULL":
      return { ...doneNotice(t), lines: [t("scan.bothSlotsFilled")] };
    case "DEBOUNCE":
      return say(t, "wait", "scan.waitTitle", "scan.waitBody", { button: "again" });
    case "STICKER_PIECE_GONE":
      return say(t, "wait", "scan.oldStickerTitle", "scan.oldStickerBody");
    case "NO_STEP_HERE":
      return { tone: "wait", title: fill(t("scan.noStepTitle"), { dept: deptLabel(a.cardDept ?? dept ?? "") }), lines: [t("scan.noStepBody")] };
    case "NOT_ISSUED_TO_YOU":
      return say(t, "wait", "scan.notIssuedTitle", "scan.notIssuedToYou");
    case "ISSUED_TO_OTHER":
      return say(t, "wait", "scan.otherIssuedTitle", "scan.issuedToOther");
    case "ORDER_GONE":
    case "CARD_GONE":
    case "SHEET_GONE":
      return notFoundNotice(t, "sticker");
    case "NOT_A_SHEET":
      return notFoundNotice(t, "foreign");
    case "SHEET_LINE_GONE":
      return say(t, "wait", "scan.sheetOldTitle", "scan.sheetOldBody");
    case "NOT_AVAILABLE":
      return say(t, "wait", "scan.sheetTitle", "scan.sheetBody");
    case "PIC2_NOT_READY":
      return say(t, "wait", "scan.secondTitle", "scan.secondBody");
    case "UNKNOWN_DEPT":
      return say(t, "wait", "scan.deptUnknownTitle", "scan.deptUnknownBody");
    case "AUTH_MISMATCH":
    case "WORKER_GONE":
    case "SIGN_IN":
      return lostNotice(t, "signIn");
    case "TRY_AGAIN":
    case "STILL_SAVING":
      return lostNotice(t, "busy");
  }
  // Not known here: the server's own sentence, for the person they show it to.
  const said = a.error && !/^[A-Z0-9_ ]+$/.test(a.error) ? [workerError(t, a.error)] : [];
  return { tone: "stop", title: t("scan.notSavedTitle"), lines: [t("scan.notSavedBody"), ...said] };
}

/** What became of one line of the scanned list. */
export function lineNotice(t: T, a: BatchAnswer): Notice {
  if (a.ok) {
    if (a.pending) return { tone: "ok", title: t("scan.sentForApproval"), lines: [] };
    if (a.fromStock) return fromStockNotice(t);
    return a.already ? doneNotice(t, { mine: a.mine }) : { tone: "ok", title: `${t("scan.completed")} ✓`, lines: [] };
  }
  const locked = asSequenceLockRefusal(a);
  return locked?.blockedBy.length ? lockedNotice(t, locked) : refusalNotice(t, a);
}

/** Title and first line, for the words over the camera and a saved sticker. */
export const shortNotice = (n: Notice): string => [n.title, ...n.lines.slice(0, 1)].join("\n");

/** The line about the pieces: "2 pieces · one scan finishes all", or which piece this is. */
export function pieceNote(t: T, piece: PieceInfo, dept: string, outsource?: boolean): string {
  return piece.totalPieces > 1 && oneScanFinishes(dept, outsource)
    ? fill(t("scan.oneScanAll"), { n: piece.totalPieces })
    : fill(t("scan.pieceOf"), { i: piece.pieceNo, n: piece.totalPieces });
}
