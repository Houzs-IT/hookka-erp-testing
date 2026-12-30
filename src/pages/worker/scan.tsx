// ============================================================
// /worker/scan — the scanner of the worker phone
//
// One by one: the camera reads a sticker, a card shows the piece, Complete
// finishes it (one scan finishes the whole row, owner 2026-12-26). Scan many: the
// camera stays open, sticker after sticker goes into a list, one Complete saves
// them all. After the QR of a rack the boxes go on that rack, rack after rack
// (owner 2026-12-27). The scan is always the signed-in worker's own.
//
// "Upload photo" takes one or many pictures from the gallery and goes through them
// one by one. Every sticker can also be typed.
//
// This file holds what happens to a code. Reading it is lib/scan, the camera on
// the screen scan-overlay.tsx, the cards scan-cards.tsx, every reason a scan does
// not count scan-notices.ts, "Scan many" use-scan-batch.ts, stock in to a rack
// use-stock-in.ts, what Complete sends scan-call.ts.
// ============================================================
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Camera, Images, Search } from "lucide-react";
import { z } from "zod";
import { useT } from "@/lib/worker-i18n";
import { clearWorkerAuth, workerFetch, WORKER_ME_KEY } from "@/layouts/WorkerLayout";
import { parseItemQr, parseJobCardBarcode, parseRackQr, parseStickerData } from "@/lib/qr-utils";
import { parseWorkOrderCode } from "@/lib/work-order-code";
import { signal, type Taken } from "@/lib/scan/feedback";
import { readPhoto } from "@/lib/scan/camera-reader";
import { isForRack } from "@/lib/scan/rack-list";
import { useScanCamera } from "@/lib/scan/use-scan-camera";
import { asSequenceLockRefusal } from "@/lib/sequence-unlock";
import { deptLabel } from "@/lib/status-labels";
import { DeptDayCard, type DeptDay } from "./dept-day-card";
import { DeptCompletedCard } from "./dept-completed-card";
import { countSaved } from "./dept-count-saves";
import { WorkOrderScan } from "./work-order-scan";
import { buildScanCall } from "./scan-call";
import { createLater, createScanClock, createTurns } from "./scan-clock";
import { useScanBatch } from "./use-scan-batch";
import { BatchCard, WaitingCard } from "./scan-batch";
import { ChoiceCard, DeptScanCard, LockedCard, LookupCard, MomentCard, NoticeCard, SuccessCard, type Act } from "./scan-cards";
import { findCards } from "./scan-lookup";
import { WorkerScanOverlay } from "./scan-overlay";
import { RackPicker, StockInPanel } from "./scan-racks";
import { TodayFigures } from "./scan-today";
import { fill, rackSaid } from "@/lib/scan/rack-said";
import { useStockIn } from "./use-stock-in";
import { holdReload } from "@/lib/reload-hold";
import { useToday } from "./use-today";
import {
  cameraNotice, doneNotice, fromStockNotice, looseItemNotice, lostNotice, noCodeNotice, notFoundNotice,
  notSentNotice, nothingLeft, refusalNotice, savedNotice, stoppedNotice, wrongDept, type Notice,
} from "./scan-notices";
import { LostAnswer, whyLost } from "./lost";
import { readPhoneDay, type JobCard, type PhoneDay, type PieceInfo, type Result, type ScanHit, type WipOption } from "./scan-types";

// What the three Complete routes answer. Unknown fields pass: only what the page
// reads is named.
const CompleteReply = z.object({
  success: z.boolean().optional(),
  error: z.string().optional(),
  code: z.string().optional(),
  currentDept: z.string().optional(),
  cardDept: z.string().optional(),
  data: z.object({
    /** Nothing was left to finish or to sign. */
    alreadyComplete: z.boolean().optional(),
    fromStock: z.boolean().optional(),
    pendingApproval: z.boolean().optional(),
    /** The department that was really finished (a shared sticker follows the worker). */
    deptCode: z.string().optional(),
    deptLabel: z.string().optional(),
    completedBy: z.array(z.string()).optional(),
    workerName: z.string().optional(),
    jobCard: z.unknown().optional(),
  }).passthrough().optional(),
}).passthrough();

