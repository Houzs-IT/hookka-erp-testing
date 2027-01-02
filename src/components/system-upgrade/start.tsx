// Imported by main.tsx before the router, so that the cover is the first to hear of a key or of "back".
import { createRoot } from "react-dom/client";
import { SystemUpgrade } from "./SystemUpgrade";
import { isCovered } from "./state";

const host = document.createElement("div");
host.setAttribute("data-system-upgrade", "");

let place = { state: null as unknown, href: "" };
/** Called when the cover comes: where the person stays until it is gone. */
export const stayHere = (): void => { place = { state: window.history.state, href: window.location.href }; };

// "Back" under the cover would leave the page with what was typed on it.
window.addEventListener("popstate", (e) => {
  if (!isCovered() || !place.href) return;
  e.stopImmediatePropagation();
  window.history.pushState(place.state, "", place.href);
}, true);
// Nothing behind the cover may hear a key: Escape closes dialogs, and a code scanner types.
window.addEventListener("keydown", (e) => {
  if (!isCovered() || (e.key !== "Escape" && host.contains(e.target as Node | null))) return;
  e.stopImmediatePropagation();
  e.preventDefault();
}, true);

/** A root of its own beside the app: it shows over every page and still works if the app itself cannot draw. */
export function startSystemUpgrade(): void {
  const inner = document.createElement("div");
  host.appendChild(inner);
  // A dialog left open behind the cover must not pull the cursor back to itself.
  for (const name of ["keydown", "paste", "focusin", "pointerdown"]) host.addEventListener(name, (e) => e.stopPropagation());
  document.body.appendChild(host);
  createRoot(inner).render(<SystemUpgrade host={host} onCover={stayHere} />);
}
