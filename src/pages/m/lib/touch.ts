import { useState } from "react";

/** A finger-first device (phone, tablet, foldable), not a mouse desktop. */
export function isTouchDevice(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

/** Whether a list may open its first row beside itself. On a touch device only a
 *  list that was already split when it opened may: unfolding must not move the
 *  person off the screen they are on. */
export function useAutoOpenFirst(canSplit: boolean): boolean {
  const [openedSplit] = useState(canSplit);
  return canSplit && (openedSplit || !isTouchDevice());
}
