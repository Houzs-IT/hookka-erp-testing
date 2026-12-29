// mobile-qa-rest.test.mjs — the rest of the mobile QA audit (Phase 1 SO + Phase 2 DO), owner 2026-12-01.
// BUG-2026-12-01-651 … 658. Each test names the audit item it pins.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lockInvoiceNo, pickInvoiceId, podEarlierAttempts, staleStatusError, doDetailActions } from "../src/pages/m/lib/do-mobile.ts";
import { newEditLine, soEditItemsBody, editItemFromServer } from "../src/pages/m/lib/so-edit.ts";
import { doneStageLabel } from "../src/pages/m/lib/so-detail.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("D-M3 (BUG-651): an invoiced DO links the invoice the lock reason names", () => {
  const reason = "Cannot edit Delivery Order — Invoice INV-2611-111 has been issued against it. Delete or void the invoice first to unlock the DO.";
  assert.equal(lockInvoiceNo(reason), "INV-2611-111");
  assert.equal(lockInvoiceNo(null), "");
  assert.equal(lockInvoiceNo("something else"), "");
  // The search is a partial match: only the exact number is taken.
  assert.equal(pickInvoiceId([{ id: "a", invoiceNo: "INV-2611-1110" }, { id: "b", invoiceNo: "INV-2611-111" }], "INV-2611-111"), "b");
  assert.equal(pickInvoiceId([], "INV-2611-111"), "");
  // The lock text this parses is the server's.
  assert.match(read("src/api/lib/lock-helpers.ts"), /Invoice \$\{inv\.invoiceNo\} has been issued against it/);
  const detail = read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx");
  assert.match(detail, /const invoiceNo = lockInvoiceNo\(lockReason\);/);
  assert.match(detail, /navigate\(invId \? `\/m\/invoices\/\$\{encodeURIComponent\(invId\)\}` : "\/m\/invoices"\)/);
});

