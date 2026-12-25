import { M } from "../theme";

/** "Show more (N more)" under a paged list (lib/use-more-rows.ts). Nothing when all rows are on screen. */
export function MoreRows({ hidden, onMore }: { hidden: number; onMore: () => void }) {
  if (hidden <= 0) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      style={{
        gridColumn: "1 / -1",
        marginTop: 3,
        padding: "12px 0",
        borderRadius: 12,
        border: `1px solid ${M.hairline}`,
        backgroundColor: M.card,
        color: M.ink,
        fontFamily: "inherit",
        fontSize: 14,
        fontWeight: 700,
        cursor: "pointer",
        WebkitTapHighlightColor: "transparent",
      }}
    >
      Show more ({hidden} more)
    </button>
  );
}
