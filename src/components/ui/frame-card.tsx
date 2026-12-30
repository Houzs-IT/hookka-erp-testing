// The house loading rule (owner 2026-12-25): titles and column names are in the
// bundle and show at once; grey bars stand only where data will be.
import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export function FrameCard({ title, columns, rows = 4 }: { title: ReactNode; columns?: readonly string[]; rows?: number }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {columns && (
          <div className="mb-3 flex gap-4 overflow-x-auto whitespace-nowrap border-b border-[#E2DDD8] pb-2 text-xs font-medium text-[#6B7280]">
            {columns.map((c) => <span key={c} className="flex-1">{c}</span>)}
          </div>
        )}
        <div className="space-y-3" aria-hidden="true">
          {Array.from({ length: rows }, (_, i) => <Skeleton key={i} height={14} />)}
        </div>
      </CardContent>
    </Card>
  );
}

export function FrameTiles({ labels, className = "grid grid-cols-2 gap-3 lg:grid-cols-5" }: { labels: readonly ReactNode[]; className?: string }) {
  return (
    <div className={className}>
      {labels.map((label, i) => (
        <Card key={i}>
          <CardContent className="p-3 space-y-2">
            <p className="text-xs font-semibold text-[#6B7280]">{label}</p>
            <Skeleton height={24} width="55%" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
