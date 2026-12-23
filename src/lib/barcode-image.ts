import JsBarcode from "jsbarcode";

/** Code 128 image of a token, "" when it cannot be drawn. The bitmap is large
 *  so a print stays sharp for the scan gun; CSS sets the printed size. */
export function barcodeDataUrl(token: string): string {
  try {
    const canvas = document.createElement("canvas");
    JsBarcode(canvas, token, { format: "CODE128", width: 4, height: 100, displayValue: false, margin: 8 });
    return canvas.toDataURL("image/png");
  } catch {
    return "";
  }
}
