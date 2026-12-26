// ============================================================
// /worker/scan — the scanner of the worker phone
//
// One sticker, one look, one tap: the camera reads it, a card shows the piece,
// Complete finishes it (one scan finishes the whole row, owner 2026-12-26). The
// scan is always the signed-in worker's own.
//
// Camera: full-screen getUserMedia. An Android phone reads with its own
// BarcodeDetector, an iPhone with jsQR and ZXing. "Upload photo" takes one or
// many pictures from the gallery and goes through them one by one. Every sticker
// can also be typed.
//
// This file holds the camera and what happens to a code that was read. What the
// worker sees is in scan-cards.tsx, every reason a scan does not count in
// scan-notices.ts, "Scan many" in use-scan-batch.ts, stock in to a rack in
// use-stock-in.ts, what Complete sends in scan-call.ts.
// ============================================================
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Camera, Flashlight, Images, Pointer, Search, X, ZoomOut } from "lucide-react";
import { z } from "zod";
import { useT } from "@/lib/worker-i18n";
import { clearWorkerAuth, workerFetch, WORKER_ME_KEY } from "@/layouts/WorkerLayout";
import { parseItemQr, parseJobCardBarcode, parseRackQr, parseStickerData } from "@/lib/qr-utils";
import { parseWorkOrderCode } from "@/lib/work-order-code";
import { reportPerf } from "@/lib/fe-rum";
import { asSequenceLockRefusal } from "@/lib/sequence-unlock";
import { deptLabel } from "@/lib/status-labels";
import { DeptDayCard, type DeptDay } from "./dept-day-card";
import { DeptCompletedCard } from "./dept-completed-card";
import { WorkOrderScan } from "./work-order-scan";
import { buildScanCall } from "./scan-call";
import { createHitGate, nearestToCentre, retryingLoad } from "./scan-hits";
import { primeBeep, scanFeedback } from "./scan-feedback";
import { useScanBatch } from "./use-scan-batch";
import { BatchCard, WaitingCard } from "./scan-batch";
import { ChoiceCard, DeptScanCard, LockedCard, LookupCard, MomentCard, NoticeCard, SuccessCard, type Act } from "./scan-cards";
import { findCards } from "./scan-lookup";
import { RackPicker, StockInPanel } from "./scan-racks";
import { TodayFigures } from "./scan-today";
import { useStockIn } from "./use-stock-in";
import { useToday } from "./use-today";
import {
  cameraNotice, doneNotice, fill, fromStockNotice, looseItemNotice, lostNotice, noCodeNotice, notFoundNotice,
  notSentNotice, nothingLeft, refusalNotice, savedNotice, stoppedNotice, wrongDept, type Notice,
} from "./scan-notices";
import { LostAnswer, whyLost } from "./lost";
import { readPhoneDay, type JobCard, type PhoneDay, type PieceInfo, type Result, type ScanHit, type WipOption } from "./scan-types";

// jsQR reads QR for phones without a native detector (iOS Safari) and for
// taps and photos; an Android phone does not download it just to scan.
const jsqr: { read: typeof import("jsqr").default | null } = { read: null };
// The live loop asks again while it is missing; ZXing reads meanwhile.
const loadJsQR = retryingLoad(() =>
  import("jsqr").then((m) => {
    jsqr.read = m.default;
  }),
);

// Null until jsQR is loaded, and where nothing is read.
function readQr(...args: Parameters<typeof import("jsqr").default>) {
  return jsqr.read ? jsqr.read(...args) : null;
}

