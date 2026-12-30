// A delivery order could not be cancelled while a CANCELLED return pointed
// at it (owner 2026-12-26, DO-2612-113 / DR-2612-001): the refusal query
// counted dead returns, though a cancelled return has already un-credited
// stock, COGS and fg_units (HK-0110). Only a live return may block.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("only a LIVE delivery return blocks a DO cancel", () => {
  const s = readFileSync(new URL("../src/api/routes/delivery-orders/_helpers.ts", import.meta.url), "utf8");
  const i = s.indexOf("FROM delivery_returns WHERE delivery_order_id = ?");
  assert.ok(i > 0, "guard query present");
  assert.ok(s.slice(i, i + 120).includes("status <> 'CANCELLED'"), "cancelled returns are neutral");
});
