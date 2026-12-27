// ---------------------------------------------------------------------------
// card-tables — the computer's wide tables read as cards on a phone, so no page
// has to be scrolled sideways to understand a row.
//
// Only attributes are written (the page's own React tree is never changed):
// each cell gets its column's name, empty cells are hidden, and a row shows its
// first four values with the rest behind "Show all details". The styling is in
// pages/m/card-tables.css. Tables of three columns or fewer stay tables,
// and so do those inside [data-swipe-tables] (a report whose columns are read across).
// ---------------------------------------------------------------------------

/** Values a card shows before "Show all details" (the title counts as one). */
export const CARD_FACTS = 4;

export type CellFacts = { text: string; hasControl: boolean; label: string; hasBox?: boolean };
export type CellKind = "tool" | "empty" | "title" | "fact" | "extra";

const BLANK = new Set(["", "—", "-", "–"]);

/** A bare number, amount or share does not say what a row is, and neither does a lane or a document kind. */
const NOT_A_NAME = /^(RM\s*)?[-+]?[\d,.]+%?$/;
const NOT_NAME_COLUMNS = new Set(["#", "Kind", "Lane", "Score"]);
/** The columns where an entry line's item is typed or picked. */
const ITEM_COLUMN = /^(material|description|item|product)\b/i;

/** What each cell of one row is, in order. A tick box or a row menu is a tool; an empty value and a running row
 *  number are not shown; the title is the first value that names the row (else the first value at all). */
export function cardCells(cells: readonly CellFacts[]): CellKind[] {
  const readable = cells.flatMap((c, i) => (c.label === "#" || BLANK.has(c.text) ? [] : [i]));
  // A new line's item is a box, not words: the box heads the card, never a quantity or a total.
  const box = cells.findIndex((c) => c.hasBox && BLANK.has(c.text) && ITEM_COLUMN.test(c.label));
  const title = box >= 0 ? box : readable.find((i) => !NOT_NAME_COLUMNS.has(cells[i].label) && !NOT_A_NAME.test(cells[i].text)) ?? readable[0];
  // The state of a row is always on the card: it takes one of the fact places wherever its column sits.
  const state = readable.find((i) => i !== title && /^(status|state)$/i.test(cells[i].label));
  let facts = state === undefined ? 0 : 1;
  return cells.map((c, i) => {
    if (c.label === "#") return "empty";
    if (i === box) return "title";
    if (BLANK.has(c.text)) return c.hasControl ? "tool" : "empty";
    if (i === title) return "title";
    if (i === state) return "fact";
    facts += 1;
    return facts < CARD_FACTS ? "fact" : "extra";
  });
}

const CONTROL = "input, select, textarea, button, a[href], img, [role=checkbox]";

/** A header's words without the sort arrows drawn beside them. */
const headerText = (th: Element): string => (th.textContent ?? "").replace(/[▲▼⇅↕↑↓]/g, "").replace(/\s+/g, " ").trim();

function labelsOf(table: HTMLTableElement): string[] {
  const row = table.tHead?.rows[0];
  if (!row) return [];
  return [...row.cells].flatMap((th) => Array.from({ length: th.colSpan || 1 }, () => headerText(th)));
}

function markRow(tr: HTMLTableRowElement, labels: string[]): void {
  const cells = [...tr.cells];
  if (cells.length === 1 && cells[0].colSpan > 1) {
    cells[0].setAttribute("data-card", "full");
    return;
  }
  let col = 0;
  const facts = cells.map((td) => {
    const label = labels[col] ?? "";
    col += td.colSpan || 1;
    return { text: (td.textContent ?? "").trim(), hasControl: !!td.querySelector(CONTROL), label, hasBox: !!td.querySelector('textarea, input:not([type="checkbox"]):not([type="radio"])') };
  });
  const kinds = cardCells(facts);
  cells.forEach((td, i) => {
    if (td.getAttribute("data-label") !== facts[i].label) td.setAttribute("data-label", facts[i].label);
    if (td.getAttribute("data-card") !== kinds[i]) td.setAttribute("data-card", kinds[i]);
    td.toggleAttribute("data-tick", !!td.querySelector('input[type="checkbox"]'));
  });
  tr.toggleAttribute("data-card-more", kinds.includes("extra"));
}

