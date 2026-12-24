// BUG-2026-12-24-865 (HK-0225): Print All drew one 600px PNG per sticker on the
// main thread (386 stickers froze the Fab Cut page for about 6 s). Sticker QRs
// are SVG now: same modules, no PNG encode, sharp at any printed size.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import QRCode from "qrcode";
import { getQRCodeSvgURL } from "../src/lib/qr-utils.ts";

test("sticker QR is an SVG with error correction Q and a 2-module quiet zone", async () => {
  const data = "https://erp.hookka.com/p/" + "a".repeat(64) + "?p=2";
  const url = await getQRCodeSvgURL(data);
  assert.ok(url.startsWith("data:image/svg+xml;charset=utf-8,"));
  const side = QRCode.create(data, { errorCorrectionLevel: "Q" }).modules.size + 4;
  assert.ok(decodeURIComponent(url).includes(`viewBox="0 0 ${side} ${side}"`));
});

test("the sticker print paths draw no PNG QR", () => {
  for (const file of ["src/pages/production/index.tsx", "src/components/qr-img.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /await getQRCodeDataURL|getQRCodeDataURL\(data/, file);
  }
});
