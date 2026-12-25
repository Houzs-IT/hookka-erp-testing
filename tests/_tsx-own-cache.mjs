// Preloaded by `npm test` for every test file. tsx keeps its compiled files in
// ONE temp folder per Windows user and lists it at every process start. With
// several worktrees that folder grew to 86,000 files and doubled the time of
// 1,200 processes, so each checkout gets its own folder: tmp/ is ignored by
// git and goes with the worktree. Only tsx sees the folder, tests keep the
// real temp folder.
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../tmp/tsx-cache", import.meta.url));
mkdirSync(dir, { recursive: true });
const names = ["TMPDIR", "TEMP", "TMP"];
const before = names.map((n) => process.env[n]);
for (const n of names) process.env[n] = dir;
await import("tsx/esm");
names.forEach((n, i) => {
  if (before[i] === undefined) delete process.env[n];
  else process.env[n] = before[i];
});
