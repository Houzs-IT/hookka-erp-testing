// ---------------------------------------------------------------------------
// html-escape.ts — the one HTML escaper for the print windows (HK-06,
// security audit 2026-12-15).
//
// Print / save-as-PDF screens build an HTML string and write it into a new
// window opened on this origin (window.open("") + document.write). Anything
// user-entered that goes into that string — customer / supplier / product
// names, references, descriptions, filter text — must go through escapeHtml,
// or a stored value can run script in the new window with the user's
// session. Safe for element text and for quoted attribute values.
//
// Shared by the browser and the Worker, so PURE — no DOM.
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** HTML-escape any value for a print template. null / undefined → "". */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, (ch) => ENTITIES[ch]);
}
