// Is somebody in the middle of something? Asked before the app reloads by itself (use-version-check.ts).
// Any doubt = busy. Unsaved forms live in the registry of use-nav-guard.ts and in the pages' own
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
  // The camera or gallery is about to open; the picture arrives after the app comes back.
  document.addEventListener("click", (e) => {
    if ((e.target as HTMLInputElement | null)?.type === "file") keep(e);
  }, true);
}

const TEXT_BOXES = ["text", "search", "textarea"];

function fieldsChanged(): boolean {
  for (const el of changed) {
    if (!el.isConnected) {
      changed.delete(el);
      continue;
    }
    // An emptied text box (a search that was cleared) holds nothing to lose.
    const box = el as HTMLInputElement;
    if (TEXT_BOXES.includes(box.type) && box.value === "") continue;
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

function cursorInField(): boolean {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
}

/** Asked right after the person has moved to another page: what the move did not leave behind. */
export const busyAfterMove = (): boolean => fieldsChanged() || hasUnsavedForm() || pageGuards() || cameraLive() || dialogOpen();

/** Asked while the person is still on the page. */
export const busy = (): boolean =>
  busyAfterMove() || cursorInField() || savesInFlight() > 0 || Date.now() - lastSaveEndedAt() < SAVE_SETTLE_MS;
