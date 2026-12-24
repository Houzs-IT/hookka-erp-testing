/** Beside COMPLETED / DONE when the step was filled by a dead-stock piece, not by a worker. */
export function DeadStockMark({ className = "", title = "Completed by a piece from dead stock" }: { className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-block rounded-sm bg-[#6B5C32] px-1 text-[9px] font-semibold leading-[13px] text-white whitespace-nowrap ${className}`}
    >
      Dead stock
    </span>
  );
}

/** Completion / PIC of a finished piece from stock: shown, not edited. */
export function StockCell({ text, title }: { text: string; title: string }) {
  return <span title={title} className="flex w-full items-center justify-center rounded-sm bg-[#E0EDF0] px-1.5 py-[2px] text-[10px] font-semibold leading-tight text-[#3E6570] whitespace-nowrap">{text}</span>;
}
