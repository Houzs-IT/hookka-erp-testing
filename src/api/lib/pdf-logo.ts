// ---------------------------------------------------------------------------
// pdf-logo — the company logo on a pdf-lib document, unpacked and packed only once.
//
// The logo is a 2038 x 907 PNG. `pdf.embedPng` unpacked its pixels and packed them
// again for every document: 0.35 s of the 0.4 s one order takes, and the page stood
// still for it. Its two packed streams (colour and transparency) are kept here and put
// into each further document as they are; what prints is the same to the byte.
// ---------------------------------------------------------------------------
import { PDFDocument, PDFImage, PDFName, PDFRawStream, PngEmbedder } from "pdf-lib";

// Only finished logos: a promise kept here could belong to another request, and a Worker may never settle it.
const kept = new Map<string, PngEmbedder>();

async function pack(base64: string): Promise<PngEmbedder> {
  const embedder = await PngEmbedder.for(Uint8Array.from(atob(base64.replace(/^data:image\/png;base64,/, "")), (ch) => ch.charCodeAt(0)));
  const { context } = await PDFDocument.create();
  const colour = context.lookup(await embedder.embedIntoContext(context)) as PDFRawStream;
  const alpha = (context.lookup(colour.dict.get(PDFName.of("SMask"))) as PDFRawStream | undefined) ?? null;
  // The unpacked pixels (7 MB) are not needed any more.
  const { image } = embedder as unknown as { image: { rgbChannel: Uint8Array; alphaChannel?: Uint8Array } };
  image.rgbChannel = new Uint8Array();
  image.alphaChannel = undefined;
  embedder.embedIntoContext = async (to, ref) => {
    const dict = colour.dict.clone(to);
    if (alpha) dict.set(PDFName.of("SMask"), to.register(PDFRawStream.of(alpha.dict.clone(to), alpha.contents)));
    const stream = PDFRawStream.of(dict, colour.contents);
    if (!ref) return to.register(stream);
    to.assign(ref, stream);
    return ref;
  };
  return embedder;
}

export async function embedLogo(pdf: PDFDocument, base64: string): Promise<PDFImage> {
  let made = kept.get(base64);
  if (!made) {
    made = await pack(base64);
    if (kept.size >= 4) kept.clear(); // one per company; never a pile
    kept.set(base64, made);
  }
  const image = PDFImage.of(pdf.context.nextRef(), pdf, made);
  await image.embed();
  return image;
}
