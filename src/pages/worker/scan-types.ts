// What the worker Scan screen works with: an order and its cards, what the
// server says about the worker's day, and the one card that is on the screen.
import { deriveWipName } from "@/lib/wip-name";
import type { SequenceLockRefusal } from "@/lib/sequence-unlock";
import type { DeptDay } from "./dept-day-card";
import type { Notice } from "./scan-notices";

export type T = (id: string) => string;


export type PiecePic = {
  pieceNo: number;
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  completedAt: string | null;
  lastScanAt: string | null;
  boundStickerKey: string | null;
};

export type JobCard = {
  id: string;
  departmentCode: string;
  departmentName: string;
  status: string;
  dueDate: string;
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  estMinutes: number;
  // Piece data from the BOM. `wipLabel` is the name printed on the sticker
  // (`8" Divan- 5FT (WD)`), `wipCode` the short BOM code.
  wipKey?: string;
  wipCode?: string;
  wipType?: string;
  wipLabel?: string;
  wipQty?: number;
  /** Who signed which piece. */
  piecePics?: PiecePic[];
};

export type Order = {
  id: string;
  poNo: string;
  status?: string;
  customerName: string;
  productCode: string;
  productName: string;
  sizeLabel: string;
  sizeCode?: string;
  fabricCode: string;
  quantity: number;
  itemCategory?: string;
  jobCards: JobCard[];
};

/** Which sticker of the row this is ("p=1&t=2" in its code). None on old stickers and typed numbers. */
export type PieceInfo = { pieceNo: number; totalPieces: number };

/** One card a scan can mean. `outsource` = the person scanning is an outsource worker. */
export type WipOption = { order: Order; jobCard: JobCard; outsource?: boolean };

/** A sticker that was found: what Complete finishes. */
export type ScanHit = WipOption & {
  piece?: PieceInfo;
  /** Shared Sew / Upholstery sticker: the server picks the department from the
   *  worker's own section and finishes this part only. */
  wipKey?: string;
  /** Barcode of a schedule line: every piece of the line in one scan. */
  wholeCard?: boolean;
  /** The sticker as it was read, to go on with it after a department QR. */
  raw?: string;
  /** This worker has not punched in today. The scan counts, the day has no hours yet. */
  notIn?: boolean;
};

/** Why the server did not answer. */
export type Lost = "line" | "slow" | "busy" | "signIn";

/** One card on the screen at a time. */
export type Result =
  | { kind: "idle" }
  | ({ kind: "lookup" } & ScanHit)
  // One number, several pieces: the worker picks. Never picked for them (a
  // Divan scan once finished the headboard).
  | { kind: "choices"; options: WipOption[]; piece?: PieceInfo; raw?: string }
  | { kind: "success"; hit: ScanHit; by: string[]; pending?: boolean }
  | {
      kind: "notice";
      notice: Notice;
      /** The sticker it is about, when it was found. */
      hit?: ScanHit;
      /** The sticker as it was read. */
      raw?: string;
      /** The server did not answer, so the sticker is still to be looked up. */
      lost?: Lost;
      /** What "Try again" does. */
      again?: () => void;
    }
  // A step before this one is not scanned yet (owner 2026-09-06). Not a failure.
  | {
      kind: "blocked";
      refusal: SequenceLockRefusal;
      hit: ScanHit;
      /** The same scan again; with a reason it releases the lock. */
      retry: (reason?: string) => void;
      /** Checked again, and still locked. */
      again?: boolean;
    }
  // Department QR (owner 2026-06-11): the hours count there from now on.
  | {
      kind: "deptscan";
      deptName: string;
      category: string | null;
      time: string;
      deptDay?: DeptDay | null;
      /** The sticker that sent the worker to this QR. */
      next?: string;
    }
  // The barcode of a production order or of one of its lines.
  | { kind: "workorder"; code: string };

/** The piece as it is named on its sticker, on every screen. */
export function wipNameFor(jc: JobCard, po: Order): string {
  return deriveWipName({
    wipLabel: jc.wipLabel,
    departmentCode: jc.departmentCode,
    productName: po.productName,
    productCode: po.productCode,
    itemCategory: po.itemCategory,
    sizeLabel: po.sizeLabel,
  });
}

/** What the server tells the phone about the worker's day (api/lib/scan-gate.ts). */
export type PhoneDay = {
  /** The department they are in. Empty when they are not on shift. */
  currentDept?: string;
  /** Not on shift: no punch today, or gone home. Any card may be finished. */
  offShift?: "notIn" | "out";
  /** Whose cards come first when a number has several. Left out = `currentDept`. */
  depts?: string[];
  /** What a shared Sew / Upholstery sticker completes when this person scans it. */
  sharedDept?: string;
  outsource?: boolean;
  /** On shift and no department QR scanned today: that comes before any sticker. */
  first?: "DEPT_SCAN_FIRST";
};

export function readPhoneDay(v: unknown): PhoneDay {
  const d = (v ?? {}) as Record<string, unknown>;
  return {
    ...(typeof d.currentDept === "string" ? { currentDept: d.currentDept } : {}),
    ...(d.offShift === "notIn" || d.offShift === "out" ? { offShift: d.offShift } : {}),
    ...(Array.isArray(d.depts) ? { depts: d.depts.map(String) } : {}),
    ...(typeof d.sharedDept === "string" ? { sharedDept: d.sharedDept } : {}),
    ...(d.outsource === true ? { outsource: true } : {}),
    ...(d.first === "DEPT_SCAN_FIRST" ? { first: d.first } : {}),
  };
}
