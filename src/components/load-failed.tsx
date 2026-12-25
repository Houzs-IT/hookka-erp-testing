import { Button } from "@/components/ui/button";

/** Something that could not be read. An empty table would say there is nothing. */
export function LoadFailed({ what = "The list", onRetry }: { what?: string; onRetry: () => void }) {
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-[#9A3A2D]">
      {what} could not be loaded.
      <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>
    </p>
  );
}
