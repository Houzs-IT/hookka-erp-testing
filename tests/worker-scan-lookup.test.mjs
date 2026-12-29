// Which cards a sticker, a barcode or a typed number means on the worker phone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { findCards } = await import("../src/pages/worker/scan-lookup.ts");
const { apiTimeoutMs } = await import("../src/lib/api-timeout.ts");
const { whyLost } = await import("../src/pages/worker/lost.ts");
const { deriveBarcodeToken } = await import("../src/lib/job-card-id.ts");
const { parseRackQr } = await import("../src/lib/qr-utils.ts");

const card = (id, departmentCode) => ({ id, departmentCode, status: "WAITING" });
const order = (id, poNo, jobCards) => ({ id, poNo, jobCards });
const arm = order("po-1", "SO-1-01", [card("jc-foam", "FOAM"), card("jc-fibre", "FIBRE")]);
const asked = [];
const get = (body, status = 200) => async (url) => {
  asked.push(url);
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};
const ids = async (...args) => (await findCards(...args)).cards.map((c) => c.jobCard.id);
const found = (...orders) => get({ success: true, data: orders });

test("a card id and the code of a schedule line are one card, never the others of the order", async () => {
  assert.deepEqual(await ids(found(arm), "jc-fibre"), ["jc-fibre"]);
  assert.deepEqual(await ids(found(arm), deriveBarcodeToken("jc-foam", "FOAM"), undefined, true), ["jc-foam"]);
});

test("an order number is every card of it, or those of one department: the worker picks", async () => {
  assert.deepEqual(await ids(found(arm), "so-1-01"), ["jc-foam", "jc-fibre"]);
  assert.deepEqual(await ids(found(arm), "SO-1-01", "fibre"), ["jc-fibre"]);
  assert.match(asked.at(-1), /q=SO-1-01&dept=fibre$/);
});

test("an order that got another number still answers its sticker, but never a barcode", async () => {
  const renamed = order("po-1", "SO-1-01-R1", arm.jobCards);
  assert.deepEqual(await ids(found(renamed), "SO-1-01"), ["jc-foam", "jc-fibre"]);
  assert.deepEqual(await ids(found(renamed), "0412345678", undefined, true), []);
  // Two orders that only look alike: neither.
  assert.deepEqual(await ids(found(renamed, order("po-2", "SO-1-011", [card("x", "FOAM")])), "SO-1-01"), []);
});

test("no answer is not the same as: this sticker is not in the system", async () => {
  for (const [status, why] of [[401, "signIn"], [403, "signIn"], [429, "busy"], [500, "busy"], [503, "busy"]]) {
    await assert.rejects(findCards(get({ success: false }, status), "SO-1-01"), (e) => whyLost(e) === why, `HTTP ${status}`);
  }
  await assert.rejects(findCards(get("<html>"), "SO-1-01"), (e) => whyLost(e) === "busy");
  assert.deepEqual(await findCards(get({ success: false }, 404), "SO-1-01"), { cards: [], day: {} });
  assert.deepEqual((await findCards(found(), "SO-1-01")).cards, []);
});

test("a question that got lost on weak wifi is asked once more, not for ever", async () => {
  const slow = () => new DOMException("no answer", "AbortError");
  const line = () => new TypeError("Failed to fetch");
  for (const lost of [slow, line]) {
    let n = 0;
    const flaky = (times) => async (url) => {
      if (n++ < times) throw lost();
      return found(arm)(url);
    };
    assert.deepEqual(await ids(flaky(1), "jc-foam"), ["jc-foam"]);
    assert.equal(n, 2);
    n = 0;
    await assert.rejects(findCards(flaky(9), "jc-foam"), (e) => whyLost(e) === (lost === slow ? "slow" : "line"));
    assert.equal(n, 2);
  }
  // The server's own refusal is an answer: asked once.
  let asks = 0;
  await assert.rejects(findCards(async () => (asks++, new Response("{}", { status: 503 })), "jc-foam"));
  assert.equal(asks, 1);
});

test("the worker phone stops waiting for a small answer sooner; saves and the office keep their time", () => {
  assert.equal(apiTimeoutMs("/api/worker/scan-lookup", undefined, "GET"), 12_000);
  assert.equal(apiTimeoutMs("/api/worker/work-order/complete", "{}", "POST"), 30_000);
  assert.equal(apiTimeoutMs("/api/worker/clock", "{}", "POST"), 60_000);
  assert.equal(apiTimeoutMs("/api/production-orders", undefined, "GET"), 30_000);
  assert.match(readFileSync("src/lib/api-client.ts", "utf8"), /apiTimeoutMs\(pathOf\(url\), init\?\.body, method\)/);
});

test("the worker's day comes with the answer", async () => {
  const day = { currentDept: "FOAM", offShift: "out", depts: ["FOAM"], sharedDept: "FAB_SEW", outsource: true, first: "DEPT_SCAN_FIRST" };
  const answer = await findCards(get({ success: true, data: [arm], ...day }), "jc-foam");
  assert.deepEqual(answer.day, day);
  assert.equal(answer.cards[0].outsource, true);
});

test("a rack QR is read in every form it was ever printed in", () => {
  const id = "3f2b8c1e-0000-4000-8000-000000000001";
  assert.equal(parseRackQr(`https://erp.hookka.com/r/${id}`), id);
  assert.equal(parseRackQr(`HKRACK:${id}`), id);
  assert.equal(parseRackQr("https://erp.hookka.com/worker/scan?op=FG-PACKING&po=SO-1-01"), null);
});
