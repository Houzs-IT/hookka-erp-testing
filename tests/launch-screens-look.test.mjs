// The app-store screens in their shared look: what a person is told stays, install is offered on a
// computer only, and the posting rules keep every sentence.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const React = await import("react");
globalThis.React = React;
const { renderToStaticMarkup } = await import("react-dom/server");
const { TaskSheet, SheetButton } = await import("../src/components/ui/task-sheet.tsx");
const { isComputer } = await import("../src/lib/pwa-install.ts");
const { rulesList } = await import("../src/lib/use-posting-rules.ts");
const { POSTING_RULES, REPORT_WORDS } = await import("../src/lib/content-report.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the sheet is a named dialog with a heading, its line and a full-width button", () => {
  const html = renderToStaticMarkup(
    React.createElement(TaskSheet, { title: "Request account removal", lead: "Your request goes to IT.", onClose() {}, backCloses: false },
      React.createElement(SheetButton, null, "Send request")),
  );
  assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="([^"]+)"[\s\S]*<h2 id="\1"[^>]*>Request account removal/);
  assert.match(html, /Your request goes to IT\./);
  assert.match(html, /max-w-\[440px\]/);
  assert.match(html, /min-h-\[52px\][^>]*>Send request/);
});

test("install is offered on a computer only; an iPad that says it is a Mac is a tablet", (t) => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => Object.defineProperty(globalThis, "navigator", before));
  const as = (userAgent, maxTouchPoints = 0) => {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent, maxTouchPoints } });
    return isComputer();
  };
  assert.equal(as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130"), true);
  assert.equal(as("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130", 10), true);
  assert.equal(as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605", 5), false);
  assert.equal(as("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/605", 5), false);
  assert.equal(as("Mozilla/5.0 (iPad; CPU OS 12_0) Safari/605", 5), false);
  assert.equal(as("Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile Safari", 5), false);
  assert.equal(as("Mozilla/5.0 (Linux; Android 14; SM-X700) Chrome/130 Safari", 5), false);
});

test("both install entries ask that first, and no phone guide is left", () => {
  for (const f of ["src/components/pwa-install-prompt.tsx", "src/pages/m/components/InstallAppCard.tsx"]) {
    const code = read(f);
    assert.match(code, /isComputer\(\)/, f);
    assert.doesNotMatch(code, /isIosSafari|Add to Home Screen|Tap the Share/, f);
  }
});

test("the posting rules are ticked lines that keep every sentence", () => {
  const text = renderToStaticMarkup(rulesList()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(text, POSTING_RULES);
});

test("a report being sent keeps its sheet open, so a failure is seen", () => {
  assert.match(read("src/components/report-content.tsx"), /const close = \(\) => \{[^}]*if \(busy\) return;/);
});

test("a report says who receives it", () => {
  assert.equal(REPORT_WORDS.to, "Your report goes to the management.");
});

test("account removal keeps its three facts, office and worker", () => {
  const office = read("src/components/account-removal-card.tsx");
  for (const fact of [/goes to the company's IT team, who will contact you/, /personal details it no longer needs/, /kept until that period ends/]) assert.match(office, fact);
  const worker = read("src/components/worker/account-removal.tsx");
  for (const key of ["me.removal.to", "me.removal.removes", "me.removal.keep"]) assert.ok(worker.includes(`t("${key}")`), key);
});

test("the new words are in all four languages", async () => {
  const { missingLangs } = await import("./worker-words.mjs");
  for (const id of ["update.ready", "update.refresh", "update.title", "report.to", "me.removal.sentTitle", "me.removal.done", "login.resetDesc"]) {
    assert.deepEqual(missingLangs(id), [], id);
  }
});

test("Escape over the AI panel closes the report sheet first", () => {
  const code = read("src/components/assistant/AssistantSlideOver.tsx");
  assert.match(code, /useEscapeClose\(onClose, open\)/);
  assert.doesNotMatch(code, /addEventListener\("keydown"/);
});
