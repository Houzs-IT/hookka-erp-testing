// One look for every computer page inside the phone frame: which buttons stay, where the others go, which rows are tabs,
// how number cards share a line, and what a row of a list shows. The page's own controls are pressed, never copied.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { foldPlan, isFigure, isTabRow, mainButton, statColumns } from "../src/pages/m/lib/phone-head.ts";
import { compactCells, isTypedIn, needsLabel, needsSide } from "../src/pages/m/lib/card-tables.ts";

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const b = (word, variant, extra = {}) => ({ word, cls: "", variant, ...extra });

/** The heads of real pages, as their buttons were before this look. */
const HEADS = {
  "Consignment Orders": [b("Scan PO", "outline"), b("New Consignment Order", "primary"), b("Export CSV", "outline", { always: true })],
  Receipts: [b("About this page", undefined, { about: true }), b("New Official Receipt", "outline"), b("New Other Debtor Receipt", "outline"), b("New Customer Receipt", "primary")],
  "Cash Book": [b("About this page", undefined, { about: true }), b("Import CSV", "outline"), b("Auto-match", "outline"), b("Upload bank PDF", "primary")],
  BOM: ["6 pending BOM", "RawMaterial Batch Editor", "Component Kits", "Master Templates"].map((w) => b(w)),
  "WIP Times": [b("Export Excel", "outline"), b("Import Excel")],
  MRP: ["Select materials to order", "Refresh", "Lead times", "Export to Excel"].map((w) => b(w, undefined, { always: true })),
  "Delivery Returns": [b("New Return", "primary")],
};

test("every button a page had is still there: in the bar, on the page, or behind the three dots", () => {
  const where = Object.fromEntries(Object.entries(HEADS).map(([page, buttons]) => {
    const plan = foldPlan(buttons);
    assert.equal(plan.length, buttons.length, page);
    assert.ok(plan.every((p) => ["bar", "page", "sheet"].includes(p)), page);
    assert.ok(plan.filter((p) => p !== "sheet").length <= 1, `${page}: at most one main button`);
    return [page, buttons.filter((_, i) => plan[i] !== "sheet").map((x) => `${plan[buttons.indexOf(x)]}: ${x.word}`)[0] ?? null];
  }));
  assert.deepEqual(where, {
    "Consignment Orders": "bar: New Consignment Order", Receipts: "bar: New Customer Receipt", "Cash Book": "page: Upload bank PDF",
    BOM: null, "WIP Times": null, MRP: null, "Delivery Returns": "bar: New Return",
  });
});

test("the main button is the filled one, a red one never is, and a button alone stays", () => {
  assert.equal(mainButton([b("Delete", "destructive"), b("Save", "primary")]), 1);
  assert.equal(mainButton([b("Void all", "default"), b("Print", "outline")]), -1);
  assert.equal(mainButton([{ word: "Add Asset", cls: "border bg-white" }, { word: "Post", cls: "bg-[#1F1D1B] text-white" }]), 1);
  assert.equal(mainButton([b("Export", "outline"), b("New bill", "outline")]), 1);
  assert.equal(mainButton([b("Export", "outline")]), 0);
  // The button that saves a form keeps its words on the page: a "+" would hide that it posts.
  assert.deepEqual(foldPlan([b("Back", undefined, { always: true }), b("Cancel", "outline"), b("Save as Draft", "outline"), b("Create Order", "primary")]), ["sheet", "sheet", "sheet", "page"]);
});

test("tabs and chips are told apart from a row of commands", () => {
  const plain = (cls, on = false) => ({ cls, on });
  assert.ok(isTabRow("flex flex-wrap", [plain("a", true), plain("b", true)]), "they say it themselves");
  assert.ok(isTabRow("flex gap-1", [plain("px-4 border-b-2 x"), plain("px-4 border-b-2 y"), plain("px-4 border-b-2 y")]), "underlined tabs");
  assert.ok(isTabRow("inline-flex rounded-md border p-0.5", [plain("on"), plain("off"), plain("off")]), "a joined control");
  assert.ok(!isTabRow("flex gap-2", [plain("primary"), plain("outline"), plain("outline")]), "New beside Export and Import is no tab row");
  assert.ok(!isTabRow("grid grid-cols-4", [plain("a", true), plain("b", true)]), "tiles in a grid keep their grid");
});

test("number cards share a line, and a long amount gets the room", () => {
  assert.equal(statColumns(4, "14".length), 4);
  assert.equal(statColumns(3, "RM 12.00".length), 3);
  assert.equal(statColumns(3, "RM 1,234,567.89".length), 2);
  assert.equal(statColumns(2, "RM 1,234,567.89".length), 2);
  for (const yes of ["RM 26,810.00", "-RM 25,900.91", "14", "91.4%", "—", "25m", "3,600"]) assert.ok(isFigure(yes), yes);
  for (const no of ["Framing", "Not posted", "Dec 2026", ""]) assert.ok(!isFigure(no), no);
});

const cell = (label, text, more = {}) => ({ label, text, hasControl: false, ...more });
const tick = cell("", "", { hasControl: true });
const kebab = cell("", "", { hasControl: true });

test("a card: name and main figure, two facts, the state; everything else is kept behind it", () => {
  const row = [tick, cell("No.", "INV-100"), cell("Kind", "INV"), cell("Customer", "Customer A"), cell("Date", "2026-12-01"), cell("Due", "2026-12-31"),
    cell("Total", "RM 100.00"), cell("Outstanding", "RM 40.00"), cell("Status", "OPEN"), kebab];
  const kinds = compactCells(row);
  assert.deepEqual(kinds, ["tool", "title", "extra", "one", "two", "extra", "figure", "extra", "state", "tool"]);
  // Nothing with a value in it is marked empty.
  row.forEach((c, i) => assert.ok(!c.text || kinds[i] !== "empty", c.label));
});

