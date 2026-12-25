const SHOWN_IN_BROWSER = /^(application\/pdf|image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)|video\/(mp4|quicktime|webm|3gpp))$/i;

export function isShownInBrowser(mime: string | null | undefined): boolean {
  return SHOWN_IN_BROWSER.test(String(mime ?? "").trim());
}

// A stored file keeps its type only when a browser shows it as a picture, PDF or video.
export function servedType(mime: string | null | undefined): string {
  return isShownInBrowser(mime) ? String(mime).trim().toLowerCase() : "application/octet-stream";
}
