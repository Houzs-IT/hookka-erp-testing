import { type ReactNode } from "react";
import { useContainerLayout, useResponsiveLayout } from "../lib/responsive-layout";
import { aboveTabBar } from "../lib/tab-bar";

type Props = {
  children: ReactNode;
  /**
   * Which area the dock aligns to. `auto` follows the split-view pane the dock
   * is rendered in (list pane / detail pane / the whole content area), so a
   * toast or bar from a screen lands under that screen without the screen
   * working out the split state itself.
   */
  scope?: "content" | "list" | "detail" | "auto";
  /**
   * Gap above the phone's bottom edge, in px, before the safe-area inset,
   * measured against the old 56px flush tab bar (56 = sitting right on it).
   * It is re-based onto the floating pill: 56 rests 6px above the pill on
   * every phone size; larger values keep their extra height.
   */
  phoneBottom?: number;
  /**
   * Gap above a tablet's bottom edge, in px. 0 (default) sits flush, as the
   * action bars do; a floating toast passes its own gap and gets the safe-area
   * inset added.
   */
  tabletBottom?: number;
  zIndex?: number;
};

/** Fixed actions aligned to the phone column or their owning tablet pane. */
export function ResponsiveActionDock({
  children,
  scope = "content",
  phoneBottom = 56,
  tabletBottom = 0,
  zIndex = 30,
}: Props) {
  const layout = useResponsiveLayout();
  const { pane } = useContainerLayout();
  const resolved = scope === "auto" ? (pane === "full" ? "content" : pane) : scope;
  const phone = layout.mode === "phone";
  const split = layout.canSplitDetail;
  const tabletLeft = layout.railWidth + (resolved === "detail" && split ? layout.splitMasterWidth : 0);
  const tabletWidth =
    resolved === "list" && split ? layout.splitMasterWidth : undefined;

  return (
    <div
      data-responsive-action-dock={resolved}
      style={{
        position: "fixed",
        left: phone ? 0 : tabletLeft,
        right: phone || tabletWidth == null ? 0 : "auto",
        width: tabletWidth,
        bottom: phone
          ? aboveTabBar(phoneBottom - 50)
          : tabletBottom > 0
            ? `calc(${tabletBottom}px + env(safe-area-inset-bottom))`
            : 0,
        // A tablet has no tabs: the "Update ready" card rests at the bottom, and the dock stands above it.
        marginBottom: phone ? undefined : "var(--update-card-h, 0px)",
        display: "flex",
        justifyContent: "center",
        pointerEvents: "none",
        zIndex,
      }}
    >
      {children}
    </div>
  );
}
