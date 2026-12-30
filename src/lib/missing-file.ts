// A screen, or a part of one, did not arrive. Why decides what happens:
//   no signal            → nothing is deleted and nothing reloads;
//   the file is there    → a plain reload (the browser keeps a failed load for good);
//   the site says "404"  → asked again for about 70 s, since in the minute of a release
//                          the host says so for files it has (BUG-2026-12-29-144953),
//                          and only then the saved shell is removed and the page reloads.
// Never during a save or in the middle of a scan.
import { reportMissingFile } from "@/lib/fe-rum";
import { loadingAhead, reloadHeld } from "@/lib/reload-hold";
import { savesInFlight } from "@/lib/saves-in-flight";
import { purgeServiceWorkerAndCaches, refetchMissingFiles } from "@/lib/stale-chunk-recovery";

export const RELOADED_AT_KEY = "hookka-stale-chunk-reloaded-at";
export const ATTEMPTS_KEY = "hookka-stale-chunk-attempts";
/** Reloads without ten good seconds after them, before the error screen stays. */
const MAX_ATTEMPTS = 3;
const ASK_AGAIN_MS = [3_000, 7_000, 15_000, 20_000, 25_000];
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
  try {
    const res = await fetch(file, { cache: "reload", signal: AbortSignal.timeout(ASK_LIMIT_MS) });
    const html = /text\/html/i.test(res.headers.get("content-type") ?? "");
    if (res.status === 404 || (res.ok && html)) return { kind: "gone", status: res.status };
    return { kind: res.ok ? "there" : "silent", status: res.status };
  } catch {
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

async function run(err: unknown, tapped: boolean): Promise<void> {
  const attempts = Number(sessionStorage.getItem(ATTEMPTS_KEY) || 0);
  if (!tapped && attempts >= MAX_ATTEMPTS) return set("failed");
  set("updating");
  let file = fileIn(err);
  void reportMissingFile(`A page file is missing: ${plainName(file)}`, detail(file, "not asked"));
  const noSignal = () => {
    void reportMissingFile(`A page file did not come, weak signal: ${plainName(file)}`, detail(file, "none"));
    set("offline");
  };
  const site = await siteNow();
  if (site === null) return noSignal();
  // No name: whatever this page asked for and the site still does not give.
  if (!file) file = (await refetchMissingFiles())[0] ?? "";
  let answer: Answer | null = file ? await ask(file) : null;
  let why = !answer ? "cause unknown" : answer.kind === "there" ? "there when asked again" : `gone, ${answer.status}`;
  if (answer?.kind === "gone" && !tapped) {
    // A newer release that is complete needs no waiting: the reload moves to it.
    const next = startFile(site);
    const newer = next !== "" && next !== runningStartFile() && (await ask(next)).kind === "there";
    for (const wait of newer ? [] : ASK_AGAIN_MS) {
      await pause(wait);
      answer = await ask(file);
      if (answer.kind !== "gone") break;
    }
    if (answer.kind === "there") why = "came after a wait";
  }
  if (answer?.kind === "silent") return noSignal();
  while (savesInFlight() > 0 || reloadHeld()) await pause(500);
  // The signal can have gone during the waits.
  if ((await siteNow()) === null) return noSignal();
  sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  sessionStorage.setItem(ATTEMPTS_KEY, String(attempts + 1));
  console.warn("[stale-chunk] hard-reloading:", why);
  await reportMissingFile(
    `A page file is missing, reload ${attempts + 1}: ${plainName(file)} (${why})`,
    detail(file, String(answer?.status ?? "not asked")),
  );
  if (answer?.kind === "gone") await purgeServiceWorkerAndCaches(attempts === 0);
  else await refetchMissingFiles();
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
  running ??= run(err, tapped)
    .catch(() => set("failed"))
    .finally(() => {
      running = null;
    });
  return running;
}

/** Vite's vite:preloadError. A load made ahead of time is only counted. */
export function onPreloadError(err: unknown): void {
  if (!loadingAhead()) return void recoverMissingFile(err);
  const file = fileIn(err);
  void reportMissingFile(`A page file did not load ahead of time: ${plainName(file)}`, detail(file, "not asked"));
}
