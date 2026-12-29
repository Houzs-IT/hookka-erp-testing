// ---------------------------------------------------------------------------
// phone-head — what sits above the list of a computer page on a phone: its
// buttons, rows of tabs, number cards and filters. Only attributes are written
// (React keeps its own nodes); the look is in pages/m/phone-look.css and the
// sheets are drawn by components/PhonePageSheets.tsx.
//
// The buttons themselves stay in the page, hidden: the sheet presses the real
// one, so its handler, its permission and its disabled state are the page's own.
// ---------------------------------------------------------------------------
import { shortWord } from "./card-tables.ts";

// ── Rules, free of the page (tests/phone-frame-look.test.mjs) ───────────────

export type ButtonFacts = { word: string; cls: string; variant?: string };

/** Drawn as the page's main button: a filled one. */
const FILLED = /(?:^|\s)bg-\[#(?:6B5C32|1F1D1B|111827)\]|(?:^|\s)bg-(?:primary|black)\b/i;
const MAKES_NEW = /^\+?\s*(?:new|add|record)\b/i;
const RED = /(?:text|bg|border)-(?:red-|\[#(?:9A3A2D|B42318|A8322A|DC2626|991B1B|9B1C1C)\])/i;
const RED_WORD = /^(?:delete|void|remove|cancel)\b/i;

const isFilled = (b: ButtonFacts): boolean => b.variant === "default" || b.variant === "primary" || (!b.variant && FILLED.test(b.cls));
export const isDanger = (b: ButtonFacts): boolean => b.variant === "destructive" || RED.test(b.cls) || RED_WORD.test(b.word);
/** Shown as "+" in the bar. "Create ..." is not: on a form that is the button that saves it. */
export const makesNew = (word: string): boolean => MAKES_NEW.test(word);

/** Where each button of a head goes: "+" in the bar, left in the page, or a line behind "⋯". None is dropped. */
export function foldPlan(buttons: readonly (ButtonFacts & { always?: boolean; about?: boolean })[]): ("bar" | "page" | "sheet")[] {
  const free = buttons.flatMap((b, i) => (b.always || b.about ? [] : [i]));
  const main = free[mainButton(free.map((i) => buttons[i]))];
  return buttons.map((b, i) => (i !== main ? "sheet" : makesNew(b.word) ? "bar" : "page"));
}

/** Which buttons of a page's head stay: the main one (filled, a "New ..." first), else the first "New ...". -1: none.
 *  A button that is alone stays. */
export function mainButton(buttons: readonly ButtonFacts[]): number {
  if (buttons.length === 1) return 0;
  const filled = buttons.flatMap((b, i) => (isFilled(b) && !isDanger(b) ? [i] : []));
  return filled.find((i) => makesNew(buttons[i].word)) ?? filled[0] ?? buttons.findIndex((b) => makesNew(b.word));
}

/** `on`: it says of itself that it is one of several choices. */
export type TabFacts = { cls: string; on: boolean };

/** A row of choices, one of them on: tabs, status chips, a joined control. A row of commands is not. */
export function isTabRow(rowClass: string, buttons: readonly TabFacts[]): boolean {
  if (buttons.length < 2 || /(?:^|\s)(?:inline-)?grid(?:\s|$)/.test(rowClass)) return false;
  if (buttons.some((b) => b.on)) return true;
  if (buttons.every((b) => /\bborder-b-2\b/.test(b.cls))) return true;
  const styles = new Map<string, number>();
  for (const { cls } of buttons) styles.set(cls, (styles.get(cls) ?? 0) + 1);
  const oneDiffers = styles.size === 2 && [...styles.values()].includes(1);
  const joined = /\boverflow-hidden\b/.test(rowClass) || (/\bp-(?:0\.5|1)\b/.test(rowClass) && /\b(?:bg|border)\b/.test(rowClass));
  return oneDiffers && joined;
}

/** A figure on a number card: an amount, a count, a share, a time, or nothing yet. */
export const isFigure = (text: string): boolean => /^(?:[—–-]|[-−+]?\s*(?:RM\s*)?[-−+]?[\d,]+(?:\.\d+)?\s*(?:%|ms|s|m|h|d|k|M|pcs|days?|hrs?|min)?)$/.test(text.trim());

/** How many number cards stand side by side: at most four, two when the longest figure needs the room. */
export function statColumns(cards: number, longest: number, width = 351): number {
  let cols = cards === 4 || cards > 6 ? 4 : Math.min(3, cards);
  while (cols > 2 && longest * 8.4 + 16 > width / cols) cols -= 1;
  return cols;
}

// ── Marks on the page ───────────────────────────────────────────────────────

/** A dialog keeps its own look. */
const inDialog = (el: Element): boolean => !!el.closest('[role="dialog"], [aria-modal="true"], .fixed');

const words = (el: Element): string => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** An arrow to the page before; the bar has one of its own. */
const isBack = (el: Element): boolean => !!el.querySelector(".lucide-arrow-left, .lucide-chevron-left") && !words(el);

/** A control's own words; an icon answers with its title. */
export function controlWord(el: Element): string {
  const own = words(el);
  if (/[A-Za-z]{2}/.test(own)) return own;
  if (!own && isBack(el)) return "Back";
  const title = (el.getAttribute("title") || el.getAttribute("aria-label") || "").trim();
  return own === "i" && !title ? "About this page" : title.length <= 40 && title ? title : shortWord(title);
}

/** The small "i" of an explanation. */
const isAbout = (el: Element): boolean => words(el) === "i" || /^about\b/i.test(controlWord(el));

const factsOf = (el: Element): ButtonFacts => ({ word: controlWord(el), cls: el.getAttribute("class") ?? "", variant: el.getAttribute("data-variant") ?? undefined });

/** Says of itself that it is one of several choices. */
const isChoice = (b: Element, all: readonly Element[]): boolean =>
  b.hasAttribute("aria-selected") || b.hasAttribute("aria-current") || (b.hasAttribute("aria-pressed") && all.filter((x) => x.hasAttribute("aria-pressed")).length > 1);
const activeOf = (row: Element): Element | undefined => {
  const kids = [...row.children];
  const said = kids.find((b) => ["aria-selected", "aria-pressed", "aria-current"].some((a) => (b.getAttribute(a) ?? "false") !== "false"));
  if (said) return said;
  const cls = kids.map((b) => b.className);
  return kids.find((_, i) => cls.filter((c) => c === cls[i]).length === 1);
};

const lastActive = new WeakMap<Element, Element>();

/** Which side of a swiping row has more. */
export function markFade(row: HTMLElement): void {
  const room = row.scrollWidth - row.clientWidth;
  const side = room < 4 ? "" : row.scrollLeft < 4 ? "right" : row.scrollLeft > room - 4 ? "left" : "both";
  if ((row.getAttribute("data-fade") ?? "") !== side) row.setAttribute("data-fade", side);
}

function markTabRows(root: HTMLElement): void {
  const rows: HTMLElement[] = [];
  for (const row of root.querySelectorAll<HTMLElement>("div, nav, span, [role=tablist]")) {
    if (row.childElementCount < 2) continue;
    const buttons = [...row.children].filter((c) => c.tagName === "BUTTON");
    // A word beside the tabs (what the amounts mean) is allowed; other controls are not.
    const others = row.childElementCount - buttons.length;
    const is = row.hasAttribute("data-tabs")
      || (buttons.length >= 2 && others <= 1 && !row.closest("table")
        && ![...row.children].some((c) => c.tagName !== "BUTTON" && c.querySelector("button, select, input"))
        && !/^(?:INPUT|SELECT|A|LABEL)$/.test([...row.children].find((c) => c.tagName !== "BUTTON")?.tagName ?? "")
        && isTabRow(row.className, buttons.map((b) => ({ cls: b.className, on: isChoice(b, buttons) }))));
    const mark = is && !inDialog(row);
    if (row.hasAttribute("data-tabrow") !== mark) row.toggleAttribute("data-tabrow", mark);
    if (mark) rows.push(row);
  }
  for (const row of rows) {
    const active = activeOf(row);
    if (active instanceof HTMLElement && lastActive.get(row) !== active) {
      lastActive.set(row, active);
      const box = row.getBoundingClientRect(), at = active.getBoundingClientRect();
      if (box.width && (at.left < box.left || at.right > box.right - 24)) row.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
    }
    markFade(row);
  }
}

const CARD_LOOK = /(?:^|\s)(?:border|shadow|bg-white|rounded)/;

/** The leaf that holds a card's figure: its largest or boldest words. */
function figureOf(card: Element): Element | undefined {
  const leaves = [...card.querySelectorAll("*")].filter((e) => !e.closest("svg") && words(e) && ![...e.children].some((c) => words(c) && !/^(?:SPAN|SMALL|SUP)$/.test(c.tagName)));
  return leaves.find((e) => isFigure(words(e))) ?? leaves.find((e) => /\btext-(?:lg|xl|2xl|3xl|\[(?:1[7-9]|2\d|3\d)px\])/.test(e.className));
}

/** A card with a list of figures in it (an aging, a breakdown) is read down, not in a strip. */
const isList = (card: Element): boolean => [...card.querySelectorAll("*")].filter((e) => !e.childElementCount && isFigure(words(e))).length > 3;

function markStats(root: HTMLElement): void {
  for (const group of root.querySelectorAll<HTMLElement>(".grid")) {
    const cards = [...group.children];
    const fits = cards.length >= 2 && cards.length <= 12 && !inDialog(group) && !group.closest("table, form")
      && cards.every((c) => c.tagName !== "BUTTON" && c.tagName !== "LABEL" && (CARD_LOOK.test(c.getAttribute("class") ?? "") || CARD_LOOK.test(c.firstElementChild?.getAttribute("class") ?? ""))
        && !c.querySelector("input, select, textarea, table, button, h2, ul, ol") && words(c).length <= 170 && !isList(c));
    const figures = fits ? cards.map(figureOf) : [];
    const is = fits && figures.every(Boolean) && figures.filter((f) => f && isFigure(words(f))).length * 2 >= cards.length;
    group.toggleAttribute("data-stats", is);
    if (!is) continue;
    const longest = Math.max(...figures.map((f) => (f ? words(f).length : 0)));
    const cols = String(statColumns(cards.length, longest));
    if (group.getAttribute("data-stats-cols") !== cols) group.setAttribute("data-stats-cols", cols);
    cards.forEach((card, i) => {
      card.setAttribute("data-stat", "");
      figures[i]?.setAttribute("data-figure", "");
      for (const el of card.querySelectorAll("p, div, span")) if (el !== figures[i] && !el.contains(figures[i] ?? null) && !el.parentElement?.closest("[data-stat-note]") && words(el).length > 34) el.setAttribute("data-stat-note", "");
      for (const svg of card.querySelectorAll("svg")) (svg.parentElement && svg.parentElement !== card && !words(svg.parentElement) ? svg.parentElement : svg).setAttribute("data-stat-icon", "");
    });
  }
}

/** The box of a page's head: from its heading outwards until the buttons beside it are in, never the list or a form. */
function headOf(h1: Element, root: HTMLElement): HTMLElement | null {
  let found: HTMLElement | null = null;
  for (let el = h1.parentElement, up = 0; el && el !== root && up < 4; el = el.parentElement, up += 1) {
    if (el.hasAttribute("data-page-box") || el.querySelector("table, textarea, [data-grid-search], article, [data-phone-filters], h2, h3")) break;
    const typed = [...el.querySelectorAll("input")].some((i) => i.type !== "file" && i.type !== "checkbox" && i.type !== "month");
    const count = el.querySelectorAll("button, a[href]").length;
    if (typed || count > 16) break;
    if (count || el.querySelector("label, select")) found = el;
  }
  return found;
}

/** What may go behind "⋯": a command, not a choice, a period, or part of an open panel. */
function commandsOf(head: HTMLElement): HTMLElement[] {
  return [...head.querySelectorAll<HTMLElement>("button, a[href], label")].filter((el) => {
    if (el.closest("h1, [data-tabrow], .absolute, [role=menu], [role=listbox], [role=note]")) return false;
    if (el.tagName === "LABEL" && !el.querySelector('input[type="file"]')) return false;
    if ((el.tagName === "BUTTON" && el.closest("label")) || (el.tagName === "A" && el.querySelector("button"))) return false;
    // ‹ Dec 2026 › is one control: its arrows have no words.
    const beside = el.parentElement ? [...el.parentElement.children].filter((c) => c.tagName === "BUTTON") : [];
    return !(beside.length >= 2 && beside.filter((b) => !/[A-Za-z]{2}/.test(words(b))).length >= 2 && beside.some((b) => /\d{4}/.test(words(b))));
  });
}

/** Words of a head that are still on the screen once the folded buttons are not. */
function wordsLeft(node: Element): boolean {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) { if ((child.textContent ?? "").trim()) return true; continue; }
    if (!(child instanceof HTMLElement)) continue;
    if (child.hasAttribute("data-folded") || child.hasAttribute("data-repeats-bar") || (child.tagName === "P" && child.previousElementSibling?.hasAttribute("data-repeats-bar"))) continue;
    if (/^(?:BUTTON|SELECT|INPUT)$/.test(child.tagName) || wordsLeft(child)) return true;
  }
  return false;
}

export type HeadState = { heads: HTMLElement[]; folded: HTMLElement[]; main: HTMLElement | null };

function markHeads(root: HTMLElement): HeadState {
  const heads = new Set<HTMLElement>(root.querySelectorAll<HTMLElement>("[data-phone-head]"));
  for (const h1 of root.querySelectorAll("h1")) {
    if (inDialog(h1)) continue;
    const head = headOf(h1, root);
    if (head && ![...heads].some((h) => h.contains(head))) heads.add(head);
  }
  const commands = [...heads].flatMap(commandsOf);
  // A page can say that a button of its own always goes behind "⋯" (data-phone-fold).
  const plan = foldPlan(commands.map((c) => ({ ...factsOf(c), always: c.hasAttribute("data-phone-fold") || isBack(c), about: isAbout(c) })));
  const inBar = commands[plan.indexOf("bar")] ?? null;
  const folded = commands.filter((_, i) => plan[i] === "sheet");
  const hide = new Set(inBar ? [...folded, inBar] : folded);
  for (const el of root.querySelectorAll<HTMLElement>("[data-folded]")) if (!hide.has(el)) el.removeAttribute("data-folded");
  for (const el of hide) el.setAttribute("data-folded", "");
  for (const el of root.querySelectorAll<HTMLElement>("[data-head]")) if (!heads.has(el)) { el.removeAttribute("data-head"); el.removeAttribute("data-head-empty"); }
  for (const head of heads) {
    head.setAttribute("data-head", "");
    head.toggleAttribute("data-head-empty", !wordsLeft(head));
  }
  return { heads: [...heads], folded, main: inBar };
}

/** The boxes that only pad the page: their padding is the frame's already. */
function markPageBoxes(root: HTMLElement): void {
  let el = root.firstElementChild;
  for (let depth = 0; el instanceof HTMLElement && depth < 5; depth += 1) {
    if (el.tagName !== "DIV" || /(?:^|\s)(?:border|bg-white|shadow|grid|fixed)(?:\s|$)/.test(el.className)) break;
    el.setAttribute("data-page-box", el.childElementCount > 1 ? "stack" : "only");
    if (el.childElementCount !== 1) break;
    el = el.firstElementChild;
  }
}

/** Boxes drawn around a list, from the table out to the page: on a phone each row is a box of its own. */
function markListBoxes(root: HTMLElement): void {
  const boxes = new Set<Element>();
  for (const table of root.querySelectorAll("table[data-compact]")) {
    for (let el = table.parentElement; el && el !== root && !el.hasAttribute("data-page-box") && !boxes.has(el); el = el.parentElement) boxes.add(el);
  }
  for (const el of root.querySelectorAll("[data-list-box]")) if (!boxes.has(el)) el.removeAttribute("data-list-box");
  for (const el of boxes) el.setAttribute("data-list-box", "");
}

/** A finger needs 40px: every button that is drawn as one. A word in a sentence stays a word. */
function markTaps(root: HTMLElement): void {
  for (const b of root.querySelectorAll("button:not([data-tap])")) if (!inDialog(b) && /(?:^|\s)(?:border|bg-|h-\d|px-)/.test(b.className) && /[A-Za-z]{2}/.test(words(b))) b.setAttribute("data-tap", "");
}

export function markPageHead(root: HTMLElement): HeadState {
  markPageBoxes(root);
  markListBoxes(root);
  markTabRows(root);
  markStats(root);
  markTaps(root);
  const state = markHeads(root);
  markFilterButtons(root);
  return state;
}

// ── Filters ─────────────────────────────────────────────────────────────────

/** The page's own filter controls; a table's stay with their table when its own button is pressed. */
export function filterBoxes(root: HTMLElement, from?: Element | null): HTMLElement[] {
  const grid = from?.closest("[data-grid-box]");
  return [...root.querySelectorAll<HTMLElement>("[data-phone-filters]")].filter((b) => {
    if (inDialog(b) || b.closest("[hidden]") || b.parentElement?.closest("[data-phone-filters]")) return false;
    const own = b.closest("[data-grid-box]");
    return !grid || !own || own === grid;
  });
}

/** How many of them are set away from their first choice. */
export function filtersSet(boxes: readonly HTMLElement[]): number {
  let n = 0;
  for (const box of boxes) {
    // A box that counts for itself is believed.
    if (box.hasAttribute("data-filters-set")) { n += Number(box.getAttribute("data-filters-set")); continue; }
    for (const s of box.querySelectorAll("select")) if (!/^(?:Sort by|Filter by)$/.test(s.getAttribute("aria-label") ?? "") && s.selectedIndex > 0) n += 1;
    for (const i of box.querySelectorAll<HTMLInputElement>('input[type="date"], input[type="month"]')) if (i.value) n += 1;
    for (const row of box.querySelectorAll("[data-tabrow]")) { const on = activeOf(row); if (on && on !== row.firstElementChild) n += 1; }
  }
  return n;
}

function markFilterButtons(root: HTMLElement): void {
  const buttons = [...root.querySelectorAll<HTMLElement>("[data-filter-button]")];
  // The page's own button, beside its own search box, stands for the table's too.
  const own = buttons.some((b) => !b.closest("[data-grid-box]"));
  for (const b of buttons) {
    b.toggleAttribute("data-second-filter", own && !!b.closest("[data-grid-box]"));
    const n = filtersSet(filterBoxes(root, b));
    if (n) b.setAttribute("data-set", String(n));
    else b.removeAttribute("data-set");
  }
}
export const refreshFilterCounts = markFilterButtons;

// ── Pressing the real button ────────────────────────────────────────────────

/** Presses a hidden button of the page. What it opens beside itself needs it in its place, so it is shown until the
 *  next touch elsewhere; when nothing opens it is hidden again at once. */
export function pressHidden(el: HTMLElement, holder: HTMLElement | null, mark = "data-showing"): void {
  const near = el.parentElement;
  const before = near?.childElementCount ?? 0;
  const marked = [el, holder].filter((x): x is HTMLElement => !!x);
  for (const m of marked) m.setAttribute(mark, "");
  const scrolls = !!holder && holder.getBoundingClientRect().top < 52;
  if (scrolls) holder.scrollIntoView({ block: "center" });
  const hide = () => {
    document.removeEventListener("pointerdown", away, true);
    for (const m of marked) m.removeAttribute(mark);
  };
  const away = (e: Event) => {
    if (!near?.contains(e.target as Node)) hide();
  };
  const press = () => {
    el.click();
    // eslint-disable-next-line no-restricted-syntax -- a DOM helper, not a component
    setTimeout(() => {
      const opened = el.isConnected && (el.getAttribute("aria-expanded") === "true" || (near?.childElementCount ?? 0) > before);
      if (opened) document.addEventListener("pointerdown", away, true);
      else hide();
    }, 80);
  };
  // A menu closes when the page scrolls: let the scrolling above end first.
  // eslint-disable-next-line no-restricted-syntax -- as above
  if (scrolls) setTimeout(press, 120);
  else press();
}

export const commandFacts = (el: HTMLElement) => ({ word: controlWord(el), danger: isDanger(factsOf(el)), disabled: el.matches(":disabled, [aria-disabled=true]"), why: el.matches(":disabled") ? el.title : "" });
