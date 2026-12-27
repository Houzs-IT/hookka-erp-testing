// What the worker phone says when a scan does not go through (owner 2026-12-26):
// one card per situation, in plain words, in every language of the worker app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { words } from "./worker-words.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { translateFor } = await import("../src/lib/worker-i18n.ts");
const { readPhoneDay } = await import("../src/pages/worker/scan-types.ts");
const n = await import("../src/pages/worker/scan-notices.ts");
const lost = await import("../src/pages/worker/lost.ts");

const en = (id) => translateFor("en", id);
const LANGS = { en, ...Object.fromEntries(["ms", "my", "zh"].map((l) => [l, (id) => words[l][id] ?? `missing ${id}`])) };
const everyLanguage = (check) => {
  for (const [lang, t] of Object.entries(LANGS)) check(t, lang);
};
const text = (notice) => [notice.title, ...notice.lines].join("\n");
/** Nothing a worker cannot read: no placeholder, no code, no missing word. */
const clean = (s, lang) => assert.doesNotMatch(s, /[{}]|undefined|null|missing |[A-Z]+_[A-Z]+/, `${lang}: ${s}`);

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
/** Every reason the scan routes send, read from the routes themselves. */
function serverCodes() {
  const routes = src("src/api/routes/production-orders.ts");
  const scan = routes.slice(routes.indexOf('app.post("/:id/scan-complete"'), routes.indexOf("// GET /api/production-orders/:id", routes.indexOf('app.post("/:id/scan-complete-shared"')));
  const worker = src("src/api/routes/worker.ts");
  const dept = worker.slice(worker.indexOf('app.post("/dept-scan"'), worker.indexOf("// GET /api/worker/history"));
  const outsource = src("src/api/lib/outsource-issue.ts");
  const files = [scan, src("src/api/lib/scan-gate.ts"), src("src/api/lib/scan-batch.ts"), src("src/api/lib/work-order-scan.ts"), src("src/api/routes/work-orders.ts")];
  return new Set([
    ...files.flatMap((s) => [...s.matchAll(/\bcode:\s*"([A-Z0-9_]+)"/g)].map((m) => m[1])),
    ...[...dept.matchAll(/error:\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]),
    ...outsource.match(/kind: "refused"; code: ([^;]+);/)[1].match(/[A-Z_]+/g),
    ...["STEP_FROM_STOCK", "DEAD_STOCK"],
  ]);
}

test("every reason the server can send has its own card, and no English reaches the other languages", () => {
  const codes = serverCodes();
  for (const known of ["PO_ON_HOLD", "DEBOUNCE", "STICKER_PIECE_GONE", "NO_STEP_HERE", "UNKNOWN_DEPT", "ISSUED_TO_OTHER", "SHEET_GONE", "TRY_AGAIN"]) {
    assert.ok(codes.has(known), `the test no longer finds ${known}`);
  }
  codes.delete("UPSTREAM_INCOMPLETE"); // has its own card, tested below
  codes.delete("DEPT_NOT_SUPPORTED"); // the phone only calls that route for Fabric Cutting and Sewing
  for (const code of codes) {
    everyLanguage((t, lang) => {
      const notice = n.refusalNotice(t, { code, error: "Server words in English.", okDepts: ["FOAM"], currentDept: "FOAM", cardDept: "WEBBING" }, "WEBBING");
      assert.notEqual(notice.title, t("scan.notSavedTitle"), `${code} has no words of its own`);
      assert.ok(!text(notice).includes("Server words"), `${code} in ${lang}`);
      clean(text(notice), lang);
      if (lang !== "en") assert.notEqual(text(notice), text(n.refusalNotice(en, { code, okDepts: ["FOAM"], currentDept: "FOAM", cardDept: "WEBBING" }, "WEBBING")), `${code} is still English in ${lang}`);
    });
  }
});

