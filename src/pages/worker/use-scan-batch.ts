// "Scan many" on the Scan screen: every decode adds to a list, the camera stays
// open, and one Complete saves the list. Off = one sticker, one confirm.
import { useCallback, useEffect, useRef, useState } from "react";
import type { BatchItem } from "./scan-batch";
import { buildScanCall, scanKey, type ScanCtx } from "./scan-call";
import { sendBatch } from "./scan-send";

type Slots = { pic1Id?: string | null; pic2Id?: string | null };

/** What a lookup answered, as far as the list needs it. */
type Answer<O, J> =
  | { kind: "idle" | "choices" | "workorder" | "success" }
  | { kind: "error"; message: string }
  | { kind: "deptBlock"; currentDept: string; stickerDept: string }
  | { kind: "deptscan"; deptName: string }
  | { kind: "lookup"; order: O; jobCard: J; piece?: ScanCtx["piece"]; wipKey?: string; wholeCard?: boolean };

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
  const [batch, setBatch] = useState<BatchItem[]>([]);
  const batchRef = useRef<BatchItem[]>([]);
  const [batchSending, setBatchSending] = useState(false);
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
      if (singleOnlyRef.current(raw)) return say(t("scan.batchSingleOnly"));
      if (scannedRawRef.current.has(raw)) return say(t("scan.batchAlready"));
      let got = { kind: "idle" } as Answer<O, J>;
      await handleDecoded(raw, (r) => {
        if (r.kind !== "idle") got = r as unknown as Answer<O, J>;
      });
      if (got.kind === "error") return say(got.message);
      if (got.kind === "deptBlock") return say(`${t("scan.wrongDeptTitle")}: ${got.stickerDept}`);
      if (got.kind === "deptscan") return say(`${t("scan.deptScanOk")}: ${got.deptName}`, 30);
      // A packing sticker needs its rack, a sheet or a choice needs a person.
      if (got.kind !== "lookup" || got.jobCard.departmentCode === "PACKING") return say(t("scan.batchSingleOnly"));
      const key = scanKey(got);
      if (batchRef.current.some((x) => x.key === key)) return say(t("scan.batchAlready"));
      const { order, jobCard, piece } = got;
      const slot = piece ? jobCard.piecePics?.find((p) => p.pieceNo === piece.pieceNo) : undefined;
      const [pic1, pic2] = piece ? [slot?.pic1Id, slot?.pic2Id] : [jobCard.pic1Id, jobCard.pic2Id];
      if (workerId && (pic1 === workerId || pic2 === workerId || (pic1 && pic2))) return say(t("scan.alreadyDone"));
      const short = `${order.productCode} ${order.sizeLabel}${piece && piece.totalPieces > 1 ? ` (${piece.pieceNo}/${piece.totalPieces})` : ""}`;
      scannedRawRef.current.add(raw);
      batchRef.current = [
        ...batchRef.current,
        { key, poId: order.id, label: `${short} · ${nameOfRef.current(jobCard, order)} · ${order.poNo}`, ...buildScanCall(got) },
      ];
      setBatch(batchRef.current);
      say(`+1 — ${short}`, 30);
    },
    [handleDecoded, t, workerId],
  );
  useEffect(() => {
    addToBatchRef.current = addToBatch;
  }, [addToBatch]);

  const put = (list: BatchItem[]) => {
    batchRef.current = list;
    setBatch(list);
  };
  const setMany = (on: boolean) => {
    batchModeRef.current = on;
    setBatchMode(on);
  };

  return {
    batchMode, batchModeRef, batch, batchSending, batchError, toast, setToast, addToBatchRef,
    /** Switch mode. True = back to one at a time with lines still in the list. */
    toggleMany(): boolean {
      const was = batchModeRef.current;
      setMany(!was);
      setToast("");
      return was && batchRef.current.length > 0;
    },
    /** Lines already saved leave the list; the rest stay. */
    moreMany() {
      put(batchRef.current.filter((x) => !x.answer?.ok));
      setMany(true);
    },
    removeLine(key: string) {
      scannedRawRef.current.clear();
      put(batchRef.current.filter((x) => x.key !== key));
    },
    closeBatch() {
      scannedRawRef.current.clear();
      put([]);
      setBatchError("");
      setMany(false);
    },
    async sendList() {
      setBatchSending(true);
      setBatchError("");
      const out = await sendBatch(batchRef.current);
      put(out.items);
      setBatchError(out.error || (out.items.some((x) => !x.answer) ? t("scan.batchNotSent") : ""));
      setBatchSending(false);
    },
  };
}
