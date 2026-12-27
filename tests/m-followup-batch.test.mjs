// ---------------------------------------------------------------------------
// m-followup-batch.test.mjs — mobile follow-up batch (2026-12-08): M6 notification links, M7 upload retry,
// M8 Employees Back-to-close, M9 Service Order loading, M11 supplier address, M13 hit areas, M16 comments, M17 delivery.
// Mobile files only; desktop is the reference for every rule. Pure helpers + source pins.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { toMobilePath, phoneTargetForDesktopPath } from "../src/pages/m/lib/notification-links.ts";
import { svActionPlan } from "../src/pages/m/screens/orders/sv-actions.ts";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { payloadOf } = await import(pathToFileURL(resolve(process.cwd(), "src/pages/m/screens/suppliers/sup-lib.ts")).href);

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");

test("M6: customer / employee / return links open the existing mobile screen, never a desktop path", () => {
  assert.equal(toMobilePath("/customers?edit=C-7"), "/m/customers/C-7");
  assert.equal(toMobilePath("/customers/C-7"), "/m/customers/C-7");
  assert.equal(toMobilePath("/customers"), "/m/customers");
  assert.equal(toMobilePath("/customers/new"), null, "a literal sub-route is not an id");
  assert.equal(toMobilePath("/employees"), "/m/employees");
  assert.equal(toMobilePath("/employees/W-1"), null, "the computer app has no such page");
  assert.equal(toMobilePath("/delivery-returns/DR-1"), null, "returns have their own full page, not the Delivery list");
  assert.equal(toMobilePath("/procurement/grn"), "/m/procurement?sec=grn", "goods receipts are a tab of the phone screen");
});

test("M6: previously mapped links and the unsafe-link rules are unchanged", () => {
  assert.equal(toMobilePath("/sales/SO-1"), "/m/sales/SO-1");
  assert.equal(toMobilePath("/procurement/PO-1"), "/m/procurement/PO-1");
  assert.equal(toMobilePath("/finance"), "/m/finance");
  assert.equal(toMobilePath("//evil.example"), null);
  assert.equal(toMobilePath("javascript:alert(1)"), null);
  assert.equal(toMobilePath("/customers/../admin"), null);
  assert.equal(toMobilePath("/quality"), null, "no mobile quality module: the card just expands");
  assert.equal(phoneTargetForDesktopPath("/customers", "?edit=C-7"), "/m/customers/C-7");
});

test("M6: record links are not a permission bypass — every /m module route sits behind RouteGuard", () => {
  const layout = read("src/pages/m/MobileLayout.tsx");
  assert.match(layout, /<RouteGuard>/);
  const nav = read("src/pages/m/nav.ts");
  assert.match(nav, /customers: "\/customers"/);
  assert.match(nav, /employees: "\/employees"/);
});

const PERMS = { update: true, confirm: true, create: true, del: true, deliveryCreate: true, invoiceCreate: true, caseCreate: true, customerScoped: false };

test("M9: Edit is held disabled while the edit-eligibility read is in flight, then follows the verdict", () => {
  const edit = (ctx) => svActionPlan({ status: "CONFIRMED", perms: PERMS, ...ctx }).menu.find((m) => m.key === "edit");
  assert.equal(edit({ eligibilityLoading: true }).disabled, true);
  assert.match(edit({ eligibilityLoading: true }).reason, /Checking/);
  assert.equal(edit({ eligibilityLoading: false, eligibility: { editable: true } }).disabled, undefined);
  assert.ok(edit({ eligibilityLoading: false, eligibility: { editable: false, reason: "production_started", startedDept: "Sewing" } }).lockedReason, "a server lock still wins");
  const draft = svActionPlan({ status: "DRAFT", perms: PERMS, eligibilityLoading: true }).menu.find((m) => m.key === "edit");
  assert.equal(draft.disabled, undefined, "DRAFT has no eligibility read, so it is never held");
});

test("M9: SalesDetailGate shows a skeleton instead of the Sales detail while the read is unresolved", () => {
  const src = read("src/pages/m/screens/orders/SalesDetailGate.tsx");
  assert.match(src, /loading && !data/);
  assert.match(src, /aria-busy="true"/);
});

