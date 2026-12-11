// ---------------------------------------------------------------------------
// scan-finance.ts — OCR for FINANCE documents (owner request 2026-07-08):
// Other Creditor/Debtor bills and Expense Payment (PV) receipts.
//
// Thin HTTP wrapper over the SAME supplier-document extraction engine the
// PI/GRN scan uses (src/api/lib/scan-engine.ts runExtract kind:"supplier" —
// utility bills / rent invoices / petrol receipts are structurally supplier
// invoices: letterhead + doc no + date + amount lines + totals). Differences
// from /api/scan-supplier/extract:
//   · permission gate = accounting:create (finance clerks don't hold
//     purchase-orders:create)
//   · the FIRST detected doc sits at the top level (a single-bill form uses
//     it and hints when there are more); `docs` carries every doc in the file
//     — Scan Bills makes one row per bill, a payment voucher takes them all
//     (owner 2026-10-01)
//   · amounts converted to integer SEN here (forms are MoneyInput-style)
//   · no learning-loop sample rows (finance parties aren't suppliers). What
//     finance scans learn — the account per line — comes from finance's own
//     saved vouchers and bills, client-side (src/lib/scan-account-learn.ts)
//
// The result only PREFILLS the form — the operator reviews, picks the GL
// account(s), and saves through the normal POST. Nothing posts automatically.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { runExtract, buildMediaBlock, stripJsonFences, toBase64 } from "../lib/scan-engine";
import { claudeFetch, MISSING_ANTHROPIC_KEY_ERROR } from "../lib/claude-fetch";
import { listingFromOcr } from "../../lib/petty-cash-jv";

const app = new Hono<Env>();

const MAX_FILE_BYTES = 32 * 1024 * 1024;

type RawLine = {
  description?: string | null;
  qty?: number | null;
  unitPrice?: number | null;
  amount?: number | null;
  tax?: number | null;
};
type RawDoc = {
  supplierName?: string | null;
  docType?: string | null;
  docNo?: string | null;
  docDate?: string | null;
  lines?: RawLine[];
  subtotal?: number | null;
  tax?: number | null;
  total?: number | null;
};

const toSen = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? Math.round(n * 100) : null;
};

