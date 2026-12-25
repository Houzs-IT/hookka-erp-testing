// An address that matches no page used to draw nothing at all.
import { Link } from "react-router-dom";

export function PageNotFound() {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-16 text-center">
      <h1 className="text-xl font-bold text-[#1F1D1B]">Page not found</h1>
      <p className="max-w-sm text-sm text-[#6B7280]">This address does not match a page. It may be mistyped, or the page has moved.</p>
      <Link to="/dashboard" className="text-sm font-semibold text-[#6B5C32] underline underline-offset-4">Back to Dashboard</Link>
    </div>
  );
}
