// What the worker phone says about one sticker (owner 2026-12-26): scanning
// after punch-out, the piece that is not scanned yet, and one scan for a row
// with two stickers. In every language of the worker app.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { words } from "./worker-words.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { translateFor } = await import("../src/lib/worker-i18n.ts");
const { lineText, nothingLeft, pieceNote, readPhoneDay, refusalText, wrongDept } = await import("../src/pages/worker/scan-words.ts");

const en = (id) => translateFor("en", id);
const LANGS = { en, ...Object.fromEntries(["ms", "my", "zh"].map((l) => [l, (id) => words[l][id] ?? `missing ${id}`])) };
const everyLanguage = (check) => {
  for (const [lang, t] of Object.entries(LANGS)) check(t, lang);
};
const clean = (text, lang) => assert.doesNotMatch(text, /[{}]|undefined|missing|[A-Z]+_[A-Z]+/, `${lang}: ${text}`);

test("punched out: the departments of the day are named, any other goes to the office", () => {
  everyLanguage((t, lang) => {
    const some = refusalText(t, { code: "PUNCHED_OUT", okDepts: ["UPHOLSTERY", "FAB_SEW"] });
    assert.ok(some.includes("Upholstery, Fabric Sewing"), lang);
    const none = refusalText(t, { code: "PUNCHED_OUT", okDepts: [] });
    assert.notEqual(some, none);
    for (const text of [some, none, refusalText(t, { code: "PUNCHED_OUT" })]) clean(text, lang);
  });
  assert.equal(
    refusalText(en, { code: "PUNCHED_OUT", okDepts: ["FOAM"] }),
    "You have punched out. You can still complete cards of Foam Bonding. For another department, ask the office.",
  );
});

test("the other refusals keep their own sentence", () => {
  assert.equal(refusalText(en, { code: "PUNCH_IN_FIRST" }), en("scan.deptNeedPunchIn"));
  assert.equal(refusalText(en, { code: "NOT_ISSUED_TO_YOU" }), en("scan.notIssuedToYou"));
  assert.equal(refusalText(en, { code: "ISSUED_TO_OTHER" }), en("scan.issuedToOther"));
  assert.equal(refusalText(en, { code: "PIC_FULL", error: "This piece already has 2 PICs." }), "This piece already has 2 PICs.");
  assert.equal(refusalText(en, {}), en("common.error"));
});

test("wrong department and no department scan yet, in the worker's language", () => {
  assert.equal(
    refusalText(en, { code: "WRONG_DEPT", currentDept: "FOAM", cardDept: "WEBBING", error: "x" }),
    "You are in Foam Bonding. This sticker is for Webbing. Scan the Webbing department QR first to switch, then scan this sticker again.",
  );
  // An older answer without the departments keeps the server's sentence.
  assert.equal(refusalText(en, { code: "WRONG_DEPT", error: "This card belongs to Webbing." }), "This card belongs to Webbing.");
  everyLanguage((t, lang) => {
    clean(refusalText(t, { code: "WRONG_DEPT", currentDept: "FOAM", cardDept: "WEBBING" }), lang);
    clean(refusalText(t, { code: "DEPT_SCAN_FIRST" }), lang);
  });
});

test("which card may be finished now: at work, after punch-out, outsource, unknown", () => {
  const day = (more) => readPhoneDay({ currentDept: "UPHOLSTERY", ...more });
  assert.equal(wrongDept(en, day(), "upholstery "), null);
  assert.deepEqual(wrongDept(en, day(), "FOAM"), { kind: "deptBlock", currentDept: "UPHOLSTERY", stickerDept: "FOAM" });
  // Punched out: every department of the day counts, not the last one only.
  const out = day({ okDepts: ["WEBBING", "UPHOLSTERY"] });
  assert.equal(wrongDept(en, out, "WEBBING"), null);
  assert.equal(wrongDept(en, out, "FOAM").kind, "error");
  assert.equal(wrongDept(en, day({ okDepts: [] }), "UPHOLSTERY").kind, "error");
  assert.equal(wrongDept(en, day({ outsource: true, okDepts: [] }), "FOAM"), null);
  // Nothing known is never a reason to stop somebody.
  assert.equal(wrongDept(en, readPhoneDay(null), "FOAM"), null);
  assert.equal(wrongDept(en, readPhoneDay({ currentDept: "" }), "FOAM"), null);
  assert.equal(wrongDept(en, day(), ""), null);
  assert.deepEqual(readPhoneDay({ currentDept: 5, okDepts: "x", sharedDept: 1, outsource: "yes" }), {});
  assert.equal(readPhoneDay({ sharedDept: "FAB_SEW" }).sharedDept, "FAB_SEW");
});

