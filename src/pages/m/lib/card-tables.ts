// ---------------------------------------------------------------------------
// card-tables — the computer's wide tables read as cards on a phone, so no page
// has to be scrolled sideways to understand a row.
//
// Only attributes are written (the page's own React tree is never changed):
// each cell gets its column's name and empty cells are hidden. A list's card is
// two or three short lines (compactCells): the name and the main figure, one or
// two facts, the state. A tap opens the record, or unfolds the rest when there
// is none; the row's buttons sit behind a small "⋯" and the ticks appear once
// "Select" is chosen. Tables that are typed in, and tables in a dialog, show
// four values with the rest behind "Show all details" (cardCells). The styling
// is in pages/m/card-tables.css. Tables of three columns or fewer stay tables,
// and so do those inside [data-swipe-tables] (a report whose columns are read across).
// ---------------------------------------------------------------------------

import { markFade, markPageHead, pressHidden, refreshFilterCounts, type HeadState } from "./phone-head.ts";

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

export type CompactFacts = CellFacts & { buttonsOnly?: boolean };
export type CompactKind = "tool" | "empty" | "title" | "figure" | "state" | "one" | "two" | "extra";

const ACTION_COLUMN = /^(?:actions?|row actions)?$/i;
const TOTAL_COLUMN = /\b(?:total|amount|balance|outstanding|net|value)\b/i;
const COUNT_COLUMN = /\b(?:qty|quantity|score|soh|stock|short|cost|price|minutes?|avg|workers)\b/i;
const NAME_COLUMN = /\b(?:customer|debtor|supplier|creditor|company|party|name|description|product|material|item)\b/i;
const MONEY = /^[-−(]?\s*RM\s*[-−]?[\d,.]+\)?$/;
const DATE = /^\d{1,4}[-/ ](?:\d{1,2}|[A-Z][a-z]{2})[-/ ]\d{2,4}\b/;

/** What each cell of a list's row is on its short card: the name and one figure on the first line, two facts, the state. */
export function compactCells(cells: readonly CompactFacts[]): CompactKind[] {
  const buttons = cells.map((c) => !!c.buttonsOnly && ACTION_COLUMN.test(c.label));
  const base = cardCells(cells.map((c, i) => (buttons[i] ? { ...c, text: "" } : c)));
  const kinds: CompactKind[] = base.map((k) => (k === "title" || k === "empty" || k === "tool" ? k : "extra"));
  const left = (): number[] => kinds.flatMap((k, i) => (k === "extra" && !cells[i].hasBox ? [i] : []));
  const take = (kind: CompactKind, ...tests: ((c: CompactFacts) => boolean)[]): void => {
    for (const test of tests) {
      const i = left().find((n) => test(cells[n]));
      if (i !== undefined) { kinds[i] = kind; return; }
    }
  };
  const plain = (c: CompactFacts): boolean => NOT_A_NAME.test(c.text);
  take("state", (c) => /^(?:status|state)$/i.test(c.label));
  const amount = (c: CompactFacts): boolean => MONEY.test(c.text) && /[1-9]/.test(c.text);
  // A ledger line shows its own amount before the running balance.
  take("figure", (c) => amount(c) && /^(?:debit|credit|dr|cr)\b/i.test(c.label), (c) => MONEY.test(c.text) && TOTAL_COLUMN.test(c.label), amount, (c) => MONEY.test(c.text), (c) => plain(c) && TOTAL_COLUMN.test(c.label), (c) => /^[\d,.]+ (?:\/ [\d,.]+|[a-z]{1,4})$/i.test(c.text), (c) => plain(c) && COUNT_COLUMN.test(c.label));
  const named = (c: CompactFacts): boolean => NAME_COLUMN.test(c.label) && !plain(c) && !MONEY.test(c.text) && !DATE.test(c.text);
  take("one", named, (c) => !plain(c) && !MONEY.test(c.text) && !DATE.test(c.text), () => true);
  take("two", (c) => DATE.test(c.text), (c) => !plain(c), () => true);
  return kinds;
}

