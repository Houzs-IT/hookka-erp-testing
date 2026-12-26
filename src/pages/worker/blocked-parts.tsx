// The steps a locked card waits for: the piece in big type, the code on its
// sticker under it (and the order, when it is another one than the scanned
// piece's), and the departments that have not scanned it.
// The words match the sticker, so they stay in English like the departments.
import { blockedParts, departmentName, type SequenceLockRefusal } from "@/lib/sequence-unlock";

export function BlockedParts({ refusal }: { refusal: SequenceLockRefusal }) {
  return (
    <ul className="mt-2 space-y-2">
      {blockedParts(refusal.blockedBy).map((p) => {
        const depts = [...new Set(p.steps.map((s) => departmentName(s.departmentCode)))];
        return (
          <li key={p.steps[0].id} className="rounded-lg bg-white/70 px-3 py-2">
            {p.part && <p className="text-xl font-bold leading-snug">{p.part}</p>}
            <p className="flex flex-wrap gap-x-3 text-sm text-[#5E420C]">
              {p.code && <span className="min-w-0 break-words">{p.code}</span>}
              {p.orderNo && p.steps[0].elsewhere && <span className="whitespace-nowrap font-semibold">{p.orderNo}</span>}
            </p>
            <p className="mt-1 flex flex-wrap gap-1.5">
              {depts.map((d) => (
                <span key={d} className={`rounded-md bg-[#7A5610] px-2.5 py-1 font-semibold text-white ${p.part ? "text-base" : "text-lg"}`}>
                  {d}
                </span>
              ))}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
