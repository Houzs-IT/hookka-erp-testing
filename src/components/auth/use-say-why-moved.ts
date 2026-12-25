import { useEffect } from "react";
import { useToast } from "@/components/ui/toast";

/** Somebody was moved off a page they may not open: say why, once. Null = nothing to say. */
export function useSayWhyMoved(message: string | null): void {
  const { toast } = useToast();
  useEffect(() => {
    if (message) toast.warning(message);
  }, [message, toast]);
}
