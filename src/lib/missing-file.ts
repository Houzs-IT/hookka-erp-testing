// A screen, or a part of one, did not arrive. Why decides what happens:
//   no signal            → nothing is deleted and nothing reloads;
//   the file is there    → a plain reload (the browser keeps a failed load for good);
//   the site says "404"  → asked again for about 70 s, since in the minute of a release
//                          the host says so for files it has (BUG-2026-12-29-144953),
//                          and only then the saved shell is removed and the page reloads.
// Never during a save or in the middle of a scan, and only while an error screen waits
// for the file: otherwise the reload comes with the next page change, and somebody who
// tapped (a PDF button) is told so.
import { reportMissingFile } from "@/lib/fe-rum";
import { loadingAhead, loadingUnasked, reloadAtPageChange, reloadHeld } from "@/lib/reload-hold";
import { savesInFlight } from "@/lib/saves-in-flight";
import { arrivesWhole, purgeServiceWorkerAndCaches, refetchMissingFiles } from "@/lib/stale-chunk-recovery";

export const RELOADED_AT_KEY = "hookka-stale-chunk-reloaded-at";
export const ATTEMPTS_KEY = "hookka-stale-chunk-attempts";
/** Reloads without ten good seconds after them, before the error screen stays. */
const MAX_ATTEMPTS = 3;
const ASK_AGAIN_MS = [3_000, 7_000, 15_000, 20_000, 25_000];
/** For the first answer; a download that has begun has its own limit (arrivesWhole). */
const ASK_LIMIT_MS = 8_000;

export function isStaleChunkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /ChunkLoadError|Failed to fetch dynamically imported module|error loading dynamically imported module|Loading chunk \d+ failed|Importing a module script failed|Unable to preload CSS/i.test(
    `${err.name} ${err.message}`,
  );
}

