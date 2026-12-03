"use client"

import { Activity, Map, ShieldAlert, ShieldCheck, type LucideIcon } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import {
  useAccidentKpiSummary,
  type AccidentKpiSummaryRow,
  type SummaryValue,
} from "@/lib/dashboard-summaries"

type KpiTone = "blue" | "coral" | "green" | "violet"

type KpiItem = {
  label: string
  value: string
  icon: LucideIcon
  tone: KpiTone
  note: string
}

function formatCount(value: SummaryValue) {
  if (value === null) {
    return "—"
  }

  const numberValue = Number(value)
  return Number.isFinite(numberValue) ? numberValue.toLocaleString("en-US") : String(value)
}

function createKpiItems(
  data: AccidentKpiSummaryRow | null | undefined,
  isLoading: boolean,
  isNoData: boolean,
): KpiItem[] {
  if (!data || isNoData) {
    const note = isLoading ? "Loading from Supabase…" : isNoData ? "No data available" : "Data unavailable"
    return [
      { label: "Total Accidents", value: "—", icon: Activity, tone: "blue", note },
      { label: "Severe Accidents", value: "—", icon: ShieldAlert, tone: "coral", note },
      { label: "Non-Severe Accidents", value: "—", icon: ShieldCheck, tone: "green", note },
      { label: "Total States", value: "—", icon: Map, tone: "violet", note },
    ]
  }

  return [
    {
      label: "Total Accidents",
      value: formatCount(data.total_accidents),
      icon: Activity,
      tone: "blue",
      note: "Dataset validation total",
    },
    {
      label: "Severe Accidents",
      value: formatCount(data.severe_accidents),
      icon: ShieldAlert,
      tone: "coral",
      note: "From Supabase summary",
    },
    {
      label: "Non-Severe Accidents",
      value: formatCount(data.non_severe_accidents),
      icon: ShieldCheck,
      tone: "green",
      note: "From Supabase summary",
    },
    {
      label: "Total States",
      value: formatCount(data.total_states),
      icon: Map,
      tone: "violet",
      note: "Represented in dataset",
    },
  ]
}

function KpiCard({ item }: { item: KpiItem }) {
  const Icon = item.icon

  return (
    <Card className="gap-0 rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardContent className="p-4 sm:p-5">
        <div className="flex items-start justify-between">
          <p className="text-[11px] font-medium text-muted-foreground">{item.label}</p>
          <span
            className={`flex size-9 items-center justify-center rounded-xl ${
              item.tone === "blue"
                ? "bg-[#edf4ff] text-[#4387ef]"
                : item.tone === "coral"
                  ? "bg-[#fff0ed] text-[#ef786d]"
                  : item.tone === "green"
                    ? "bg-[#eaf8f2] text-[#40a77d]"
                    : "bg-[#f1efff] text-[#8172d8]"
            }`}
          >
            <Icon className="size-[17px]" />
          </span>
        </div>
        <div className="mt-4 flex items-baseline gap-2">
          <p className="text-[27px] font-semibold tracking-[-0.045em] text-card-foreground">{item.value}</p>
          {item.tone !== "blue" && (
            <span className="text-[10px] font-medium text-muted-foreground">
              {item.tone === "coral" ? "severe" : item.tone === "green" ? "non-severe" : "states"}
            </span>
          )}
        </div>
        <div className="mt-2 flex items-center gap-1.5 text-[10px] text-muted-foreground">
          <span
            className={`size-1.5 rounded-full ${
              item.tone === "coral"
                ? "bg-[#ef786d]"
                : item.tone === "green"
                  ? "bg-[#40a77d]"
                  : "bg-[#8aa8d3]"
            }`}
          />
          <span>{item.note}</span>
        </div>
      </CardContent>
    </Card>
  )
}

export function OverviewKpis() {
  const { data, error, isLoading } = useAccidentKpiSummary()
  const isNoData = !isLoading && !error && !data
  const items = createKpiItems(data, isLoading, isNoData)
  const statusMessage = error
    ? "Unable to load KPI data from Supabase."
    : isNoData
      ? "No KPI summary row was returned from accident_kpi_summary."
      : null

  return (
    <section
      aria-label="Key metrics"
      aria-busy={isLoading}
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
    >
      {isLoading && <span className="sr-only" role="status">Loading accident KPI data.</span>}
      {statusMessage && (
        <p
          className="col-span-full rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-[11px] text-muted-foreground"
          role={error ? "alert" : "status"}
        >
          {statusMessage}
        </p>
      )}
      {items.map((item) => <KpiCard key={item.label} item={item} />)}
    </section>
  )
}
