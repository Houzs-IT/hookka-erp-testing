// Is somebody in the middle of something? Asked before the app reloads by itself (use-version-check.ts).
// Any doubt = busy. A screen that anything was done on is not reloaded where it stands. Unsaved forms live in the registry of use-nav-guard.ts and in the pages' own
// "leave site?" guards; this file adds what a form does not declare: typed fields, picked files,
// an open camera, a dialog, the cursor in a field and a save that has only just ended.
import { hasUnsavedForm } from "./use-nav-guard";
import { cameraLive } from "./scan/open-camera";
import { lastSaveEndedAt, savesInFlight } from "./saves-in-flight";

/** A save that ended less than this ago may be one step of a longer job. */
const SAVE_SETTLE_MS = 10_000;

const changed = new Set<Element>();
let touches = 0;
let usedAt = 0;
let watching = false;
/** Something other than scrolling, moving or following a link was done on the screen now shown. */
let touchedScreen = false;
let screen = "";

/** Called with the address shown: a different one is another screen, on which nothing was done yet. */
export function screenIs(path: string): void {
  if (path !== screen) touchedScreen = false;
  screen = path;
}

/** The one listener behind that flag. A list of what counts as unsaved always misses something. */
function note(e: Event): void {
  const el = e.target as HTMLElement | null;
  if (el?.closest?.("[data-new-version-bar]")) return;
  if (e.type === "click" && el?.closest?.("a[href]")) return;
  if (e.type === "keydown" && !isField(el)) return;
  touchedScreen = true;
}

/** Counts taps and keys: a reload that is waiting gives up when this moves. */
export const touchCount = (): number => touches;
/** The last touch, key, scroll or save in this tab. */
export const lastUsedAt = (): number => Math.max(usedAt, lastSaveEndedAt());

const used = () => {
  usedAt = Date.now();
};

/** Listens for the life of the tab: a field typed in stays known while it is on the page. */
export function watchPerson(): void {
  used();
  if (watching) return;
  watching = true;
  const keep = (e: Event) => {
    used();
    // Fields of pages that were left are let go of here, so the set stays small.
    for (const el of changed) if (!el.isConnected) changed.delete(el);
    if (e.target) changed.add(e.target as Element);
  };
  const touched = () => {
    used();
    touches += 1;
  };
  window.addEventListener("pointerdown", (e: Event) => {
    touched();
    // A signature is drawn, not typed.
    if ((e.target as Element | null)?.tagName === "CANVAS") keep(e);
  }, true);
  window.addEventListener("keydown", touched, true);
  for (const name of ["scroll", "wheel", "touchmove"]) window.addEventListener(name, used, { capture: true, passive: true });
  document.addEventListener("input", (e) => {
    touches += 1;
    keep(e);
  }, true);
  document.addEventListener("change", keep, true);
  // An opened camera or gallery is a click too: held before the picture arrives.
  for (const name of ["click", "input", "change", "paste", "drop", "keydown"]) document.addEventListener(name, note, true);
}

/** Boxes that hold nothing once emptied. A file box in the frame of the app is emptied after each pick. */
const EMPTIABLE = ["text", "search", "textarea", "file"];

function fieldsChanged(): boolean {
  for (const el of changed) {
    if (!el.isConnected) {
      changed.delete(el);
      continue;
    }
    // A cleared search or an emptied file box holds nothing to lose.
    const box = el as HTMLInputElement;
    if (EMPTIABLE.includes(box.type) && box.value === "") continue;
    return true;
  }
  return false;
}

/** A page that would ask the browser's "Leave site?" question has something unsaved. */
function pageGuards(): boolean {
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  return !!leaving.defaultPrevented;
}

const DIALOG = '[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]';

function dialogOpen(): boolean {
  // Some panels stay in the page while closed, marked hidden.
  for (const el of document.querySelectorAll?.(DIALOG) ?? []) {
    if (el.closest?.('[aria-hidden="true"],[inert]') === null) return true;
  }
  // Many popups are a plain full-screen cover with no role: look at what lies in the corner.
  for (let el = document.elementFromPoint?.(2, 2); el && el !== document.body; el = el.parentElement) {
    const box = el.getBoundingClientRect();
    if (getComputedStyle(el).position === "fixed" && box.width >= window.innerWidth * 0.9 && box.height >= window.innerHeight * 0.9) return true;
  }
  return false;
}

const isField = (el: HTMLElement | null): boolean =>
  !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);

/** Asked right after the person has moved to another page: what the move did not leave behind. */
export const busyAfterMove = (): boolean => fieldsChanged() || hasUnsavedForm() || pageGuards() || cameraLive() || dialogOpen();

/** Asked before "Refresh now": is there something a reload could lose? */
export const couldLose = (): boolean => busyAfterMove() || savesInFlight() > 0;

/** Asked while the person is still on the page. */
export const busy = (): boolean =>
  couldLose() || touchedScreen || isField(document.activeElement as HTMLElement | null) || Date.now() - lastSaveEndedAt() < SAVE_SETTLE_MS;
