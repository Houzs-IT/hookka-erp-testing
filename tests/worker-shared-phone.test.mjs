// A phone shared on the floor: what one worker left on it is never shown to the
// next one, and each worker has his own "Got it" and "seen" marks.
// BUG-2026-12-25-951.
import test from "node:test";
import assert from "node:assert/strict";
import React, { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

globalThis.React = React;
globalThis.__BUILD_ID__ = "test";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_stub-loader.mjs", pathToFileURL("./"));
const store = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) },
});

const { MemoryRouter } = await import("react-router-dom");
const { default: WorkerHomePage } = await import("../src/pages/worker/index.tsx");
const { dropOldCopies, ownMarks, readCopy, writeCopy } = await import("../src/pages/worker/phone-memory.ts");

const TODAY = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const signIn = (id) => store.set("hookka.worker.me", JSON.stringify({ id, empNo: id, name: `Worker ${id}` }));
const dayOf = (id, date = TODAY) => ({
  date,
  worker: { id, empNo: id, name: `Worker ${id}`, departmentCode: "FAB_SEW" },
  attendance: { clockIn: "07:41", clockOut: null, workingMinutes: 60, status: "PRESENT" },
  pending: 0, inProgress: 0, doneToday: 0, doneByDept: {}, earningsSen: 0,
});
const home = () => renderToStaticMarkup(h(MemoryRouter, null, h(WorkerHomePage)));

test("the page opens at once with the worker's own copy of today", () => {
  store.clear();
  signIn("A");
  writeCopy("hookka.worker.todayCopy", "A", dayOf("A"));
  assert.match(home(), /07:41/);
});

test("nothing of the previous worker, of yesterday or of the old build is shown", () => {
  store.clear();
  writeCopy("hookka.worker.todayCopy", "A", dayOf("A"));
  writeCopy("hookka.worker.annCopy", "A", [{ id: "n1", title: "For A only", body: "" }]);
  signIn("B");
  assert.doesNotMatch(home(), /07:41|For A only|Worker A/);
  signIn("A");
  writeCopy("hookka.worker.todayCopy", "A", dayOf("A", "2026-01-01"));
  assert.doesNotMatch(home(), /07:41/);
  store.clear();
  signIn("B");
  store.set("hookka.worker.todayCache", JSON.stringify(dayOf("A")));
  assert.doesNotMatch(home(), /07:41/);
  dropOldCopies();
  assert.equal(store.has("hookka.worker.todayCache"), false);
});

test("the first worker keeps the marks the phone had, the next one starts with his own", () => {
  store.clear();
  const KEY = "hookka.worker.ackAnnouncements";
  store.set(KEY, JSON.stringify({ n1: 100 }));
  signIn("A");
  assert.equal(store.get(ownMarks(KEY)), JSON.stringify({ n1: 100 }));
  assert.equal(store.has(KEY), false);
  signIn("B");
  assert.equal(store.get(ownMarks(KEY)), undefined);
  store.set(ownMarks(KEY), JSON.stringify({ n2: 200 }));
  signIn("A");
  assert.equal(store.get(ownMarks(KEY)), JSON.stringify({ n1: 100 }));
});

test("without a signed-in worker nothing is shown and the marks stay where they were", () => {
  store.clear();
  writeCopy("k", "A", { a: 1 });
  assert.equal(readCopy("k"), null);
  store.set("hookka.worker.me", "{not json");
  assert.equal(readCopy("k"), null);
  assert.equal(ownMarks("m"), "m");
});
