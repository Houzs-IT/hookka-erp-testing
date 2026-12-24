// Cover photos of product models (Products -> Catalog) for a PDF, shrunk so a
// quotation with thirty of them can still be emailed.
import { fetchModelPhotoBytes } from "./generate-product-catalogue-pdf";

export type ModelPhoto = { dataUrl: string; width: number; height: number };
type PhotoFile = { id: string; resourceId: string; contentType?: string; sortOrder?: number | null; uploadedAt?: string };

const MAX_PX = 480;

/** The cover per model: lowest sort order, then the newest, as the Catalog shows it. */
export function coverFiles(files: PhotoFile[], families: Iterable<string>): Map<string, string> {
  const wanted = new Set(families);
  const sorted = files
    .filter((f) => wanted.has(f.resourceId) && (!f.contentType || f.contentType.startsWith("image/")))
    .sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9) || (b.uploadedAt ?? "").localeCompare(a.uploadedAt ?? ""));
  const out = new Map<string, string>();
  for (const f of sorted) if (!out.has(f.resourceId)) out.set(f.resourceId, f.id);
  return out;
}

async function shrink(bytes: Uint8Array, mimeType: string): Promise<ModelPhoto> {
  const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer], { type: mimeType }));
  const scale = Math.min(1, MAX_PX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas");
  ctx.fillStyle = "#fff"; // a transparent PNG would turn black as a JPEG
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return { dataUrl: canvas.toDataURL("image/jpeg", 0.82), width: canvas.width, height: canvas.height };
}

/** A model without a photo, or whose photo cannot be read, is left out. */
export async function loadModelPhotos(families: Iterable<string>): Promise<Record<string, ModelPhoto>> {
  const out: Record<string, ModelPhoto> = {};
  try {
    const res = await fetch("/api/files?resourceType=modular");
    const j = (await res.json()) as { success?: boolean; data?: PhotoFile[] };
    if (!res.ok || !j.success || !Array.isArray(j.data)) return out;
    await Promise.all([...coverFiles(j.data, families)].map(async ([family, id]) => {
      try {
        const got = await fetchModelPhotoBytes(id);
        if (got) out[family] = await shrink(got.bytes, got.mimeType);
      } catch (e) { console.warn(`[quotation] photo of ${family} skipped`, e); }
    }));
  } catch (e) { console.warn("[quotation] photos skipped", e); }
  return out;
}
