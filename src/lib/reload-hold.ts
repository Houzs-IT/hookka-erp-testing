// What the automatic reload for a missing page file has to know: loads nobody is
// waiting for, and work on screen that a reload would throw away.
import { savesInFlight } from "./saves-in-flight";

let ahead = 0;
let held = 0;

/** A load made ahead of time. If it fails, nothing on screen is waiting for it. */
export function loadAhead<T>(load: () => Promise<T>): Promise<T> {
  ahead += 1;
  return load().finally(() => {
    ahead -= 1;
  });
}
export const loadingAhead = (): boolean => ahead > 0;

let unasked = 0;
/** A load the page makes by itself (the camera reader asks every 1.5 s): dealt with, but nobody is told. */
export function loadUnasked<T>(load: () => Promise<T>): Promise<T> {
  unasked += 1;
  return load().finally(() => {
    unasked -= 1;
  });
}
export const loadingUnasked = (): boolean => unasked > 0;

/** Holds the reload until the returned function is called. */
export function holdReload(): () => void {
  held += 1;
  let done = false;
  return () => {
    if (!done) held -= 1;
    done = true;
  };
}
export const reloadHeld = (): boolean => held > 0;

let atPageChange = false;
/** A file failed that no screen waits for: the browser gives it only after a reload. */
export function reloadAtPageChange(): void {
  atPageChange = true;
}
/** Asked at a page change or a quiet moment (use-version-check.ts). */
export const reloadDue = (): boolean =>
  atPageChange && !reloadHeld() && savesInFlight() === 0 && navigator.onLine !== false;
