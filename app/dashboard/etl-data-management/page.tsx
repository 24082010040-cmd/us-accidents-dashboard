import { DashboardShell } from "@/components/dashboard/dashboard-shell"
import { EtlDataManagement } from "@/components/dashboard/etl-data-management"

export default function Page() {
  return (
    <DashboardShell>
      <EtlDataManagement />
    </DashboardShell>
  )
}
