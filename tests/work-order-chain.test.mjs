// The production order page sits in its chain (owner 2026-12-25, relationship maps).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orderSources } from "../src/pages/work-orders/chain-sources.ts";

const card = (poNo, ids = {}, isStock = false) => ({ poNo, isStock, salesOrderId: "", consignmentOrderId: "", ...ids });

test("a production order chains back to every order behind its pieces, by id", () => {
  assert.deepEqual(
    orderSources([{ cards: [
      card("SO-2611-011-02", { salesOrderId: "s11" }), card("SO-2611-011-01", { salesOrderId: "s11" }),
      card("SV-2611-002-01", { salesOrderId: "v2" }), card("STK-1", {}, true), card("CO-2611-001-01", { consignmentOrderId: "c1" }),
    ] }]),
    [
      { no: "CO-2611-001", label: "Consignment Order", href: "/consignment/c1" },
      { no: "SO-2611-011", label: "Sales Order", href: "/sales/s11" },
      { no: "SV-2611-002", label: "Sales Order", href: "/sales/v2" },
    ],
  );
});

test("consignment pieces alone are not made for stock; stock pieces alone have no source", () => {
  assert.equal(orderSources([{ cards: [card("CO-2611-001-01", { consignmentOrderId: "c1" })] }]).length, 1);
  assert.deepEqual(orderSources([{ cards: [card("STK-1", {}, true)] }]), []);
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
