import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { WipNeed } from "./WipNeed";

export default function NewProductionOrderPage() {
  const navigate = useNavigate();
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" aria-label="Back" onClick={() => navigate("/production/orders")}><ArrowLeft className="h-4 w-4" /></Button>
        <div><h1 className="text-xl font-bold text-[#1F1D1B]">New Production Order</h1><p className="text-xs text-[#6B7280]">One department per production order. Type how many to make.</p></div>
      </div>
      <WipNeed source="MANUAL" />
    </div>
  );
}
