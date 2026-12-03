"use client"

import { AlertCircle, Database, MapPinned, TrendingUp } from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import {
  formatCompactCount,
  formatCount,
  formatPercent,
  toFiniteNumber,
  useAccidentSeveritySummary,
  useAccidentStatesSummary,
  useAccidentYearlySummary,
  type AccidentSeveritySummaryRow,
  type SummaryValue,
} from "@/lib/dashboard-summaries"

const tooltipStyle = {
  borderRadius: 10,
  border: "1px solid var(--border)",
  backgroundColor: "var(--popover)",
  color: "var(--popover-foreground)",
  fontSize: 12,
  boxShadow: "0 8px 24px rgba(20,40,70,.08)",
}
const tooltipItemStyle = { color: "var(--popover-foreground)" }
const tooltipLabelStyle = { color: "var(--popover-foreground)", fontWeight: 600 }

type ChartKind = "trend" | "geography" | "severity"
type ChartStatus = "loading" | "error" | "empty"

type SeverityChartRow = {
  severity: number
  name: string
  category: string
  value: number
  percentage: number | null
  color: string
}

function ChartDataState({ kind, status }: { kind: ChartKind; status: ChartStatus }) {
  const copy = {
    trend: {
      loading: ["Loading annual accident totals", "Reading the yearly summary from Supabase."],
      error: ["Annual accident totals could not be loaded", "The yearly summary request failed. Please try again later."],
      empty: ["No annual totals are available", "Supabase returned no rows from accident_yearly_summary."],
    },
    severity: {
      loading: ["Loading severity distribution", "Reading the severity summary from Supabase."],
      error: ["Severity distribution could not be loaded", "The severity summary request failed. Please try again later."],
      empty: ["No severity totals are available", "Supabase returned no rows from accident_severity_summary."],
    },
    geography: {
      loading: ["Loading state totals", "Reading the state summary from Supabase."],
      error: ["State totals could not be loaded", "The state summary request failed. Please try again later."],
      empty: ["No state totals are available", "Supabase returned no rows from accident_states_summary."],
    },
  } satisfies Record<ChartKind, Record<ChartStatus, [string, string]>>
  const [title, detail] = copy[kind][status]
  const Icon = status === "error" ? AlertCircle : kind === "geography" ? MapPinned : kind === "severity" ? AlertCircle : TrendingUp

  return (
    <div
      role={status === "error" ? "alert" : "status"}
      aria-live={status === "error" ? "assertive" : "polite"}
      className="flex min-h-[248px] flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-6 text-center"
    >
      <span className="mb-3 flex size-10 items-center justify-center rounded-xl bg-card text-primary shadow-sm ring-1 ring-border">
        <Icon className="size-[18px]" />
      </span>
      <p className="text-[13px] font-semibold text-card-foreground">{title}</p>
      <p className="mt-1.5 max-w-[300px] text-[11px] leading-relaxed text-muted-foreground">{detail}</p>
      <span className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-[9px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
        <Database className="size-3" />
        {status === "loading" ? "Loading summary" : status === "error" ? "Load failed" : "No rows returned"}
      </span>
    </div>
  )
}

function createSeverityChartRows(rows: AccidentSeveritySummaryRow[]): SeverityChartRow[] {
  const colors = ["#91add4", "#4b8df8", "#f5a47a", "#f97365"]

  return rows.flatMap((row) => {
    const severity = toFiniteNumber(row.severity)
    const value = toFiniteNumber(row.total_accidents)
    if (severity === null || value === null) return []

    return [{
      severity,
      name: `Severity ${severity}`,
      category: row.severity_category,
      value,
      percentage: toFiniteNumber(row.percentage),
      color: colors[severity - 1] ?? "#6b91c8",
    }]
  })
}

export function AnnualAccidentChart({ compact = false }: { compact?: boolean }) {
  const { data, error, isLoading } = useAccidentYearlySummary()
  if (isLoading) return <ChartDataState kind="trend" status="loading" />
  if (error) return <ChartDataState kind="trend" status="error" />
  if (data.length === 0) return <ChartDataState kind="trend" status="empty" />

  return (
    <div role="img" aria-label="Annual total accidents by year" className={`min-w-0 ${compact ? "h-[248px]" : "h-[264px]"}`}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 12, right: 10, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="year" axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
          <YAxis width={42} axisLine={false} tickLine={false} tickFormatter={formatCompactCount} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
          <Tooltip labelFormatter={(label) => `Year ${label}`} formatter={(value) => formatCount(value as SummaryValue)} contentStyle={tooltipStyle} itemStyle={tooltipItemStyle} labelStyle={tooltipLabelStyle} cursor={false} />
          <Bar dataKey="total_accidents" name="Total accidents" fill="#4b8df8" radius={[5, 5, 0, 0]} maxBarSize={38} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export function YearlySeverityChart() {
  const { data, error, isLoading } = useAccidentYearlySummary()
  if (isLoading) return <ChartDataState kind="trend" status="loading" />
  if (error) return <ChartDataState kind="trend" status="error" />
  if (data.length === 0) return <ChartDataState kind="trend" status="empty" />

  return (
    <div role="img" aria-label="Severe and non-severe accidents by year" className="h-[264px] min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 12, right: 10, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="year" axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
          <YAxis width={42} axisLine={false} tickLine={false} tickFormatter={formatCompactCount} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
          <Tooltip labelFormatter={(label) => `Year ${label}`} formatter={(value) => formatCount(value as SummaryValue)} contentStyle={tooltipStyle} itemStyle={tooltipItemStyle} labelStyle={tooltipLabelStyle} cursor={false} />
          <Legend verticalAlign="bottom" height={24} wrapperStyle={{ fontSize: 10, color: "var(--muted-foreground)" }} />
          <Bar dataKey="severe_accidents" name="Severe" fill="#f97365" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          <Bar dataKey="non_severe_accidents" name="Non-severe" fill="#4b8df8" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export function SeverityDonut({ compact = false }: { compact?: boolean }) {
  const { data, error, isLoading } = useAccidentSeveritySummary()
  if (isLoading) return <ChartDataState kind="severity" status="loading" />
  if (error) return <ChartDataState kind="severity" status="error" />

  const chartData = createSeverityChartRows(data)
  if (chartData.length === 0) return <ChartDataState kind="severity" status="empty" />
  const total = chartData.reduce((sum, item) => sum + item.value, 0)

  return (
    <div className={`grid ${compact ? "grid-cols-1 gap-3 sm:grid-cols-[minmax(140px,0.85fr)_1fr]" : "grid-cols-1 gap-5 sm:grid-cols-[minmax(230px,0.85fr)_1fr]"} items-center`}>
      <div className={`relative mx-auto w-full ${compact ? "max-w-[190px]" : "max-w-[250px]"}`} style={{ height: compact ? 168 : 228 }}>
        <div role="img" aria-label="Accident distribution across severity levels 1 through 4" className="size-full">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={chartData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={compact ? 52 : 73} outerRadius={compact ? 72 : 99} paddingAngle={3} stroke="none" isAnimationActive={false}>
                {chartData.map((entry) => <Cell key={entry.severity} fill={entry.color} />)}
              </Pie>
              <Tooltip formatter={(value) => formatCount(value as SummaryValue)} contentStyle={tooltipStyle} itemStyle={tooltipItemStyle} labelStyle={tooltipLabelStyle} cursor={false} />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-[21px] font-semibold tracking-tight text-foreground">{formatCompactCount(total)}</span>
          <span className="mt-0.5 text-[9px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Total incidents</span>
        </div>
      </div>
      <div className="flex flex-col gap-3">
        {chartData.map((item) => (
          <div key={item.severity} className="rounded-xl border border-border bg-card p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} />
                <span className="min-w-0">
                  <span className="block text-[11px] font-medium text-muted-foreground">{item.name}</span>
                  <span className="block truncate text-[9px] text-muted-foreground">{item.category}</span>
                </span>
              </div>
              <span className="shrink-0 text-[11px] font-semibold text-foreground">{formatPercent(item.percentage)}</span>
            </div>
            <p className="mt-1.5 pl-4 text-[17px] font-semibold tracking-[-0.03em] text-foreground">{formatCount(item.value)}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

export function SeverityDistributionChart() {
  const { data, error, isLoading } = useAccidentSeveritySummary()
  if (isLoading) return <ChartDataState kind="severity" status="loading" />
  if (error) return <ChartDataState kind="severity" status="error" />

  const chartData = createSeverityChartRows(data)
  if (chartData.length === 0) return <ChartDataState kind="severity" status="empty" />

  return (
    <div role="img" aria-label="Accident counts for severity levels 1 through 4" className="h-[248px] min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={chartData} layout="vertical" margin={{ top: 6, right: 14, left: 4, bottom: 4 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} />
          <XAxis type="number" axisLine={false} tickLine={false} tickFormatter={formatCompactCount} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
          <YAxis type="category" dataKey="name" width={82} axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
          <Tooltip formatter={(value) => formatCount(value as SummaryValue)} contentStyle={tooltipStyle} itemStyle={tooltipItemStyle} labelStyle={tooltipLabelStyle} cursor={false} />
          <Bar dataKey="value" name="Accidents" radius={[0, 5, 5, 0]} maxBarSize={28} isAnimationActive={false}>
            {chartData.map((entry) => <Cell key={entry.severity} fill={entry.color} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

export function TopStatesChart({ compact = false }: { compact?: boolean }) {
  const { data, error, isLoading } = useAccidentStatesSummary()
  if (isLoading) return <ChartDataState kind="geography" status="loading" />
  if (error) return <ChartDataState kind="geography" status="error" />

  const chartData = data.flatMap((row, index) => {
    const total = toFiniteNumber(row.total_accidents)
    if (total === null) return []
    return [{ state: row.state, total_accidents: total, percentage: toFiniteNumber(row.percentage), rank: index + 1 }]
  })
  if (chartData.length === 0) return <ChartDataState kind="geography" status="empty" />

  return (
    <div role="img" aria-label="Top 15 states ranked by accident totals" className={`min-w-0 ${compact ? "h-[360px]" : "h-[390px]"}`}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={chartData} layout="vertical" margin={{ top: 6, right: 18, left: 0, bottom: 4 }} barCategoryGap={5}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} />
          <XAxis type="number" axisLine={false} tickLine={false} tickFormatter={formatCompactCount} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
          <YAxis type="category" dataKey="state" width={38} interval={0} axisLine={false} tickLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
          <Tooltip
            labelFormatter={(label, payload) => {
              const row = payload?.[0]?.payload as (typeof chartData)[number] | undefined
              return row ? `${label} · ${formatPercent(row.percentage)} of total` : label
            }}
            formatter={(value) => formatCount(value as SummaryValue)}
            contentStyle={tooltipStyle}
            itemStyle={tooltipItemStyle}
            labelStyle={tooltipLabelStyle}
            cursor={false}
          />
          <Bar dataKey="total_accidents" name="Accidents" fill="#4b8df8" radius={[0, 5, 5, 0]} maxBarSize={13} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}