/** A value that needs its column's name in front: a bare number, or a date in a column not called Date. */
export const needsLabel = (c: { text: string; label: string }): boolean => NOT_A_NAME.test(c.text) || MONEY.test(c.text) || (DATE.test(c.text) && !/^date$/i.test(c.label));

/** An amount that says nothing without its side of the books. */
export const needsSide = (label: string): boolean => /^(?:debit|credit|dr|cr|balance)\b/i.test(label);

const CONTROL = "input, select, textarea, button, a[href], img, [role=checkbox]";

/** A header's words without the sort arrows drawn beside them. */
const headerText = (th: Element): string => (th.textContent ?? "").replace(/[▲▼⇅↕↑↓]/g, "").replace(/\s+/g, " ").trim();

function labelsOf(table: HTMLTableElement): string[] {
  const row = table.tHead?.rows[0];
  if (!row) return [];
  return [...row.cells].flatMap((th) => Array.from({ length: th.colSpan || 1 }, () => headerText(th)));
}

/** A box to type or choose in, not a tick. */
const isBox = 'textarea, select, input:not([type="checkbox"]):not([type="radio"])';

/** The words of a cell without its buttons' and a drop-down's own. */
function ownWords(td: Element): string {
  let text = td.textContent ?? "";
  for (const b of td.querySelectorAll("button, select")) text = text.replace(b.textContent ?? "", "");
  return text.trim();
}

function markRow(tr: HTMLTableRowElement, labels: string[], compact: boolean): void {
  const cells = [...tr.cells];
  if (cells.length === 1 && cells[0].colSpan > 1) {
    cells[0].setAttribute("data-card", "full");
    if (compact) tr.setAttribute("data-group-row", "");
    return;
  }
  let col = 0;
  const facts = cells.map((td) => {
    const label = labels[col] ?? "";
    col += td.colSpan || 1;
    const hasControl = !!td.querySelector(CONTROL);
    const text = (td.textContent ?? "").trim();
    return { text, hasControl, label, hasBox: hasControl && !!td.querySelector(compact ? isBox : 'textarea, input:not([type="checkbox"]):not([type="radio"])'), buttonsOnly: compact && hasControl && text !== "" && ownWords(td) === "" };
  });
  const kinds: string[] = compact ? compactCells(facts) : cardCells(facts);
  cells.forEach((td, i) => {
    if (td.getAttribute("data-label") !== facts[i].label) td.setAttribute("data-label", facts[i].label);
    if (td.getAttribute("data-card") !== kinds[i]) td.setAttribute("data-card", kinds[i]);
    const tick = facts[i].hasControl && !!td.querySelector('input[type="checkbox"]');
    td.toggleAttribute("data-tick", tick && (!compact || (facts[i].text === "" && facts[i].label === "")));
    if (!compact) return;
    td.toggleAttribute("data-named", needsLabel(facts[i]));
    td.toggleAttribute("data-side", needsSide(facts[i].label));
    td.toggleAttribute("data-money", MONEY.test(facts[i].text));
  });
  tr.toggleAttribute("data-card-more", kinds.includes("extra"));
  if (!compact) return;
  const opens = /\bcursor-pointer\b/.test(tr.className);
  tr.toggleAttribute("data-opens", opens);
  // Two facts too long for one line get a line each.
  const long = (kind: string): number => { const f = facts[kinds.indexOf(kind)]; return f ? f.text.length + (needsLabel(f) ? f.label.length + 1 : 0) : 0; };
  tr.toggleAttribute("data-long-facts", long("two") > 0 && long("one") + long("two") + long("state") > 36);
  // Behind the card's "⋯": the row's buttons, and what a card that opens a record cannot show by a tap.
  const tools = cells.some((td, i) => kinds[i] === "tool" && !td.hasAttribute("data-tick"));
  tr.toggleAttribute("data-row-more", tools || (opens && cells.some((_, i) => kinds[i] === "extra" && facts[i].hasControl)));
}

/** A box for words or a number. A drop-down or a date is changed now and then, not filled in line by line. */
const TYPING = 'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="date"])';

export type RowBoxes = { boxes: number; typing: boolean; tick: boolean };

