// Print All asks for hundreds of codes at once. They must not be drawn in one piece:
// the page stood still for seconds. What a code holds stays exactly the same.
import test from "node:test";
import assert from "node:assert/strict";
import QRCode from "qrcode";
import { getQRCodeDataURL, prewarmQRCodeDataURLs } from "../src/lib/qr-utils.ts";

const busy = (ms) => { for (const end = performance.now() + ms; performance.now() < end;); };

test("the page gets its turn between the codes, and every code comes out right", async (t) => {
  const real = QRCode.toDataURL.bind(QRCode);
  let drawing = 0;
  let sinceTurn = 0;
  let most = 0;
  t.mock.method(QRCode, "toDataURL", async (data, options) => {
    drawing += 1;
    busy(10);
    sinceTurn += 1;
    most = Math.max(most, sinceTurn);
    return data.startsWith("REAL") ? real(data, options) : `drawn:${data}`;
  });
  let open = true;
  const page = (async () => { while (open) { await new Promise((r) => setImmediate(r)); sinceTurn = 0; } })();
  const codes = Array.from({ length: 40 }, (_, i) => `CODE-${i}`);
  await prewarmQRCodeDataURLs([...codes, "CODE-0"]);
  open = false;
  await page;
  assert.equal(drawing, 40, "each code once");
  assert.ok(most <= 8, `at most a handful in one piece, was ${most}`);
  assert.deepEqual(await Promise.all(codes.map((c) => getQRCodeDataURL(c))), codes.map((c) => `drawn:${c}`));
  assert.equal(drawing, 40, "the second asking draws nothing");
  assert.equal(await getQRCodeDataURL("REAL-1", 600), await real("REAL-1", { width: 600, margin: 2, errorCorrectionLevel: "Q" }));
});

test("one code that cannot be drawn does not hold up the others, and may be asked for again", async (t) => {
  let fail = true;
  t.mock.method(QRCode, "toDataURL", (data) => {
    if (data === "BAD" && fail) throw new Error("too long");
    return Promise.resolve(`drawn:${data}`);
  });
  const [bad, good] = await Promise.allSettled([getQRCodeDataURL("BAD"), getQRCodeDataURL("GOOD")]);
  assert.equal(bad.status, "rejected");
  assert.equal(good.value, "drawn:GOOD");
  fail = false;
  assert.equal(await getQRCodeDataURL("BAD"), "drawn:BAD");
});