test("a reason nobody knows says who to show it to, with the server's sentence and never a bare code", () => {
  everyLanguage((t, lang) => {
    const notice = n.refusalNotice(t, { code: "SOMETHING_NEW", error: "The rack is full." });
    assert.equal(notice.title, t("scan.notSavedTitle"));
    assert.deepEqual(notice.lines, [t("scan.notSavedBody"), "The rack is full."]);
    clean(text(n.refusalNotice(t, { code: "SOMETHING_NEW", error: "SOMETHING_NEW" })), lang);
    clean(text(n.refusalNotice(t, {})), lang);
  });
});

test("a department QR without an open day: it counts hours, a job card does not need it", () => {
  assert.equal(
    text(n.refusalNotice(en, { code: "PUNCH_IN_FIRST", error: "PUNCH_IN_FIRST" })),
    "Clock in first\nA department QR counts only after you clock in. Job card stickers can be scanned without clocking in.",
  );
  assert.equal(n.refusalNotice(en, { code: "PUNCH_IN_FIRST" }).button, "home");
  assert.equal(
    text(n.refusalNotice(en, { code: "PUNCHED_OUT", error: "PUNCHED_OUT" })),
    "You have clocked out\nNo need to scan a department QR now. Job card stickers can still be scanned.",
  );
  assert.equal(n.refusalNotice(en, { code: "PUNCHED_OUT" }).button, undefined, "on to the next sticker");
});

test("which card may be finished now: on shift, off shift, outsource, unknown", () => {
  const day = (more) => readPhoneDay({ currentDept: "UPHOLSTERY", ...more });
  assert.equal(n.wrongDept(en, day(), "upholstery "), null);
  const wrong = n.wrongDept(en, day(), "FOAM");
  assert.equal(
    text(wrong),
    "This sticker is for Foam Bonding\nYou are in Upholstery.\nWorking in Foam Bonding now? Scan the Foam Bonding QR first, then this sticker again.\nNot working there? Leave this piece for Foam Bonding.",
  );
  assert.equal(wrong.button, "scanDept");
  // No punch today, or gone home: every card, whatever was scanned that day.
  for (const offShift of ["notIn", "out"]) {
    for (const dept of ["FOAM", "UPHOLSTERY", ""]) assert.equal(n.wrongDept(en, day({ offShift, depts: ["WEBBING"] }), dept), null, `${offShift} ${dept}`);
  }
  assert.equal(n.wrongDept(en, day({ outsource: true }), "FOAM"), null);
  // On shift with no department scanned: said before anybody taps Complete.
  assert.equal(n.wrongDept(en, day({ first: "DEPT_SCAN_FIRST" }), "UPHOLSTERY").button, "scanDept");
  assert.equal(n.wrongDept(en, day({ first: "DEPT_SCAN_FIRST" }), "").title, en("scan.deptFirstTitle"));
  // A shared Sew / Upholstery sticker: Fabric Cutting and Sewing are one section,
  // and from any other department it is stopped like every card (owner 2026-12-27).
  const cutting = readPhoneDay({ currentDept: "FAB_CUT" });
  assert.equal(n.wrongDept(en, cutting, "FAB_SEW", true), null);
  assert.equal(n.wrongDept(en, cutting, "FAB_SEW").button, "scanDept", "a line of Fabric Sewing itself is not shared");
  assert.equal(n.wrongDept(en, day(), "UPHOLSTERY", true), null);
  assert.match(text(n.wrongDept(en, readPhoneDay({ currentDept: "WAREHOUSING" }), "UPHOLSTERY", true)), /^This sticker is for Upholstery\nYou are in Warehous/);
  assert.equal(n.wrongDept(en, readPhoneDay({ currentDept: "WAREHOUSING", offShift: "out" }), "UPHOLSTERY", true), null);
  // Nothing known is never a reason to stop somebody.
  assert.equal(n.wrongDept(en, readPhoneDay(null), "FOAM"), null);
  assert.equal(n.wrongDept(en, readPhoneDay({ currentDept: "" }), "FOAM"), null);
  assert.equal(n.wrongDept(en, day(), ""), null);
  assert.deepEqual(readPhoneDay({ currentDept: 5, depts: "x", offShift: true, sharedDept: 1, outsource: "yes", first: "PUNCH_IN_FIRST" }), {});
  assert.equal(readPhoneDay({ sharedDept: "FAB_SEW" }).sharedDept, "FAB_SEW");
});