test("M11: supplier edit does not send address unless the user changed it; add and real edits still do", () => {
  const form = { code: "S1", name: "A", ssm: "", contact: "", phone: "", email: "a@b.co", email2: "", email3: "", address: "1 Jalan, KL", terms: "NET30", org: "HOOKKA", status: "ACTIVE" };
  assert.equal("address" in payloadOf(form, { address: "1 Jalan, KL" }), false);
  assert.equal("address" in payloadOf({ ...form, address: " 1 Jalan, KL " }, { address: "1 Jalan, KL" }), false, "whitespace only is not a change");
  assert.equal(payloadOf({ ...form, address: "2 Jalan, KL" }, { address: "1 Jalan, KL" }).address, "2 Jalan, KL");
  assert.equal(payloadOf({ ...form, address: "" }, { address: "1 Jalan, KL" }).address, "", "clearing it is an explicit change");
  assert.equal(payloadOf(form).address, "1 Jalan, KL", "Add supplier sends it");
  assert.match(read("src/pages/m/screens/suppliers/SupplierForm.tsx"), /payloadOf\(v, editing\)/);
});

test("M8: every Employees sheet closes on phone Back (existing useBackToClose through <Sheet backToClose>)", () => {
  const dir = "src/pages/m/screens/employees";
  let n = 0;
  for (const f of readdirSync(resolve(process.cwd(), dir)).filter((x) => x.endsWith(".tsx"))) {
    for (const line of read(`${dir}/${f}`).split(/\r?\n/)) {
      if (!/<Sheet\b/.test(line) || /^\s*(\/\/|\*|\{\/\*)/.test(line) || /useState/.test(line)) continue;
      assert.match(line, /<Sheet backToClose /, `${f}: ${line.trim().slice(0, 60)}`);
      n++;
    }
  }
  assert.ok(n >= 12, `expected the Employees sheets, saw ${n}`);
});

test("M7: a failed meeting upload is retried on its own meeting id, never by saving again", () => {
  const src = read("src/pages/m/screens/comms/meetings/MeetingsScreen.tsx");
  assert.match(src, /const offerUploadRetry = /);
  assert.match(src, /label: "Retry upload"[\s\S]{0,400}await uploadFiles\(id, list\)/);
  const retry = src.slice(src.indexOf("const offerUploadRetry"), src.indexOf("/** Save a new or changed meeting"));
  assert.doesNotMatch(retry, /api\.(post|patch)\b|save\(/, "the retry must not create or change the meeting");
  assert.match(src, /offerUploadRetry\(r\.ids\[0\], sent,/);
  assert.match(src, /offerUploadRetry\(st\.d\.id, sent,/);
});

test("M13: lone small controls use the existing m-hit class (no new component)", () => {
  assert.match(read("src/pages/m/components/QrModal.tsx"), /className="m-hit"\s+onClick=\{onClose\}/);
  // The camera screen is shared by all scanners: 48 px buttons.
  assert.match(read("src/components/scan-overlay.tsx"), /const ROUND = "flex h-12 w-12 /);
  const sheets = read("src/pages/m/screens/comms/meetings/MeetSheets.tsx");
  assert.match(sheets, /className="m-hit" onClick=\{\(\) => onRoomFilter/);
  assert.match(sheets, /className="m-hit" disabled=\{saving\} onClick=\{\(\) => onMove/);
  assert.match(read("src/pages/m/screens/comms/meetings/MeetingEditor.tsx"), /className="m-hit" disabled=\{meetBusy\}/);
});

test("M17: Delivery Return rows are read-only and nothing on the phone navigates to a desktop return route", () => {
  const src = read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx");
  assert.doesNotMatch(src, /navigate\([^)]*delivery-returns/);
  assert.doesNotMatch(src, /Convert to Delivery Return/);
  assert.match(src, /label: "Delivery Returns"/, "linked return information stays visible");
  const mods = read("src/pages/m/config/modules.ts");
  assert.doesNotMatch(mods, /\/sales\/create\?clone=1/);
  assert.doesNotMatch(mods, /label: "Copy SO"/);
});

test("M16: no comment claims a ComingSoon detail that is not mounted; Home.tsx is marked unmounted", () => {
  for (const f of ["src/pages/m/config/modules.ts", "src/pages/m/config/types.ts", "src/pages/m/screens/DocumentDetailScreen.tsx"]) {
    assert.doesNotMatch(read(f), /ComingSoon/, f);
  }
  assert.match(read("src/pages/m/screens/Home.tsx"), /NOT MOUNTED/);
  assert.match(read("src/pages/m/screens/HomePhone.tsx"), /NOT MOUNTED/);
});