/** "updating" = being dealt with; "offline" and "failed" = the error screen may show. */
export type Recovery = "idle" | "updating" | "offline" | "failed";
let state: Recovery = "idle";
const listeners = new Set<() => void>();
function set(next: Recovery): void {
  state = next;
  listeners.forEach((f) => f());
}
export const recovery = (): Recovery => state;
export function onRecovery(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

// eslint-disable-next-line no-restricted-syntax -- plain module; the wait ends in a reload or an error screen
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The page the site serves now; null = the site did not answer. Not from the service worker's copy. */
async function siteNow(): Promise<string | null> {
  if (navigator.onLine === false) return null;
  try {
    const res = await fetch(`/?v=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(ASK_LIMIT_MS) });
    if (res.status >= 500) return null;
    return res.ok ? await res.text() : "";
  } catch {
    return null;
  }
}

type Answer = { kind: "there" | "gone" | "silent"; status: number };

/** "reload" also replaces a "not found" the browser has kept for this file. */
async function ask(file: string): Promise<Answer> {
  const limit = new AbortController();
  // eslint-disable-next-line no-restricted-syntax -- plain module; cleared when the answer is there
  const timer = setTimeout(() => limit.abort(), ASK_LIMIT_MS);
  try {
    const res = await fetch(file, { cache: "reload", signal: limit.signal });
    clearTimeout(timer);
    const html = /text\/html/i.test(res.headers.get("content-type") ?? "");
    if (res.status === 404 || (res.ok && html)) return { kind: "gone", status: res.status };
    // On a weak signal the headers can come and the rest not.
    return { kind: res.ok && (await arrivesWhole(res)) ? "there" : "silent", status: res.status };
  } catch {
    clearTimeout(timer);
    return { kind: "silent", status: 0 };
  }
}

const startFile = (text: string): string => /\/assets\/index-[\w-]+\.js/.exec(text)?.[0] ?? "";

function runningStartFile(): string {
  const src = document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')?.src ?? "";
  return startFile(src);
}

/** The path the browser's error names. iPhone Safari names none. */
function fileIn(err: unknown): string {
  return /\/assets\/[^\s"'?#)]+/.exec(err instanceof Error ? err.message : "")?.[0] ?? "";
}

/** Without the fingerprint, so System Health counts one file as one row. */
const plainName = (file: string): string =>
  file ? file.split("/").pop()!.replace(/-[\w-]{8}(?=\.\w+$)/, "") : "name unknown";

const detail = (file: string, answer: string): string =>
  [
    file || "no address",
    `answer=${answer}`,
    `online=${navigator.onLine !== false}`,
    `minutes=${Math.round(performance.now() / 60_000)}`,
    `build=${runningStartFile().split("/").pop() || "?"}`,
  ].join(" ");

/**
 * The named file, or, when the site has that one, another file this page asked for and
 * does not get: the browser names the file it was asked for, not the one that file needs.
 */
async function look(file: string): Promise<{ file: string; answer: Answer | null }> {
  const answer = file ? await ask(file) : null;
  if (answer && answer.kind !== "there") return { file, answer };
  const other = (await refetchMissingFiles())[0];
  return other ? { file: other, answer: await ask(other) } : { file, answer };
}

/** Error screens for a missing file that are on screen now. Without one nothing reloads by itself. */
let screens = 0;
/** Something a person tapped did not come, and no error screen shows that. */
let tappedPart = false;
export const DID_NOT_OPEN = "This did not open.\nGo to another page, come back, and tap it again.";
export const WEAK_SIGNAL = "The signal is too weak to open this.\nTap it again when the signal is back.";
/** Shown by ToastProvider, on the computer and on the phone. The worker app has none. */
const tell = (text: string) => window.dispatchEvent(new CustomEvent("hookka:did-not-open", { detail: text }));
/** Called by the error screen while it shows; the returned function when it goes. */
export function screenWaiting(): () => void {
  screens += 1;
  tappedPart = false; // a page: its own screen says it
  let gone = false;
  return () => {
    if (!gone) screens -= 1;
    gone = true;
  };
}
const busy = (): boolean => savesInFlight() > 0 || reloadHeld();
const notNow = (): boolean => busy() || screens === 0;

async function run(err: unknown, tapped: boolean): Promise<void> {
  const attempts = Number(sessionStorage.getItem(ATTEMPTS_KEY) || 0);
  if (!tapped && attempts >= MAX_ATTEMPTS) return set("failed");
  set("updating");
  let file = fileIn(err);
  void reportMissingFile(`A page file is missing: ${plainName(file)}`, detail(file, "not asked"));
  const noSignal = () => {
    void reportMissingFile(`A page file did not come, weak signal: ${plainName(file)}`, detail(file, "none"));
    set("offline");
    if (!tappedPart) return;
    tappedPart = false;
    lookedAt.delete(fileIn(err)); // the next tap looks again
    tell(WEAK_SIGNAL);
  };
  const site = await siteNow();
  if (site === null) return noSignal();
  let answer: Answer | null;
  ({ file, answer } = await look(file));
  let why = !answer ? "cause unknown" : answer.kind === "there" ? "there when asked again" : `gone, ${answer.status}`;
  let newer = false;
  if (answer?.kind === "gone" && !tapped) {
    // A newer release that is complete needs no waiting: the reload moves to it.
    const next = startFile(site);
    newer = next !== "" && next !== runningStartFile() && (await ask(next)).kind === "there";
    for (const wait of newer ? [] : ASK_AGAIN_MS) {
      await pause(wait);
      ({ file, answer } = await look(file));
      // Somebody who tapped is told now, not after 70 s.
      if (answer?.kind !== "gone" || tappedPart) break;
    }
    if (answer?.kind === "there") why = "came after a wait";
  }
  if (answer?.kind === "silent") return noSignal();

  // Nobody waits for it on an error screen (a PDF, a camera reader, a screen left in the
  // meantime): what is on screen now is never reloaded. The browser keeps the failed load
  // until a reload, so that comes with the next page change (use-version-check.ts).
  const leave = () => {
    running = null; // at once: a screen that shows up from here on is looked at anew
    set("idle");
    if (answer?.kind !== "gone" || newer || tappedPart) reloadAtPageChange();
    if (tappedPart) tell(DID_NOT_OPEN);
    tappedPart = false;
    void reportMissingFile(
      `A page file is missing, no reload now: ${plainName(file)} (${why})`,
      detail(file, String(answer?.status ?? "not asked")),
    );
  };
  /** Waits until a reload loses nothing. False = it is off. The caller looks once more, with no await in between. */
  const mayReload = async (): Promise<boolean> => {
    while (busy() && screens > 0) await pause(500);
    // The signal can have gone during the waits.
    if (screens > 0 && (await siteNow()) === null) {
      noSignal();
      return false;
    }
    if (screens > 0) return true;
    leave();
    return false;
  };

  do if (!(await mayReload())) return;
  while (notNow());
  console.warn("[stale-chunk] hard-reloading:", why);
  await reportMissingFile(
    `A page file is missing, reload ${attempts + 1}: ${plainName(file)} (${why})`,
    detail(file, String(answer?.status ?? "not asked")),
  );
  await refetchMissingFiles();
  // Up to 25 s have gone by since: a save, a scan or another page can have started.
  while (notNow()) if (!(await mayReload())) return;
  if (answer?.kind === "gone") await purgeServiceWorkerAndCaches(attempts === 0);
  while (notNow()) if (!(await mayReload())) return;
  sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  sessionStorage.setItem(ATTEMPTS_KEY, String(attempts + 1));
  window.location.reload();
}

let running: Promise<void> | null = null;
/** True while a missing file is being dealt with. */
export const recovering = (): boolean => running !== null;

/**
 * Called for every failed load of a screen part, by Vite's event (main.tsx) and by
 * the error screen; one look at a time. `tapped` = "Try Again": no attempt limit
 * and no long waits.
 */
export function recoverMissingFile(err: unknown, tapped = false): Promise<void> {
  if (running) return running;
  const mine: Promise<void> = run(err, tapped)
    .catch(() => set("failed"))
    .finally(() => {
      if (running !== mine) return;
      running = null;
      tappedPart = false;
    });
  return (running = mine);
}

/** A camera reader asks for its file again every 1.5 s: one look a minute for each file. */
const LOOK_EVERY_MS = 60_000;
const lookedAt = new Map<string, number>();

/** Vite's vite:preloadError. A load made ahead of time is only counted. */
export function onPreloadError(err: unknown): void {
  const file = fileIn(err);
  if (loadingAhead()) {
    void reportMissingFile(`A page file did not load ahead of time: ${plainName(file)}`, detail(file, "not asked"));
    return;
  }
  const tap = !loadingUnasked();
  const now = performance.now();
  if (now - (lookedAt.get(file) ?? -Infinity) < LOOK_EVERY_MS) {
    // Tapped again. A page that failed before shows its own screen and never gets here.
    if (tap && !running && screens === 0) tell(DID_NOT_OPEN);
    return;
  }
  lookedAt.set(file, now);
  if (tap) tappedPart = true;
  void recoverMissingFile(err);
}
