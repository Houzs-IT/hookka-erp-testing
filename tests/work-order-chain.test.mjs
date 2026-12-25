// The production order page sits in its chain (owner 2026-12-25, relationship maps).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { salesOrderNos } from "../src/pages/work-orders/chain-sources.ts";

test("a production order chains back to the sales orders behind its pieces", () => {
  const card = (poNo, isStock = false) => ({ poNo, isStock });
  assert.deepEqual(
    salesOrderNos([{ cards: [card("SO-2611-011-02"), card("SO-2611-011-01"), card("SO-2610-005-01"), card("STK-1", true), card("CO-2611-001-01")] }]),
    ["SO-2610-005", "SO-2611-011"],
  );
});

test("the production order page draws the map, in the house nodes", () => {
  assert.match(readFileSync("src/pages/work-orders/detail.tsx", "utf8"), /<WorkOrderChain order=\{o\} \/>/);
  assert.match(readFileSync("src/pages/work-orders/WorkOrderChain.tsx", "utf8"), /import \{ Arrow, Node, type ChainNode \} from "@\/components\/ui\/document-chain-map"/);
});

test("the page you are on is marked, and a paid node opens payments", () => {
  const src = readFileSync("src/components/ui/document-chain-map.tsx", "utf8");
  assert.match(src, /dos\.find\(\(d\) => cur\(d\.doNo\)\)/);
  assert.match(src, /invs\.find\(\(i\) => cur\(i\.invoiceNo\)\)/);
  assert.match(src, /This document · /);
  assert.match(src, /href: pays\[0\] \? "\/invoices\/payments" : null/);
});
