// "Scan many" on the Scan screen: sticker after sticker goes into a list and one
// Complete saves them all (owner 2026-12-27: like a courier). A sticker is taken
// the moment it is read and looked up behind, so nobody waits between two of them.
import { useCallback, useEffect, useRef, useState } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { signal, type Taken } from "@/lib/scan/feedback";
import type { Said } from "@/lib/scan/words";
import { countSaved } from "./dept-count-saves";
import { buildScanCall, oneScanFinishes, scanKey } from "./scan-call";
import { createScanList } from "./scan-list";
import { fill } from "@/lib/scan/rack-said";
import { shortNotice } from "./scan-notices";
import { wipNameFor, type Lost, type Result, type ScanHit, type T } from "./scan-types";
import { useUnsaved } from "@/lib/use-nav-guard";

// localStorage itself throws where storage is blocked, so reach it per call.
const phoneStore = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => localStorage.setItem(k, v),
  removeItem: (k: string) => localStorage.removeItem(k),
};

/** The phone remembers "Scan many" or "One by one". */
const MANY = "hookka.scanMany";
function lastChoice(): boolean {
  try {
    return localStorage.getItem(MANY) === "1";
  } catch {
    return false;
  }
}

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

export function useScanBatch({ handleDecoded, t, workerId }: {
  handleDecoded: (raw: string, out: (r: Result) => void) => Promise<void>;
  t: T;
  workerId: string;
}) {
  const [many, setManyNow] = useState(lastChoice);
  // The list is kept on the phone (scan-list.ts); `draw` shows its changes.
  const [, setVersion] = useState(0);
  const draw = useCallback(() => setVersion((v) => v + 1), []);
  const [list] = useState(() => createScanList(phoneStore, workerId, draw));
  const [error, setError] = useState("");
  const [said, setSaid] = useState<Said | null>(null);
  const inList = useRef(new Set<string>());
  const running = useRef<Promise<void> | null>(null);

  /** Looks one sticker up and puts it where it belongs. Told back: why there was no answer. */
  const place = useCallback(
    async (raw: string): Promise<Lost | undefined> => {
      const say = (text: string, tone: Said["tone"]) => {
        setSaid({ text, tone });
        if (tone !== "ok") signal(tone);
      };
      let got = { kind: "idle" } as Result;
      await handleDecoded(raw, (r) => {
        if (r.kind !== "idle") got = r;
      });
      if (got.kind === "lookup") {
        const line = lineOf(got);
        list.forget(raw);
        inList.current.add(raw);
        if (list.has(line.key)) return void say(`${t("scan.batchAlready")}\n${line.label}`, "again");
        list.add(line);
        return void say(`✓ ${line.label}`, "ok");
      }
      if (got.kind === "deptscan") {
        list.forget(raw);
        list.askAgain();
        return void say(`${t("scan.deptScanOk")}: ${got.deptName}`, "ok");
      }
      if (got.kind !== "notice") {
        // A sheet or a choice needs a person.
        list.keep(raw, t("scan.batchSingleOnly"));
        return void say(t("scan.batchSingleOnly"), "no");
      }
      const { notice, lost } = got;
      const short = shortNotice(notice);
      if (lost) say(short, "no");
      else if (notice.tone === "ok") {
        list.forget(raw);
        say(short, "again");
      } else if (notice.foreign) {
        list.forget(raw);
        say(short, "no");
      } else {
        // It stays on the page with its reason, until it is done or taken away.
        list.keep(raw, short, notice.button === "scanDept");
        say(short, "no");
      }
      return lost;
    },
    [handleDecoded, t, list],
  );

  /** Every sticker that still waits for its answer, in the order they were read. */
  const lookUpAll = useCallback((): Promise<void> => {
    const work = async () => {
      const tried = new Set<string>();
      for (;;) {
        const next = list.waiting().find((w) => !w.note && !tried.has(w.raw));
        if (!next) return;
        tried.add(next.raw);
        const lost = await place(next.raw);
        // Without a line the others need not be tried; a sticker the server
        // stumbles over does not hold up the ones behind it.
        if (lost && lost !== "busy") return;
      }
    };
    running.current ??= work().finally(() => {
      running.current = null;
      draw();
    });
    return running.current;
  }, [list, place, draw]);

  /** The camera read a sticker. */
  const read = (raw: string): Taken => {
    if (inList.current.has(raw) || list.waiting().some((w) => w.raw === raw && !w.note)) {
      setSaid({ text: t("scan.batchAlready"), tone: "again" });
      return "again";
    }
    list.keep(raw);
    setSaid(null);
    void lookUpAll();
    return "more";
  };

  const send = async (how: "complete" | "resend") => {
    if (how === "complete") setError("");
    const out = await list[how](async (url, init) => {
      const res = await workerFetch(url, init);
      if (res.ok) countSaved();
      return res;
    });
    if (out) setError(out.error || (out.notSent ? t("scan.batchNotSent") : ""));
    return out;
  };

  // Line back, or Scan opened: look up the saved stickers and send what the
  // worker had already completed. Nothing else is completed by itself.
  const catchUp = useRef(async () => {});
  useEffect(() => {
    catchUp.current = async () => {
      await lookUpAll();
      await send("resend");
    };
  });
  useEffect(() => {
    const run = () => void catchUp.current();
    run();
    window.addEventListener("online", run);
    return () => window.removeEventListener("online", run);
  }, []);

  const lines = list.lines();
  const waiting = list.waiting();
  useUnsaved(lines.length + waiting.length > 0);
  const checking = waiting.filter((w) => !w.note).length;

  return {
    many,
    setMany(on: boolean) {
      setManyNow(on);
      setSaid(null);
      try {
        localStorage.setItem(MANY, on ? "1" : "0");
      } catch {
        /* storage blocked: the choice lasts while the page is open */
      }
    },
    lines,
    waiting,
    /** Stickers read and not answered yet. */
    checking,
    /** Lines for Complete, those still being looked up included. */
    open: lines.filter((x) => !x.answer?.ok).length + checking,
    sending: list.sending(),
    error,
    said,
    clearSaid: useCallback(() => setSaid(null), []),
    read,
    keepSticker: list.keep,
    forgetSticker: list.forget,
    /** A single Complete the line could not carry: saved, and sent when it is back. */
    queueLine(hit: ScanHit) {
      list.add({ ...lineOf(hit), queued: true });
      setError(t("scan.batchNotSent"));
    },
    /** Lines already saved leave the list; the rest stay. */
    dropSaved: list.dropSaved,
    removeLine(key: string) {
      inList.current.clear();
      list.remove(key);
    },
    clear() {
      inList.current.clear();
      list.clear();
      setError("");
      setSaid(null);
    },
    /**
     * Complete. With the camera on (`going`) the saved lines leave the list and
     * the next sticker can be scanned at once. False = something needs a look.
     */
    async complete(going: boolean): Promise<boolean> {
      await lookUpAll();
      const out = await send("complete");
      if (!out) return true; // another send takes them
      const answers = list.lines().flatMap((x) => x.answer ?? []);
      const saved = answers.filter((a) => a.ok).length;
      if (out.notSent && !out.error) {
        setSaid({ text: t("scan.batchNotSent"), tone: "again" });
        signal("again");
        return true;
      }
      if (out.error || saved < answers.length) {
        signal("no");
        return false;
      }
      if (saved === 0) return true; // nothing was ready: the look-up said why
      signal("saved");
      inList.current.clear();
      if (going) {
        list.dropSaved();
        setSaid({ text: `✓ ${fill(t("scan.batchSaved"), { n: saved })}`, tone: "ok" });
      }
      return true;
    },
  };
}
export type ScanBatch = ReturnType<typeof useScanBatch>;
