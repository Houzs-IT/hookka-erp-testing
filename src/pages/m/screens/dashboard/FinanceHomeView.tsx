// The Finance view on Home (?view=finance): the merged Finance Dashboard | Overview, with "All reports" to the
// Finance menu. Loaded on demand (React.lazy in HomeDashboard) so Home's own bundle does not carry the Finance kit.
import { FinanceTabs } from "../finance/FinanceTabs";

export default function FinanceHomeView() {
  return <FinanceTabs home />;
}
