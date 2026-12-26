// Labels for the shared overdue / upcoming production + category filter chips
// (CustomerOverdueSetsCard + UpcomingDueOrdersCard). In their own file so the
// card modules export only components (react-refresh/only-export-components).
import type { CategoryFilter, ProductionFilter } from "@/api/lib/customer-overdue-sets";

export const PRODUCTION_FILTER_LABEL: Record<ProductionFilter, string> = {
  all: "All",
  inProduction: "In production",
  productionComplete: "Production complete",
};

export const CATEGORY_FILTER_LABEL: Record<CategoryFilter, string> = {
  all: "All products",
  BEDFRAME: "Bedframe",
  SOFA: "Sofa",
};
