// Drag a column's edge to make it wider or narrower (owner 2026-12-21: "这些
// column 应该都要可以调整的"). For a plain <table>: render <colgroup> from
// `widths`, set the table to `table-fixed` with `width: total`, and put a
// <ColumnResizer> inside each header cell (the <th> needs `relative`). Widths
// are remembered in this browser; a double-click on an edge puts that column back.
export function ColumnResizer({ column, onStart, onReset }: { column: string; onStart: (column: string, x: number) => void; onReset: (column: string) => void }) {
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize; double-click to reset"
      onPointerDown={(e) => {
        e.preventDefault();
        onStart(column, e.clientX);
      }}
      onDoubleClick={() => onReset(column)}
      className="absolute right-0 top-0 h-full w-2 cursor-col-resize select-none border-r border-[#D9D4C7] hover:border-r-2 hover:border-[#6B5C32]"
    />
  );
}
