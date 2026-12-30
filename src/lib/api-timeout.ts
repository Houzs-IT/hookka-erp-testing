/** How long an /api request may take before the browser gives up on it. */
export const API_TIMEOUT_MS = 30_000;
/** A small answer for the worker phone. On a line that died no longer wait helps, a new question does. */
export const WORKER_READ_TIMEOUT_MS = 12_000;
/** A file on weak factory wifi. */
export const UPLOAD_TIMEOUT_MS = 180_000;
/** A photo inside a JSON body: the clock-in selfie, an issue report, a case photo. */
export const PHOTO_JSON_TIMEOUT_MS = 60_000;

export function apiTimeoutMs(path: string, body: unknown, method = ""): number {
  if (method === "GET" && path.startsWith("/api/worker/")) return WORKER_READ_TIMEOUT_MS;
  if (typeof FormData !== "undefined" && body instanceof FormData) return UPLOAD_TIMEOUT_MS;
  if (path === "/api/worker/clock") return PHOTO_JSON_TIMEOUT_MS;
  if (typeof body === "string" && body.includes(";base64,")) return PHOTO_JSON_TIMEOUT_MS;
  return API_TIMEOUT_MS;
}
