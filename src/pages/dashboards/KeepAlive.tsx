// The KeepAlive component — see ./keep-alive.ts for the full DASH-HOP-1 story
// (visited-tab keep-alive) and the hooks a kept subtree can use. Split from it
// because this file exports a component and that one exports hooks
// (react-refresh/only-export-components).
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ShownAgainContext, createShownBus } from "../../lib/shown-again";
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
  // Tells the reads inside that the tab is back on screen: those older than five
  // minutes are made again behind the figures shown (lib/shown-again.ts).
  const [bus] = useState(createShownBus);
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) bus.tell();
    wasActive.current = active;
  }, [active, bus]);
  return (
    <div hidden={!active}>
      {/* The provider sits OUTSIDE the freeze so the hidden flag still reaches
          consumers (context propagates through a memo bail-out). */}
      <TabHiddenContext.Provider value={!active}>
        <ShownAgainContext.Provider value={bus}>
          <Freeze active={active}>{children}</Freeze>
        </ShownAgainContext.Provider>
      </TabHiddenContext.Provider>
    </div>
  );
}
