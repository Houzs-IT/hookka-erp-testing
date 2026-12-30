// What the automatic reload for a missing page file has to know: loads nobody is
// waiting for, and work on screen that a reload would throw away.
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
