// The privacy page is linked from both sign-in screens and from every signed-in account screen,
// from one constant, as a plain new-window link (the phone app opens another host in the browser).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { PRIVACY_POLICY_URL } = await import("../src/lib/privacy-policy.ts");
const src = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const SCREENS = {
  worker: ["src/pages/worker/login.tsx", "src/pages/worker/me.tsx"],
  office: [
    "src/pages/login.tsx",
    "src/pages/change-password.tsx",
    "src/components/layout/topbar.tsx",
    "src/pages/m/components/NavDrawer.tsx",
    "src/pages/m/components/LeftRail.tsx",
    "src/pages/m/components/ModuleMenu.tsx",
  ],
};

test("the two addresses are the public privacy pages, outside the app's own host", () => {
  for (const [who, page] of [["worker", "hookka-worker"], ["office", "hookka-erp"]]) {
    const url = new URL(PRIVACY_POLICY_URL[who]);
    assert.equal(url.protocol, "https:");
    assert.equal(url.host, "houzs-it.github.io");
    assert.ok(url.pathname.endsWith(`/privacy/${page}.html`), url.pathname);
  }
});

test("every sign-in and account screen links it from the constant, in a new window", () => {
  for (const [who, files] of Object.entries(SCREENS)) {
    for (const file of files) {
      const code = src(file);
      const link = new RegExp(`<a\\b[^<]*?href=\\{PRIVACY_POLICY_URL\\.${who}\\}[^<]*?target="_blank"|<a\\b[^<]*?target="_blank"[^<]*?href=\\{PRIVACY_POLICY_URL\\.${who}\\}`, "s");
      assert.match(code.replaceAll("=>", ""), link, file);
      assert.doesNotMatch(code, /privacy\/hookka-/, `${file} writes the address out`);
    }
  }
});

test("the /m/more screen shows the card", () => {
  assert.match(src("src/pages/m/screens/More.tsx"), /<PrivacyPolicyCard \/>/);
});

test("the worker words exist in all four languages", () => {
  assert.match(src("src/lib/worker-i18n.ts"), /'common\.privacy':\s*\{\s*en: 'Privacy policy'/);
  for (const lang of ["ms", "zh", "my"]) {
    assert.ok(JSON.parse(src(`src/lib/worker-lang-${lang}.json`))["common.privacy"], lang);
  }
});
