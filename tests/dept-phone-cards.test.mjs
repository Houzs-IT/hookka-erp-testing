// The phone's department list: finished jobs can be found and taken back, the card says why a job waits,
// and numbers that are still loading are never shown as 0.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeDone, byDone, inBucket, scanWords } from "../src/pages/production/dept-phone-rows.ts";

globalThis.React = React; // the loader compiles the screen with the classic runtime
const { DeptPhone } = await import("../src/pages/production/dept-phone.tsx");

const today = "2026-05-10";
const row = (over) => ({ id: "r1", poId: "p1", jobCardId: "j1", soId: "SO-1", salesOrderNo: "SO-1", customerName: "A customer", productCode: "BF-1", model: "Model", colour: "", customerPOId: "", customerSO: "", workOrderNo: "", pic1: "", pic1Id: "", pic2: "", pic2Id: "", rack: "", dueDate: "2026-05-01", completedDate: "", status: "WAITING", poStatus: "IN_PROGRESS", piecesTotal: 1, piecesDone: 0, qty: 1, ...over });
const show = (over) => renderToStaticMarkup(h(DeptPhone, {
  name: "Framing", rows: [], today, emptyText: "Loading Framing…", waiting: false, unread: false, search: "", onSearch() {}, onShown() {},
  waitingFor: () => [], racks: null, onRack() {}, onDue() {}, canEdit: true, workers: [], fmtDate: (d) => d,
  onDone() {}, onUndo() {}, onPerson() {}, onSent() {}, onOpenOrder() {}, ...over,
}));

test("Done holds finished jobs only, newest first", () => {
  assert.equal(inBucket(row({ status: "COMPLETED" }), "done", today), true);
  assert.equal(inBucket(row({ status: "TRANSFERRED" }), "done", today), true);
  assert.equal(inBucket(row({}), "done", today), false);
  assert.equal(inBucket(row({ status: "CANCELLED" }), "done", today), false);
  assert.equal(inBucket(row({ status: "COMPLETED", poStatus: "CANCELLED" }), "done", today), false);
  assert.deepEqual([{ completedDate: "2026-05-01" }, { completedDate: "2026-05-09" }].sort(byDone).map((c) => c.completedDate), ["2026-05-09", "2026-05-01"]);
  assert.match(show({ rows: [row({})] }), />Done</);
});

test("undo gives back what the job was before", () => {
  const ev = (eventType, payload, ts = "2026-05-09T02:00:00.000Z") => ({ eventType, payload, ts });
  assert.deepEqual(beforeDone([ev("COMPLETED_DATE_SET", { to: "2026-05-09" }), ev("STATUS_CHANGED", { from: "IN_PROGRESS", to: "COMPLETED" })]), { status: "IN_PROGRESS", dateWasSet: true });
  // The date had been written before the job was finished: it stays.
  assert.deepEqual(beforeDone([ev("STATUS_CHANGED", { from: "PAUSED", to: "COMPLETED" }), ev("COMPLETED_DATE_SET", { to: "2026-05-01" }, "2026-05-01T02:00:00.000Z")]), { status: "PAUSED", dateWasSet: false });
  // Handing a finished job on is not the finishing.
  assert.equal(beforeDone([ev("STATUS_CHANGED", { from: "COMPLETED", to: "TRANSFERRED" }), ev("STATUS_CHANGED", { from: "WAITING", to: "COMPLETED" })]).status, "WAITING");
  assert.equal(beforeDone([]), null);
});

test("the card says what the job waits for and how many pieces are scanned", () => {
  assert.equal(scanWords({ piecesTotal: 8, piecesDone: 3, completedDate: "" }), "3 of 8 pieces scanned");
  for (const c of [{ piecesTotal: 1, piecesDone: 0 }, { piecesTotal: 8, piecesDone: 0 }, { piecesTotal: 8, piecesDone: 8 }]) assert.equal(scanWords({ ...c, completedDate: "" }), "");
  const html = show({ rows: [row({ piecesTotal: 8, piecesDone: 3 })], waitingFor: () => ["Wood Cut"] });
  assert.match(html, /Waiting for (<!-- -->)?Wood Cut(<!-- -->)? first/);
  assert.match(html, /3 of 8 pieces scanned/);
});

test("Undo done never sits where Mark as done was", () => {
  const open = show({ rows: [row({})] });
  assert.ok(open.indexOf("Mark as done") < open.indexOf("Show all details"));
  const src = readFileSync(new URL("../src/pages/production/dept-phone.tsx", import.meta.url), "utf8");
  assert.ok(src.indexOf("Show all details") < src.indexOf(">Undo done<"));
});

test("while nothing is read yet the tiles show a dash, never 0", () => {
  const tiles = (html) => [...html.matchAll(/text-lg font-bold ">([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual(tiles(show({ waiting: true })), ["-", "-", "-", "-", "-"]);
  assert.deepEqual(tiles(show({ unread: true })), ["-", "-", "-", "-", "-"]);
  assert.deepEqual(tiles(show({})), ["0", "0", "0", "0", "0"]);
});

test("typing asks the server as the computer's search does, and Done keeps a date already written", () => {
  const src = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(src, /search=\{gridSearch\}\s+onSearch=\{setGridSearch\}/);
  assert.match(src, /completedDate: row\.completedDate \|\| todayYmdMY\(\), status: "COMPLETED"/);
  // A search lists finished matches too.
  assert.match(show({ rows: [row({ status: "COMPLETED", completedDate: "2026-05-09" })], search: "SO-1" }), /Undo done/);
});
