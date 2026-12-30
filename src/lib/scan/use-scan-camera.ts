// The camera of every scanner in the app (worker Scan, rack page, office phone,
// outsource work): opens it, keeps it open between two stickers, closes it when
// the page is left. What it shows is components/scan-picture.tsx.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportPerf } from "@/lib/fe-rum";
import { armSound, primeSound, signal, soundForScanning, type Taken } from "./feedback";
import { createLens, type Lens } from "./lens";
import type { View } from "./mind";
import { closeCamera, isLive, isRefused, openCamera } from "./open-camera";
import { startSession, type Session } from "./session";

// A phone plays sound only after a touch: the first one on a page with a scanner counts.
armSound();

/** Back within this time after a call or a message: the camera opens again by itself. */
const BACK_MS = 5 * 60_000;
/** Nothing read for this long: the phone was put down. Camera off, screen free to sleep. */
const IDLE_MS = 3 * 60_000;
/** The picture stays this long after the last code, so its green line is seen. */
const SHOW_MS = 250;
/** Between two stickers the camera stays open, so the next one starts at once; not for longer than this. */
const REST_MS = 60_000;

// Zoom and light belong to one opened camera.
const lenses = new WeakMap<MediaStreamTrack, Lens>();
function lensOf(track: MediaStreamTrack): Lens {
  const known = lenses.get(track);
  if (known) return known;
  const lens = createLens(track);
  lenses.set(track, lens);
  return lens;
}

/** The picture on the screen follows the camera outside React: many times a second. */
interface Screen {
  view: (view: View) => void;
  /** Nothing was read at the place that was tapped. */
  missed: () => void;
}

interface Options {
  /** One code counts now. After "done" the camera leaves the screen by itself. */
  onCode: (text: string) => Taken;
  /** One after the other: codes passed on the way do not count. */
  many: boolean;
  /** No camera. `refused` = the person has to allow it first. */
  onNoCamera: (refused: boolean) => void;
  /** Nothing was scanned for a while: the camera went off by itself. */
  onSelfStop?: () => void;
}