app.post("/extract", async (c) => {
  const denied = await requirePermission(c, "accounting", "create");
  if (denied) return denied;

  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch (e) {
    return c.json(
      { success: false, error: `Invalid multipart body: ${(e as Error).message}` },
      400,
    );
  }
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return c.json({ success: false, error: "Missing `file` field." }, 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    return c.json(
      { success: false, error: `File too large (${(file.size / 1024 / 1024).toFixed(1)}MB). Max 32MB.` },
      400,
    );
  }
  const mime = file.type || "";
  const name = file.name || "";
  const isPdf = mime === "application/pdf" || name.toLowerCase().endsWith(".pdf");
  const isImage =
    mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(name);
  if (!isPdf && !isImage) {
    return c.json({ success: false, error: "Only PDF or image files are accepted." }, 400);
  }

  const result = await runExtract(c.var.DB, c.env, {
    kind: "supplier",
    bytes: await file.arrayBuffer(),
    mimeType: mime,
    fileName: name,
    orgId: getOrgId(c),
    createdBy: (c.get("userId" as never) as string | undefined) ?? null,
    recordSample: false,
  });
  if (!result.ok) {
    return c.json({ success: false, error: result.error }, 502);
  }

  const env = result.data as { docs?: RawDoc[] };
  const docs = Array.isArray(env.docs) ? env.docs : [];
  const shaped = docs.map(shapeDoc);
  // The first bill at the top level (every caller reads it); `docs` carries
  // EVERY bill the file holds — one PDF can bundle several (owner 2026-10-01:
  // the batch scan opens one record per bill, not just the first).
  return c.json({
    success: true,
    data: {
      ...(shaped[0] ?? shapeDoc({})),
      extraDocs: docs.length > 1 ? docs.length - 1 : 0,
      docs: shaped,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /petty-cash-listing — Scan Petty Cash (owner 2026-12-11): read the
// petty cash book (a photo / screenshot / PDF of the sheet: Date · payee ·
// Name · In · Out · Balance) row by row. Only reads; the New Journal Entry
// form turns the rows into a draft journal for review (src/lib/petty-cash-jv.ts).
// An Excel sheet never comes here — the browser reads it directly.
// ---------------------------------------------------------------------------
// A dense table of small figures: the larger model the customer-PO scan already
// runs on (claude-sonnet-5-5 was refused upstream on prod, 2026-12-11), one
// call, no learning loop.
const LISTING_MODEL = "claude-sonnet-4-6";
const LISTING_TIMEOUT_MS = 150_000;
const LISTING_PROMPT = `You read a PETTY CASH BOOK of a furniture factory in Malaysia: a table, one row per cash payment, with columns Date, payee (often an unlabelled column, e.g. LALAMOVE, DJ HARDWARE, MR DIY), Name (what was bought), In, Out, Balance. Out is often printed with a minus sign. The first row may hold only the opening balance.

Return JSON only, exactly this shape:
{"openingBalance": number|null, "rows": [{"date": "DD.MM.YYYY"|null, "payee": string, "name": string, "in": number|null, "out": number|null, "balance": number|null}]}

Rules:
- Every table row with an In or Out amount, in the order printed, top to bottom, across every page. Do not skip, merge, sort or total rows.
- Amounts in ringgit as plain numbers (459.00 → 459). "out" may keep its minus sign. Copy every figure exactly as printed; never compute or correct one.
- Dates day first, as printed (10.11.2026). Copy text in capitals as printed; an empty cell is "".
- openingBalance: the balance on the first row that has a balance but no In / Out, else null.
- No totals row, no header row.
The very first character of your answer must be '{' and the last '}'.`;

app.post("/petty-cash-listing", async (c) => {
  const denied = await requirePermission(c, "accounting", "create");
  if (denied) return denied;
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch (e) {
    return c.json({ success: false, error: `Invalid multipart body: ${(e as Error).message}` }, 400);
  }
  const file = formData.get("file");
  if (!(file instanceof File)) return c.json({ success: false, error: "Missing `file` field." }, 400);
  if (file.size > MAX_FILE_BYTES) {
    return c.json({ success: false, error: `File too large (${(file.size / 1024 / 1024).toFixed(1)}MB). Max 32MB.` }, 400);
  }
  const media = buildMediaBlock({ mimeType: file.type || "", fileName: file.name || "", base64: toBase64(await file.arrayBuffer()) });
  if (!media) return c.json({ success: false, error: "Only PDF or image files are read here — an Excel sheet is read in the browser." }, 400);
  const apiKey = c.env.ANTHROPIC_API_KEY;
  if (!apiKey) return c.json({ success: false, error: MISSING_ANTHROPIC_KEY_ERROR }, 500);
  // Upstream failures answer 422, not 502: Cloudflare swaps a 502 for its own
  // HTML page, and the user would see "Scan failed" with no reason.
  let text = "";
  try {
    const resp = await claudeFetch({
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
      body: JSON.stringify({
        model: LISTING_MODEL,
        max_tokens: 16000,
        temperature: 0,
        messages: [{ role: "user", content: [{ type: "text", text: LISTING_PROMPT }, media, { type: "text", text: "Read every row of the petty cash book above." }] }],
      }),
    }, "scan_petty_cash");
    const body = await resp.text();
    if (!resp.ok) return c.json({ success: false, error: `Anthropic ${resp.status}: ${body.slice(0, 300)}` }, 422);
    const parsed = JSON.parse(body) as { content?: { type: string; text?: string }[] };
    text = parsed.content?.find((b) => b.type === "text")?.text ?? "";
  } catch (e) {
    return c.json({ success: false, error: `Scan failed: ${(e as Error).message}` }, 422);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(stripJsonFences(text));
  } catch {
    return c.json({ success: false, error: "The scan did not come back as a table — try a sharper photo or the Excel file." }, 422);
  }
  const listing = listingFromOcr(raw);
  if (!listing.rows.length) return c.json({ success: false, error: "No petty cash rows were found in the file." }, 422);
  return c.json({ success: true, data: listing });
});

function shapeDoc(d: RawDoc) {
  const lines = (Array.isArray(d.lines) ? d.lines : [])
    .map((l) => ({
      description: String(l.description ?? "").trim(),
      amountSen: toSen(l.amount) ?? (toSen(l.unitPrice) !== null && Number(l.qty) ? Math.round((Number(l.unitPrice) || 0) * (Number(l.qty) || 0) * 100) : null),
    }))
    .filter((l) => l.amountSen !== null && l.amountSen > 0) as { description: string; amountSen: number }[];
  return {
    partyName: String(d.supplierName ?? "").trim() || null,
    docType: String(d.docType ?? "").trim() || null,
    docNo: String(d.docNo ?? "").trim() || null,
    docDate: /^\d{4}-\d{2}-\d{2}$/.test(String(d.docDate ?? "")) ? String(d.docDate) : null,
    lines,
    subtotalSen: toSen(d.subtotal),
    taxSen: toSen(d.tax),
    totalSen: toSen(d.total),
  };
}

export default app;
