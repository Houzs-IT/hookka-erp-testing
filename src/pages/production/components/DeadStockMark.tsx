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