export function useScanCamera(options: Options) {
  const [phase, setPhase] = useState<"off" | "opening" | "on">("off");
  const [ready, setReady] = useState(false);
  const [stuck, setStuck] = useState(false);
  const [torch, setTorch] = useState({ has: false, on: false });
  /** The last picture before the overlay closed, shown behind the result. */
  const [still, setStill] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const session = useRef<Session | null>(null);
  const turn = useRef(0);
  const screen = useRef<Screen | null>(null);
  const awake = useRef<{ release: () => Promise<void> } | null>(null);
  const times = useRef({ openedAt: 0, seenAt: 0, reads: 0 });
  const hiddenAt = useRef(0);
  const resting = useRef(0);
  /** The light was on: it goes out with the picture and comes back with it. */
  const light = useRef(false);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  const open = useCallback(async () => {
    const mine = ++turn.current;
    clearTimeout(resting.current);
    setStuck(false);
    if (isLive(stream.current)) return setPhase("on");
    setReady(false);
    setPhase("opening");
    try {
      const got = await openCamera();
      if (mine !== turn.current) return closeCamera(got); // closed meanwhile
      stream.current = got;
      setPhase("on");
    } catch (error) {
      if (mine !== turn.current) return;
      setPhase("off");
      latest.current.onNoCamera(isRefused(error));
    }
  }, []);

  /** Opens the camera. Best inside a tap: that also lets the phone make sounds. */
  const start = useCallback(() => {
    primeSound();
    soundForScanning(true);
    setStill("");
    times.current = { openedAt: performance.now(), seenAt: 0, reads: 0 };
    return open();
  }, [open]);

  const leave = useCallback(() => {
    const { openedAt, reads } = times.current;
    // Opened and closed without one code: how long somebody tried.
    if (openedAt && !reads) reportPerf("scan_gave_up_ms", Math.min(119_000, performance.now() - openedAt));
    times.current.openedAt = 0;
  }, []);

  const release = useCallback(() => {
    clearTimeout(resting.current);
    closeCamera(stream.current);
    stream.current = null;
  }, []);

  /** Closes the camera. */
  const stop = useCallback(() => {
    turn.current++;
    leave();
    release();
    light.current = false;
    soundForScanning(false);
    setPhase("off");
    setStill("");
  }, [leave, release]);

  const selfStop = useCallback(() => {
    stop();
    latest.current.onSelfStop?.();
  }, [stop]);

  /** Takes the picture off the screen; the camera rests for the next code. */
  const pause = useCallback((keepStill = true) => {
    const v = video.current;
    turn.current++;
    if (keepStill && v && v.videoWidth > 0) {
      try {
        const small = document.createElement("canvas");
        small.width = 320;
        small.height = Math.round((320 * v.videoHeight) / v.videoWidth);
        small.getContext("2d")?.drawImage(v, 0, 0, small.width, small.height);
        setStill(small.toDataURL("image/jpeg", 0.6));
      } catch {
        /* the still picture is decoration */
      }
    }
    leave();
    clearTimeout(resting.current);
    // eslint-disable-next-line no-restricted-syntax -- one-shot, cleared when the camera opens again or closes
    resting.current = window.setTimeout(release, REST_MS);
    setPhase("off");
  }, [leave, release]);

  useEffect(() => {
    const v = video.current;
    const track = stream.current?.getVideoTracks()[0];
    if (phase !== "on" || !v || !track) return;
    v.srcObject = stream.current;
    v.muted = true;
    v.setAttribute("playsinline", "true"); // iPhone: not its own full screen
    void v.play().catch(() => {});
    const lens = lensOf(track);
    const lit = (on: boolean) => {
      light.current = on;
      setTorch({ has: lens.hasTorch, on });
    };
    lit(light.current);
    void lens.reset(light.current);
    v.dataset.larger = lens.canZoom ? "" : "yes";
    let timer = 0;
    const wait = () => {
      clearTimeout(timer);
      // eslint-disable-next-line no-restricted-syntax -- set again with every code, cleared when the camera leaves the screen
      timer = window.setTimeout(selfStop, IDLE_MS);
    };
    wait();
    const running = startSession(v, lens, {
      many: () => latest.current.many,
      onRead(text, kind) {
        const now = performance.now();
        const t = times.current;
        // The first code from the first picture on; later ones from code to code.
        if (t.seenAt) {
          const ms = Math.min(119_000, now - t.seenAt);
          reportPerf(t.reads ? "scan_next_ms" : "scan_decode_ms", ms);
          // A sticker counts at once, a barcode only after the line has rested on its row.
          if (!t.reads) reportPerf(kind === "qr" ? "scan_qr_ms" : "scan_bar_ms", ms);
        }
        t.reads++;
        t.seenAt = now;
        wait();
        const taken = latest.current.onCode(text);
        signal(taken === "again" || taken === "no" ? taken : "read");
        if (taken !== "done") return true;
        clearTimeout(timer);
        // eslint-disable-next-line no-restricted-syntax -- one-shot, cleared when the camera leaves the screen
        timer = window.setTimeout(pause, SHOW_MS);
        return false;
      },
      onView: (view) => screen.current?.view(view),
      onStuck: setStuck,
      onTorch: lit,
      onMissed: () => screen.current?.missed(),
      onFirstPicture() {
        setReady(true);
        const t = times.current;
        if (t.seenAt || !t.openedAt) return;
        t.seenAt = performance.now();
        reportPerf("scan_cam_ms", t.seenAt - t.openedAt);
      },
      onLost() {
        release();
        void open();
      },
    });
    session.current = running;
    return () => {
      clearTimeout(timer);
      running.close();
      session.current = null;
      if (lens.isLit()) void lens.torch(false);
    };
  }, [phase, open, selfStop, pause, release]);

  // The screen stays on while somebody scans without touching it.
  useEffect(() => {
    if (phase !== "on") return;
    let over = false;
    const lock = (navigator as unknown as { wakeLock?: { request: (kind: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    void lock?.request("screen").then(
      (got) => {
        if (over) void got.release().catch(() => {});
        else awake.current = got;
      },
      () => {},
    );
    return () => {
      over = true;
      void awake.current?.release().catch(() => {});
      awake.current = null;
    };
  }, [phase]);

  // Another app in front: the camera is given back. Soon back: it opens again.
  const shown = phase !== "off";
  useEffect(() => {
    const onChange = () => {
      if (document.hidden) {
        turn.current++;
        release();
        if (!shown) return;
        hiddenAt.current = Date.now();
        setPhase("opening");
      } else if (shown && hiddenAt.current) {
        if (Date.now() - hiddenAt.current < BACK_MS) void open();
        else selfStop();
        hiddenAt.current = 0;
      }
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, [shown, open, selfStop, release]);

  useEffect(
    () => () => {
      turn.current++;
      release();
      soundForScanning(false);
    },
    [release],
  );

  const toggleTorch = useCallback(async () => {
    const track = stream.current?.getVideoTracks()[0];
    if (!track) return;
    const lens = lensOf(track);
    const on = !lens.isLit();
    session.current?.torchByHand();
    if (!(await lens.torch(on))) return;
    light.current = on;
    setTorch({ has: true, on });
  }, []);

  /** The person tapped the picture here (0..1): read this one. */
  const tap = useCallback((x: number, y: number) => {
    primeSound();
    session.current?.tap(x, y);
  }, []);

  const show = useCallback((s: Screen) => {
    screen.current = s;
    return () => {
      if (screen.current === s) screen.current = null;
    };
  }, []);
  /** What <ScanPicture> needs. */
  const picture = useMemo(() => ({ video, show, tap }), [show, tap]);

  return { shown, ready, stuck, torch, still, clearStill: useCallback(() => setStill(""), []), start, stop, pause, toggleTorch, picture };
}
export type ScanCamera = ReturnType<typeof useScanCamera>;