const isDone = (card: JobCard): boolean => card.status === "COMPLETED" || card.status === "TRANSFERRED";
/** Packing: every box gets its rack, now or when its sticker is scanned again. */
const isPacking = (hit: ScanHit): boolean => hit.jobCard.departmentCode === "PACKING";

export default function WorkerScanPage() {
  const t = useT();
  const [params] = useSearchParams();
  const { key: opened } = useLocation();
  const [input, setInput] = useState("");
  const [result, setResult] = useState<Result>({ kind: "idle" });
  const [loading, setLoading] = useState(false);

  const manualRef = useRef<HTMLInputElement>(null);
  const [clock] = useState(() => createScanClock());

  // Photos taken during the shift, picked all at once: read one after the other.
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const [decoding, setDecoding] = useState(false);
  const [queue, setQueue] = useState<File[]>([]);
  const [batchTotal, setBatchTotal] = useState(0); // "2 of 5"
  const [batchIndex, setBatchIndex] = useState(0);
  const [later] = useState(createLater);

  const navigate = useNavigate();
  const { today, loadToday } = useToday();
  // Who is signed in. The section (home department) says which half of a shared
  // Sew / Upholstery sticker is theirs, until the server's own answer is here.
  const { workerId, workerDept } = (() => {
    try {
      const w = JSON.parse(localStorage.getItem(WORKER_ME_KEY) ?? "null") as { id?: string; departmentCode?: string } | null;
      return { workerId: w?.id ?? "", workerDept: (w?.departmentCode ?? "").toUpperCase() };
    } catch {
      return { workerId: "", workerDept: "" };
    }
  })();
  // Sewing section (女工部) = Fabric Sewing + Fabric Cutting.
  const isSewWorker = workerDept === "FAB_SEW" || workerDept === "FAB_CUT";
  const isUphWorker = workerDept === "UPHOLSTERY";
  const stock = useStockIn(workerId);

  // ---------- what a code means ----------

  // Told by the lookup, so no second request. Unset = ask /current-dept.
  const phoneDayRef = useRef<PhoneDay | undefined>(undefined);
  // The sticker that has to wait for a department QR.
  const heldRef = useRef("");
  const [turns] = useState(createTurns);
  const decodeRef = useRef<(raw: string) => void>(() => {});

  const findMatches = useCallback(async (term: string, dept?: string, exact?: boolean): Promise<WipOption[]> => {
    const { cards, day } = await findCards(workerFetch, term, dept, exact);
    if (day.currentDept !== undefined) phoneDayRef.current = day;
    return cards;
  }, []);

  // Not known = nothing is held back: the server decides on Complete.
  const askDay = useCallback(async (): Promise<PhoneDay> => {
    if (phoneDayRef.current) return phoneDayRef.current;
    try {
      const res = await workerFetch("/api/worker/current-dept");
      return res.ok ? readPhoneDay(((await res.json()) as { data?: unknown } | null)?.data) : {};
    } catch {
      return {};
    }
  }, []);

  // A sticker that was found: ready for Complete, or the reason it does not count.
  // It stays on the screen until the worker taps: a bare scan that completed by
  // itself was too easy to set off (owner 2026-06-04).
  // On shift a worker finishes cards of the department they are in now (owner
  // 2026-06-26), off shift any card (2026-12-27). `half` = a shared Sew /
  // Upholstery sticker, and which of the two is theirs.
  const offer = useCallback(
    async (hit: ScanHit, show: (r: Result) => void, half = "") => {
      const { order, jobCard, piece, outsource, wholeCard } = hit;
      // A sticker of one piece asks about that piece only: the card's own names
      // belong to the other pieces too.
      const slot = piece ? jobCard.piecePics?.find((p) => p.pieceNo === piece.pieceNo) : jobCard;
      const day = await askDay();
      const notice =
        stoppedNotice(t, order, jobCard) ??
        wrongDept(t, day, half || jobCard.departmentCode, !!half) ??
        nothingLeft(t, jobCard, slot, { workerId, piece, outsource, wholeCard });
      show(notice ? { kind: "notice", notice, hit, raw: hit.raw } : { kind: "lookup", ...hit, notIn: day.offShift === "notIn" });
    },
    [askDay, t, workerId],
  );

  // One code, from the camera, a photo, the keyboard or a link. "Scan many" takes
  // the answer itself (`out`); otherwise it goes on the page.
  const showOnPage = setResult;
  const handleDecoded = useCallback(
    async (raw: string, out?: (r: Result) => void, typed = false) => {
      const mine = out ? () => true : turns.start();
      const day = () => phoneDayRef.current;
      const setResult = (r: Result) => {
        if (out) out(r);
        else if (mine()) showOnPage(r);
      };
      const notFound = (how: "sticker" | "foreign") =>
        setResult({ kind: "notice", notice: notFoundNotice(t, typed ? "typed" : how), raw });
      phoneDayRef.current = undefined;
      if (!out) setLoading(true);
      setResult({ kind: "idle" });
      try {
        // A packing sticker shows the public rack page (/p/<token>), so a
        // storekeeper with no sign-in can use it. In here the token is turned back
        // into its order and box, and goes on as the FG-PACKING sticker it stands for.
        let code = raw;
        const token = /\/p\/([0-9a-f]{64})(?:[/?#]|$)/i.exec(raw)?.[1];
        if (token) {
          const res = await fetch(`/api/public/rack-write/${token}`, { credentials: "include" });
          if (res.status >= 500) throw new LostAnswer(res.status);
          const box = ((await res.json().catch(() => null)) as { success?: boolean; data?: { poNo?: string; description?: string } } | null)?.data;
          if (!res.ok || !box?.poNo) return notFound("sticker");
          code = `${window.location.origin}/worker/scan?op=FG-PACKING&po=${encodeURIComponent(box.poNo)}&pn=${encodeURIComponent(box.description ?? "")}`;
        }

        const parsed = parseStickerData(code);
        const loose = parseItemQr(code);
        if (loose) return setResult({ kind: "notice", notice: looseItemNotice(t, loose.name), raw });

        // Department QR: "I am now working here". Before every sticker, so it can
        // never fall into the card lookup. `deptcat` = the line (Sofa / Bedframe).
        const dept = /[?&]deptscan=([A-Za-z_]+)/.exec(code)?.[1].toUpperCase();
        if (dept) {
          const res = await workerFetch("/api/worker/dept-scan", {
            method: "POST",
            body: JSON.stringify({ departmentCode: dept, category: /[?&]deptcat=([A-Za-z_]+)/.exec(code)?.[1].toUpperCase() ?? null }),
          });
          if (res.status === 401 || res.status >= 500) throw new LostAnswer(res.status);
          const j = (await res.json().catch(() => ({}))) as {
            success?: boolean; error?: string;
            data?: { departmentName?: string; category?: string | null; time?: string; deptDay?: DeptDay | null };
          };
          if (!j.success || !j.data) {
            return setResult({ kind: "notice", notice: refusalNotice(t, { code: j.error, error: j.error }) });
          }
          const next = heldRef.current;
          if (!out) heldRef.current = "";
          return setResult({
            kind: "deptscan",
            deptName: j.data.departmentName || deptLabel(dept),
            category: j.data.category ?? null,
            time: j.data.time ?? "",
            deptDay: j.data.deptDay ?? null,
            next,
          });
        }
        if (!out) heldRef.current = "";

        // The barcode of a production order or of one of its lines.
        const sheet = parseWorkOrderCode(code);
        if (sheet) return setResult({ kind: "workorder", code: sheet });

        // The code of a schedule line: one scan completes every piece of it.
        const line = parseJobCardBarcode(code);
        if (line) {
          const found = await findMatches(line, undefined, true);
          // BUG-2026-08-13-145: the exact card, or the only one there is. Never the
          // first of several: `wholeCard` would complete a card nobody scanned.
          const hit = found.find((m) => m.jobCard.id === line) ?? (found.length === 1 ? found[0] : undefined);
          return hit ? await offer({ ...hit, wholeCard: true, raw }, setResult) : notFound("sticker");
        }

        const piece: PieceInfo | undefined =
          parsed?.pieceNo && parsed.totalPieces ? { pieceNo: parsed.pieceNo, totalPieces: parsed.totalPieces } : undefined;
        // A packing sticker carries its card (jc=): right also after the order got
        // another number. Only the exact card, else on to the order number.
        if (parsed?.jobCardId) {
          const hit = (await findMatches(parsed.jobCardId)).find((m) => m.jobCard.id === parsed.jobCardId);
          if (hit) return await offer({ ...hit, piece, raw }, setResult);
        }
        // Shared Sew / Upholstery sticker of one part: `c` = which part, `wk` = its
        // whole key on older ones. It shows the card of the worker's own section,
        // also when that one is finished (owner 2026-06-15: never the other one).
        if (parsed?.wipKey || parsed?.compartment) {
          const cards = (await findMatches(parsed.poNo)).filter(({ jobCard: { wipKey = "" } }) =>
            parsed.wipKey ? wipKey === parsed.wipKey : wipKey.split("::")[2] === parsed.compartment);
          const of = (d: string) => cards.find((m) => m.jobCard.departmentCode === d);
          const sew = of("FAB_SEW");
          const half = day()?.sharedDept
            ?? (isSewWorker || (!isUphWorker && sew && !isDone(sew.jobCard)) ? "FAB_SEW" : "UPHOLSTERY");
          const card = of(half) ?? sew ?? of("UPHOLSTERY") ?? cards[0];
          if (card) {
            return await offer({ ...card, piece, wipKey: card.jobCard.wipKey || parsed.wipKey, raw }, setResult, half);
          }
        }
        // Whole-item sticker "FG-<DEPT>": every card of that department on the
        // order. Fabric Cutting and Sewing keep the FG- code as the card's id, which
        // sends Complete to the route for the whole item; Packing keeps its card.
        const term = parsed?.opId || code;
        const whole = /^FG-([A-Z_]+)$/.exec(term)?.[1];
        let matches: WipOption[];
        if (whole && parsed) {
          matches = await findMatches(parsed.poNo, whole);
          if (whole === "FAB_CUT" || whole === "FAB_SEW") {
            matches = matches.map((m) => ({ ...m, jobCard: { ...m.jobCard, id: term } }));
          }
        } else {
          matches = await findMatches(term, parsed?.deptCode);
          // The card's id is gone (the order was made again): its order number, in
          // the same department only, so a Divan never becomes a Headboard.
          if (matches.length === 0 && parsed && parsed.poNo !== term) matches = await findMatches(parsed.poNo, parsed.deptCode);
        }
        // A bed has a box for the divan and one for the headboard: `pn` says which.
        if (whole && parsed?.pieceLabel && matches.length > 1) {
          const want = parsed.pieceLabel.trim().toUpperCase();
          const box = matches.filter((m) => (m.jobCard.wipLabel ?? "").toUpperCase().includes(want));
          if (box.length === 1) matches = box;
        }
        if (matches.length === 0) return notFound(parsed ? "sticker" : "foreign");
        if (matches.length === 1) return await offer({ ...matches[0], piece, raw }, setResult);
        // Several pieces under one number: theirs first, finished ones last.
        const theirs = day()?.depts ?? [day()?.currentDept ?? ""];
        const place = ({ jobCard }: WipOption) => (theirs.includes(jobCard.departmentCode) ? 0 : 2) + (isDone(jobCard) ? 1 : 0);
        setResult({ kind: "choices", options: [...matches].sort((a, b) => place(a) - place(b)), piece, raw });
      } catch (e) {
        const lost = whyLost(e);
        // A department scan counts from now on: it is not kept for later.
        const isDept = /[?&]deptscan=/.test(raw);
        setResult({
          kind: "notice",
          notice: isDept && (lost === "line" || lost === "slow") ? notSentNotice(t) : lostNotice(t, lost),
          ...(isDept ? {} : { raw, lost }),
          again: () => decodeRef.current(raw),
        });
      } finally {
        if (!out && mine()) setLoading(false);
      }
    },
    [findMatches, offer, showOnPage, t, isSewWorker, isUphWorker, turns],
  );
  useEffect(() => {
    decodeRef.current = (raw) => void handleDecoded(raw);
  }, [handleDecoded]);

  const batch = useScanBatch({ handleDecoded, t, workerId });
  const { keepSticker, clearSaid } = batch;

  /**
   * The QR of a rack, or a box while a rack is open: it goes to the rack's list.
   * Undefined = anything else, which keeps its normal meaning also with the list
   * open: a rack somebody forgot to leave must not swallow a department scan or a
   * Complete (audit C1, 2026-06-17).
   */
  const forRack = (raw: string): Taken | undefined => {
    const rackId = parseRackQr(raw);
    if (rackId) {
      clearSaid();
      return stock.open(rackId);
    }
    // As it is now: of several photos the one before may have opened the rack.
    return stock.list.state().rack && isForRack(raw) ? stock.list.read(raw) : undefined;
  };

  // A typed number goes the same way: order number, job card, or the number under
  // a schedule or production order barcode.
  const doLookup = () => {
    const term = input.trim();
    if (!term) return;
    const taken = forRack(term);
    if (!taken) return void handleDecoded(term, undefined, true);
    setInput(""); // the box is ready for the next number
    signal(taken === "again" || taken === "no" ? taken : "read");
  };

  const camera = useScanCamera({
    many: batch.many || !!stock.state.rack,
    onCode(raw) {
      const taken = forRack(raw);
      if (taken) return taken;
      if (batch.many) return batch.read(raw);
      clock.hit();
      batch.forgetSticker(raw); // kept again if the look-up finds no line
      void handleDecoded(raw);
      return "done";
    },
    onNoCamera: (refused) => setResult({ kind: "notice", notice: cameraNotice(t, refused) }),
  });

  // One at a time, typed or photo: a lookup with no line keeps the sticker.
  // A sticker waiting for a department QR is remembered until that is scanned.
  useEffect(() => {
    if (result.kind !== "notice" || !result.raw) return;
    if (result.lost === "line" || result.lost === "slow") keepSticker(result.raw);
    if (result.notice.button === "scanDept") heldRef.current = result.raw;
  }, [result, keepSticker]);
  useEffect(() => {
    if (result.kind !== "idle") window.scrollTo({ top: 0 });
  }, [result]);

  // Opened from a sticker with the phone's own camera, or from a link: the full
  // address goes through the same decoder, so every sticker works that way.
  useEffect(() => {
    if (["op", "wk", "po", "deptscan"].some((k) => params.get(k))) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- once, when the page opens from a sticker's link
      void handleDecoded(window.location.href);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The "Scan" tab at the bottom opens /worker/scan?camera=1: one tap and the
  // camera is on, also when this page is open already. Without it (a typed
  // number, a link) it stays off.
  useEffect(() => {
    if (params.get("camera") === "1") void camera.start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  // ---------- photos ----------

  /** What the rack's list did with it; nothing = it is on the page, or there is no code. */
  const decodeFromFile = async (file: File): Promise<Taken | void> => {
    const mine = turns.start();
    setDecoding(true);
    setResult({ kind: "idle" });
    const raw = await readPhoto(file).catch(() => null);
    if (!mine()) return;
    setDecoding(false); // the lookup has its own "One moment"
    if (!raw) return setResult({ kind: "notice", notice: noCodeNotice(t) });
    const taken = forRack(raw);
    signal(taken === "again" || taken === "no" ? taken : "read");
    if (!taken) await handleDecoded(raw);
    return taken;
  };

  /** The next photo of the queue: after each Complete, or when one is left out. */
  const processNextInQueue = async (photos: File[]) => {
    later.clear();
    for (let [next, ...rest] = photos; ; [next, ...rest] = rest) {
      setQueue(rest);
      setBatchIndex(next ? (i) => i + 1 : 0);
      if (!next) return setBatchTotal(0);
      const taken = await decodeFromFile(next);
      // In the rack's list: on to the next photo. Not with a question open (which rack?)
      // or a full list: then the panel's own button goes on.
      if (!taken || (rest.length > 0 && taken !== "more" && taken !== "again")) return;
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const photos = Array.from(e.target.files ?? []);
    e.target.value = ""; // the same picture can be picked again
    if (photos.length === 0) return;
    setBatchTotal(photos.length);
    setBatchIndex(0);
    void processNextInQueue(photos);
  };

  // ---------- Complete ----------

  const [saving, setSaving] = useState(false);

  /**
   * Sends one scan (scan-call.ts picks the route, the same rule as "Scan many").
   * `reason` releases the lock of an earlier step, where the server lets the
   * floor do that: it records every release. `tried` = "Check again" was tapped.
   */
  async function complete(hit: ScanHit, { reason, tried }: { reason?: string; tried?: boolean } = {}) {
    const again = () => void complete(hit, { reason, tried });
    const say = (notice: Notice, about: ScanHit = hit) => setResult({ kind: "notice", notice, hit: about, raw: hit.raw, again });
    if (!workerId) return say(lostNotice(t, "signIn"));
    setSaving(true);
    let answered = false;
    try {
      const call = buildScanCall(hit);
      clock.tap();
      const res = await workerFetch(`/api/production-orders/${hit.order.id}/${call.route}`, {
        method: "POST",
        body: JSON.stringify({ workerId, ...call.body, ...(reason ? { unlock: { reason } } : {}) }),
      });
      answered = true;
      const raw: unknown = await res.json().catch(() => ({}));
      clock.answered();
      const j = CompleteReply.parse(raw);
      // 429 with a code is the server's own "wait 3 seconds"; without one it is too busy.
      if (res.status === 401 || res.status >= 500 || (res.status === 429 && !j.code)) throw new LostAnswer(res.status);

      const refusal = asSequenceLockRefusal(raw);
      if (refusal?.blockedBy.length) {
        return setResult({ kind: "blocked", refusal, hit, again: tried, retry: (why) => void complete(hit, { reason: why, tried: !why }) });
      }
      const d = j.data;
      // The card as the server left it, under the department it really finished: a
      // shared Sew / Upholstery sticker follows the worker's section.
      const card = { ...hit.jobCard, ...(d?.jobCard as Partial<JobCard> | undefined) };
      const done: ScanHit = { ...hit, jobCard: d?.deptCode ? { ...card, departmentCode: d.deptCode } : card };
      const by = d?.completedBy ?? [];
      if (!j.success || !d) {
        // Two people already signed it: say which department, and by whom (owner 2026-06-15).
        return j.code === "PIC_FULL" && d?.deptLabel
          ? say(doneNotice(t, { fullDept: d.deptLabel, by }), done)
          : say(refusalNotice(t, j, hit.jobCard.departmentCode), done);
      }
      void loadToday();
      countSaved();
      if (d.fromStock) return say(fromStockNotice(t), done);
      if (d.alreadyComplete) return say(doneNotice(t, { mine: !!d.workerName && by.includes(d.workerName), by }), done);
      setResult({ kind: "success", hit: done, by: by.length > 0 ? by : d.workerName ? [d.workerName] : [], pending: d.pendingApproval });
      // More photos: on to the next after the green card was seen. A box waits for its rack.
      if (queue.length > 0 && !isPacking(done)) {
        later.in(700, () => void processNextInQueue(queue));
      }
    } catch (e) {
      const why = answered && !(e instanceof LostAnswer) ? "busy" : whyLost(e);
      if (why !== "line" && why !== "slow") return say(lostNotice(t, why));
      // No internet: the scan is kept and sent by itself. Not a box, which needs its
      // rack, and not a release, which the server has to allow now.
      if (reason || isPacking(hit)) return say(notSentNotice(t));
      batch.queueLine(hit);
      say(savedNotice(t));
    } finally {
      setSaving(false);
    }
  }

  // What the worker hears when the answer is there: saved, or not this one.
  useEffect(() => {
    if (result.kind === "lookup") clock.card();
    else if (result.kind === "success") {
      clock.done();
      signal("saved");
    } else if (result.kind === "blocked" || (result.kind === "notice" && result.notice.tone !== "ok")) signal("no");
  }, [result, clock]);

  /** The list of "Scan many". With the camera on it goes on; a refused line is shown on the page. */
  async function completeMany() {
    const all = await batch.complete(camera.shown);
    if (!all) camera.pause(false);
    void loadToday();
  }

  // ---------- the screen ----------

  /** Back to the start. Photos still waiting are left out. */
  const close = () => {
    later.clear();
    setInput("");
    camera.clearStill();
    setQueue([]);
    setBatchTotal(0);
    setBatchIndex(0);
    setResult({ kind: "idle" });
  };
  /** Not this one: the next photo, or back to the start. */
  const skip = () => (queue.length > 0 ? void processNextInQueue(queue) : close());
  const stopWaiting = () => {
    turns.drop();
    setLoading(false);
    setDecoding(false);
    skip();
  };
  const scanNow = () => {
    close();
    void camera.start();
  };

  const next: Act = queue.length > 0
    ? { label: t("scan.nextPhoto"), onClick: skip }
    : { label: t("scan.scanNext"), onClick: scanNow, camera: true };
  /** The big button of a notice: the one thing that helps. */
  const helpFor = ({ notice, again }: Extract<Result, { kind: "notice" }>): Act => {
    if (notice.button === "again" && again) return { label: t("scan.tryAgain"), onClick: again, busy: saving };
    if (notice.button === "home") return { label: t("scan.goHome"), onClick: () => navigate("/worker") };
    if (notice.button === "camera") return { label: t("scan.tryAgain"), onClick: scanNow, camera: true };
    if (notice.button === "scanDept") return { label: t("scan.scanDeptQr"), onClick: scanNow, camera: true };
    if (notice.button === "signIn") {
      return { label: t("login.submit"), onClick: () => { clearWorkerAuth(); navigate("/worker/login"); } };
    }
    return next;
  };
  const rackFor = (hit?: ScanHit) =>
    hit && isPacking(hit) ? <RackPicker key={hit.jobCard.id} t={t} jobCardId={hit.jobCard.id} /> : null;

  const waitingForAnswer = loading || decoding;
  const calm = result.kind === "idle" && !waitingForAnswer;
  const { rack, boxes, saving: racking, last } = stock.state;

  // A missing page file never reloads the page while something here would be lost.
  const inTheMiddle = !calm || queue.length > 0 || saving || camera.shown || !!rack || batch.sending || input.trim() !== "";
  useEffect(() => (inTheMiddle ? holdReload() : undefined), [inTheMiddle]);

  // One card at a time. The department's count stands on top when Scan opens
  // (owner 2026-11-12) and under the green card after each Complete.
  return (
    <div className="flex flex-col gap-4 pt-2">
      {calm && <h1 className="order-first text-xl font-bold leading-relaxed">{t("scan.title")}</h1>}

      {batchTotal > 1 && (
        <p className="flex items-center gap-2 rounded-lg border border-[#3E6570]/30 bg-[#3E6570]/10 px-3 py-2 text-sm font-semibold leading-relaxed text-[#1F4149]">
          <Images className="h-4 w-4 shrink-0" />
          {fill(t("scan.batchProgress"), { i: batchIndex, n: batchTotal })}
          {queue.length === 0 && result.kind === "success" && (
            <span className="ml-auto">{fill(t("scan.batchDone"), { n: batchTotal })}</span>
          )}
        </p>
      )}

      {waitingForAnswer && (
        <MomentCard
          key={decoding && !loading ? "photo" : "lookup"}
          t={t}
          words={decoding && !loading ? t("scan.decoding") : t("scan.oneMoment")}
          still={decoding ? undefined : camera.still}
          onCancel={stopWaiting}
        />
      )}
      {!waitingForAnswer && result.kind === "lookup" && (
        <LookupCard t={t} hit={result} busy={saving} onComplete={() => void complete(result)} onCancel={skip}>
          {/* A finished box: its rack can be filled in any time later. */}
          {isDone(result.jobCard) && rackFor(result)}
        </LookupCard>
      )}
      {!waitingForAnswer && result.kind === "choices" && (
        <ChoiceCard
          t={t}
          options={result.options}
          onPick={(option) => void offer({ ...option, piece: result.piece, raw: result.raw }, setResult)}
          onCancel={skip}
        />
      )}
      {!waitingForAnswer && result.kind === "success" && (
        <SuccessCard t={t} hit={result.hit} by={result.by} pending={result.pending} main={next} onClose={close}>
          {!result.pending && rackFor(result.hit)}
        </SuccessCard>
      )}
      {!waitingForAnswer && result.kind === "blocked" && (
        <LockedCard t={t} refusal={result.refusal} hit={result.hit} again={result.again} busy={saving} next={next} onRetry={result.retry} />
      )}
      {!waitingForAnswer && result.kind === "notice" && (
        <NoticeCard t={t} notice={result.notice} hit={result.hit} main={helpFor(result)} onClose={close}>
          {result.notice.tone === "ok" && rackFor(result.hit)}
        </NoticeCard>
      )}
      {!waitingForAnswer && result.kind === "deptscan" && (
        <>
          <DeptScanCard
            t={t}
            deptName={result.deptName}
            category={result.category}
            time={result.time}
            main={result.next ? { label: t("scan.goOnSticker"), onClick: () => void handleDecoded(result.next!) } : next}
            second={result.next ? next : { label: t("common.close"), onClick: close }}
          />
          <DeptDayCard day={result.deptDay} t={t} />
        </>
      )}
      {!waitingForAnswer && result.kind === "workorder" && <WorkOrderScan key={result.code} code={result.code} next={next} onClose={close} />}

      {calm && <StockInPanel t={t} stock={stock} onScan={queue.length > 0 ? skip : scanNow} />}
      {calm && batch.waiting.length > 0 && (
        <WaitingCard
          t={t}
          items={batch.waiting}
          onOpen={(raw) => {
            batch.forgetSticker(raw);
            void handleDecoded(raw);
          }}
          onRemove={batch.forgetSticker}
        />
      )}
      {calm && batch.lines.length > 0 && (
        <BatchCard
          t={t}
          items={batch.lines}
          sending={batch.sending}
          error={batch.error}
          onComplete={() => void completeMany()}
          onMore={() => {
            batch.dropSaved();
            batch.setMany(true);
            scanNow();
          }}
          onRemove={batch.removeLine}
          onClose={batch.clear}
        />
      )}

      {(calm || (result.kind === "notice" && result.notice.input)) && (
        <div className="space-y-3 rounded-xl border border-[#D8D2CC] bg-white p-4">
          {calm && !rack && (
            <button
              type="button"
              onClick={scanNow}
              className="flex min-h-24 w-full flex-col items-center justify-center gap-1 rounded-xl bg-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed text-white active:bg-[#2F4E58]"
            >
              <Camera className="h-8 w-8" />
              {t("scan.liveScan")}
            </button>
          )}
          <button
            type="button"
            onClick={() => uploadInputRef.current?.click()}
            className="flex min-h-14 w-full items-center justify-center gap-2 rounded-xl border border-[#D8D2CC] px-4 py-2 text-base font-semibold leading-relaxed text-[#3D3832] active:bg-[#F0ECE9]"
          >
            <Images className="h-5 w-5 shrink-0 text-[#6B5C32]" />
            {t("scan.uploadPhoto")}
          </button>
          <div>
            <label htmlFor="scan-number" className="block text-center text-base font-semibold leading-relaxed text-[#4B5563]">{t("scan.manual")}</label>
            <p className="mb-2 text-center text-sm leading-relaxed text-[#8A7F73]">{t("scan.manualHint")}</p>
            <div className="flex gap-2">
              <input
                id="scan-number"
                ref={manualRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && doLookup()}
                placeholder={t("scan.manualPlaceholder")}
                className="h-14 min-w-0 flex-1 rounded-lg border border-[#D8D2CC] bg-white px-3 text-base focus:border-[#6B5C32] focus:outline-none focus:ring-2 focus:ring-[#6B5C32]"
              />
              <button
                type="button"
                onClick={doLookup}
                disabled={!input.trim()}
                aria-label={t("scan.manual")}
                className="h-14 rounded-lg bg-[#6B5C32] px-5 text-white active:bg-[#5a4d2a] disabled:opacity-60"
              >
                <Search className="h-5 w-5" />
              </button>
            </div>
          </div>
        </div>
      )}
      <input ref={uploadInputRef} type="file" accept="image/*" multiple onChange={handleFileChange} className="hidden" />

      {/* Owner 2026-11-12: everyone sees the department's count each time they open Scan. */}
      <div className={calm && !rack ? "order-first" : result.kind === "success" ? "" : "hidden"}>
        <DeptCompletedCard />
      </div>
      {calm && !rack && today && <TodayFigures today={today} />}

      <WorkerScanOverlay
        t={t}
        camera={camera}
        title={rack ? fill(t("scan.stockInTo"), { rack: rack.name || "…" }) : t("scan.title")}
        said={(rack && last ? rackSaid(t, last) : batch.said) ?? null}
        main={
          rack && boxes.length > 0
            ? { label: racking ? t("scan.oneMoment") : fill(t("scan.stockIn"), { n: boxes.length }), busy: racking, onClick: () => void stock.list.save() }
            : batch.open > 0
              ? { label: batch.sending ? t("scan.batchSaving") : `${t("scan.complete")} (${batch.open})`, busy: batch.sending, onClick: () => void completeMany() }
              : undefined
        }
        many={batch.many}
        onMany={rack ? undefined : batch.setMany}
        onType={() => {
          manualRef.current?.focus(); // inside the tap, or an iPhone shows no keyboard
          camera.pause(false);
        }}
        onClose={camera.stop}
      />
    </div>
  );
}