test("a count is the figure when there is no amount, a cell of buttons only is a tool, a box to fill in is never cut to a fact", () => {
  assert.deepEqual(
    compactCells([cell("Order", "PO-1"), cell("Department", "Framing"), cell("Done", "3 / 10"), cell("For stock", "0"), cell("Actions", "EditLog", { hasControl: true, buttonsOnly: true })]),
    ["title", "one", "figure", "two", "tool"],
  );
  assert.equal(compactCells([cell("Code", "A-1"), cell("Name", "Foam"), cell("Price", "5", { hasControl: true, hasBox: true })])[2], "extra");
  assert.ok(needsLabel({ label: "Due", text: "2026-12-31" }) && needsLabel({ label: "Workers", text: "6" }));
  assert.ok(!needsLabel({ label: "Date", text: "2026-12-31" }) && !needsLabel({ label: "Customer", text: "Customer A" }));
});

test("a ledger line says whether its amount is a debit or a credit", () => {
  const line = (debit, credit) => compactCells([cell("Date", "2026-12-01"), cell("Description", "Rent"), cell("Debit", debit), cell("Credit", credit), cell("Balance", "RM 90.00")]);
  assert.equal(line("RM 0.00", "RM 50.00")[3], "figure", "the side with an amount, not the empty one");
  assert.equal(line("RM 50.00", "")[2], "figure");
  assert.ok(needsSide("Debit") && needsSide("Credit") && needsSide("CR") && !needsSide("Total"));
  assert.match(read("pages/m/phone-look.css"), /data-card="figure"\]\[data-money\]:not\(\[data-side\]\)::before \{ display: none/);
});

test("a table people fill in keeps its boxes and ticks in sight", () => {
  const row = (boxes, typing = false, tick = false) => ({ boxes, typing, tick });
  assert.ok(isTypedIn([row(1, true, true), row(1, true, true)], false), "a payment against its invoices: an amount and a Full tick in every row");
  assert.ok(isTypedIn([row(1, true), row(1, true)], false), "a stock count: one box in every row");
  assert.ok(isTypedIn([row(0, false, true)], false), "rows whose tick is the job itself");
  assert.ok(isTypedIn([row(2)], true), "two drop-downs in a row");
  assert.ok(!isTypedIn([row(0, false, true), row(0, false, true)], true), "a list whose ticks are for choosing records");
  assert.ok(!isTypedIn([row(0), row(1, true), row(0)], true), "one value being changed in place");
  assert.ok(!isTypedIn([row(1), row(1)], true), "one drop-down in a row");
  assert.ok(!isTypedIn([], false), "an empty list");
});

test("the marks of number cards count only while the group is a strip", () => {
  for (const line of read("pages/m/phone-look.css").split("\n")) if (/\[data-stat(?:-note|-icon)?\]/.test(line)) assert.match(line, /\[data-stats\]/, line.slice(0, 90));
});

test("the computer never sees any of it", () => {
  const css = read("pages/m/phone-look.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/@layer base \{([^{}]*\{[^{}]*\})\s*\}/g, "$1");
  for (const rule of css.split("}")) {
    const selector = rule.split("{")[0].trim();
    if (!selector) continue;
    for (const one of selector.split(/,\s*(?=\[data-full-page\])/)) assert.ok(one.trim().startsWith("[data-full-page]"), one);
  }
  assert.doesNotMatch(css, /:has\(/, "iOS 15.0 does not know :has()");
  // On a computer the filter boxes and tab marks leave the row as it was, and there is no Filter button.
  assert.match(read("components/ui/data-grid.tsx"), /<div data-phone-filters [^>]*className="contents">/);
  assert.match(read("components/ui/phone-filter-button.tsx"), /if \(!phone\) return null;/);
});

test("the page's own controls are used: hidden buttons are pressed, filter boxes are shown where they stand", () => {
  const head = read("pages/m/lib/phone-head.ts");
  assert.match(head, /el\.click\(\)/);
  for (const f of [head, read("pages/m/lib/card-tables.ts"), read("pages/m/components/PhonePageSheets.tsx")]) {
    assert.doesNotMatch(f, /appendChild|insertBefore|cloneNode|innerHTML|\.append\(|\.prepend\(|\.replaceWith\(/, "React keeps its own nodes");
  }
  assert.match(head, /data-folded/);
  // The only attribute the observer watches is the page's own "disabled", so the marks never wake it.
  assert.match(read("pages/m/lib/card-tables.ts"), /observer\.observe\(root, \{[^}]*attributeFilter: \["disabled"\] \}\)/);
  assert.doesNotMatch(head + read("pages/m/lib/card-tables.ts"), /setAttribute\("disabled"|toggleAttribute\("disabled"|\.disabled = /);
});

test("pages with filters of their own put them behind the one Filter button", () => {
  for (const f of ["work-orders/index", "consignment/index", "consignment/return", "maintenance/sofa-combos", "production/wip-times", "inventory/fabrics", "planning/mrp-phone", "accounting/index"]) {
    assert.match(read(`pages/${f}.tsx`), /data-phone-filters/, f);
  }
});

test("the New Purchase Return form lies above the bottom bar (BUG-2026-12-30-101954)", () => {
  const bar = Number(/zIndex: (\d+)/.exec(read("pages/m/components/BottomTabBar.tsx"))?.[1]);
  const form = Number(/fixed inset-0 z-\[(\d+)\]/.exec(read("pages/purchase-returns/index.tsx"))?.[1]);
  assert.ok(bar > 0 && form > bar, `form ${form}, bar ${bar}`);
});
