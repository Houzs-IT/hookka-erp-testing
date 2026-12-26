// The KeepAlive component — see ./keep-alive.ts for the full DASH-HOP-1 story
// (visited-tab keep-alive) and the hooks a kept subtree can use. Split from it
// because this file exports a component and that one exports hooks
// (react-refresh/only-export-components).
import { memo, type ReactNode } from "react";
import { TabHiddenContext } from "./keep-alive";

// The freezer: skip EVERY parent-driven re-render while inactive. Children
// keep the props from their last active render; their own state updates and
// context subscriptions still work (see keep-alive.ts). Exported for the
// runtime pin test (tests/dashboard-memo-hop.test.mjs), which renders it
// without KeepAlive's host <div> (the node harness has no DOM).
export const Freeze = memo(
  function Freeze({ children }: { active: boolean; children: ReactNode }) {
    // Plain `children`, no JSX wrapper: identical output, and the node test
    // harness (classic JSX transform) can render it without a React import.
    return children;
  },
  (_prev, next) => !next.active,
);

/**
 * Keeps a visited tab's view mounted: hidden with display:none and frozen
 * while another tab is active, instant (with all its state) when it is shown
 * again. Render it only for tabs the user has visited (useVisitedTabs).
 */
export function KeepAlive({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <div hidden={!active}>
      {/* The provider sits OUTSIDE the freeze so the hidden flag still reaches
          consumers (context propagates through a memo bail-out). */}
      <TabHiddenContext.Provider value={!active}>
        <Freeze active={active}>{children}</Freeze>
      </TabHiddenContext.Provider>
    </div>
  );
}