test("two stickers: one scan finishes all, except in Packing and for outsource work", () => {
  const piece = { pieceNo: 1, totalPieces: 2 };
  assert.equal(pieceNote(en, piece, "FIBRE"), "2 pieces · one scan finishes all");
  assert.equal(pieceNote(en, piece, "PACKING"), "Piece 1 of 2");
  assert.equal(pieceNote(en, piece, "FIBRE", true), "Piece 1 of 2");
  assert.equal(pieceNote(en, { pieceNo: 1, totalPieces: 1 }, "FIBRE"), "Piece 1 of 1");
  everyLanguage((t, lang) => {
    const text = pieceNote(t, piece, "FIBRE");
    assert.ok(text.includes("2"), lang);
    clean(text, lang);
  });
});

test("the second sticker of a finished row says there is nothing left to scan", () => {
  const piece = { pieceNo: 2, totalPieces: 2 };
  const card = (more) => ({ departmentCode: "FIBRE", status: "COMPLETED", pic1Id: "w1", piecePics: [{ pic1Id: "w1" }, {}], ...more });
  const left = (c, slot, who = {}) => nothingLeft(en, c, slot, { workerId: "w1", piece, ...who });
  assert.equal(left(card(), {}), "Already complete. Your one scan finished all 2 pieces. No need to scan again.");
  assert.equal(left(card({ pic1Id: null }), {}), en("scan.rowDone").replace("{n}", "2"), "read from the pieces too");
  assert.equal(left(card({ status: "TRANSFERRED" }), undefined), en("scan.rowDone").replace("{n}", "2"));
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
  everyLanguage((t, lang) => clean(nothingLeft(t, card(), {}, { workerId: "w1", piece }), lang));
});

test("Sew and Upholstery: a finished row with every piece signed takes no more names", () => {
  const row = (more) => ({ id: "jc1", departmentCode: "UPHOLSTERY", status: "COMPLETED", pic1Id: "w1", piecePics: [{ pic1Id: "w1" }, { pic1Id: "w1" }], ...more });
  const left = (c) => nothingLeft(en, c, c.piecePics?.[1], { workerId: "w2", piece: { pieceNo: 2, totalPieces: 2 } });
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

test("a locked line of the list names the piece and the department in words", () => {
  const step = (departmentCode, more = {}) => ({ id: departmentCode, departmentCode, status: "WAITING", ...more });
  const arm = { part: "Left Arm", code: "5530 -Left Arm", orderNo: "SO-1-01" };
  const locked = { ok: false, code: "UPSTREAM_INCOMPLETE", blockedBy: [step("WEBBING", arm), step("FOAM", arm), step("FAB_CUT")] };
  assert.ok(lineText(en, locked).endsWith("Left Arm (Webbing, Foam Bonding), Fabric Cutting"), lineText(en, locked));
  everyLanguage((t, lang) => clean(lineText(t, locked), lang));
  // Without a part (a pillow, the merged Fab Cut) the code says which piece; a
  // step on another order names that order.
  const other = { ok: false, code: "UPSTREAM_INCOMPLETE", blockedBy: [step("FIBRE", { code: "5543-LONG PILLOW BF-1", orderNo: "SO-2-01", elsewhere: true })] };
  assert.ok(lineText(en, other).endsWith("5543-LONG PILLOW BF-1 (Fibre) · SO-2-01"), lineText(en, other));
  assert.equal(lineText(en, { ok: true }), `${en("scan.complete")} ✓`);
  assert.equal(lineText(en, { ok: true, already: true, mine: true }), en("scan.alreadyDone"));
  assert.equal(lineText(en, { ok: true, already: true }), en("scan.doneAlready"), "somebody else finished it");
  assert.equal(lineText(en, { ok: true, pending: true }), en("scan.sentForApproval"));
  assert.match(lineText(en, { ok: false, code: "PUNCHED_OUT", okDepts: ["FIBRE"] }), /cards of Fibre/);
});
