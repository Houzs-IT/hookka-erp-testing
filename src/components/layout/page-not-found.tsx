import { Compass } from "lucide-react";
import { Link } from "react-router-dom";
import { buttonVariants } from "@/components/ui/button";

/** An address that matches no page. The phone has its own: pages/m/screens/NotFoundScreen.tsx. */
export function PageNotFound() {
  return (
    <div role="alert" data-testid="page-not-found" className="flex flex-col items-center gap-3 px-6 py-24 text-center">
      <span aria-hidden="true" className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F0ECE9] text-[#6B5C32]">
        <Compass size={24} strokeWidth={1.75} />
      </span>
      <h1 className="text-lg font-semibold text-[#1F1D1B]">Page not found</h1>
      <p className="max-w-sm text-sm leading-relaxed text-[#6B655C]">
        This address doesn’t match a page in Hookka. It may be mistyped, or the page is no longer here.
      </p>
      <Link to="/" replace className={buttonVariants({ variant: "primary" })}>Back to home</Link>
    </div>
  );
}