test("D-M2 (BUG-652): DO proof photos are server-stamped uploads, and the server names who captured it", () => {
  const sheet = read("src/pages/m/screens/delivery/DeliveryPodSheet.tsx");
  assert.match(sheet, /stampPodPhoto\(small, podStampLines\(doNo, Date\.now\(\) \+ \(offsetRef\.current \?\? 0\)\)\)/);
  assert.match(sheet, /photoIds: uploadedPhotoIds\(tiles\),/);
  assert.match(sheet, /photoDataUrls: \[\],/);
  assert.match(sheet, /photosBlocker\(tiles\)/);
  assert.match(read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx"), /<DeliveryPodSheet\n\s+open=\{podOpen\}\n\s+doId=\{docId\}\n\s+doNo=\{doNo\}/);
  const server = read("src/api/routes/delivery-orders/_helpers.ts");
  assert.match(server, /const podCapturedBy = await actorName\(c, pod\.capturedBy\);/);
  assert.match(server, /capturedBy: podCapturedBy,/);
});

test("D-M4 (BUG-653): earlier proofs of an undone delivery are shown, newest first", () => {
  const doc = { podEarlierAttempts: [
    { receiverName: "Ali", deliveredAt: "2026-11-01T02:00:00Z", undoneAt: "2026-11-02T02:00:00Z", photoDataUrls: ["data:x", 3] },
    { receiverName: "Siti", deliveredAt: "2026-11-05T02:00:00Z" },
  ] };
  const got = podEarlierAttempts(doc);
  assert.deepEqual(got.map((a) => a.receiverName), ["Siti", "Ali"]);
  assert.deepEqual(got[1].photoDataUrls, ["data:x"]);
  assert.deepEqual(podEarlierAttempts({}), []);
  // Re-capture follows desktop: only while no POD is on the DO.
  assert.equal(doDetailActions("DELIVERED", false, true).canCapturePod, false);
  assert.match(read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx"), /aria-label="Earlier delivery attempt"/);
});

test("D-M6 (BUG-654): a status move from an out-of-date screen is refused before anything is written", () => {
  const label = (s) => s.toLowerCase();
  assert.equal(staleStatusError("LOADED", "LOADED", label), null);
  assert.equal(staleStatusError("LOADED", "", label), null);
  assert.match(staleStatusError("LOADED", "IN_TRANSIT", label), /already moved this delivery order to in_transit/);
  const actions = read("src/pages/m/screens/delivery/actions.ts");
  assert.match(actions, /if \(fromStatus\) \{\n\s+const now = await readDo\(id\)/);
  assert.match(read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx"), /putStatus\(docId, ACTION_TARGET\[key\], credit\.ask, status\)/);
});

test("M4 (BUG-655): Add item gives a blank line the server prices", () => {
  const line = newEditLine("new-1");
  assert.equal(line.qty, "1");
  assert.equal(line.edit, undefined);
  const [out] = soEditItemsBody([{ ...line, category: "BEDFRAME", productCode: "1003-(K)", divan: "10", leg: "4" }]);
  // Left out, so the server derives the surcharges (a sent 0 would be stored as 0).
  for (const k of ["divanPriceSen", "legPriceSen", "specialOrderPriceSen", "totalHeightPriceSen", "id"]) assert.ok(!(k in out), k);
  assert.equal(out.divanHeightInches, 10);
  // A saved line still sends its surcharges.
  const saved = editItemFromServer({ id: "i1", itemCategory: "BEDFRAME", productCode: "X", quantity: 1, divanPriceSen: 5000, legPriceSen: 0 }, 0);
  assert.equal(soEditItemsBody([saved])[0].divanPriceSen, 5000);
  const sheet = read("src/pages/m/screens/so/SoEditSheet.tsx");
  assert.match(sheet, /setItems\(\(list\) => \[\.\.\.list, newEditLine\(`new-\$\{Date\.now\(\)\}`\)\]\)/);
  assert.match(sheet, /catalog=\{it\.edit \? null : catalog\}/);
});

test("SO polish 4 (BUG-657): no 'Done: Draft' on an order that was never a draft", () => {
  assert.equal(doneStageLabel("Draft", [{ fromStatus: "CONFIRMED", toStatus: "IN_PRODUCTION" }]), "Order created");
  assert.equal(doneStageLabel("Draft", [{ fromStatus: "DRAFT", toStatus: "CONFIRMED" }]), "Draft");
  assert.equal(doneStageLabel("In Production", []), "In Production");
});

test("SO polish 1/5/6/7 (BUG-657): no floating bar, current create text, mobile loader, real user in history", () => {
  // Owner 2026-12-01: "anything floating in the detail, put in the option" — SO and DO detail.
  assert.doesNotMatch(read("src/pages/m/screens/SalesOrderDetail.tsx"), /SalesOrderActionBar|BottomDock/);
  const doDetail = read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx");
  assert.doesNotMatch(doDetail, /<BottomDock/);
  assert.match(doDetail, /aria-label="Delivery order actions"/);
  assert.doesNotMatch(read("src/pages/m/config/forms.ts"), /from the desktop app/);
  assert.match(read("src/router.tsx"), /<SM><MobileLayout \/><\/SM>/);
  const so = read("src/api/routes/sales-orders.ts");
  assert.equal((so.match(/body\.changedBy = await actorName\(c, body\.changedBy\);/g) ?? []).length, 2);
  // Confirm looks the name up in the same trip as its other checks, then stores it.
  assert.match(so, /const \[dup, changedBy, incompleteProducts, actor\] = await Promise\.all\(\[[\s\S]*?\n    actorName\(c, body\.changedBy, few\),[\s\S]*?\n  body\.changedBy = changedBy;/);
});

test("DO polish 1/2 (BUG-658): repair note on service lines; the Dispatched DO's button says where it goes", () => {
  assert.equal(doDetailActions("LOADED", false, false).primary?.label, "Mark In Transit");
  const detail = read("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx");
  assert.match(detail, /repairPartsLabel\(parseRepairScope\(/);
  assert.match(detail, /Repair: \{repair\}/);
});
