// The list | detail split, and the fold rule: on a touch device the detail keeps
// its place in the element tree whether the split is shown or not, so folding or
// unfolding never remounts it (typed text, open sheets and photos stay). A list
// that has been shown stays mounted, hidden, when the device is folded, so a form
// it opened stays on screen. With a mouse the two trees are as they always were.
import { useMemo, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import {
  PaneProvider,
  estimatePaneWidths,
  resolveContainerLayout,
  useObservedWidth,
  useResponsiveLayout,
} from "./responsive-layout";
import { isTouchDevice } from "./touch";

const LIST_WIDTH = "clamp(320px, 38%, 340px)";
const UNSPLIT: CSSProperties = { display: "contents" };

type PaneProps = { split: boolean; children: ReactNode };

function ListPane({ split, divider, background, children }: PaneProps & { divider: string; background?: string }) {
  const estimate = estimatePaneWidths(useResponsiveLayout());
  const [ref, width] = useObservedWidth<HTMLDivElement>(estimate.list);
  const pane = useMemo(() => resolveContainerLayout(width, "list"), [width]);
  return (
    <div
      ref={ref}
      data-split-list-hidden={split ? undefined : true}
      style={
        split
          ? { width: LIST_WIDTH, flex: "none", borderRight: `1px solid ${divider}`, overflowY: "auto", overflowX: "hidden", background }
          : { width: LIST_WIDTH, height: 0, overflow: "hidden", visibility: "hidden" }
      }
    >
      <PaneProvider value={pane}>{children}</PaneProvider>
    </div>
  );
}

function DetailPane({ split, children }: PaneProps) {
  const estimate = estimatePaneWidths(useResponsiveLayout());
  const [ref, width] = useObservedWidth<HTMLDivElement>(estimate.detail);
  const pane = useMemo(() => resolveContainerLayout(width, "detail"), [width]);
  return (
    <div ref={ref} style={split ? { flex: 1, minWidth: 0, overflowY: "auto", overflowX: "hidden" } : UNSPLIT}>
      <PaneProvider value={split ? pane : null}>{children}</PaneProvider>
    </div>
  );
}

export type SplitFrameProps = {
  split: boolean;
  touch: boolean;
  keepList: boolean;
  view: "mobile" | "comms";
  divider: string;
  background?: string;
  listBackground?: string;
  left: ReactNode;
  right: ReactNode;
};

/** Hookless, so the tree it returns can be checked by a test. */
export function SplitFrame({ split, touch, keepList, view, divider, background, listBackground, left, right }: SplitFrameProps): ReactElement {
  if (!split && !touch) return <>{right}</>;
  return (
    <div
      {...(split ? { [`data-${view}-split-view`]: true } : {})}
      style={split ? { display: "flex", height: "100dvh", overflow: "hidden", background } : UNSPLIT}
    >
      {split || keepList ? (
        <ListPane split={split} divider={divider} background={listBackground}>{left}</ListPane>
      ) : null}
      {/* A dialog the hidden list opened stays visible, and so does its backdrop:
          a hidden backdrop takes no tap, which would fall through to the detail. */}
      {!split && keepList ? (
        <style>{`[data-split-list-hidden] [role="dialog"],[data-split-list-hidden] [role="alertdialog"],[data-split-list-hidden] [data-overlay-backdrop]{visibility:visible}`}</style>
      ) : null}
      <DetailPane split={split}>{right}</DetailPane>
    </div>
  );
}

export function SplitPane(props: Omit<SplitFrameProps, "touch" | "keepList">) {
  const [touch] = useState(isTouchDevice);
  const [wasSplit, setWasSplit] = useState(props.split);
  if (props.split && !wasSplit) setWasSplit(true);
  return <SplitFrame {...props} touch={touch} keepList={wasSplit} />;
}
