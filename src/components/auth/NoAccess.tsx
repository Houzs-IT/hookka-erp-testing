import { useNavigate } from "react-router-dom";

// A phone says so on the page itself: moving someone home loses the short message before they can read it.
export default function NoAccess({ area }: { area: string }) {
  const navigate = useNavigate();
  return (
    <div role="alert" className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <div className="text-base font-bold text-[#1F1D1B]">You don't have access to {area}</div>
      <div className="max-w-[280px] text-sm text-[#6B7280]">Your account can't open it. Ask a Super Admin if you need it.</div>
      <button type="button" onClick={() => navigate("/m", { replace: true })} className="min-h-11 rounded-full bg-[#6B5C32] px-6 text-sm font-bold text-white">
        Back to Home
      </button>
    </div>
  );
}
