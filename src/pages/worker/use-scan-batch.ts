// "Scan many" on the Scan screen: every decode adds to a list, the camera stays
// open, and one Complete saves the list. Off = one sticker, one confirm.
import { useCallback, useEffect, useRef, useState } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { buildScanCall, oneScanFinishes, scanKey } from "./scan-call";
import { createScanList } from "./scan-list";
import { shortNotice } from "./scan-notices";
import { wipNameFor, type Result, type ScanHit, type T } from "./scan-types";

// localStorage itself throws where storage is blocked, so reach it per call.
const phoneStore = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => localStorage.setItem(k, v),
  removeItem: (k: string) => localStorage.removeItem(k),
};

/** One scanned sticker as a line of the list: the piece, and the order it is for. */
function lineOf(hit: ScanHit) {
  const { order, jobCard, piece, outsource } = hit;
  const pieces = !piece || piece.totalPieces < 2 ? ""
    : oneScanFinishes(jobCard.departmentCode, outsource) ? ` × ${piece.totalPieces}` : ` (${piece.pieceNo}/${piece.totalPieces})`;
  return {
    key: scanKey(hit),
    poId: order.id,
    label: `${wipNameFor(jobCard, order)}${pieces}`,
    sub: [order.productCode, order.sizeLabel, order.poNo].filter(Boolean).join(" · "),
    ...(hit.notIn ? { notIn: true } : {}),
    ...buildScanCall(hit),
  };
}

export function useScanBatch({ handleDecoded, t, workerId, singleOnly }: {
  handleDecoded: (raw: string, out: (r: Result) => void) => Promise<void>;
  t: T;
  workerId: string | undefined;
  /** A code that is not a line of a list (a rack). */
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
  const singleOnlyRef = useRef(singleOnly);
  useEffect(() => {
    singleOnlyRef.current = singleOnly;
  });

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
      let got = { kind: "idle" } as Result;
      await handleDecoded(raw, (r) => {
        if (r.kind !== "idle") got = r;
      });
      if (got.kind === "notice") {
        // No answer: looked up again later. Nothing to do: off the list.
        if (got.lost) list.keep(raw);
        else if (got.notice.tone === "ok") list.forget(raw);
        else return refuse(shortNotice(got.notice));
        return say(shortNotice(got.notice));
      }
      if (got.kind === "deptscan") return say(`${t("scan.deptScanOk")}: ${got.deptName}`, 30);
      // A packing sticker needs its rack, a sheet or a choice needs a person.
      if (got.kind !== "lookup" || got.jobCard.departmentCode === "PACKING") return refuse(t("scan.batchSingleOnly"));
      list.forget(raw);
      const line = lineOf(got);
      if (list.has(line.key)) return say(t("scan.batchAlready"));
      scannedRawRef.current.add(raw);
      list.add(line);
      say(`+1 — ${line.label}`, 30);
    },
    [handleDecoded, t, list],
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
    queueLine(hit: ScanHit) {
      list.add({ ...lineOf(hit), queued: true });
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
