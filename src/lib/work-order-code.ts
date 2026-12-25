// ---------------------------------------------------------------------------
// work-order-code — the barcode on a production order (the PRD-YYMM-NNN paper),
// and which departments may make extra pieces. Pure, no server imports: the
// print page, the phone and the server share this one file.
//
// The code is 16 DIGITS, so Code 128 stays in Set C (2 digits per symbol) and
// prints as wide bars a phone can read:
//
//   90 | 10 random digits | 3-digit line (000 = the whole order) | check digit
//
// It cannot be mistaken for anything else on the floor:
//   - a job card token is 10 digits (job-card-id.ts), and 90 is no department;
//   - rack, item and FG codes carry letters (qr-utils.ts);
//   - retail barcodes are 8, 12, 13 or 14 digits.
// The 10 digits are random, never derived from the order number, so holding one
// paper does not give away the next one. The check digit refuses a misread.
// ---------------------------------------------------------------------------

/** Tied to the customer order: exactly the order's own cards, never extras
 *  (owner 2026-12-24). Upholstery and Packing are tied to the order as well. */
export const HARD_DEPTS = ["FAB_CUT", "FAB_SEW", "FIBRE"] as const;

/** Departments that may make extra pieces for stock. The one definition. */
export const STOCK_DEPTS = ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"] as const;

export const canMakeStock = (deptCode: string): boolean =>
  (STOCK_DEPTS as readonly string[]).includes(deptCode);

const PREFIX = "90";
const TOKEN_RE = /^\d{10}$/;
const CODE_RE = /^90\d{14}$/;
export const MAX_WORK_ORDER_LINES = 999;
/** Most job cards on one order, and most lines in one request to create it. */
export const MAX_WORK_ORDER_CARDS = 1000;
export const MAX_REQUEST_LINES = 500;

/** Luhn check digit: catches any single wrong digit. */
function checkDigit(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let d = body.charCodeAt(body.length - 1 - i) - 48;
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

/** A new random 10-digit token for one production order. */
export function newWorkOrderToken(): string {
  const out: number[] = [];
  while (out.length < 10) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // 250 is the largest multiple of 10 in a byte; above it digits would lean.
      if (b < 250 && out.length < 10) out.push(b % 10);
    }
  }
  return out.join("");
}

/** The barcode for the whole order (no line) or for one line. */
export function formatWorkOrderCode(token: string, lineNo?: number | null): string {
  const line = lineNo ?? 0;
  if (!TOKEN_RE.test(token) || !Number.isInteger(line) || line < 0 || line > MAX_WORK_ORDER_LINES) {
    throw new Error("A production order barcode needs a 10-digit token and a line from 0 to 999.");
  }
  const body = `${PREFIX}${token}${String(line).padStart(3, "0")}`;
  return body + checkDigit(body);
}

/** The clean 16-digit code when `raw` is a production order or line barcode,
 *  null for anything else (job card, rack, FG, courier). */
export function parseWorkOrderCode(raw: string): string | null {
  const code = String(raw ?? "").replace(/[\s-]/g, "");
  if (!CODE_RE.test(code)) return null;
  return checkDigit(code.slice(0, 15)) === code[15] ? code : null;
}

/** The parts of a valid code: `lineNo` is null on the order's own code. */
export function splitWorkOrderCode(raw: string): { token: string; lineNo: number | null } | null {
  const code = parseWorkOrderCode(raw);
  if (!code) return null;
  const line = Number(code.slice(12, 15));
  return { token: code.slice(2, 12), lineNo: line === 0 ? null : line };
}
