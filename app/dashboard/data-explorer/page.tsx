import { DashboardShell } from "@/components/dashboard/dashboard-shell"
import { DataExplorer } from "@/components/dashboard/data-explorer"

export default function Page() {
  return <DashboardShell><DataExplorer /></DashboardShell>
}
