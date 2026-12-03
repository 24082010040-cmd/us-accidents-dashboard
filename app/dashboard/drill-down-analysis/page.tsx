import { DashboardShell } from "@/components/dashboard/dashboard-shell"
import { DrillDownAnalysis } from "@/components/dashboard/drill-down-analysis"

export default function Page() {
  return (
    <DashboardShell>
      <DrillDownAnalysis />
    </DashboardShell>
  )
}
