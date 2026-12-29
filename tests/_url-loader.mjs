// Vite's "?url" imports, for tests. A .wasm file becomes a data URL: Node's fetch refuses file: URLs.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (!specifier.endsWith("?url")) return nextResolve(specifier, context);
  const { url } = await nextResolve(specifier.slice(0, -4), context);
  const value = url.endsWith(".wasm")
    ? `data:application/wasm;base64,${(await readFile(fileURLToPath(url))).toString("base64")}`
    : url;
  return { url: `data:text/javascript,${encodeURIComponent(`export default ${JSON.stringify(value)}`)}`, shortCircuit: true };
}
