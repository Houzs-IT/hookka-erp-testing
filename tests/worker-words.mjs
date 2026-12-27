// The worker phone's words as the app holds them: English in worker-i18n.ts,
// each other language in its own file. Importing this loads all of them.
import { readFileSync } from "node:fs";

export const i18n = await import(new URL("../src/lib/worker-i18n.ts", import.meta.url).href);
export const words = {};
for (const lang of ["ms", "zh", "my"]) {
  words[lang] = JSON.parse(readFileSync(new URL(`../src/lib/worker-lang-${lang}.json`, import.meta.url), "utf8"));
  await i18n.loadWorkerLang(lang, async () => words[lang]);
}

/** The languages that have no words for this key. */
export function missingLangs(key) {
  const out = ["ms", "zh", "my"].filter((l) => !words[l][key]?.trim());
  return i18n.translateFor("en", key) === key ? ["en", ...out] : out;
}

/** English sentences a page shows by itself instead of asking for the reader's words. */
export function englishOnScreen(page) {
  const jsx = page.slice(page.indexOf("  return (")).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const between = [...jsx.matchAll(/(?<!=)>([^<>{}]*[A-Za-z]{2}[^<>{}]*)</g)].map((m) => m[1].trim());
  const said = [...page.matchAll(/["`]([A-Z][a-z]+ [^"`\n]*)["`]/g)].map((m) => m[1]);
  return [...between, ...said].filter((s) => /[A-Za-z]{2}/.test(s) && !/[;()]/.test(s) && s !== "HOOKKA INDUSTRIES");
}
