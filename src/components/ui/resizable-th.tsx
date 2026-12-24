import type { useThWidths } from "@/lib/use-th-widths";

export function ResizableTh({ index, cols, label, className = "" }: { index: number; cols: ReturnType<typeof useThWidths>; label: string; className?: string }) {
  const fit = (th: HTMLElement) => {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return;
    ctx.font = "12px sans-serif";
    let max = ctx.measureText(label.toUpperCase()).width + 16;
    for (const tr of th.closest("table")?.tBodies[0]?.rows ?? []) {
      const cell = tr.cells[index];
      if (!cell || cell.colSpan > 1) continue;
      const select = cell.querySelector("select"), input = cell.querySelector("input"), f = select ?? input;
      const text = select ? select.selectedOptions[0]?.text ?? "" : input ? input.value || input.placeholder : cell.innerText;
      max = Math.max(max, ctx.measureText(text).width + (f ? 48 : 16));
    }
    cols.set(index, max);
  };
  return (
    <th className={`relative py-1.5 px-1 ${className}`}>
      <span className="block truncate">{label}</span>
      {label && (
        <span
          role="separator"
          aria-orientation="vertical"
          aria-label={`Column width ${label}`}
          tabIndex={0}
          title="Drag to resize, double-click to fit"
          className="absolute right-0 top-0 h-full w-2 cursor-col-resize touch-none border-r border-[#E2DDD8] hover:border-[#6B5C32] focus:border-[#6B5C32] focus:outline-none"
          onPointerDown={(e) => {
            e.preventDefault();
            const el = e.currentTarget, x = e.clientX, w = cols.widths[index];
            el.setPointerCapture(e.pointerId);
            const move = (m: PointerEvent) => cols.set(index, w + m.clientX - x);
            const up = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); };
            el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
          }}
          onDoubleClick={(e) => fit(e.currentTarget.parentElement as HTMLElement)}
          onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); cols.set(index, cols.widths[index] + (e.key === "ArrowRight" ? 10 : -10)); } }}
        />
      )}
    </th>
  );
}