function markTables(root: HTMLElement): void {
  for (const table of root.querySelectorAll("table")) {
    const labels = labelsOf(table);
    if (labels.length <= 3 || table.closest("[data-swipe-tables]")) {
      table.removeAttribute("data-cards");
      continue;
    }
    table.setAttribute("data-cards", "");
    table.parentElement?.setAttribute("data-cards-box", "");
    let tickAll = false;
    for (const th of table.tHead?.rows[0]?.cells ?? []) {
      const tick = !!th.querySelector('input[type="checkbox"]');
      th.toggleAttribute("data-select-all", tick);
      tickAll ||= tick;
    }
    table.tHead?.toggleAttribute("data-select-all", tickAll);
    for (const body of [...table.tBodies, table.tFoot]) for (const tr of body?.rows ?? []) markRow(tr, labels);
  }
}

/** A heading that names a record (it has a number in it) stays; the page's own name is already in the bar. */
export const repeatsBar = (heading: string): boolean => !/\d/.test(heading);

/** Two buttons side by side, or a button after a drop-down. */
export function isButtonRow(tags: readonly string[]): boolean {
  const first = tags.findIndex((t) => t === "BUTTON" || t === "SELECT");
  return first >= 0 && tags.slice(first + 1).includes("BUTTON");
}

/** The word beside an icon: the first part of its title, or "More" when that is a sentence. */
export function shortWord(title: string): string {
  const first = title.split(/ [—·(-] |[(.,:]/)[0].trim();
  return first && first.length <= 18 ? first : "More";
}

function tidyPage(root: HTMLElement): void {
  for (const h1 of root.querySelectorAll("h1")) h1.toggleAttribute("data-repeats-bar", repeatsBar(h1.textContent ?? ""));
  const ownSearch = [...root.querySelectorAll("input")].some(
    (i) => !i.closest("[data-grid-search]") && (i.type === "search" || /^search/i.test(i.placeholder)),
  );
  // A row of buttons wraps instead of running off the screen.
  for (const div of root.querySelectorAll("div")) div.toggleAttribute("data-wrap", isButtonRow([...div.children].map((c) => c.tagName)));
  for (const box of root.querySelectorAll("[data-grid-search]")) box.toggleAttribute("data-second-search", ownSearch);
  for (const button of root.querySelectorAll<HTMLButtonElement>("table[data-cards] td button")) {
    if (!button.textContent?.trim()) button.setAttribute("data-word", shortWord(button.title || button.getAttribute("aria-label") || ""));
  }
}

/** Keeps every table under `root` readable as cards. Returns the cleanup. */
export function watchCardTables(root: HTMLElement): () => void {
  let frame = 0;
  const run = () => {
    frame = 0;
    markTables(root);
    tidyPage(root);
  };
  const observer = new MutationObserver(() => {
    frame ||= requestAnimationFrame(run);
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  run();

  // "Show all details" is drawn by the row itself, so a tap on it lands on the row, not on a cell.
  const toggle = (e: MouseEvent) => {
    const tr = e.target as HTMLElement;
    if (tr.tagName !== "TR" || !tr.hasAttribute("data-card-more")) return;
    e.stopPropagation();
    tr.toggleAttribute("data-card-open");
  };
  // The computer opens a record on a double click; on a phone one tap does it.
  const openOnTap = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const tr = target.closest("table[data-cards] tbody tr");
    if (!tr || target.closest("input, select, textarea, button, a, label")) return;
    tr.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  };
  root.addEventListener("click", toggle, true);
  root.addEventListener("click", openOnTap);
  return () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    root.removeEventListener("click", toggle, true);
    root.removeEventListener("click", openOnTap);
  };
}
