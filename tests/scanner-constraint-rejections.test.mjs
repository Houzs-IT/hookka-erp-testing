// A phone refuses a zoom, a focus or its light ("Unsupported focusMode", "The
// associated Track is in an invalid state"): normal on real phones, and it once
// reached the error feed 21 times a day, because applyConstraints() answers with a
// promise and try/catch around it catches nothing. So there is one place that asks
// the camera (lib/scan/lens.ts), and it takes every refusal.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createLens } from "../src/lib/scan/lens.ts";

test("only the lens asks the camera for anything", () => {
  const files = readdirSync("src", { recursive: true }).map((f) => `src/${f}`.replaceAll("\\", "/")).filter((f) => /\.tsx?$/.test(f));
  assert.deepEqual(files.filter((f) => /\.applyConstraints\(/.test(readFileSync(f, "utf8"))), ["src/lib/scan/lens.ts"]);
});

test("a phone that refuses everything: no unhandled rejection, and no light that is not there", async () => {
  const refused = [];
  const onRefused = (error) => refused.push(error);
  process.on("unhandledRejection", onRefused);
  const track = {
    getCapabilities: () => ({ zoom: { min: 1, max: 8, step: 0.1 }, torch: true, focusMode: ["continuous", "manual"], focusDistance: { min: 0.1, max: 5, step: 0.01 } }),
    applyConstraints: async () => { throw new DOMException("The associated Track is in an invalid state"); },
  };
  const lens = createLens(track);
  await lens.reset();
  assert.equal(await lens.torch(true), false);
  assert.equal(lens.isLit(), false);
  await lens.focusOn(0.4, 0.6);
  await lens.nudge();
  lens.aimFor(0.05);
  for (let now = 100; now < 2000; now += 100) { lens.step(now); await null; }
  await new Promise((done) => setTimeout(done, 20));
  process.off("unhandledRejection", onRefused);
  assert.deepEqual(refused, []);
});

test("a phone that tells nothing about its camera is used as it is", async () => {
  for (const track of [null, {}, { getCapabilities: () => { throw new Error("no"); }, applyConstraints: async () => {} }]) {
    const lens = createLens(track);
    assert.deepEqual([lens.canZoom, lens.hasTorch], [false, false]);
    lens.aimFor(0.1);
    lens.step(1000);
  }
});

/** What the camera was asked for last. */
function phone(abilities) {
  const asked = {};
  return { asked, getCapabilities: () => abilities, applyConstraints: async ({ advanced: [wish] }) => void Object.assign(asked, wish) };
}

test("an iPhone with several lenses is not switched to its wide 0.5x lens", async () => {
  const track = phone({ zoom: { min: 0.5, max: 10 }, torch: true });
  const lens = createLens(track);
  await lens.reset();
  assert.ok(track.asked.zoom >= 1, `starts at ${track.asked.zoom}`);
});

test("the zoom goes in small steps to what fits, and stays there once it was read", async () => {
  const track = phone({ zoom: { min: 1, max: 10 }, focusMode: ["continuous"] });
  const lens = createLens(track);
  await lens.reset();
  const from = lens.zoom();
  const seen = [from];
  lens.aimFor(0.08); // small in the picture: nearer
  for (let now = 1000; now < 9000; now += 60) { lens.step(now); await null; await null; if (lens.zoom() !== seen.at(-1)) seen.push(lens.zoom()); }
  assert.ok(seen.at(-1) > from * 1.2, "it came nearer");
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] / seen[i - 1] < 1.3, `a jump from ${seen[i - 1]} to ${seen[i]}`);
  lens.stay();
  lens.step(20_000);
  assert.equal(lens.zoom(), seen.at(-1));
  lens.home();
  for (let now = 21_000; now < 40_000; now += 60) { lens.step(now); await null; await null; }
  assert.ok(Math.abs(lens.zoom() / from - 1) < 0.05, "back to the start when nothing is there");
});
