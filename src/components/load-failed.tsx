import { Button } from "@/components/ui/button";

/** A list that could not be read. An empty table would say there is nothing. */
export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-[#9A3A2D]">
      The list could not be loaded.
      <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>
    </p>
  );
}
