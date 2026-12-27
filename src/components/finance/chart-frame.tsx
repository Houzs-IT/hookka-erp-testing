// ---------------------------------------------------------------------------
// chart-frame.tsx — a chart is drawn when it comes near the screen, and again
// only when what it draws has changed.
//
// The Financial Dashboard is one page with eight charts and a dozen answers that
// arrive one after the other. Every answer drew all eight again, each time the
// same picture: 30 stops of the screen at one opening on live (27 Dec 2026).
// ---------------------------------------------------------------------------
import { memo, type ReactElement } from "react";
import { ResponsiveContainer } from "recharts";
import { DeferredBlock } from "@/components/ui/deferred-block";

export const ChartFrame = memo(
  function ChartFrame({ height, children }: { picture: string; height: number; children: ReactElement }) {
    return (
      <DeferredBlock estimatedHeight={height} rootMargin={300}>
        <ResponsiveContainer width="100%" height={height}>{children}</ResponsiveContainer>
      </DeferredBlock>
    );
  },
  (a, b) => a.picture === b.picture && a.height === b.height,
);