test("an order on hold or cancelled is said before Complete", () => {
  assert.equal(n.stoppedNotice(en, { status: "ON_HOLD" }, { status: "WAITING" }).title, en("scan.holdTitle"));
  assert.equal(n.stoppedNotice(en, { status: "CANCELLED" }, { status: "WAITING" }).title, en("scan.cancelledTitle"));
  assert.equal(n.stoppedNotice(en, { status: "IN_PROGRESS" }, { status: "BLOCKED" }).title, en("scan.stoppedTitle"));
  assert.equal(n.stoppedNotice(en, { status: "IN_PROGRESS" }, { status: "WAITING" }), null);
  assert.equal(n.stoppedNotice(en, {}, {}), null);
});

test("two stickers: one scan finishes all, except in Packing and for outsource work", () => {
  const piece = { pieceNo: 1, totalPieces: 2 };
  assert.equal(n.pieceNote(en, piece, "FIBRE"), "2 pieces · one scan finishes all");
  assert.equal(n.pieceNote(en, piece, "PACKING"), "Piece 1 of 2");
  assert.equal(n.pieceNote(en, piece, "FIBRE", true), "Piece 1 of 2");
  assert.equal(n.pieceNote(en, { pieceNo: 1, totalPieces: 1 }, "FIBRE"), "Piece 1 of 1");
  everyLanguage((t, lang) => {
    assert.ok(n.pieceNote(t, piece, "FIBRE").includes("2"), lang);
    clean(n.pieceNote(t, piece, "FIBRE"), lang);
  });
});

test("the second sticker of a finished row says there is nothing left to scan", () => {
  const piece = { pieceNo: 2, totalPieces: 2 };
  const card = (more) => ({ departmentCode: "FIBRE", status: "COMPLETED", pic1Id: "w1", piecePics: [{ pic1Id: "w1" }, {}], ...more });
  const left = (c, slot, who = {}) => n.nothingLeft(en, c, slot, { workerId: "w1", piece, ...who })?.lines[0] ?? null;
  const rowDone = "Your one scan finished all 2 pieces. No need to scan the others.";
  assert.equal(left(card(), {}), rowDone);
  assert.equal(left(card({ pic1Id: null }), {}), rowDone, "read from the pieces too");
  assert.equal(left(card({ status: "TRANSFERRED" }), undefined), rowDone);
  // Somebody else may still put their name on the piece they made, and a piece
  // somebody else signed can still be signed together with them.
  assert.equal(left(card(), {}, { workerId: "w2" }), null);
  assert.equal(left(card({ piecePics: [{ pic1Id: "w1" }, { pic1Id: "w2" }] }), { pic1Id: "w2" }), null);
  assert.equal(left(card({ status: "WAITING", pic1Id: null, piecePics: [] }), {}), null);
  // Every box has its own rack; an outsource worker returns every sticker.
  assert.equal(left(card({ departmentCode: "PACKING" }), {}), null);
  assert.equal(left(card(), {}, { outsource: true }), null);
  // The scanned piece itself.
  assert.equal(left(card(), { pic1Id: "w1" }), en("scan.alreadyDone"));
  assert.equal(left(card(), { pic1Id: "w2", pic2Id: "w3" }), en("scan.bothSlotsFilled"));
  assert.equal(left(card(), { pic1Id: "w2" }, { workerId: "w3" }), null);
  // The barcode of a line finishes what is still open on it, signed or not.
  assert.equal(left(card({ status: "WAITING" }), { pic1Id: "w1" }, { wholeCard: true }), null);
  everyLanguage((t, lang) => clean(text(n.nothingLeft(t, card(), {}, { workerId: "w1", piece })), lang));
});

