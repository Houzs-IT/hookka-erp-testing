// ---------------------------------------------------------------------------
// worker-login-signin-text.test.mjs — the worker login showed the FIRST-TIME
// SETUP sentence ("Create a 6-digit PIN for this employee number…") under
// "Sign in" as well, telling a worker who already has a PIN to create one.
// ---------------------------------------------------------------------------
import { i18n, missingLangs } from "./worker-words.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const page = readFileSync(resolve(process.cwd(), 'src/pages/worker/login.tsx'), 'utf8').replace(/\r\n/g, '\n');
const dict = readFileSync(resolve(process.cwd(), 'src/lib/worker-i18n.ts'), 'utf8').replace(/\r\n/g, '\n');

test('sign-in mode shows the sign-in sentence, setup mode keeps the setup one', () => {
  assert.match(page, /mode === "login"\s*\n\s*\? t\("login\.signInDesc"\)/);
  assert.match(page, /mode === "setup"\s*\n\s*\? t\("login\.setupDesc"\)/);
});

test('the sign-in sentence exists in all four languages', () => {
  assert.deepEqual(missingLangs("login.signInDesc"), []);
  assert.doesNotMatch(i18n.translateFor("en", "login.signInDesc"), /Create a 6-digit PIN/);
});

test('Forgot PIN opens the self-service reset, in all four languages', () => {
  assert.match(page, /setMode\("reset"\);\n\s*setNotice\(null\);/);
  for (const id of ['login.forgotPin', 'login.resetTitle', 'login.resetSubmit', 'login.phoneLast4', 'login.phoneLocked']) {
    assert.deepEqual(missingLangs(id), [], id);
  }
});