// What the three Complete routes answer. Unknown fields pass: only what the page
// reads is named.
const CompleteReply = z.object({
  success: z.boolean().optional(),
  error: z.string().optional(),
  code: z.string().optional(),
  okDepts: z.array(z.string()).optional(),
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

// Passive camera-permission probe (mirrors the GPS probeLocationState on the
// home page). navigator.permissions.query reports the current grant WITHOUT
// showing a prompt. We use it to: (a) know we already hold the grant so we can
// skip the prompt-explanation/UX churn, and (b) keep the call honest about what
// is and isn't possible — getUserMedia is still required to obtain a stream, but
// a 'granted' result means that call resolves silently (no re-prompt) on any
// browser that persists the grant. Returns 'unsupported' where the Permissions
// API or the 'camera' descriptor isn't available (notably iOS Safari), so the
// caller falls through to the normal getUserMedia path unchanged.
type CameraPermState = "granted" | "denied" | "prompt" | "unsupported";
async function probeCameraState(): Promise<CameraPermState> {
  try {
    const perms = (
      navigator as unknown as {
        permissions?: {
          query?: (d: { name: string }) => Promise<{ state: string }>;
        };
      }
    ).permissions;
    if (!perms?.query) return "unsupported";
    // The 'camera' descriptor is not in every browser's PermissionName union —
    // querying it can throw (TypeError) where unsupported; treat that as
    // 'unsupported' rather than an error.
    const status = await perms.query({ name: "camera" });
    if (
      status.state === "granted" ||
      status.state === "denied" ||
      status.state === "prompt"
    ) {
      return status.state;
    }
    return "unsupported";
  } catch {
    return "unsupported";
  }
}

// 2026-08-01 — camera constraint calls are FIRE-AND-FORGET PROMISES.
//
// Health reported these as unhandled JS errors on /worker/scan over 24h:
//     "The associated Track is in an invalid state"  x16
//     "Unsupported focusMode."                        x5
//
// Every call site looked guarded:
//     try { void track.applyConstraints({...}); } catch { /* best-effort */ }
// but applyConstraints() returns a Promise. try/catch only sees a SYNCHRONOUS
// throw, so the catch block could never fire for these — the rejection escaped
// as an unhandled rejection and landed in the error feed. The guards were
// decorative.
//
// Both messages are normal on real hardware: focusMode is unsupported on many
// lenses (iOS Safari especially), and the track goes "invalid" whenever the
// camera is torn down while a constraint call is still in flight — switching
// modes, backgrounding the tab, ending the scan. They are not bugs to fix,
// they are conditions to absorb. Each call now carries .catch() so they stay
// best-effort in fact, not just in comment.

export default function WorkerScanPage() {
  const t = useT();
  const [params] = useSearchParams();
  const [input, setInput] = useState("");
  const [result, setResult] = useState<Result>({ kind: "idle" });
  const [loading, setLoading] = useState(false);

  // Live camera path — opens a fullscreen overlay with a <video> element
  // showing the rear camera. A RAF loop grabs frames into a hidden canvas
  // and feeds the pixels to jsQR. On a decode hit we stop the stream and
  // auto-submit. If getUserMedia rejects (HTTPS required, permission
  // denied, no camera) we show a message and the user can still use the
  // Take photo / Upload fallbacks.
  const [liveScanning, setLiveScanning] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  // Whether the lens exposes a zoom range (iOS Safari often doesn't) — gates the
  // zoom-reset button so it never shows as a dead no-op control.
  const [zoomSupported, setZoomSupported] = useState(false);
  // Scan mode (Wei Siang 2026-06-16): the square QR reticle framed 2-3 of the
  // schedule's stacked Code 128 rows at once and couldn't lock onto any. A
  // dedicated "barcode" mode draws a WIDE, short reticle and decodes ONLY the
  // code centred in that horizontal band — so the worker aims at one barcode and
  // the other rows are ignored. "qr" mode keeps the square full-frame behaviour.
  const [scanMode, setScanMode] = useState<"qr" | "barcode">("qr");
  // Barcode mode is tap-to-scan (owner 2026-06-27): the live loop only DETECTS a
  // barcode in view and flips this true → the aim frame turns blue ("ready, tap
  // it"); the actual scan happens on the worker's tap (tapScanBarcode). True only
  // while a barcode is framed; reset on stop / mode switch so it never lingers.
  const [barcodeSeen, setBarcodeSeen] = useState(false);
  // Nothing read for a while, or a tap that missed: say what helps.
  const [stuck, setStuck] = useState(false);
  // The last picture before the camera was paused, shown behind the result.
  const [freezeFrame, setFreezeFrame] = useState("");
  const manualRef = useRef<HTMLInputElement>(null);
  // Zoom and torch belong to one opened camera: a resume keeps them.
  const zoomKeptRef = useRef<{ stream: MediaStream; mode: string } | null>(null);
  const autoTorchDoneRef = useRef(false);
  // Times of one scan, for the health page (fe_perf).
  const perfRef = useRef({ camAt: 0, hitAt: 0, lookupMs: 0, tapAt: 0 });
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const scanCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // ZXing decoder for the fallback path (iOS Safari / no BarcodeDetector).
  // jsQR reads QR only; ZXing reads QR + Code 128. Loaded lazily (dynamic
  // import, scoped to this route) the first time a camera/upload scan runs;
  // until ready the ref is null and jsQR carries QR. The ref holds a closure
  // that turns an ImageData into the decoded text (or null) so no ZXing types
  // leak into the hot tick loop.
  const zxingRef = useRef<
    ((img: ImageData) => { text: string; cy: number } | null) | null
  >(null);
  const zxingLoadingRef = useRef<Promise<void> | null>(null);
  // Lens zoom state lifted to refs so a tap-to-reset control (outside the scan
  // loop) can zoom back out — the QR auto-zoom-on-fail would otherwise leave the
  // worker stuck zoomed in with no way back (Wei Siang 2026-06-17).
  const zoomTrackRef = useRef<MediaStreamTrack | null>(null);
  const zoomRangeRef = useRef<{ min: number; max: number } | null>(null);
  const curZoomRef = useRef(0);
  // Set true when the worker taps zoom-out, so the auto-zoom-on-fail loop stops
  // yanking the lens back in (without this the reset wasn't durable — it re-zoomed
  // within ~1.1s). Reset to false at the start of each scan session.
  const autoZoomSuppressedRef = useRef(false);
  const ensureZxing = useCallback((): Promise<void> => {
    if (zxingRef.current) return Promise.resolve();
    if (zxingLoadingRef.current) return zxingLoadingRef.current;
    zxingLoadingRef.current = import("@zxing/library")
      .then((zx) => {
        const reader = new zx.MultiFormatReader();
        const hints = new Map<number, unknown>();
        // Enable QR + a spread of common 1D symbologies (owner 2026-06-27: catch
        // codes from any angle / position). CODE_128 is our schedule barcode; the
        // rest (CODE_39 / EAN / UPC / ITF) cost little extra under TRY_HARDER and
        // let an off-the-shelf product barcode also resolve. The downstream lookup
        // still guards on a real WIP/PO, so an unrecognised symbology → Not Found.
        hints.set(zx.DecodeHintType.POSSIBLE_FORMATS, [
          zx.BarcodeFormat.QR_CODE,
          zx.BarcodeFormat.CODE_128,
          zx.BarcodeFormat.CODE_39,
          zx.BarcodeFormat.EAN_13,
          zx.BarcodeFormat.EAN_8,
          zx.BarcodeFormat.UPC_A,
          zx.BarcodeFormat.UPC_E,
          zx.BarcodeFormat.ITF,
        ]);
        // TRY_HARDER spends more cycles per frame to catch faint / angled codes —
        // the core sensitivity lever. ALSO_INVERTED reads light-on-dark prints.
        hints.set(zx.DecodeHintType.TRY_HARDER, true);
        try {
          // ALSO_INVERTED isn't in every @zxing build's enum TYPINGS — reading
          // it as a direct member was a TS2339 compile error on CI's pinned
          // @zxing (local had it, so it slipped through) and FAILED THE DEPLOY.
          // Read via an index cast so it compiles on any version, and skip at
          // runtime when the value is absent.
          const dhtAny = zx.DecodeHintType as unknown as Record<string, number>;
          if (dhtAny.ALSO_INVERTED != null) {
            (hints as unknown as Map<number, boolean>).set(
              dhtAny.ALSO_INVERTED,
              true,
            );
          }
        } catch {
          /* older @zxing without ALSO_INVERTED — TRY_HARDER still applies */
        }
        reader.setHints(hints);
        zxingRef.current = (img: ImageData) => {
          // RGBA → BT.601 luma (RGBLuminanceSource wants precomputed luminance
          // for a Uint8ClampedArray, not RGBA).
          const { data, width, height } = img;
          const gray = new Uint8ClampedArray(width * height);
          for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
            gray[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
          }
          try {
            const res = reader.decodeWithState(
              new zx.BinaryBitmap(
                new zx.HybridBinarizer(
                  new zx.RGBLuminanceSource(gray, width, height),
                ),
              ),
            );
            if (!res) return null;
            // Vertical centre of the decoded code (normalised 0..1) from its
            // result points. NOTE: considerHit no longer gates on this — barcode
            // fires INSTANTLY like QR (2026-06-18). cy is kept only for signature
            // parity / a possible future nearest-centre SELECTION tie-break. It
            // must NEVER be used to REJECT a decode — a cy/band reject was the
            // "扫不到" regression. No points → 0.5.
            let cy = 0.5;
            try {
              const pts = res.getResultPoints?.() ?? [];
              if (pts.length) {
                let sum = 0;
                for (const p of pts) sum += p.getY();
                cy = sum / pts.length / height;
              }
            } catch {
              cy = 0.5;
            }
            return { text: res.getText(), cy };
          } catch {
            return null; // NotFoundException — no code in this frame
          }
        };
      })
      .catch(() => {
        // Load failed — leave jsQR (QR-only) as the fallback; retry next call.
        zxingLoadingRef.current = null;
      });
    return zxingLoadingRef.current;
  }, []);

  // Tap-to-reset zoom: the QR auto-zoom can leave the lens zoomed in with no way
  // back out; this returns it to the widest setting (Wei Siang 2026-06-17:
  // "QR auto zoom 了不能 zoom 回来小").
  const resetZoom = useCallback(() => {
    const track = zoomTrackRef.current;
    const range = zoomRangeRef.current;
    if (!track || !range) return;
    curZoomRef.current = range.min;
    autoZoomSuppressedRef.current = true; // durable — stop auto-zoom re-escalating
    try {
      void track.applyConstraints({
        advanced: [{ zoom: range.min } as unknown as MediaTrackConstraintSet],
      }).catch(() => {
          /* best-effort — a rejected applyConstraints (Unsupported
             focusMode, Track in an invalid state) must not surface as
             an unhandled rejection; see the header note. */
        });
    } catch {
      /* best-effort */
    }
  }, []);

  // Photos taken during the shift, picked all at once: read one after the other.
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const [decoding, setDecoding] = useState(false);
  const [queue, setQueue] = useState<File[]>([]);
  const [batchTotal, setBatchTotal] = useState(0); // "2 of 5"
  const [batchIndex, setBatchIndex] = useState(0);
  const advanceRef = useRef(0);

  const navigate = useNavigate();
  const { today, loadToday } = useToday();
  const stockIn = useStockIn(t, useCallback(() => setResult({ kind: "notice", notice: notFoundNotice(t, "sticker") }), [t]));
  const { open: openRack, isOpen: rackIsOpen, add: addToRack, tell: tellRack } = stockIn;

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

  // ---------- what a code means ----------

  // Told by the lookup, so no second request. Unset = ask /current-dept.
  const phoneDayRef = useRef<PhoneDay | undefined>(undefined);
  // The sticker that has to wait for a department QR.
  const heldRef = useRef("");
  // Each lookup on the page has a number: after Cancel its answer is dropped.
  const turnRef = useRef(0);
  const decodeRef = useRef<(raw: string) => void>(() => {});

  const findMatches = useCallback(async (term: string, dept?: string, exact?: boolean): Promise<WipOption[]> => {
    const { cards, day } = await findCards(workerFetch, term, dept, exact);
    if (day.currentDept !== undefined) phoneDayRef.current = day;
    return cards;
  }, []);

  // Owner 2026-06-26: a worker finishes cards of the department they are in now;
  // after punch-out, of the departments they worked in that day (2026-12-26). If
  // this cannot be asked the scan goes on: the server decides on Complete.
  //
  // `shared` = a Sew / Upholstery sticker. It completes the half of the person's
  // own section (the server says which), so after punch-out that half must be one
  // of the day. While they are punched in any department scan will do for the
  // compartment sticker; the "old" whole-item one is checked as sewing.
  const notYours = useCallback(
    async (cardDept: string, shared?: "compartment" | "old"): Promise<Notice | null> => {
      try {
        let day = phoneDayRef.current;
        if (day === undefined) {
          const res = await workerFetch("/api/worker/current-dept");
          if (!res.ok) return null;
          day = readPhoneDay(((await res.json().catch(() => null)) as { data?: unknown } | null)?.data);
        }
        let dept = cardDept;
        if (shared && day.okDepts) dept = day.sharedDept ?? dept;
        else if (shared === "compartment") dept = "";
        return wrongDept(t, day, dept);
      } catch {
        return null;
      }
    },
    [t],
  );

  // A sticker that was found: ready for Complete, or the reason it does not count.
  // It stays on the screen until the worker taps: a bare scan that completed by
  // itself was too easy to set off (owner 2026-06-04).
  const offer = useCallback(
    async (hit: ScanHit, show: (r: Result) => void, shared?: "compartment" | "old") => {
      const { order, jobCard, piece, outsource, wholeCard } = hit;
      // A sticker of one piece asks about that piece only: the card's own names
      // belong to the other pieces too.
      const slot = piece ? jobCard.piecePics?.find((p) => p.pieceNo === piece.pieceNo) : jobCard;
      const notice =
        stoppedNotice(t, order, jobCard) ??
        (await notYours(jobCard.departmentCode, shared)) ??
        nothingLeft(t, jobCard, slot, { workerId, piece, outsource, wholeCard });
      show(notice ? { kind: "notice", notice, hit, raw: hit.raw } : { kind: "lookup", ...hit });
    },
    [notYours, t, workerId],
  );

  // One code, from the camera, a photo, the keyboard or a link. "Scan many" takes
  // the answer itself (`out`); otherwise it goes on the page.
  const showOnPage = setResult;
  const handleDecoded = useCallback(
    async (raw: string, out?: (r: Result) => void, typed = false) => {
      const turn = out ? 0 : ++turnRef.current;
      const mine = () => !!out || turn === turnRef.current;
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

        // Stock in to a rack: its QR opens the list, packing stickers and loose
        // items are added to it. Anything else keeps its normal meaning, also with
        // the list open: a forgotten Exit must not swallow a department scan or a
        // Complete (audit C1, 2026-06-17).
        const rackId = parseRackQr(code);
        if (rackId) return openRack(rackId);
        const parsed = parseStickerData(code);
        const loose = parseItemQr(code);
        if (rackIsOpen()) {
          if (loose) {
            const productCode = loose.code || loose.name;
            return addToRack({ key: `loose:${productCode}`, name: loose.name, productCode });
          }
          if (parsed && /^FG-/i.test(parsed.opId ?? "")) {
            const order = (await findMatches(parsed.poNo).catch((e: unknown) => {
              tellRack(lostNotice(t, whyLost(e)).title);
              return null;
            }));
            if (!order) return;
            const at = order[0]?.order;
            if (!at) return tellRack(fill(t("scan.stockInUnknown"), { x: parsed.poNo }));
            return addToRack({ key: at.id, poId: at.id, orderNo: at.poNo, name: at.productName || at.productCode, productCode: at.productCode });
          }
        }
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
            success?: boolean; error?: string; okDepts?: string[];
            data?: { departmentName?: string; category?: string | null; time?: string; deptDay?: DeptDay | null };
          };
          if (!j.success || !j.data) {
            return setResult({ kind: "notice", notice: refusalNotice(t, { code: j.error, error: j.error, okDepts: j.okDepts }) });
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
            return await offer({ ...card, piece, wipKey: card.jobCard.wipKey || parsed.wipKey, raw }, setResult, "compartment");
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
        if (matches.length === 1) return await offer({ ...matches[0], piece, raw }, setResult, whole === "FAB_SEW" ? "old" : undefined);
        // Several pieces under one number: theirs first, finished ones last.
        const theirs = day()?.okDepts ?? [day()?.currentDept ?? ""];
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
    [findMatches, offer, showOnPage, t, isSewWorker, isUphWorker, openRack, rackIsOpen, addToRack, tellRack],
  );
  useEffect(() => {
    decodeRef.current = (raw) => void handleDecoded(raw);
  }, [handleDecoded]);

  // A typed number goes the same way: order number, job card, or the number under
  // a schedule or production order barcode.
  const doLookup = () => {
    const term = input.trim();
    if (!term) return;
    // An open rack has its own list on the page: the box is ready for the next number.
    if (parseRackQr(term) || rackIsOpen()) setInput("");
    void handleDecoded(term, undefined, true);
  };

  const {
    batchMode, batchModeRef, batch, waiting, batchSending, batchError, toast, setToast, addToBatchRef,
    keepSticker, forgetSticker, queueLine, toggleMany, moreMany, removeLine, closeBatch, sendList,
  } = useScanBatch({ handleDecoded, t, workerId, singleOnly: (raw) => !!parseRackQr(raw) || rackIsOpen() });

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
      void handleDecoded(window.location.href);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- Live camera scan ----------

  const stopLiveScan = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      try { videoRef.current.srcObject = null; } catch { /* */ }
    }
    setLiveScanning(false);
    setTorchOn(false);
    setBarcodeSeen(false);
    setTorchSupported(false);
    setFreezeFrame("");
  }, []);

  // After a hit: the overlay goes, the camera stays open for the next sticker.
  // It is closed by X, by leaving the page and when the app goes to background.
  const pauseLiveScan = useCallback(() => {
    const v = videoRef.current;
    if (v && v.videoWidth > 0) {
      try {
        const still = document.createElement("canvas");
        still.width = 320;
        still.height = Math.round((320 * v.videoHeight) / v.videoWidth);
        still.getContext("2d")?.drawImage(v, 0, 0, still.width, still.height);
        setFreezeFrame(still.toDataURL("image/jpeg", 0.6));
      } catch {
        /* the still picture is decoration */
      }
    }
    setLiveScanning(false);
    setBarcodeSeen(false);
  }, []);
  useEffect(() => {
    const onHide = () => {
      if (document.hidden) stopLiveScan();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [stopLiveScan]);

  // A decode from the camera: into the list, or to the result card at once.
  const deliverHit = useCallback(
    (data: string): Promise<void> => {
      if (batchModeRef.current) return addToBatchRef.current(data);
      perfRef.current.hitAt = performance.now();
      forgetSticker(data); // kept again if the lookup finds no line
      // eslint-disable-next-line no-restricted-syntax -- lets the cyan flash show while the lookup already runs
      window.setTimeout(pauseLiveScan, 250);
      return handleDecoded(data);
    },
    [pauseLiveScan, handleDecoded, batchModeRef, addToBatchRef, forgetSticker],
  );

  // Torch / flashlight toggle. A dim warehouse / loading bay is a top cause of a
  // Code 128 "scan 不到" — the camera can't resolve the thin bars without light.
  // Best-effort: only Android Chrome exposes `torch` via applyConstraints (iOS
  // Safari doesn't), so the button only renders when getCapabilities() reports
  // it (see the camera-init block) and a failed toggle is swallowed.
  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks?.()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as unknown as MediaTrackConstraintSet],
      });
      setTorchOn(next);
      autoTorchDoneRef.current = true; // the worker's choice stands
    } catch {
      /* torch is best-effort — never break the scan over it */
    }
  }, [torchOn]);

  const startLiveScan = useCallback(async () => {
    // Can't start twice — and don't redundantly re-acquire. If a live stream is
    // already held (the scanner is open, or a previous open didn't fully tear
    // down), reuse it instead of calling getUserMedia again. A second
    // getUserMedia is the redundant request that some browsers surface as a
    // fresh permission churn, so we avoid it whenever we still own a stream.
    if (liveScanning) return;
    perfRef.current.camAt = performance.now();
    primeBeep();
    setFreezeFrame("");
    setToast("");
    setStuck(false);
    setResult({ kind: "idle" });
    if (streamRef.current && streamRef.current.getVideoTracks().some((tr) => tr.readyState === "live")) {
      setLiveScanning(true);
      return;
    }
    // Passive pre-check: if the Permissions API says the camera is already
    // granted, getUserMedia below resolves WITHOUT a prompt — we still must
    // call it to obtain the stream, but we know not to expect (or explain) a
    // prompt. A 'denied' result means getUserMedia will reject instantly with
    // NotAllowedError (no prompt either) — handled by the catch below. We do
    // NOT branch behaviour on the result (getUserMedia is required regardless);
    // the probe just keeps the flow honest and avoids any prompt-explanation UX
    // firing when the grant already exists. Unsupported (iOS Safari) → fall
    // through unchanged.
    void probeCameraState();
    try {
      // Prefer the rear camera. Ask for a sharp feed (1080p) — small or
      // arm's-length QR stickers need the extra detail to lock on. The
      // native detector handles full-res fine, and the jsQR fallback
      // downscales from a sharper source than before.
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          // 1440p soft "ideal" — the browser gives the closest the lens supports
          // (falls back to 1080p on older phones, never fails). More pixels let
          // both decode paths resolve a small / far / angled sticker QR (owner
          // 2026-07-03, mirrors the rack-scan sensitivity fix).
          width: { ideal: 2560 },
          height: { ideal: 1440 },
        },
        audio: false,
      });
      streamRef.current = stream;
      autoTorchDoneRef.current = false;
      // Best-effort: ask the camera for continuous autofocus. A big reason a
      // QR "won't scan" is the lens sitting at a fixed focus so the sticker
      // stays blurry — continuous AF keeps it sharp as the worker moves the
      // phone. Silently ignored on hardware/browsers that don't expose it.
      try {
        const track = stream.getVideoTracks()[0];
        const caps = track?.getCapabilities?.() as
          | (MediaTrackCapabilities & {
              focusMode?: string[];
              torch?: boolean;
            })
          | undefined;
        if (caps?.focusMode && caps.focusMode.includes("continuous")) {
          await track.applyConstraints({
            advanced: [
              { focusMode: "continuous" } as unknown as MediaTrackConstraintSet,
            ],
          });
        }
        // Surface the torch button only when this lens actually supports it.
        setTorchSupported(!!caps?.torch);
      } catch {
        /* focus tuning is a nicety, never block the scan on it */
      }
      setLiveScanning(true);
      // Video element attach + RAF loop happens in the effect below.
    } catch (e) {
      // Tell a PERMISSION block apart from no-camera/HTTPS problems. After a
      // hard "Block" the browser remembers and getUserMedia rejects instantly
      // WITHOUT showing the prompt again — no code can force it back, so the
      // only fix is the worker unblocking it at the address bar. (A dismissed
      // prompt stays "ask": every new tap on Scan QR re-prompts — that part
      // already works.) Everything else keeps the generic message + the
      // Take photo / Upload photo fallbacks.
      const name = e instanceof DOMException ? e.name : "";
      setResult({
        kind: "notice",
        notice: cameraNotice(t, name === "NotAllowedError" || name === "SecurityError"),
        again: () => cameraRef.current(),
      });
    }
  }, [liveScanning, t, setToast]);
  // "Try again" after the camera was refused.
  const cameraRef = useRef<() => void>(() => {});
  useEffect(() => {
    cameraRef.current = () => void startLiveScan();
  }, [startLiveScan]);

  // When liveScanning flips on, wire the stream into the <video> and
  // start the per-frame jsQR loop. Cleanup on flip-off / unmount.
  useEffect(() => {
    if (!liveScanning) return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return;
    video.srcObject = stream;
    video.setAttribute("playsinline", "true"); // iOS: no fullscreen hijack
    video.muted = true;
    video.play().catch(() => {});

    // Shared offscreen canvas — cheaper than allocating on every tick.
    if (!scanCanvasRef.current) {
      scanCanvasRef.current = document.createElement("canvas");
    }
    const canvas = scanCanvasRef.current;

    // Primary path: the phone's native, hardware-accelerated QR detector
    // (Android Chrome). It reads small / angled / slightly-blurred stickers
    // straight off the live <video> — the cases where jsQR struggles. We
    // fall back to jsQR (iOS Safari, older browsers) when it's absent, or
    // mid-session if a device exposes it but throws on detect.
    let nativeDetector: BarcodeDetectorLike | null = null;
    if (typeof window !== "undefined" && window.BarcodeDetector) {
      try {
        // Read the square QR plus a spread of common 1D symbologies (owner
        // 2026-06-27 sensitivity ask). code_128 is the Production-Schedule
        // barcode; the rest let any off-the-shelf product barcode resolve too.
        // On Android Chrome this is the fast hardware path for all of them.
        nativeDetector = new window.BarcodeDetector({
          formats: [
            "qr_code",
            "code_128",
            "code_39",
            "ean_13",
            "ean_8",
            "upc_a",
            "upc_e",
            "itf",
          ],
        });
      } catch {
        // A device that rejects the wider list still gets QR + Code 128; failing
        // that, QR only. Anything missing falls to the ZXing path below.
        try {
          nativeDetector = new window.BarcodeDetector({
            formats: ["qr_code", "code_128"],
          });
        } catch {
          try {
            nativeDetector = new window.BarcodeDetector({
              formats: ["qr_code"],
            });
          } catch {
            nativeDetector = null;
          }
        }
      }
    }
    // iOS Safari / older browsers have no BarcodeDetector. jsQR reads QR only,
    // so kick off the ZXing loader (reads QR + Code 128) for the fallback path.
    void ensureZxing();
    if (!nativeDetector) void loadJsQR();

    let stopped = false;
    let lastDecode = 0;
    // Native detect is cheap → scan more often (~16/s); jsQR is heavier (~11/s).
    const THROTTLE_MS = nativeDetector ? 60 : 90;

    // Adaptive zoom-on-fail (Wei Siang 2026-06-15: auto-zoom for dense codes).
    // Read the lens zoom range ONCE. Easy codes decode in the first ~1.8s at the
    // default zoom and never trigger this; only a code the worker has been
    // pointing at with no luck — a small / dense Code 128 — escalates the zoom so
    // it fills more of the frame. Capped at 60% of the range so it never tunnels
    // in so far that framing becomes impossible, and it resets every scan session
    // (a fresh getUserMedia starts at default zoom). Best-effort: silently off
    // where the platform doesn't expose zoom (most desktops / some phones).
    const zoomTrack = stream.getVideoTracks?.()[0] ?? null;
    zoomTrackRef.current = zoomTrack;
    let zoomRange: { min: number; max: number } | null = null;
    let lastZoomAt = 0;
    // Focus-pulse state (owner 2026-06-27): held perfectly still, the lens stops
    // re-hunting and the frame stays soft → nothing decodes (the "只有动的时候才
    //扫到"). We periodically nudge autofocus to mimic that movement.
    let lastFocusPulseAt = 0;
    let focusPulseDir = 1;
    try {
      const zc = (
        zoomTrack?.getCapabilities?.() as
          | (MediaTrackCapabilities & { zoom?: { min?: number; max?: number } })
          | undefined
      )?.zoom;
      if (
        zc &&
        typeof zc.min === "number" &&
        typeof zc.max === "number" &&
        zc.max > zc.min
      ) {
        zoomRange = { min: zc.min, max: zc.max };
      }
    } catch {
      zoomRange = null;
    }
    zoomRangeRef.current = zoomRange;
    const resumed = zoomKeptRef.current?.stream === stream && zoomKeptRef.current.mode === scanMode;
    zoomKeptRef.current = { stream, mode: scanMode };
    if (!resumed) {
      curZoomRef.current = zoomRange ? zoomRange.min : 0;
      autoZoomSuppressedRef.current = false;
    }
    setZoomSupported(!!zoomRange);
    const scanStartedAt = performance.now();
    // Reset the lens to its widest on every (re)start so toggling modes doesn't
    // inherit the previous mode's zoom — a zoomed-in lens crops a wide barcode.
    if (!resumed && zoomRange && zoomTrack) {
      try {
        void zoomTrack.applyConstraints({
          advanced: [{ zoom: zoomRange.min } as unknown as MediaTrackConstraintSet],
        }).catch(() => {
          /* best-effort — a rejected applyConstraints (Unsupported
             focusMode, Track in an invalid state) must not surface as
             an unhandled rejection; see the header note. */
        });
      } catch {
        /* best-effort */
      }
    }

    const gate = createHitGate(scanStartedAt);
    /** True = this camera session is over (single scan). */
    const onHit = (data: string): boolean => {
      if (stopped || !data) return false;
      const now = performance.now();
      const many = batchModeRef.current;
      if (!many) stopped = true;
      else if (!gate.takeNext(data, now)) return false;
      gate.taken(now);
      setStuck(false);
      scanFeedback();
      if (gate.decodeMs(now)) reportPerf("scan_decode_ms", gate.decodeMs(now));
      // Cyan confirm flash so QR matches the barcode tap feedback (owner
      // 2026-06-18). QR has no tap point, so centre the ring on the video.
      const v = videoRef.current;
      if (v && v.clientWidth > 0) {
        setTapFx({ x: v.clientWidth / 2, y: v.clientHeight / 2, state: "hit" });
      }
      void deliverHit(data).finally(() => gate.release(performance.now()));
      return !many;
    };

    // Barcode = TAP-TO-PICK (owner 2026-06-18). The printed schedule stacks 3-4
    // Code 128s ~1cm apart, ALL near frame centre — so NO automatic rule can win:
    // instant-fire grabbed a NEIGHBOUR before the worker aimed, and any hold never
    // completed because the nearest-centre winner FLICKERS between the stacked rows
    // (→ "完全没有反应"). Both poles are unwinnable for AUTO selection on a dense
    // stack. So barcode mode does NOT auto-fire from this loop at all: the worker
    // TAPS the exact row he wants and `tapScanBarcode` decodes a FULL-WIDTH band
    // around the tap (one-shot — a thin band on a deliberate tap can NEVER cause
    // the continuous "扫不到" an always-on crop did; a miss just buzzes for a
    // re-tap). The loop below still decodes but considerHit ignores it in barcode
    // mode. QR mode is unchanged: one sticker in view → fire on first decode.
    // See [[project_hookka_barcode_roi]].
    // Owner 2026-06-27: barcode scanning must be MORE sensitive — auto-fire on
    // the full-frame decode (off-centre / angled / left-right-diagonal codes
    // included), with the SAME cyan/red ring feedback as QR. The loop already
    // decodes the FULL frame and, in barcode mode, picks the SINGLE code nearest
    // the frame centre (a SELECTION that biases toward the row the worker aimed
    // at without ever rejecting). So auto-fire now flows through for BOTH modes;
    // tap-to-pick (tapScanBarcode) remains as a deliberate disambiguation for a
    // dense stacked schedule. The nearest-centre selection upstream keeps a lone
    // barcode reliably caught while still favouring the aimed row when several
    // are visible.
    // QR + barcode: instant, full-frame, nearest-centre selected.
    const considerHit = (data: string): boolean => onHit(data);

    const tick = async () => {
      if (stopped) return;
      const now = performance.now();
      if (
        now - lastDecode >= THROTTLE_MS &&
        video.videoWidth > 0 &&
        video.readyState >= 2
      ) {
        lastDecode = now;
        if (gate.firstFrame(now)) {
          reportPerf("scan_cam_ms", now - perfRef.current.camAt);
        }
        if (gate.idleMs(now) > 7000) setStuck(true);
        // Nothing for 3 s: light on (where the lens has one), once per camera.
        if (!autoTorchDoneRef.current && gate.idleMs(now) > 3000) {
          autoTorchDoneRef.current = true;
          const caps = zoomTrack?.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
          if (caps?.torch && zoomTrack) {
            void zoomTrack
              .applyConstraints({ advanced: [{ torch: true } as unknown as MediaTrackConstraintSet] })
              .then(() => setTorchOn(true))
              .catch(() => {
                /* torch is best-effort */
              });
          }
        }
        if (nativeDetector) {
          try {
            const codes = await nativeDetector.detect(video);
            if (stopped) return;
            if (scanMode === "barcode") {
              // Owner 2026-06-27: DO NOT auto-fire in barcode mode. A stacked
              // schedule shows 3-4 barcodes in one frame and auto-picking the
              // nearest-centre code grabbed the WRONG row ("它会随便检测"). Instead
              // we only DETECT whether a (non-QR) barcode is in view → the overlay
              // turns its aim frame BLUE ("显蓝色") so the worker knows it's ready,
              // and he TAPS the exact row he wants (tapScanBarcode decodes the
              // tapped row) to actually scan it. No fire here.
              let seen = false;
              for (const c of codes) {
                if (!c.rawValue) continue;
                const fmt = (c as { format?: string }).format;
                if (fmt && fmt === "qr_code") continue; // QR mode owns QR
                seen = true;
                break;
              }
              setBarcodeSeen(seen);
              // fall through to reschedule (no fire, no zoom in barcode mode)
            } else {
              // Two stickers side by side: the one the phone points at.
              const aimed = nearestToCentre(codes, video.videoWidth, video.videoHeight);
              if (aimed && considerHit(aimed)) return;
            }
          } catch {
            // Exposed but flaky — drop to jsQR for the rest of the session.
            nativeDetector = null;
            void loadJsQR();
          }
        } else {
          if (!jsqr.read) void loadJsQR(); // a failed download must not leave jsQR out
          const vw = video.videoWidth;
          const vh = video.videoHeight;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            if (scanMode === "barcode") {
              // Decode the FULL frame — exactly like QR mode, which reads this
              // same Code 128 fine. A cropped band is what kept breaking barcode
              // mode ("扫不到"); the stable-hold (considerHit) is what lets the
              // worker aim, so no crop is needed. ~1280px working width keeps the
              // Code 128 bars sharp. ZXing is the sole Code 128 decoder on iOS.
              const s = Math.min(1, 1280 / Math.max(vw, vh));
              const cw = Math.max(1, Math.round(vw * s));
              const ch = Math.max(1, Math.round(vh * s));
              canvas.width = cw;
              canvas.height = ch;
              ctx.drawImage(video, 0, 0, cw, ch);
              let imageData: ImageData | null = null;
              try {
                imageData = ctx.getImageData(0, 0, cw, ch);
              } catch {
                imageData = null;
              }
              // jsQR is QR-only — ZXing is the SOLE Code 128 decoder on iOS. If it
              // hasn't loaded yet (cold start) or its chunk 404'd after a redeploy,
              // keep (re)kicking the import so barcode mode self-heals instead of
              // staying silently dead.
              const zxDecode = zxingRef.current;
              if (!zxDecode) {
                void ensureZxing();
              } else if (imageData) {
                const zx = zxDecode(imageData);
                // Owner 2026-06-27: detect-only, NO auto-fire (see native path).
                // A decoded barcode in view → blue "tap to scan" cue; the worker
                // taps the row he wants (tapScanBarcode) to scan it. iOS has no
                // bbox/centre selection so auto-pick would be a coin-flip among a
                // stacked list — exactly what tap-to-pick avoids.
                setBarcodeSeen(!!zx);
              }
            } else {
              // QR mode: full frame, jsQR first then ZXing (reads QR + Code 128).
              // Decode at 1440px (was 960) so a small / far / angled sticker QR
              // keeps enough module detail for the finder patterns to resolve.
              const scale = Math.min(1, 1440 / Math.max(vw, vh));
              const cw = Math.max(1, Math.round(vw * scale));
              const ch = Math.max(1, Math.round(vh * scale));
              canvas.width = cw;
              canvas.height = ch;
              ctx.drawImage(video, 0, 0, cw, ch);
              let imageData: ImageData | null = null;
              try {
                imageData = ctx.getImageData(0, 0, cw, ch);
              } catch {
                // CORS-tainted canvas — shouldn't happen with local video,
                // but guard anyway so the loop doesn't die.
                imageData = null;
              }
              if (imageData) {
                // attemptBoth also reads inverted (light-on-dark) prints; the
                // small extra cost is worth the higher hit rate on a phone.
                const code = readQr(imageData.data, cw, ch, {
                  inversionAttempts: "attemptBoth",
                });
                if (code && code.data && considerHit(code.data)) return;
                // jsQR is QR-only — ZXing adds Code 128 (and QR) on the fallback
                // path (iOS/older browsers). Loaded lazily; null until ready.
                const zxDecode = zxingRef.current;
                if (zxDecode) {
                  const zx = zxDecode(imageData);
                  // QR mode: instant, no aim box
                  if (zx && onHit(zx.text)) return;
                }
              }
            }
          }
        }
      }
      // Adaptive zoom-on-fail — QR mode ONLY. Zoom crops a wide barcode's ends,
      // so barcode mode never zooms (the worker fills the band by moving closer).
      // Gentler than before (Wei Siang 2026-06-16: "zoom 过头了"): caps at 35% of
      // range and steps 12%, so it nudges a small QR into focus without tunnelling
      // past the code. Time-guarded so an easy code (decoded in the first ~1.8s)
      // never zooms.
      if (
        scanMode === "qr" &&
        !autoZoomSuppressedRef.current &&
        zoomRange &&
        zoomTrack &&
        gate.idleMs(now) > 1800 &&
        now - lastZoomAt > 1100
      ) {
        const cap = zoomRange.min + (zoomRange.max - zoomRange.min) * 0.35;
        if (curZoomRef.current < cap) {
          lastZoomAt = now;
          curZoomRef.current = Math.min(
            cap,
            curZoomRef.current + (zoomRange.max - zoomRange.min) * 0.12,
          );
          try {
            void zoomTrack.applyConstraints({
              advanced: [{ zoom: curZoomRef.current } as unknown as MediaTrackConstraintSet],
            }).catch(() => {
          /* best-effort — a rejected applyConstraints (Unsupported
             focusMode, Track in an invalid state) must not surface as
             an unhandled rejection; see the header note. */
        });
          } catch {
            /* zoom is best-effort; never break the scan loop */
          }
        }
      }
      // Focus pulse — BOTH modes. After ~1.1s with no decode, give autofocus a
      // nudge so a perfectly-still phone still resolves the code (mimics the
      // movement that currently makes it work). A tiny zoom oscillation (±2% of
      // range around the current zoom, NOT stored so it never drifts/overshoots)
      // forces most lenses to re-focus; we also re-assert continuous AF. All
      // best-effort — silently no-ops where the lens exposes neither (then
      // tap-to-scan + the moving aim line are the fallback).
      if (now - lastDecode > 1100 && now - lastFocusPulseAt > 1100 && zoomTrack) {
        lastFocusPulseAt = now;
        if (zoomRange) {
          const span = (zoomRange.max - zoomRange.min) || 1;
          focusPulseDir = -focusPulseDir;
          const target = Math.min(
            zoomRange.max,
            Math.max(
              zoomRange.min,
              curZoomRef.current + focusPulseDir * span * 0.02,
            ),
          );
          try {
            void zoomTrack.applyConstraints({
              advanced: [{ zoom: target } as unknown as MediaTrackConstraintSet],
            }).catch(() => {
          /* best-effort — a rejected applyConstraints (Unsupported
             focusMode, Track in an invalid state) must not surface as
             an unhandled rejection; see the header note. */
        });
          } catch {
            /* zoom not exposed (iOS Safari often) — fall through to AF re-assert */
          }
        }
        try {
          void zoomTrack.applyConstraints({
            advanced: [
              { focusMode: "continuous" } as unknown as MediaTrackConstraintSet,
            ],
          }).catch(() => {
          /* best-effort — a rejected applyConstraints (Unsupported
             focusMode, Track in an invalid state) must not surface as
             an unhandled rejection; see the header note. */
        });
        } catch {
          /* focusMode not controllable — best-effort */
        }
      }
      rafRef.current = requestAnimationFrame(() => void tick());
    };
    rafRef.current = requestAnimationFrame(() => void tick());

    return () => {
      stopped = true;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    // scanMode in deps: toggling QR<->Barcode tears down + restarts THIS loop
    // (the stream persists — startLiveScan owns it), so the new mode's decode
    // path + reticle take effect immediately.
  }, [liveScanning, deliverHit, ensureZxing, scanMode, batchModeRef]);

  // Make sure we tear down the stream if the component unmounts mid-scan.
  useEffect(() => {
    return () => {
      stopLiveScan();
    };
  }, [stopLiveScan]);

  // The bottom-nav "Scan" tab deep-links here as /worker/scan?camera=1 so one
  // tap jumps straight to the live camera — no Scan QR button tap. Auto-open
  // the camera once on mount when that flag is present; a plain /worker/scan
  // visit (e.g. for manual entry) does NOT auto-open. startLiveScan owns its
  // permission/error handling, so a denied camera just surfaces the normal
  // error state rather than throwing.
  /* eslint-disable react-hooks/set-state-in-effect -- one-shot: auto-open the
     camera on mount when the nav tab deep-links with ?camera=1; startLiveScan's
     internal setState is intentional (same pattern as the ?op= hydrate above) */
  useEffect(() => {
    if (params.get("camera") === "1") {
      startLiveScan();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ---------- File-based decode (camera capture / gallery upload) ----------

  const decodeFromFile = useCallback(
    async (file: File) => {
      const turn = ++turnRef.current;
      const mine = () => turn === turnRef.current; // Cancel, or another scan, drops this photo
      setDecoding(true);
      setResult({ kind: "idle" });
      try {
        const bitmap = await new Promise<HTMLImageElement>((resolve, reject) => {
          const url = URL.createObjectURL(file);
          const img = new Image();
          img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
          img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("load")); };
          img.src = url;
        });
        // Down-scale huge camera photos so decoding stays fast on
        // low-end phones. 1280px on the long edge is plenty for QR.
        const MAX_DIM = 1280;
        const scale = Math.min(1, MAX_DIM / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas");
        ctx.drawImage(bitmap, 0, 0, w, h);
        const imageData = ctx.getImageData(0, 0, w, h);
        await loadJsQR();
        const code = readQr(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: "attemptBoth",
        });
        let decoded: string | null = code?.data || null;
        if (!decoded) {
          // jsQR is QR-only — try ZXing (QR + Code 128) for an uploaded
          // barcode photo (the Code 128 printed on the Production Schedule).
          await ensureZxing();
          // Uploaded photo: no aim box (single code per photo) — take the text.
          decoded = zxingRef.current?.(imageData)?.text ?? null;
        }
        if (!mine()) return;
        if (!decoded) return setResult({ kind: "notice", notice: noCodeNotice(t) });
        scanFeedback();
        setDecoding(false); // the lookup has its own "One moment"
        await handleDecoded(decoded);
      } catch {
        if (mine()) setResult({ kind: "notice", notice: noCodeNotice(t) });
      } finally {
        if (mine()) setDecoding(false);
      }
    },
    [handleDecoded, t, ensureZxing],
  );

  // Barcode TAP-TO-PICK: the worker taps the exact barcode row he wants on a
  // stacked schedule; we decode a FULL-WIDTH band (~22% height) around the tap so
  // ONLY that row is read (the rows above/below are excluded), then fire it. It is
  // a ONE-SHOT on the tap — a band that misses just buzzes for a re-tap, so it can
  // NEVER cause the continuous "扫不到" an always-on crop did (owner 2026-06-18).
  // Tap feedback (owner 2026-06-18: "完全不知道它能被点击，看起来完全没反应").
  // A ring blooms at the exact tap point so the worker SEES the tap registered;
  // it turns red if no bars sat on that row (a re-tap cue). PURELY VISUAL — it
  // never touches the decode band / ROI / coordinate mapping. {x,y} are px within
  // the video's overflow container (the video is inset-0, so its rect == it).
  const [tapFx, setTapFx] = useState<
    { x: number; y: number; state: "scan" | "hit" | "miss" } | null
  >(null);
  useEffect(() => {
    if (!tapFx) return;
    // "scan" stays up long enough to cover the tap-decode burst so the ring
    // doesn't vanish mid-scan; "hit" is a brief cyan confirm; "miss" lingers as a
    // re-tap cue.
    const ttl =
      tapFx.state === "scan" ? 1600 : tapFx.state === "hit" ? 500 : 850;
    // eslint-disable-next-line no-restricted-syntax -- one-shot auto-clear timer with proper effect cleanup; useTimeout would need a nullable-delay dance for the same result
    const id = window.setTimeout(() => setTapFx(null), ttl);
    return () => window.clearTimeout(id);
  }, [tapFx]);

  const tapScanBarcode = useCallback(
    async (e: React.PointerEvent<HTMLVideoElement>) => {
      // Works in BOTH modes (owner 2026-06-27): held-still auto-scan can't force
      // the lens to re-focus on iPhone Safari, so tap-to-scan is the reliable
      // path. Barcode = a band around the tapped row (stacked-list pick); QR =
      // the full frame. Either way the tap grabs a BURST of fresh frames and
      // decodes the sharpest, so the worker just aims and taps.
      const isQr = scanMode === "qr";
      const video = videoRef.current;
      if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;
      const rect = video.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      // Instant ACK at the tap point — shows BEFORE the (async) decode so the
      // worker always sees that his tap landed, even on a miss.
      setTapFx({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        state: "scan",
      });
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      // object-cover: the frame is scaled to COVER the element, overflow cropped +
      // centred. Map the tap's Y back to the intrinsic frame so the band lands on
      // the exact row the worker pointed at.
      const scale = Math.max(rect.width / vw, rect.height / vh);
      const offsetY = (vh * scale - rect.height) / 2;
      const intrinsicY = Math.min(
        Math.max(0, (e.clientY - rect.top + offsetY) / scale),
        vh,
      );
      // QR: decode the FULL frame. Barcode: a band around the tapped row so a
      // stacked list still picks the row the worker aimed at.
      const bandH = isQr ? vh : Math.max(48, Math.round(vh * 0.22));
      const bandTop = isQr
        ? 0
        : Math.min(
            Math.max(0, Math.round(intrinsicY - bandH / 2)),
            Math.max(0, vh - bandH),
          );
      // Cap the decode buffer width so a full-frame QR burst stays fast.
      const decScale = Math.min(1, 1280 / vw);
      const cw = Math.max(1, Math.round(vw * decScale));
      const ch = Math.max(1, Math.round(bandH * decScale));
      // A SEPARATE canvas (not the tick loop's scanCanvasRef) so the live decode
      // loop and this tap decode never race on the same buffer.
      const canvas = document.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      // Decode a BURST of fresh frames around the tap, not just one. A single
      // grabbed frame is often motion-blurred / mid-focus, so an aimed tap used
      // to MISS and the worker had to tap again and again (owner 2026-06-18:
      // "有点不敏感，点了好几次都点不到"). Re-grab the SAME band over ~1s of fresh
      // frames — first clean frame wins — which is exactly what makes live QR feel
      // instant. The band stays pinned to the tapped row, so this is still
      // tap-to-pick (never grabs a stacked neighbour).
      await ensureZxing();
      const zx = zxingRef.current;
      const detector =
        typeof window !== "undefined" && window.BarcodeDetector
          ? (() => {
              // Widen to common 1D symbologies (owner 2026-06-27); fall back
              // through narrower sets if a device rejects the full list.
              try {
                return new window.BarcodeDetector({
                  formats: [
                    "code_128",
                    "code_39",
                    "ean_13",
                    "ean_8",
                    "upc_a",
                    "upc_e",
                    "itf",
                    "qr_code",
                  ],
                });
              } catch {
                try {
                  return new window.BarcodeDetector({
                    formats: ["code_128", "qr_code"],
                  });
                } catch {
                  return null;
                }
              }
            })()
          : null;
      // A tap is what the worker does when the loop reads nothing: try every reader.
      if (isQr) await loadJsQR();
      const nextFrame = () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      let decoded: string | null = null;
      for (let attempt = 0; attempt < 32 && !decoded; attempt++) {
        if (video.videoWidth === 0) break; // camera closed mid-burst
        ctx.drawImage(video, 0, bandTop, vw, bandH, 0, 0, cw, ch);
        // Native first. Barcode: among codes in the band pick the one nearest the
        // band centre (the tapped row). QR: take the first code found.
        if (detector) {
          try {
            const codes = await detector.detect(canvas);
            let best: { v: string; d: number } | null = null;
            for (const c of codes) {
              if (!c.rawValue) continue;
              if (isQr) {
                best = { v: c.rawValue, d: 0 };
                break;
              }
              const bb = (
                c as { boundingBox?: { y: number; height: number } }
              ).boundingBox;
              const d = bb ? Math.abs(bb.y + bb.height / 2 - ch / 2) : 0;
              if (!best || d < best.d) best = { v: c.rawValue, d };
            }
            if (best) decoded = best.v;
          } catch {
            /* native flaky this frame → jsQR / ZXing */
          }
        }
        // jsQR (QR-only, reads inverted via attemptBoth) — the strongest QR
        // reader on iOS where there's no native detector.
        if (!decoded && isQr) {
          try {
            const img = ctx.getImageData(0, 0, cw, ch);
            const code = readQr(img.data, cw, ch, {
              inversionAttempts: "attemptBoth",
            });
            if (code && code.data) decoded = code.data;
          } catch {
            /* tainted canvas guard → ZXing */
          }
        }
        // ZXing fallback — reads QR + Code 128. The only barcode decoder on iOS;
        // also a second chance for QR. Every frame when native is absent, else
        // every other frame to keep the burst snappy.
        if (!decoded && zx && (!detector || attempt % 2 === 1)) {
          let img: ImageData | null = null;
          try {
            img = ctx.getImageData(0, 0, cw, ch);
          } catch {
            img = null;
          }
          if (img) {
            const r = zx(img);
            if (r) decoded = r.text;
          }
        }
        if (decoded) break;
        await nextFrame();
      }
      if (decoded) {
        scanFeedback();
        // Flash the ring CYAN ("青色" = scanned!) so the worker clearly SEES the
        // tap landed on a real barcode, then hand off to the result card.
        setTapFx((p) => (p ? { ...p, state: "hit" } : null));
        for (let k = 0; k < 18 && video.videoWidth !== 0; k++) {
          await nextFrame();
        }
        setTapFx(null);
        void deliverHit(decoded);
      } else {
        // No bars on the tapped row — flip the ring red + buzz so the worker
        // re-taps ON the barcode. One-shot, so this is NEVER the continuous "扫不到".
        setTapFx((p) => (p ? { ...p, state: "miss" } : null));
        setStuck(true);
        try {
          navigator.vibrate?.([15, 35, 15]);
        } catch {
          /* */
        }
      }
    },
    [scanMode, deliverHit, ensureZxing],
  );

  // Pop the next file from the queue and decode it. Called after each
  // scan-complete / cancel so the worker stays in flow when batch-scanning.
  const processNextInQueue = useCallback(
    (remaining: File[]) => {
      window.clearTimeout(advanceRef.current);
      if (remaining.length === 0) {
        setQueue([]);
        setBatchIndex(0);
        setBatchTotal(0);
        return;
      }
      const [next, ...rest] = remaining;
      setQueue(rest);
      setBatchIndex((i) => i + 1);
      decodeFromFile(next);
    },
    [decodeFromFile],
  );

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      // Always reset so picking the same file twice still fires onChange.
      e.target.value = "";
      if (files.length === 0) return;
      // Start batch: decode the first photo now, queue the rest. The
      // "N of M" counter uses batchTotal (set once) / batchIndex.
      const [first, ...rest] = files;
      setBatchTotal(files.length);
      setBatchIndex(1);
      setQueue(rest);
      decodeFromFile(first);
    },
    [decodeFromFile],
  );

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
      perfRef.current.tapAt = performance.now();
      const res = await workerFetch(`/api/production-orders/${hit.order.id}/${call.route}`, {
        method: "POST",
        body: JSON.stringify({ workerId, ...call.body, ...(reason ? { unlock: { reason } } : {}) }),
      });
      answered = true;
      const raw: unknown = await res.json().catch(() => ({}));
      reportPerf("scan_post_ms", performance.now() - perfRef.current.tapAt);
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
      if (d.fromStock) return say(fromStockNotice(t), done);
      if (d.alreadyComplete) return say(doneNotice(t, { mine: !!d.workerName && by.includes(d.workerName), by }), done);
      setResult({ kind: "success", hit: done, by: by.length > 0 ? by : d.workerName ? [d.workerName] : [], pending: d.pendingApproval });
      // More photos: on to the next after the green card was seen. A box waits for its rack.
      if (queue.length > 0 && !isPacking(done)) {
        // eslint-disable-next-line no-restricted-syntax -- one-shot pause inside the Complete handler, cleared when the worker goes on
        advanceRef.current = window.setTimeout(() => processNextInQueue(queue), 700);
      }
    } catch (e) {
      const why = answered && !(e instanceof LostAnswer) ? "busy" : whyLost(e);
      if (why !== "line" && why !== "slow") return say(lostNotice(t, why));
      // No internet: the scan is kept and sent by itself. Not a box, which needs its
      // rack, and not a release, which the server has to allow now.
      if (reason || isPacking(hit)) return say(notSentNotice(t));
      queueLine(hit);
      say(savedNotice(t));
    } finally {
      setSaving(false);
    }
  }

  // Camera hit to confirm card, and the machine time to the green tick (the
  // worker's own reading time is not counted).
  useEffect(() => {
    const p = perfRef.current;
    if (result.kind === "lookup" && p.hitAt) {
      p.lookupMs = performance.now() - p.hitAt;
      p.hitAt = 0;
      reportPerf("scan_lookup_ms", p.lookupMs);
    } else if (result.kind === "success" && p.lookupMs && p.tapAt) {
      reportPerf("scan_total_ms", p.lookupMs + performance.now() - p.tapAt);
      p.lookupMs = 0;
    }
  }, [result]);

  async function completeBatch() {
    pauseLiveScan();
    await sendList();
    void loadToday();
  }

  // ---------- the screen ----------

  /** Back to the start. Photos still waiting are left out. */
  const close = () => {
    window.clearTimeout(advanceRef.current);
    setInput("");
    setFreezeFrame("");
    setQueue([]);
    setBatchTotal(0);
    setBatchIndex(0);
    setResult({ kind: "idle" });
  };
  /** Not this one: the next photo, or back to the start. */
  const skip = () => (queue.length > 0 ? processNextInQueue(queue) : close());
  const stopWaiting = () => {
    turnRef.current++; // its answer is dropped when it comes
    setLoading(false);
    setDecoding(false);
    skip();
  };
  const scanNow = () => {
    close();
    void startLiveScan();
  };

  const next: Act = queue.length > 0
    ? { label: t("scan.nextPhoto"), onClick: skip }
    : { label: t("scan.scanNext"), onClick: scanNow, camera: true };
  /** The big button of a notice: the one thing that helps. */
  const helpFor = ({ notice, again }: Extract<Result, { kind: "notice" }>): Act => {
    if (notice.button === "again" && again) return { label: t("scan.tryAgain"), onClick: again, busy: saving };
    if (notice.button === "home") return { label: t("scan.goHome"), onClick: () => navigate("/worker") };
    if (notice.button === "scanDept") {
      return { label: t("scan.scanDeptQr"), camera: true, onClick: () => { setScanMode("qr"); scanNow(); } };
    }
    if (notice.button === "signIn") {
      return { label: t("login.submit"), onClick: () => { clearWorkerAuth(); navigate("/worker/login"); } };
    }
    return next;
  };
  const rackFor = (hit?: ScanHit) =>
    hit && isPacking(hit) ? <RackPicker key={hit.jobCard.id} t={t} jobCardId={hit.jobCard.id} /> : null;

  const waitingForAnswer = loading || decoding;
  const calm = result.kind === "idle" && !waitingForAnswer;
  const stuckNow = stuck && !(scanMode === "barcode" && barcodeSeen);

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
          still={decoding ? undefined : freezeFrame}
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

      {calm && waiting.length > 0 && (
        <WaitingCard
          t={t}
          items={waiting}
          onOpen={(raw) => {
            forgetSticker(raw);
            void handleDecoded(raw);
          }}
          onRemove={forgetSticker}
        />
      )}
      {calm && batch.length > 0 && (
        <BatchCard
          t={t}
          items={batch}
          sending={batchSending}
          error={batchError}
          onComplete={() => void completeBatch()}
          onMore={() => {
            moreMany();
            void startLiveScan();
          }}
          onRemove={removeLine}
          onClose={closeBatch}
        />
      )}
      {calm && <StockInPanel t={t} s={stockIn} onScan={scanNow} />}

      {(calm || (result.kind === "notice" && result.notice.input)) && (
        <div className="space-y-3 rounded-xl border border-[#D8D2CC] bg-white p-4">
          {calm && !stockIn.rack && (
            <button
              type="button"
              onClick={() => void startLiveScan()}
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
      <div className={calm && !stockIn.rack ? "order-first" : result.kind === "success" ? "" : "hidden"}>
        <DeptCompletedCard />
      </div>
      {calm && !stockIn.rack && today && <TodayFigures today={today} />}

      {/* ==========================================================
          LIVE CAMERA OVERLAY
          Full-viewport camera feed with a transparent aiming frame.
          Frames are sampled ~16×/sec (native) or ~11×/sec (jsQR) by the RAF
          loop above; the first decode closes the overlay and auto-submits
          via handleDecoded.
          ========================================================== */}
      {/* Portal to <body> so NOTHING in the worker layout (the fixed bottom
          nav, the sticky header) can paint over the camera — the overlay was
          "漏风" at the bottom where the nav peeked through (Wei Siang). At body
          level z-[60] sits above the nav's z-30 unconditionally. */}
      {liveScanning &&
        createPortal(
          <div className="fixed inset-0 z-[60] bg-black flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 text-white">
            <span className="text-sm font-semibold">
              {scanMode === "barcode" ? t("scan.modeBarcode") : t("scan.modeQr")}
            </span>
            <div className="flex items-center gap-2">
              {batchMode && (
                <span className="min-w-9 h-9 px-2 rounded-full bg-cyan-300 text-black font-bold flex items-center justify-center tabular-nums">
                  {batch.length}
                </span>
              )}
              {torchSupported && (
                <button
                  type="button"
                  onClick={toggleTorch}
                  className={`h-9 w-9 rounded-full flex items-center justify-center ${
                    torchOn
                      ? "bg-amber-400 text-black"
                      : "bg-white/10 text-white active:bg-white/20"
                  }`}
                  aria-label="Torch"
                >
                  <Flashlight className="h-5 w-5" />
                </button>
              )}
              <button
                type="button"
                onClick={stopLiveScan}
                className="h-9 w-9 rounded-full bg-white/10 active:bg-white/20 flex items-center justify-center"
                aria-label={t("scan.cancel")}
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>
          <div className="relative flex-1 overflow-hidden">
            <video
              ref={videoRef}
              onPointerUp={tapScanBarcode}
              className="absolute inset-0 w-full h-full object-cover"
              playsInline
              muted
            />
            {/* Zoom-out — the QR auto-zoom can leave the lens zoomed in with no
                way back; tap to widen again (Wei Siang 2026-06-17). Barcode mode
                never auto-zooms, so this is QR-only. */}
            {scanMode === "qr" && zoomSupported && (
              <button
                type="button"
                onClick={resetZoom}
                className="absolute bottom-4 right-4 h-11 w-11 rounded-full bg-black/55 text-white flex items-center justify-center active:bg-black/75"
                aria-label="Reset zoom"
              >
                <ZoomOut className="h-5 w-5" />
              </button>
            )}
            {/* Aiming frame — a square for QR. In BARCODE mode it's just a loose
                "barcodes here" guide: the worker TAPS the exact row he wants
                (tapScanBarcode reads a band around the tap), so there's no centre
                to line up against — hence no centre line. */}
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div
                className="relative"
                style={
                  scanMode === "barcode"
                    ? { width: "86vw", maxWidth: "440px", height: "118px" }
                    : { width: "min(70vw, 70vh)", aspectRatio: "1 / 1" }
                }
              >
                {/* Aim-frame corners. In barcode mode they turn CYAN the moment a
                    barcode is framed (owner 2026-06-27: "显蓝色") so the worker
                    knows it's ready to tap. */}
                {(() => {
                  const c =
                    scanMode === "barcode" && barcodeSeen
                      ? "border-cyan-300"
                      : "border-white";
                  return (
                    <>
                      <span className={`absolute left-0 top-0 h-10 w-10 border-t-4 border-l-4 ${c} rounded-tl-lg`} />
                      <span className={`absolute right-0 top-0 h-10 w-10 border-t-4 border-r-4 ${c} rounded-tr-lg`} />
                      <span className={`absolute left-0 bottom-0 h-10 w-10 border-b-4 border-l-4 ${c} rounded-bl-lg`} />
                      <span className={`absolute right-0 bottom-0 h-10 w-10 border-b-4 border-r-4 ${c} rounded-br-lg`} />
                    </>
                  );
                })()}
                {/* Moving scan line (owner 2026-06-27): a gold sweep up/down the
                    aim frame — live-scanning feedback + a nudge to keep the phone
                    slightly moving so autofocus keeps re-hunting. The real lever
                    is the focus pulse in the decode loop; this line is the cue. */}
                <style>{`@keyframes hookkaScanLine{0%{top:6%;opacity:.25}50%{top:90%;opacity:1}100%{top:6%;opacity:.25}}`}</style>
                <span
                  aria-hidden
                  className="pointer-events-none absolute left-2 right-2 h-[2px] rounded-full"
                  style={{
                    background:
                      "linear-gradient(90deg, transparent, rgba(201,169,97,0.95), transparent)",
                    boxShadow: "0 0 8px 1px rgba(201,169,97,0.7)",
                    animation: "hookkaScanLine 2s ease-in-out infinite",
                  }}
                />
                {/* no centre line — barcode is tap-to-pick now. The badge says
                    "Tap to scan", and flips to a CYAN "Detected — tap to scan"
                    once a barcode is in view so the worker taps the row he wants. */}
                {scanMode === "barcode" && (
                  <span className="absolute inset-0 flex items-center justify-center">
                    <span
                      className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold animate-pulse ${
                        barcodeSeen
                          ? "bg-cyan-400/90 text-black"
                          : "bg-black/55 text-white"
                      }`}
                    >
                      <Pointer className="h-3.5 w-3.5" />
                      {barcodeSeen
                        ? t("scan.tapHintBarcodeReady")
                        : t("scan.tapHintBarcode")}
                    </span>
                  </span>
                )}
              </div>
            </div>
            {/* Tap ACK ring at the tap point (centre for QR). WHITE = scanning,
                CYAN ("青色") = scanned OK, RED = nothing decodable there → re-tap.
                Shown in BOTH modes now: barcode tap + QR success both flash it.
                Auto-clears via the tapFx effect. */}
            {tapFx && (
              <span
                className="pointer-events-none absolute z-20"
                style={{
                  left: tapFx.x,
                  top: tapFx.y,
                  transform: "translate(-50%, -50%)",
                }}
              >
                <span
                  className={`block rounded-full animate-ping ring-2 ${
                    tapFx.state === "miss"
                      ? "bg-red-400/30 ring-red-300"
                      : tapFx.state === "hit"
                        ? "bg-cyan-300/50 ring-cyan-200"
                        : "bg-white/20 ring-white/80"
                  }`}
                  style={{ width: 72, height: 72 }}
                />
                <span
                  className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full ${
                    tapFx.state === "miss"
                      ? "bg-red-400"
                      : tapFx.state === "hit"
                        ? "bg-cyan-300"
                        : "bg-white"
                  }`}
                  style={{ width: 13, height: 13 }}
                />
              </span>
            )}
          </div>
          <div className="px-4 pb-7 pt-3 flex flex-col items-center gap-3">
            {toast && (
              <p role="status" className="text-center text-base font-bold text-cyan-200 break-words whitespace-pre-line leading-relaxed">{toast}</p>
            )}
            <p role="status" className={`text-center leading-relaxed ${stuckNow ? "text-base font-semibold text-amber-200" : "text-sm text-white/90"}`}>
              {stuckNow ? t("scan.notReading") : scanMode === "barcode" ? t("scan.aimHintBarcode") : t("scan.aimHint")}
            </p>
            {batchMode && batch.length > 0 && (
              <button
                type="button"
                onClick={() => void completeBatch()}
                className="w-full max-w-xs h-14 rounded-full bg-cyan-300 text-black font-bold text-lg"
              >
                {t("scan.complete")} ({batch.filter((x) => !x.answer?.ok).length})
              </button>
            )}
            <div className="flex gap-2 w-full max-w-xs">
              <button
                type="button"
                onClick={() => {
                  // Back to one at a time: the list waits on the page.
                  if (toggleMany()) pauseLiveScan();
                }}
                className="flex-1 min-h-11 rounded-full border border-white/50 text-white text-sm font-semibold"
              >
                {batchMode ? t("scan.oneByOne") : t("scan.many")}
              </button>
              <button
                type="button"
                onClick={() => {
                  // Focus inside the tap, or iOS shows no keyboard.
                  manualRef.current?.focus();
                  pauseLiveScan();
                  setFreezeFrame("");
                }}
                className="flex-1 min-h-11 rounded-full border border-white/50 text-white text-sm font-semibold"
              >
                {t("scan.typeNumber")}
              </button>
            </div>
            {/* Big mode toggle at the BOTTOM-centre so it's in thumb reach
                (Wei Siang 2026-06-16: the top one was too high to tap). */}
            <button
              type="button"
              onClick={() => {
                setBarcodeSeen(false);
                setStuck(false);
                setScanMode((m) => (m === "qr" ? "barcode" : "qr"));
              }}
              className="w-full max-w-xs h-12 rounded-full bg-white text-black font-bold text-base active:bg-white/80"
            >
              {scanMode === "qr"
                ? t("scan.switchToBarcode")
                : t("scan.switchToQr")}
            </button>
          </div>
        </div>,
          document.body,
        )}
    </div>
  );
}
