// Where a production order sits (owner 2026-12-25): the sales orders its pieces
// are for -> this order -> the finished pieces, in DocumentChainMap's look.
import { Arrow, Node, type ChainNode } from "@/components/ui/document-chain-map";
import { salesOrderNos } from "./chain-sources";
import type { OrderDetail } from "./shared";

export function WorkOrderChain({ order }: { order: OrderDetail }) {
  const sources = salesOrderNos(order.lines);
  const done = order.doneQty >= order.qty && order.qty > 0;
  const here: ChainNode = { kind: "PRD", label: "Production Order", docNo: order.orderNo, sub: "This document", state: "current", why: "This is the document you are looking at." };
  const pieces: ChainNode = {
    kind: "DONE",
    label: "Finished pieces",
    docNo: order.doneQty > 0 ? `${order.doneQty} of ${order.qty}` : null,
    sub: done ? "All done" : order.doneQty > 0 ? "In progress" : "When pieces are completed",
    state: done ? "linked" : "pending",
    why: "Pieces are completed on this page or by scanning on the floor.",
  };
  return (
    <div className="rounded-xl border border-[#E2DDD8] bg-white p-4">
      <div className="mb-1 text-sm font-semibold text-[#1F1D1B]">Relationship map</div>
      <p className="mb-3 text-xs text-[#8A8577]">The sales orders these pieces are for, and how far they are.</p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
        <div className="flex flex-1 flex-col gap-2">
          {sources.length === 0 ? (
            <div className="flex flex-1 items-stretch">
              <Node node={{ kind: "SO", label: "Sales Order", docNo: null, sub: "Made for stock", state: "pending", why: "No sales order is waiting for these pieces." }} />
            </div>
          ) : (
            sources.map((no) => (
              <div key={no} className="flex items-stretch">
                <Node node={{ kind: "SO", label: "Sales Order", docNo: no, state: "linked", href: `/sales/${encodeURIComponent(no)}` }} />
              </div>
            ))
          )}
        </div>
        <Arrow solid />
        <div className="flex flex-1 items-stretch"><Node node={here} /></div>
        <Arrow solid={done} />
        <div className="flex flex-1 items-stretch"><Node node={pieces} /></div>
      </div>
    </div>
  );
}
