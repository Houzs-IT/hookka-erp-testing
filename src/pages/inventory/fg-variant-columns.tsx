// The details that make two finished pieces the same thing, one column each.
import type { Column } from "@/components/ui/data-grid";
import type { FgVariant } from "@/lib/fg-stock";
import { specialWords } from "../../lib/special-order-surcharge";

const inch = (n: number | null) => (n ? `${n}"` : "");
const text = (v: string) => <span className="text-sm text-[#4B5563]">{v || "—"}</span>;

export const fgVariantColumns = <T extends Partial<FgVariant>>(): Column<T>[] => [
  { key: "sizeLabel", label: "Size", width: "90px", sortable: true, render: (_v, r) => text(r.sizeLabel ?? "") },
  { key: "fabricCode", label: "Fabric", width: "120px", sortable: true, render: (_v, r) => text(r.fabricCode ?? "") },
  { key: "divanHeightInches", label: "Divan", width: "70px", sortable: true, render: (_v, r) => text(inch(r.divanHeightInches ?? null)) },
  { key: "gapInches", label: "Gap", width: "70px", sortable: true, render: (_v, r) => text(inch(r.gapInches ?? null)) },
  { key: "legHeightInches", label: "Leg", width: "70px", sortable: true, render: (_v, r) => text(inch(r.legHeightInches ?? null)) },
  { key: "specialOrder", label: "Special", width: "170px", sortable: true, render: (_v, r) => text(specialWords(r.specialOrder)) },
];
