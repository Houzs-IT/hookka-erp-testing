// A page, or a part of one, whose file did not arrive: a release removed it, or the signal
// dropped. The browser keeps a failed load until the page is reloaded, so something has to
// reload. There are two ways, and no other:
//   lookForPage   the screen of the missing page (components/missing-page.tsx) asks for the
//                 file, and reloads once when it is there. Nothing is lost: the page is gone.
//   reloadByHand  somebody tapped "Try Again" or "Reload page", and still waits for it.
import React from "react";
import { reportPageBroken } from "@/lib/fe-rum";
import { savesInFlight } from "@/lib/saves-in-flight";
import { purgeServiceWorkerAndCaches } from "@/lib/stale-chunk-recovery";

export function isMissingFile(err: unknown): boolean {
  return (
    err instanceof Error &&
    /ChunkLoadError|Failed to fetch dynamically imported module|error loading dynamically imported module|Loading chunk \d+ failed|Importing a module script failed|not a valid JavaScript MIME type|Unable to preload CSS/i.test(
      `${err.name} ${err.message}`,
    )
  );
}

/** The path the browser's error names. iPhone Safari names none: "". */
export const fileIn = (err: unknown): string =>
  /\/assets\/[^\s"'?#)]+/.exec(err instanceof Error ? err.message : "")?.[0] ?? "";

// ── Loads that need no message ───────────────────────────────────────────

const quiet = new WeakSet<object>();
/** A load nobody tapped for, or whose failure has its own screen. */
export async function quietly<T>(load: Promise<T>): Promise<T> {
  try {
    return await load;
  } catch (err) {
    if (err instanceof Error) quiet.add(err);
    throw err;
  }
}
export const isQuiet = (err: unknown): boolean => err instanceof Error && quiet.has(err);

/** React's lazy for a page or a part of one: when it fails, the error screen says so. */
export const lazyPage: typeof React.lazy = (load) => React.lazy(() => quietly(load()));

// ── Asking for files ─────────────────────────────────────────────────────

export type Missing = "weak" | "gone";

/** A slow file may take its time; one that brings nothing for this long has stopped. */
const NOTHING_COMES_MS = 20_000;

/** The whole text of a file, or how the site answered. Throws when it breaks off or stops. */
async function read(file: string, cache?: RequestCache): Promise<string | number> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    // eslint-disable-next-line no-restricted-syntax -- plain module; cleared below
    timer = setTimeout(() => stop.abort(), NOTHING_COMES_MS);
  };
  try {
    alive();
    const res = await fetch(file, { cache, signal: stop.signal });
    if (!res.ok || !res.body) return res.status;
    if (/text\/html/i.test(res.headers.get("content-type") ?? "")) return 404; // the start page in its place
    const reader = res.body.getReader();
    const words = new TextDecoder();
    let text = "";
    for (;;) {
      alive();
      const { done, value } = await reader.read();
      if (done) return text;
      text += words.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gets a file, and the files it imports itself, into the browser's cache. null = all are
 * there, whole. Only these: what other pages need does not matter here.
 */
export async function bring(file: string, asked = new Set<string>()): Promise<Missing | null> {
  asked.add(file);
  const noAnswer = () => 503;
  let text = await read(file).catch(noAnswer);
  // Once more, past the browser's own copy: it can remember a "not found" from the minute of
  // a release (BUG-2026-12-29-144953), and a poor line often delivers the second time.
  // The service worker has already asked again about a "not found" (getBuildFile in sw.js).
  if (typeof text === "number" && (text >= 500 || !navigator.serviceWorker?.controller)) text = await read(file, "reload").catch(noAnswer);
  if (typeof text === "number") return text >= 500 ? "weak" : "gone";
  const needs = [...text.matchAll(/(?:from|import)\s*"\.\/([\w.-]+\.js)"/g)].map((m) => `/assets/${m[1]}`);
  const came = await Promise.all(needs.map((f) => (asked.has(f) ? null : bring(f, asked))));
  return came.find((m) => m === "gone") ?? came.find((m) => m) ?? null;
}

const startFile = (text: string): string => /\/assets\/index-[\w-]+\.js/.exec(text)?.[0] ?? "";
const runningStartFile = (): string =>
  startFile(document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')?.src ?? "");

/** The start file of the release the site serves now; null = the site does not answer. */
async function siteNow(): Promise<string | null> {
  try {
    const res = await fetch(`/?v=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
    return res.ok ? startFile(await res.text()) : null;
  } catch {
    return null;
  }
}

// ── Reloading ────────────────────────────────────────────────────────────

// eslint-disable-next-line no-restricted-syntax -- plain module; every wait ends by itself
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const reloadsFor = (what: string): string[] =>
  (sessionStorage.getItem(`hookka-reloaded-for:${what}`) ?? "").split(" ").filter(Boolean);
/**
 * Reloads by itself in this tab. One for each file: if that did not help, a second will not.
 * That holds for `withinMs`: a phone keeps its tab for days, and a page that failed and opened
 * this morning may reload for itself again tonight.
 * An iPhone names no file, so nobody can look first whether it is there: three, 20 s apart.
 * A release gets three, 20 s apart: a reload can still bring the old page, from the service
 * worker when the line drops, or from the site in the minute of a release.
 */
function mayReloadFor(what: string, tries = 1, withinMs = Infinity): "now" | "later" | "no" {
  try {
    const at = reloadsFor(what).filter((t) => Date.now() - Number(t) < withinMs);
    if (at.length >= tries) return "no";
    return at.length && Math.abs(Date.now() - Number(at[at.length - 1])) < 20_000 ? "later" : "now";
  } catch {
    return "no"; // cannot be remembered, so it could go round and round
  }
}

/**
 * The one place that reloads: once the saves on their way have ended, and only while `wanted`
 * says so in that same moment. The person may have gone on to another page meanwhile.
 */
async function reloadWhile(wanted: () => boolean, reloading?: () => void): Promise<void> {
  while (savesInFlight() > 0 && wanted()) await pause(300);
  if (!wanted()) return;
  reloading?.();
  window.location.reload();
}

/**
 * One look for the screen of a missing page. Reloads when that will open the page, and only
 * while that screen is `showing`. Otherwise: what to tell the person.
 */
export async function lookForPage(err: unknown, showing: () => boolean): Promise<Missing | "stuck" | "reloading"> {
  const site = await siteNow();
  if (site === null) return "weak";
  const file = fileIn(err);
  const running = runningStartFile();
  // A reload brings the release the site serves now, so when that is a newer one its files
  // are what matters: it has the page under another name.
  const release = site !== "" && site !== running ? mayReloadFor(site, 3) : null;
  if (release === "later") return "gone";
  const target = release === "now" ? site : file;
  const missing = target ? await bring(target) : null;
  // All tries for the release still brought this old page, whose file is gone for good.
  if (release === "no" && (missing === "gone" || !file)) return "stuck";
  if (missing) return missing;
  const what = target || `${location.pathname} ${running}`; // an iPhone names no file
  if (release !== "now") {
    const page = mayReloadFor(what, target ? 1 : 3, 10 * 60_000);
    if (page !== "now") return page === "later" && !target ? "weak" : "stuck";
  }
  await reloadWhile(showing, () => sessionStorage.setItem(`hookka-reloaded-for:${what}`, [...reloadsFor(what), Date.now()].join(" ")));
  return "reloading";
}

/**
 * Somebody tapped, and may change their mind: `wanted`. `fresh` also removes the saved copy of
 * the app. False = the site does not answer.
 */
export async function reloadByHand(err: unknown, wanted: () => boolean, fresh = false): Promise<boolean> {
  const site = await siteNow();
  if (site === null) return false;
  const file = site && site !== runningStartFile() ? site : fileIn(err);
  // A slow file that is on its way: reloading now would start it from the beginning.
  if (file) await Promise.race([bring(file), pause(20_000)]);
  if (fresh && wanted()) await purgeServiceWorkerAndCaches();
  await reloadWhile(wanted);
  return true;
}

// ── Reporting ────────────────────────────────────────────────────────────

const reported = new Set<string>();
/** For System Health: which file, and why as far as the browser knows. Once for each file. */
export function reportMissingFile(err: unknown): void {
  let file = fileIn(err);
  // The browser names the file it was asked for, not the one that file needs.
  const newestFirst = (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
    .filter((e) => e.name.includes("/assets/"))
    .reverse();
  const status = (f: string) => newestFirst.find((e) => e.name.endsWith(f))?.responseStatus;
  const refused = newestFirst.find((e) => (e.responseStatus ?? 0) >= 400);
  if (refused && (!file || status(file) === 200)) file = new URL(refused.name).pathname;
  const key = file || location.pathname;
  if (reported.has(key)) return;
  reported.add(key);
  const code = file ? status(file) : undefined;
  const why =
    navigator.onLine === false ? "no signal"
    : code === undefined ? "reason not known"
    : code === 0 ? "connection dropped"
    : code >= 400 ? `answer ${code}`
    : "broke off, or a file it needs did";
  // Without the fingerprint, so that one file is one line in System Health.
  const name = file ? file.split("/").pop()!.replace(/-[\w-]{8}(?=\.\w+$)/, "") : "name not known";
  reportPageBroken(`A page file is missing: ${name} (${why})`, undefined, `${file || "no address"} build ${runningStartFile()}`);
}
