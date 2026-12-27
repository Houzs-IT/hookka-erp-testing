import { useState } from "react";

/** A finger-first device (phone, tablet, foldable), not a mouse desktop. */
export function isTouchDevice(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

/** The full-width card grid: a tablet whose list is neither beside a detail nor
 *  about to open one. */
export function showsTabletGrid(mode: string, inPane: boolean, autoOpen: boolean): boolean {
  return mode !== "phone" && !inPane && !autoOpen;
}

/** Whether a list may open its first row beside itself. On a touch device only a
 *  list that was already split when it opened may: unfolding must not move the
 *  person off the screen they are on. */
export function useAutoOpenFirst(canSplit: boolean): boolean {
  const [openedSplit] = useState(canSplit);
  return canSplit && (openedSplit || !isTouchDevice());
}