test("Sew and Upholstery: a finished row with every piece signed takes no more names", () => {
  const row = (more) => ({ id: "jc1", departmentCode: "UPHOLSTERY", status: "COMPLETED", pic1Id: "w1", piecePics: [{ pic1Id: "w1" }, { pic1Id: "w1" }], ...more });
  const left = (c) => n.nothingLeft(en, c, c.piecePics?.[1], { workerId: "w2", piece: { pieceNo: 2, totalPieces: 2 } })?.lines[0] ?? null;
  assert.equal(left(row()), en("scan.doneAlready"));
  assert.equal(left(row({ departmentCode: "FAB_SEW" })), en("scan.doneAlready"));
  // A blank piece, an open row, or no pieces known: the server decides.
  assert.equal(left(row({ piecePics: [{ pic1Id: "w1" }, {}] })), null);
  assert.equal(left(row({ status: "WAITING" })), null);
  assert.equal(left(row({ piecePics: undefined })), null);
  // The old whole-item sewing sticker may complete Upholstery: nothing is said here.
  assert.equal(left(row({ id: "FG-FAB_SEW", departmentCode: "FAB_SEW" })), null);
  // Other departments let a second person sign a piece at any time.
  assert.equal(left(row({ departmentCode: "FIBRE" })), null);
});

test("a locked line of the list names the piece, the department, and whom to tell", () => {
  const step = (departmentCode, more = {}) => ({ id: departmentCode, departmentCode, status: "WAITING", ...more });
  const arm = { part: "Left Arm", code: "5530 -Left Arm", orderNo: "SO-1-01" };
  const locked = { ok: false, code: "UPSTREAM_INCOMPLETE", blockedBy: [step("WEBBING", arm), step("FOAM", arm), step("FAB_CUT")] };
  assert.equal(
    text(n.lineNotice(en, locked)),
    "Cannot scan this yet\nNot scanned yet: Left Arm (Webbing, Foam Bonding), Fabric Cutting\nTell Webbing, Foam Bonding, Fabric Cutting to scan it first.",
  );
  everyLanguage((t, lang) => clean(text(n.lineNotice(t, locked)), lang));
  // Without a part (a pillow, the merged Fab Cut) the code says which piece; a
  // step on another order names that order.
  const other = { ok: false, code: "UPSTREAM_INCOMPLETE", blockedBy: [step("FIBRE", { code: "5543-LONG PILLOW BF-1", orderNo: "SO-2-01", elsewhere: true })] };
  assert.ok(n.lineNotice(en, other).lines[0].endsWith("5543-LONG PILLOW BF-1 (Fibre) · SO-2-01"));
});

test("a sentence that names a button uses the button's own word", () => {
  const names = {
    "scan.batchSingleOnly": ["scan.oneByOne"],
    "scan.cameraDenied": ["scan.tryAgain"],
    "scan.notClockedIn": ["nav.home", "home.clockIn"],
    "scan.goHome": ["nav.home"],
    "scan.blockedThen": ["scan.checkAgain"],
    "scan.waitBody": ["scan.tryAgain"],
    "scan.noLineBody": ["nav.scan", "scan.complete"],
    "scan.notSentBody": ["scan.tryAgain"],
    "scan.busyBody": ["scan.tryAgain"],
    "scan.rackNotSaved": ["common.save"],
    "scan.stockInHow": ["scan.stockIn"],
    "scan.stockInFail": ["scan.stockIn"],
    "scan.rackFull": ["scan.stockIn"],
    "scan.rackBoxGone": ["scan.stockIn"],
    "scan.rackNoLine": ["scan.stockIn"],
    "scan.rackLeave": ["common.exit"],
  };
  const label = (t, key) => t(key).replace(/\s*[(（]\{n\}[)）]/, "");
  everyLanguage((t, lang) => {
    for (const [sentence, buttons] of Object.entries(names)) {
      for (const b of buttons) assert.ok(t(sentence).includes(label(t, b)), `${lang} ${sentence} does not name "${label(t, b)}"`);
    }
  });
  // Burmese and Chinese put button names in quotes, so none is missed above.
  const BROWSER_SETTING = "相机";
  for (const lang of ["my", "zh"]) {
    for (const [key, value] of Object.entries(words[lang])) {
      if (!key.startsWith("scan.")) continue;
      for (const [, quoted] of value.matchAll(/[“「]([^”」]+)[”」]/g)) {
        if (quoted === BROWSER_SETTING) continue;
        assert.ok(names[key]?.some((b) => label(LANGS[lang], b) === quoted), `${lang} ${key}: "${quoted}" is not a button`);
      }
    }
  }
});

