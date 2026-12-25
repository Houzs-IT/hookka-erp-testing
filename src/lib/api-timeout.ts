/** How long an /api request may take before the browser gives up on it. */
export const API_TIMEOUT_MS = 30_000;
/** A file on weak factory wifi. */
export const UPLOAD_TIMEOUT_MS = 180_000;
/** A photo inside a JSON body: the clock-in selfie, an issue report, a case photo. */
export const PHOTO_JSON_TIMEOUT_MS = 60_000;

export function apiTimeoutMs(path: string, body: unknown): number {
  if (typeof FormData !== "undefined" && body instanceof FormData) return UPLOAD_TIMEOUT_MS;
  if (path === "/api/worker/clock") return PHOTO_JSON_TIMEOUT_MS;
  if (typeof body === "string" && body.includes(";base64,")) return PHOTO_JSON_TIMEOUT_MS;
  return API_TIMEOUT_MS;
}
