// "Scan many" on the Scan screen: every decode adds to a list, the camera stays
// open, and one Complete saves the list. Off = one sticker, one confirm.
import { useCallback, useEffect, useRef, useState } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { deptLabel } from "@/lib/status-labels";
import { buildScanCall, oneScanFinishes, scanKey, type ScanCtx } from "./scan-call";
import { nothingLeft } from "./scan-words";
import { createScanList } from "./scan-list";

// localStorage itself throws where storage is blocked, so reach it per call.
const phoneStore = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => localStorage.setItem(k, v),
  removeItem: (k: string) => localStorage.removeItem(k),
};

type Slots = { pic1Id?: string | null; pic2Id?: string | null };

/** What a lookup answered, as far as the list needs it. */
type Answer<O, J> =
  | { kind: "idle" | "choices" | "workorder" | "success" }
  | { kind: "error"; message: string; noLine?: boolean }
  | { kind: "deptBlock"; currentDept: string; stickerDept: string }
  | { kind: "deptscan"; deptName: string }
  | { kind: "lookup"; order: O; jobCard: J; piece?: ScanCtx["piece"]; wipKey?: string; wholeCard?: boolean; outsource?: boolean };

export function useScanBatch<
  O extends { id: string; poNo: string; productCode: string; sizeLabel: string },
  J extends ScanCtx["jobCard"] & Slots & { piecePics?: (Slots & { pieceNo: number })[] },
  R extends { kind: string },
>({ handleDecoded, t, workerId, nameOf, singleOnly }: {
  handleDecoded: (raw: string, out: (r: R) => void) => Promise<void>;
  t: (id: string) => string;
  workerId: string | undefined;
  nameOf: (jc: J, po: O) => string;
  singleOnly: (raw: string) => boolean;
}) {
  const [batchMode, setBatchMode] = useState(false);
  const batchModeRef = useRef(false);
  // The list is kept on the phone (scan-list.ts); `draw` shows its changes.
  const [, setVersion] = useState(0);
  const draw = useCallback(() => setVersion((v) => v + 1), []);
  const [list] = useState(() => createScanList(phoneStore, workerId ?? "", draw));
  const [batchError, setBatchError] = useState("");
  const [toast, setToast] = useState("");
  const addToBatchRef = useRef<(raw: string) => Promise<void>>(async () => {});
  const scannedRawRef = useRef(new Set<string>());
  const nameOfRef = useRef(nameOf);
  const singleOnlyRef = useRef(singleOnly);
  useEffect(() => {
    nameOfRef.current = nameOf;
    singleOnlyRef.current = singleOnly;
  });

  const lineLabel = useCallback(({ order, jobCard, piece, outsource }: ScanCtx & { order: O; jobCard: J }) => {
    const many = piece && piece.totalPieces > 1;
    const pieces = !many ? "" : oneScanFinishes(jobCard.departmentCode, outsource) ? ` × ${piece.totalPieces}` : ` (${piece.pieceNo}/${piece.totalPieces})`;
    const short = `${order.productCode} ${order.sizeLabel}${pieces}`;
    return { short, label: `${short} · ${nameOfRef.current(jobCard, order)} · ${order.poNo}` };
  }, []);

  // One decode in "Scan many": the same lookup, its answer goes into the list.
  const addToBatch = useCallback(
    async (raw: string) => {
      const say = (text: string, buzz: number | number[] = [15, 35, 15]) => {
        setToast(text);
        try {
          navigator.vibrate?.(buzz);
        } catch {
          /* haptics best-effort */
        }
      };
      // A sticker saved earlier that cannot go in the list keeps its reason on the page.
      const refuse = (text: string) => {
        if (list.waiting().some((w) => w.raw === raw)) list.keep(raw, text);
        say(text);
      };
      if (singleOnlyRef.current(raw)) return refuse(t("scan.batchSingleOnly"));
      if (scannedRawRef.current.has(raw)) return say(t("scan.batchAlready"));
      let got = { kind: "idle" } as Answer<O, J>;
      await handleDecoded(raw, (r) => {
        if (r.kind !== "idle") got = r as unknown as Answer<O, J>;
      });
      if (got.kind === "error") {
        if (!got.noLine) return refuse(got.message);
        list.keep(raw);
        return say(got.message);
      }
      if (got.kind === "deptBlock") return refuse(`${t("scan.wrongDeptTitle")}: ${deptLabel(got.stickerDept)}`);
      if (got.kind === "deptscan") return say(`${t("scan.deptScanOk")}: ${got.deptName}`, 30);
      // A packing sticker needs its rack, a sheet or a choice needs a person.
      if (got.kind !== "lookup" || got.jobCard.departmentCode === "PACKING") return refuse(t("scan.batchSingleOnly"));
      list.forget(raw);
      const key = scanKey(got);
      if (list.has(key)) return say(t("scan.batchAlready"));
      const { order, jobCard, piece, outsource } = got;
      const slot = piece ? jobCard.piecePics?.find((p) => p.pieceNo === piece.pieceNo) : jobCard;
      const done = nothingLeft(t, jobCard, slot, { workerId, piece, outsource });
      if (done) return say(done);
      const { short, label } = lineLabel(got);
      scannedRawRef.current.add(raw);
      list.add({ key, poId: order.id, label, ...buildScanCall(got) });
      say(`+1 — ${short}`, 30);
    },
    [handleDecoded, t, workerId, list, lineLabel],
  );
  useEffect(() => {
    addToBatchRef.current = addToBatch;
  }, [addToBatch]);

  const send = async (how: "complete" | "resend") => {
    if (how === "complete") setBatchError("");
    const out = await list[how](workerFetch);
    if (out) setBatchError(out.error || (out.notSent ? t("scan.batchNotSent") : ""));
  };

  // Line back, or Scan opened: look up the saved stickers and send what the
  // worker had already completed. Nothing else is completed by itself.
  const catchUpRef = useRef(async () => {});
  useEffect(() => {
    catchUpRef.current = async () => {
      for (const w of list.waiting()) if (!w.note) await addToBatchRef.current(w.raw);
      await send("resend");
    };
  });
  useEffect(() => {
    const run = () => void catchUpRef.current();
    run();
    window.addEventListener("online", run);
    return () => window.removeEventListener("online", run);
  }, []);

  const setMany = (on: boolean) => {
    batchModeRef.current = on;
    setBatchMode(on);
  };

  return {
    batchMode, batchModeRef, batch: list.lines(), waiting: list.waiting(), batchSending: list.sending(),
    batchError, toast, setToast, addToBatchRef,
    keepSticker: list.keep,
    forgetSticker: list.forget,
    /** A single Complete the line could not carry: saved, and sent when it is back. */
    queueLine(ctx: ScanCtx & { order: O; jobCard: J }) {
      list.add({ key: scanKey(ctx), poId: ctx.order.id, label: lineLabel(ctx).label, ...buildScanCall(ctx), queued: true });
      setBatchError(t("scan.batchNotSent"));
    },
    /** Switch mode. True = back to one at a time with lines still in the list. */
    toggleMany(): boolean {
      const was = batchModeRef.current;
      setMany(!was);
      setToast("");
      return was && list.lines().length > 0;
    },
    /** Lines already saved leave the list; the rest stay. */
    moreMany() {
      list.dropSaved();
      setMany(true);
    },
    removeLine(key: string) {
      scannedRawRef.current.clear();
      list.remove(key);
    },
    closeBatch() {
      scannedRawRef.current.clear();
      list.clear();
      setBatchError("");
      setMany(false);
    },
    sendList: () => send("complete"),
  };
}
