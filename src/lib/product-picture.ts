/**
 * Address of a product photo for an <img>. The answer stays in the browser, so a
 * photo seen once is there at once the next time. `/download` hands out a new
 * temporary address every time, which no browser can keep (0.8 s per photo).
 */
export const productPicture = (fileId: string): string =>
  `/api/files/${encodeURIComponent(fileId)}/stream?inline=1`;