test("what became of each line of the list", () => {
  const line = (a) => n.lineNotice(en, { key: "k", ...a });
  assert.equal(line({ ok: true }).title, `${en("scan.completed")} ✓`);
  // Burmese says "mark as finished" on the button and "finished" on the card.
  assert.notEqual(LANGS.my("scan.completed"), LANGS.my("scan.complete"));
  assert.equal(line({ ok: true, already: true, mine: true }).lines[0], en("scan.alreadyDone"));
  assert.equal(line({ ok: true, already: true }).lines[0], en("scan.doneAlready"), "somebody else finished it");
  assert.equal(line({ ok: true, already: true, fromStock: true }).lines[0], en("scan.stepFromStock"));
  assert.equal(line({ ok: true, pending: true }).title, en("scan.sentForApproval"));
  assert.match(text(line({ ok: false, code: "WRONG_DEPT", currentDept: "FIBRE", cardDept: "FOAM" })), /for Foam Bonding\nYou are in Fibre/);
  assert.equal(line({ ok: false, code: "TRY_AGAIN", error: "This piece could not be saved. Try again." }).title, en("scan.busyTitle"));
});

test("no answer: no internet, a slow line, a busy server and a sign-in that ended are four different things", () => {
  const abort = Object.assign(new Error("x"), { name: "AbortError" });
  assert.equal(lost.whyLost(new TypeError("Failed to fetch")), "line");
  assert.equal(lost.whyLost(abort), "slow");
  assert.equal(lost.whyLost(new lost.LostAnswer(503)), "busy");
  assert.equal(lost.whyLost(new lost.LostAnswer(429)), "busy");
  assert.equal(lost.whyLost(new lost.LostAnswer(401)), "signIn");
  assert.equal(lost.whyLost(new lost.LostAnswer(403)), "signIn");
  assert.equal(lost.whyLost(new Error("anything else")), "busy");
  const titles = ["line", "slow", "busy", "signIn"].map((why) => n.lostNotice(en, why).title);
  assert.equal(new Set(titles).size, 4);
  assert.equal(n.lostNotice(en, "signIn").button, "signIn");
  assert.equal(n.lostNotice(en, "busy").button, "again");
  // A sheet is not kept on the phone, so it never says that it is.
  assert.match(text(n.lostNotice(en, "line")), /saved on your phone/);
  assert.doesNotMatch(text(n.sheetLostNotice(en, "line")), /saved/);
  assert.equal(n.sheetLostNotice(en, "slow").button, "again");
  everyLanguage((t, lang) => {
    for (const why of ["line", "slow", "busy", "signIn"]) {
      clean(text(n.lostNotice(t, why)), lang);
      clean(text(n.sheetLostNotice(t, why)), lang);
    }
    for (const notice of [
      n.savedNotice(t), n.notSentNotice(t), n.noCodeNotice(t), n.cameraNotice(t, true), n.cameraNotice(t, false), n.fromStockNotice(t),
      n.notFoundNotice(t, "sticker"), n.notFoundNotice(t, "typed"), n.notFoundNotice(t, "foreign"), n.looseItemNotice(t, "Screws"),
      n.doneNotice(t, { fullDept: "Upholstery", by: ["A", "B"] }), n.doneNotice(t, { mine: true, pieces: 3 }),
    ]) clean(text(notice), lang);
  });
});

test("a box that is no longer in the system: said in the worker's language, with its name", async () => {
  const { rackSaid } = await import("../src/pages/worker/use-stock-in.ts");
  const said = {};
  everyLanguage((t, lang) => {
    const { tone, text: words } = rackSaid(t, { what: "boxGone", names: ["Divan 6FT · SO-7"] });
    assert.equal(tone, "no");
    assert.ok(words.endsWith("\nDivan 6FT · SO-7"), lang);
    clean(words, lang);
    said[lang] = words;
  });
  assert.equal(new Set(Object.values(said)).size, 4);
});