/** A table people fill in keeps its boxes in sight: several boxes in a row, an amount or a count to type in every row
 *  (a payment against its invoices, a stock count), or ticks that are the job itself (matching the bank). A list
 *  whose one value is being changed in place stays a list. */
export const isTypedIn = (rows: readonly RowBoxes[], ticksChoose: boolean): boolean =>
  rows.some((r) => r.boxes > 1) || (rows.length > 0 && rows.every((r) => r.typing)) || (!ticksChoose && rows.some((r) => r.tick));

const typedIn = (table: HTMLTableElement): boolean =>
  isTypedIn(
    [...(table.tBodies[0]?.rows ?? [])].filter((tr) => tr.cells.length > 1).slice(0, 4).map((tr) => ({
      boxes: [...tr.cells].filter((td) => td.querySelector(isBox)).length,
      typing: !!tr.querySelector(TYPING),
      tick: !!tr.querySelector('input[type="checkbox"]'),
    })),
    // The shared grid's ticks, and those a heading ticks all at once, choose records of a list.
    !!table.closest("[data-grid-box]") || !!table.tHead?.querySelector('input[type="checkbox"]'),
  );

/** `rows`: only these have changed; none given means the whole page. */
function markTables(root: HTMLElement, rows?: ReadonlySet<HTMLTableRowElement>): void {
  if (rows) {
    const known = new Map<HTMLTableElement, string[]>();
    for (const tr of rows) {
      const table = tr.closest("table");
      if (!table?.hasAttribute("data-cards") || !tr.isConnected || tr.parentElement === table.tHead) continue;
      const labels = known.get(table) ?? labelsOf(table);
      known.set(table, labels);
      markRow(tr, labels, table.hasAttribute("data-compact"));
    }
    return;
  }
  for (const table of root.querySelectorAll("table")) {
    const labels = labelsOf(table);
    if (labels.length <= 3 || table.closest("[data-swipe-tables]")) {
      table.removeAttribute("data-cards");
      table.removeAttribute("data-compact");
      continue;
    }
    const compact = !table.closest('[role="dialog"], [aria-modal="true"], .fixed') && !typedIn(table);
    table.setAttribute("data-cards", "");
    table.toggleAttribute("data-compact", compact);
    table.parentElement?.setAttribute("data-cards-box", "");
    let tickAll = false;
    for (const th of table.tHead?.rows[0]?.cells ?? []) {
      const tick = !!th.querySelector('input[type="checkbox"]');
      th.toggleAttribute("data-select-all", tick);
      tickAll ||= tick;
    }
    table.tHead?.toggleAttribute("data-select-all", tickAll);
    for (const body of [...table.tBodies, table.tFoot]) for (const tr of body?.rows ?? []) markRow(tr, labels, compact);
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
  // A box on the page headed with the page's own name again.
  const names = [...root.querySelectorAll("h1")].map((h) => h.textContent?.trim());
  for (const el of root.querySelectorAll("div[data-repeats-bar], h2[data-repeats-bar], h3[data-repeats-bar]")) el.removeAttribute("data-repeats-bar");
  for (const h of root.querySelectorAll("h2, h3")) {
    if (!names.includes(h.textContent?.trim())) continue;
    let box = h;
    for (let p = h.parentElement; p && p !== root && p.textContent?.trim() === h.textContent?.trim() && !p.querySelector("button, input, select"); p = p.parentElement) box = p;
    box.setAttribute("data-repeats-bar", "");
  }
  const ownSearch = [...root.querySelectorAll("input")].some(
    (i) => !i.closest("[data-grid-search]") && (i.type === "search" || /^search/i.test(i.placeholder) || /^search$/i.test(i.getAttribute("aria-label") ?? "")),
  );
  // A row of buttons wraps instead of running off the screen.
  for (const div of root.querySelectorAll("div")) div.toggleAttribute("data-wrap", isButtonRow([...div.children].map((c) => c.tagName)));
  for (const box of root.querySelectorAll("[data-grid-search]")) box.toggleAttribute("data-second-search", ownSearch);
  markWords(root.querySelectorAll("table[data-cards]"));
}

function markWords(parts: Iterable<Element>): void {
  for (const part of parts) for (const button of part.querySelectorAll<HTMLButtonElement>("td button")) {
    if (!button.textContent?.trim()) button.setAttribute("data-word", shortWord(button.title || button.getAttribute("aria-label") || ""));
  }
}

/** What has changed, when it is only rows of tables already marked; undefined asks for the whole page. */
function changedRows(records: readonly MutationRecord[]): Set<HTMLTableRowElement> | undefined {
  const rows = new Set<HTMLTableRowElement>();
  for (const r of records) {
    const at = r.target instanceof Element ? r.target : r.target.parentElement;
    const table = at?.closest("table[data-cards]") as HTMLTableElement | null | undefined;
    if (!at || !table || at.closest("thead")) return undefined;
    const tr = at.closest("tr");
    if (tr) { rows.add(tr); continue; }
    // A table's first rows decide whether it is typed in: look at the whole of it again.
    if (at.tagName !== "TBODY" || (at as HTMLTableSectionElement).rows.length === r.addedNodes.length) return undefined;
    for (const n of r.addedNodes) if (n instanceof HTMLTableRowElement) rows.add(n);
  }
  return rows;
}

export type PhonePage = {
  stop: () => void;
  /** The head's buttons as they are now. */
  head: () => HeadState;
  /** The rows of this page can be ticked. */
  canSelect: () => boolean;
  select: (on: boolean) => void;
  selecting: () => boolean;
};
export type RowMenu = { row: HTMLTableRowElement; buttons: HTMLElement[]; details: boolean };

/** Keeps a full page readable on a phone while it changes. `onHead`: its buttons were looked at again;
 *  `onRowMenu`: the "⋯" of a card with several things behind it was pressed. */
export function watchPhonePage(root: HTMLElement, onHead: (h: HeadState) => void, onRowMenu: (m: RowMenu) => void): PhonePage {
  let frame = 0;
  let pending: Set<HTMLTableRowElement> | null | undefined = null;
  let head: HeadState;
  const all = () => {
    markTables(root);
    tidyPage(root);
    head = markPageHead(root);
    onHead(head);
  };
  const run = () => {
    frame = 0;
    const rows = pending;
    pending = null;
    if (!rows) return all();
    markTables(root, rows);
    markWords([...rows]);
    if (head.heads.some((h) => !h.isConnected)) all();
  };
  const observer = new MutationObserver((records) => {
    const rows = pending === undefined ? undefined : changedRows(records);
    if (!rows) pending = undefined;
    else if (pending) for (const r of rows) (pending as Set<HTMLTableRowElement>).add(r);
    else pending = rows;
    frame ||= requestAnimationFrame(run);
  });
  // "disabled": the "+" of the bar follows the page's own button, which may only change that.
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled"] });
  all();

  const cardOf = (t: EventTarget | null) => (t as HTMLElement).closest<HTMLTableRowElement>("table[data-compact] :is(tbody, tfoot) tr");
  const tickOf = (tr: Element) => tr.querySelector<HTMLInputElement>('td[data-tick] input[type="checkbox"]');
  /** The computer's grid ticks from the cell around a box that takes no clicks itself; elsewhere the box is pressed. */
  const pressTick = (box: HTMLInputElement) => (getComputedStyle(box).pointerEvents === "none" ? (box.closest("td") ?? box) : box).click();
  const selecting = () => root.hasAttribute("data-selecting");
  const select = (on: boolean) => { root.toggleAttribute("data-selecting", on); };

  const openRowMenu = (tr: HTMLTableRowElement) => {
    const opens = tr.hasAttribute("data-opens");
    // A card that opens its record cannot be unfolded by a tap: the buttons inside its other values are listed too.
    const buttons = [...tr.querySelectorAll<HTMLElement>(`td:is([data-card="tool"]:not([data-tick])${opens ? ', [data-card="extra"]' : ""}) :is(button, a[href], [role=button])`)];
    const details = opens && !!tr.querySelector(`td:is([data-card="extra"], [data-card="tool"]) :is(${isBox})`);
    // The computer's grid has a menu of its own behind one button.
    if (buttons.length === 1 && !details && buttons[0].title === "Row actions") pressHidden(buttons[0], tr, "data-acting");
    else if (buttons.length) onRowMenu({ row: tr, buttons, details });
    else tr.toggleAttribute("data-card-open");
  };

  let held: number | undefined;
  let heldAt: HTMLElement | null = null;
  let swallow = 0;
  let pressed = false;
  // Before the page's own handlers: the marks drawn by the row itself, and a tap while rows are being ticked.
  const first = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    if (Date.now() < swallow) { swallow = 0; e.stopPropagation(); e.preventDefault(); return; }
    const card = cardOf(target);
    if (!card) {
      if (target.tagName !== "TR" || !target.hasAttribute("data-card-more")) return;
      e.stopPropagation();
      target.toggleAttribute("data-card-open");
      return;
    }
    if (target === card && card.hasAttribute("data-row-more")) {
      const box = card.getBoundingClientRect();
      if (e.clientX > box.right - 44 && e.clientY < box.top + 44) { e.stopPropagation(); openRowMenu(card); return; }
    }
    const tick = selecting() ? tickOf(card) : null;
    if (tick && target !== tick && !target.closest("td[data-tick]")) { e.stopPropagation(); e.preventDefault(); pressTick(tick); }
  };
  // The computer opens a record on a double click; on a phone one tap does it, or unfolds a row that has none.
  const openOnTap = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    target.closest("[data-stat-note]")?.toggleAttribute("data-open");
    const tr = target.closest("table[data-cards] tbody tr");
    if (!tr || target.closest("input, select, textarea, button, a, label, td[data-tick]")) return;
    tr.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    if (tr.closest("table[data-compact]") && !tr.hasAttribute("data-opens") && tr.hasAttribute("data-card-more")) tr.toggleAttribute("data-card-open");
  };
  // A long press on a row that can be ticked starts ticking with it.
  const drop = () => { window.clearTimeout(held); heldAt = null; };
  const hold = (e: TouchEvent) => {
    drop();
    const tr = cardOf(e.target);
    if (!tr || selecting() || !tickOf(tr) || (e.target as HTMLElement).closest("input, select, textarea, button, a")) return;
    heldAt = tr;
    // eslint-disable-next-line no-restricted-syntax -- a DOM listener, not a component
    held = window.setTimeout(() => {
      heldAt = null;
      pressed = true;
      select(true);
      const box = tickOf(tr);
      if (box) pressTick(box);
      swallow = Date.now() + 700;
    }, 500);
  };
  // The click of a finger that stayed down long must not take the tick away again.
  const lift = () => {
    if (pressed) swallow = Date.now() + 400;
    pressed = false;
    drop();
  };
  const noMenu = (e: MouseEvent) => {
    if (!heldAt && Date.now() >= swallow) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const slid = (e: Event) => { if (e.target instanceof HTMLElement && e.target.hasAttribute("data-tabrow")) markFade(e.target); };
  const counted = () => refreshFilterCounts(root);
  root.addEventListener("click", first, true);
  root.addEventListener("click", openOnTap);
  root.addEventListener("touchstart", hold, { passive: true });
  root.addEventListener("touchmove", drop, { passive: true });
  root.addEventListener("touchend", lift, { passive: true });
  root.addEventListener("touchcancel", lift, { passive: true });
  root.addEventListener("contextmenu", noMenu, true);
  root.addEventListener("scroll", slid, { capture: true, passive: true });
  root.addEventListener("change", counted);
  return {
    head: () => (head = markPageHead(root)),
    canSelect: () => !!root.querySelector("table[data-compact] td[data-tick]"),
    select,
    selecting,
    stop: () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      drop();
      root.removeEventListener("click", first, true);
      root.removeEventListener("click", openOnTap);
      root.removeEventListener("touchstart", hold);
      root.removeEventListener("touchmove", drop);
      root.removeEventListener("touchend", lift);
      root.removeEventListener("touchcancel", lift);
      root.removeEventListener("contextmenu", noMenu, true);
      root.removeEventListener("scroll", slid, true);
      root.removeEventListener("change", counted);
    },
  };
}
