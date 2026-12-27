// ---------------------------------------------------------------------------
// mobile-mail-center.test.mjs — PRD T-012 R16: the phone's New Email form can
// carry a Cc. Reply, forward and Sign receipt are checked on the mounted Mail
// screens in m-comms-mail.test.mjs.
// ---------------------------------------------------------------------------
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const forms = readFileSync(
  new URL("../src/pages/m/config/forms.ts", import.meta.url),
  "utf8",
);

function builder(name) {
  const start = forms.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `no builder ${name}`);
  const next = forms.indexOf("\nexport function ", start + 1);
  return forms.slice(start, next === -1 ? forms.length : next);
}

test("compose carries a Cc list", () => {
  const b = builder("newMailSpec");
  assert.match(b, /name: "cc"/);
  assert.match(b, /cc: s\(v\.cc\)\.trim\(\)/);
});
