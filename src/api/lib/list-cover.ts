// A picture kept inside a record as text (data:image/...;base64,...) goes to a list
// as an address: the list stays small and the browser keeps the picture.
const DATA_PICTURE = /^data:(image\/(?:jpeg|png|webp|gif));base64,/i;

/** Changes whenever the picture changes, so a kept picture is never an old one. */
export function pictureMark(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${text.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

/** The address when the picture is text; anything else (a normal address, nothing) as it is. */
export function coverAddress(cover: string | null, address: string): string | null {
  return cover && DATA_PICTURE.test(cover) ? `${address}?v=${pictureMark(cover)}` : cover;
}

export function pictureBytes(text: string | null): { type: string; bytes: Uint8Array<ArrayBuffer> } | null {
  const m = text ? DATA_PICTURE.exec(text) : null;
  if (!text || !m) return null;
  try {
    return { type: m[1].toLowerCase(), bytes: Uint8Array.from(atob(text.slice(m[0].length)), (ch) => ch.charCodeAt(0)) };
  } catch {
    return null;
  }
}
