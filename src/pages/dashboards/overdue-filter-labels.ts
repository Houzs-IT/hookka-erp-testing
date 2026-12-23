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
