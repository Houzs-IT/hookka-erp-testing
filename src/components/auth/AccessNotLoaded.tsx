/** Shown instead of a page while nobody knows yet whether this person may open it. */
export default function AccessNotLoaded() {
  return (
    <div role="status" className="px-6 py-16 text-center">
      <div className="text-base font-bold text-[#1F1D1B]">No answer from the system yet</div>
      <div className="mx-auto mt-2 max-w-[300px] text-sm text-[#6B7280]">Check your internet. This page opens by itself as soon as the answer is there.</div>
    </div>
  );
}
