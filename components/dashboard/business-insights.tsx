"use client"

import { useMemo } from "react"
import { AlertCircle, Lightbulb, TrendingUp } from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  formatCount,
  formatPercent,
  toFiniteNumber,
  useAccidentKpiSummary,
  useAccidentSeveritySummary,
  useAccidentStatesSummary,
  useAccidentYearlySummary,
} from "@/lib/dashboard-summaries"
import { useBusinessInsightsAggregates, useBusinessInsightsYearCoverage } from "@/lib/business-insights-aggregates"
import {
  buildBusinessInsightFindings,
  buildBusinessInsightRecommendations,
  buildYearlyInsightRows,
  formatAccidentCountAxisTick,
  formatSeverityInsightLabel,
  getWeatherCategoryGroups,
  toInsightNumber,
} from "@/lib/business-insights-metrics"

const tooltipStyle = {
  borderRadius: 10,
  border: "1px solid var(--border)",
  backgroundColor: "var(--popover)",
  color: "var(--popover-foreground)",
  fontSize: 12,
  boxShadow: "0 8px 24px rgba(20,40,70,.08)",
}

function InsightPanel({
  title,
  eyebrow,
  children,
  className = "",
}: {
  title: string
  eyebrow: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <Card className={`rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)] ${className}`}>
      <CardHeader className="px-5 pt-5 pb-2 sm:px-6">
        <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">{eyebrow}</p>
        <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">{title}</CardTitle>
      </CardHeader>
      <CardContent className="px-5 pb-5 sm:px-6">{children}</CardContent>
    </Card>
  )
}

function DataState({
  status,
  message,
}: {
  status: "loading" | "error" | "empty"
  message: string
}) {
  return (
    <div
      role={status === "error" ? "alert" : "status"}
      aria-live={status === "error" ? "assertive" : "polite"}
      className="flex min-h-36 flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-6 text-center"
    >
      {status === "error" ? <AlertCircle className="mb-2 size-5 text-destructive" /> : null}
      <p className="text-[12px] font-semibold text-card-foreground">
        {status === "loading" ? "Loading insights" : status === "error" ? "Insights could not be loaded" : "No insight data available"}
      </p>
      <p className="mt-1 max-w-lg text-[10px] leading-relaxed text-muted-foreground">{message}</p>
    </div>
  )
}

function Coverage({ label, valid, total }: { label: string; valid: number; total: number }) {
  const percent = total === 0 ? null : (valid / total) * 100
  return (
    <div className="rounded-lg border border-border bg-muted/20 px-3 py-2">
      <p className="text-[9px] font-medium text-muted-foreground">{label} coverage</p>
      <p className="mt-0.5 text-[13px] font-semibold text-foreground">
        {valid.toLocaleString("en-US")} / {total.toLocaleString("en-US")}
        <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">({percent === null ? "N/A" : formatPercent(percent)})</span>
      </p>
    </div>
  )
}

function formatYoY(value: number | null) {
  if (value === null) return "N/A"
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`
}

export function BusinessInsights() {
  const kpi = useAccidentKpiSummary()
  const yearly = useAccidentYearlySummary()
  const severity = useAccidentSeveritySummary()
  const states = useAccidentStatesSummary()
  const dimensions = useBusinessInsightsAggregates()
  const yearlyCoverage = useBusinessInsightsYearCoverage()

  const yearlyRows = useMemo(
    () => buildYearlyInsightRows(yearly.data, yearlyCoverage.data),
    [yearly.data, yearlyCoverage.data],
  )
  const yearlyRowsByYear = new Map(yearlyRows.map((row) => [row.year, row]))
  const partialCoverageRows = yearlyRows.filter((row) => row.coverageStatus === "Partial Year")
  const unknownCoverageRows = yearlyRows.filter((row) => row.coverageStatus === "Unknown")
  const formatYearTick = (value: number | string) => {
    const row = yearlyRowsByYear.get(Number(value))
    return `${value}${row?.coverageStatus === "Partial Year" ? "*" : row?.coverageStatus === "Unknown" ? "?" : ""}`
  }
  const periodLabel = yearlyRows.length > 0
    ? `${yearlyRows[0]?.year}–${yearlyRows.at(-1)?.year}`
    : null

  const severityRows = useMemo(() => severity.data.flatMap((row) => {
    const count = toFiniteNumber(row.total_accidents)
    const severityValue = toFiniteNumber(row.severity)
    if (count === null) return []
    return [{
      label: formatSeverityInsightLabel(row.severity_category, severityValue),
      severity: severityValue,
      count,
      percentage: toFiniteNumber(row.percentage),
    }]
  }).sort((left, right) => (left.severity ?? Number.MAX_SAFE_INTEGER) - (right.severity ?? Number.MAX_SAFE_INTEGER)), [severity.data])

  const stateRows = useMemo(() => states.data.flatMap((row) => {
    const count = toFiniteNumber(row.total_accidents)
    if (count === null) return []
    return [{ state: row.state, count, percentage: toFiniteNumber(row.percentage) }]
  }).sort((left, right) => right.count - left.count).slice(0, 10), [states.data])

  const weatherRows = useMemo(() => getWeatherCategoryGroups(dimensions.data?.weatherCondition.groups ?? [])
    .slice()
    .sort((left, right) => right.accidentCount - left.accidentCount)
    .slice(0, 12)
    .map((group) => ({
      condition: group.dimension,
      accidentCount: group.accidentCount,
      sharePercent: group.sharePercent,
    })) ?? [], [dimensions.data])

  const leadingState = stateRows[0]
  const leadingWeather = weatherRows[0]
  const findings = useMemo(() => buildBusinessInsightFindings({
    kpi: kpi.data ? { totalAccidents: kpi.data.total_accidents, totalStates: kpi.data.total_states } : null,
    periodLabel,
    yearlyRows,
    severityRows: severity.data,
    stateRows: states.data,
    hourGroups: dimensions.data?.hour.groups.map((group) => ({
      dimension: group.dimension,
      accidentCount: group.accidentCount,
      sharePercent: group.sharePercent,
    })) ?? [],
  }), [dimensions.data, kpi.data, periodLabel, severity.data, states.data, yearlyRows])

  const recommendations = useMemo(() => dimensions.data
    ? buildBusinessInsightRecommendations({
      yearlyRows,
      leadingState: leadingState ? { state: leadingState.state, accidentCount: leadingState.count } : null,
      hour: dimensions.data.hour,
      dayName: dimensions.data.dayName,
      weatherCondition: {
        ...dimensions.data.weatherCondition,
        leadingGroup: leadingWeather
          ? { dimension: leadingWeather.condition, accidentCount: leadingWeather.accidentCount }
          : null,
      },
      totalRecords: dimensions.data.totalRecords,
    })
    : [], [dimensions.data, leadingState, leadingWeather, yearlyRows])

  const anySummaryLoading = kpi.isLoading || yearly.isLoading || severity.isLoading || states.isLoading
  const anySummaryError = kpi.error || yearly.error || severity.error || states.error

  return (
    <div className="flex flex-col gap-4">
      {dimensions.data ? (
        <p role={dimensions.data.isStale ? "status" : "note"} className={`rounded-lg border px-4 py-2 text-[10px] ${dimensions.data.isStale ? "border-amber-500/40 bg-amber-500/5 text-amber-800 dark:text-amber-200" : "border-border bg-muted/20 text-muted-foreground"}`}>
          {dimensions.data.isStale
            ? `The hour, day, and weather aggregate snapshot is stale${dimensions.data.refreshedAt ? ` (last refreshed ${new Date(dimensions.data.refreshedAt).toLocaleString()})` : " (not yet refreshed)"}. Refresh it through the approved server-side maintenance process.`
            : `Hour, day, and weather aggregates refreshed ${dimensions.data.refreshedAt ? new Date(dimensions.data.refreshedAt).toLocaleString() : "without a recorded timestamp"}.`}
        </p>
      ) : null}

      <InsightPanel title="Key Findings" eyebrow="Observed in Supabase">
        {findings.length > 0 ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {findings.map((finding) => (
              <article key={finding.key} className="rounded-xl border border-border bg-muted/20 p-4">
                <div className="flex items-start gap-2">
                  <Lightbulb className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div>
                    <h3 className="text-[11px] font-semibold leading-relaxed text-foreground">{finding.title}</h3>
                    <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">{finding.detail}</p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : anySummaryLoading ? (
          <DataState status="loading" message="Reading available summary data from Supabase." />
        ) : anySummaryError ? (
          <DataState status="error" message="Summary queries failed. No unsupported findings are shown." />
        ) : (
          <DataState status="empty" message="No supported summary metrics were returned." />
        )}
      </InsightPanel>

      <InsightPanel title="Yearly Trend Insights" eyebrow="Absolute count and year-over-year change">
        {yearly.isLoading ? <DataState status="loading" message="Reading accident_yearly_summary." /> : yearly.error ? <DataState status="error" message="Unable to read accident_yearly_summary." /> : yearlyRows.length === 0 ? <DataState status="empty" message="No yearly summary rows were returned." /> : (
          <div className="grid gap-4 xl:grid-cols-2">
            <div>
              <p className="mb-2 text-[10px] font-medium text-muted-foreground">Accident count by year</p>
              <p className="mb-1 text-[9px] text-amber-700 dark:text-amber-300">
                {yearlyCoverage.isLoading
                  ? "Coverage status: Unknown while date ranges are loading."
                  : yearlyCoverage.error
                    ? "Coverage status: Unknown because yearly date ranges could not be read."
                    : yearlyCoverage.data?.isStale
                      ? "Coverage status: Unknown because the cached date ranges are stale."
                      : unknownCoverageRows.length > 0
                        ? `Coverage status: Unknown for ${unknownCoverageRows.map((row) => row.year).join(", ")}; dates are missing, invalid, or do not reconcile with the yearly summary.`
                        : "Coverage status is based on observed start_time date bounds."}
              </p>
              <div role="img" aria-label="Accident counts by year; asterisk marks Partial Year and question mark marks Unknown coverage" className="h-[260px] min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={yearlyRows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="year" tickFormatter={formatYearTick} axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
                    <YAxis width={48} axisLine={false} tickLine={false} tickFormatter={(value) => Number(value).toLocaleString("en-US")} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <Tooltip formatter={(value) => formatCount(value as number)} contentStyle={tooltipStyle} />
                    <Bar dataKey="totalAccidents" name="Accidents" fill="#4b8df8" radius={[5, 5, 0, 0]} maxBarSize={38} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <p className="mt-1 text-[9px] text-muted-foreground">* Partial Year · ? Unknown · no marker: Full-Year Date Span. {partialCoverageRows.length > 0 ? `Partial Year: ${partialCoverageRows.map((row) => `${row.year}${row.coverageQualifier ? ` (${row.coverageQualifier})` : ""}`).join(", ")}.` : "No Partial Year rows are identified in this snapshot."} {yearlyCoverage.data?.refreshedAt ? `Date coverage refreshed ${new Date(yearlyCoverage.data.refreshedAt).toLocaleString()}.` : "Date coverage has not been refreshed."}</p>
            </div>
            <div>
              <p className="mb-2 text-[10px] font-medium text-muted-foreground">YoY percentage change is shown only when both adjacent years have Full-Year Date Span coverage; non-comparable years are N/A.</p>
              <div role="img" aria-label="Year-over-year percentage change in accident counts; compare date coverage alongside each year" className="h-[260px] min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={yearlyRows.filter((row) => row.changePercent !== null)} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="year" axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
                    <YAxis width={48} axisLine={false} tickLine={false} tickFormatter={(value) => `${Number(value).toFixed(0)}%`} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <Tooltip formatter={(value) => formatYoY(Number(value))} contentStyle={tooltipStyle} />
                    <Bar dataKey="changePercent" name="YoY change" fill="#8172d8" radius={[4, 4, 0, 0]} maxBarSize={38} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
            <div className="overflow-x-auto xl:col-span-2">
              <table className="w-full min-w-[880px] text-left text-[10px]">
                <thead className="text-muted-foreground"><tr className="border-b border-border"><th className="px-2 py-2">Year</th><th className="px-2 py-2 text-right">Accidents</th><th className="px-2 py-2">Observed start_time range</th><th className="px-2 py-2">Coverage</th><th className="px-2 py-2 text-right">Absolute change</th><th className="px-2 py-2 text-right">YoY change</th></tr></thead>
                <tbody>{yearlyRows.map((row) => <tr key={row.year} className="border-b border-border/70"><td className="px-2 py-2 font-medium">{row.year}</td><td className="px-2 py-2 text-right tabular-nums">{formatCount(row.totalAccidents)}</td><td className="px-2 py-2 tabular-nums">{row.coverageStartTime && row.coverageEndTime ? `${row.coverageStartTime.replace("T", " ")} – ${row.coverageEndTime.replace("T", " ")}` : "Unknown"}</td><td className="px-2 py-2">{row.coverageStatus}{row.coverageQualifier ? ` (${row.coverageQualifier})` : ""}</td><td className="px-2 py-2 text-right tabular-nums">{row.changeAbsolute === null ? "N/A" : `${row.changeAbsolute > 0 ? "+" : ""}${formatCount(row.changeAbsolute)}`}</td><td className="px-2 py-2 text-right tabular-nums"><span>{formatYoY(row.changePercent)}</span>{row.changePercentUnavailableReason && <span className="block text-[9px] text-muted-foreground">{row.changePercentUnavailableReason}</span>}</td></tr>)}</tbody>
              </table>
            </div>
            <p className="text-[9px] leading-relaxed text-muted-foreground xl:col-span-2">Yearly counts and Absolute Change are unchanged. YoY percentages are displayed only when both adjacent years have Full-Year Date Span coverage; comparisons between full and partial date spans are not apple-to-apple. Full-Year Date Span only means observed start_time bounds reach January 1 and December 31; it does not prove every expected record is present.</p>
          </div>
        )}
      </InsightPanel>

      <div className="grid gap-4 xl:grid-cols-2">
        <InsightPanel title="Severity Insights" eyebrow="Source summary distribution">
          {severity.isLoading ? <DataState status="loading" message="Reading accident_severity_summary." /> : severity.error ? <DataState status="error" message="Unable to read accident_severity_summary." /> : severityRows.length === 0 ? <DataState status="empty" message="No severity summary rows were returned." /> : (
            <>
              <div role="img" aria-label="Accident counts by available severity category" className="h-[280px] min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={severityRows} layout="vertical" margin={{ top: 8, right: 12, left: 8, bottom: 4 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} />
                    <XAxis type="number" axisLine={false} tickLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <YAxis type="category" dataKey="label" width={112} axisLine={false} tickLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <Tooltip formatter={(value) => formatCount(value as number)} contentStyle={tooltipStyle} />
                    <Bar dataKey="count" name="Accidents" fill="#f97365" radius={[0, 5, 5, 0]} maxBarSize={28} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">{severityRows.map((row) => <div key={`${row.label}-${row.severity}`} className="rounded-lg border border-border px-3 py-2"><p className="text-[9px] text-muted-foreground">{row.label}</p><p className="mt-0.5 text-[11px] font-semibold">{formatCount(row.count)}{row.percentage === null ? "" : ` · ${formatPercent(row.percentage)} source`}</p></div>)}</div>
              <p className="mt-3 text-[9px] leading-relaxed text-muted-foreground">Counts and percentages are shown as supplied by the summary. The source percentage denominator and category definitions must be confirmed in Supabase.</p>
            </>
          )}
        </InsightPanel>

        <InsightPanel title="Geographic Insights" eyebrow="Top 10 States by Reported Accident Count">
          {states.isLoading ? <DataState status="loading" message="Reading accident_states_summary." /> : states.error ? <DataState status="error" message="Unable to read accident_states_summary." /> : stateRows.length === 0 ? <DataState status="empty" message="No state summary rows were returned." /> : (
            <>
              <div role="img" aria-label="Top ten states by reported accident count" className="h-[310px] min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={stateRows} layout="vertical" margin={{ top: 4, right: 14, left: 4, bottom: 4 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} />
                    <XAxis type="number" axisLine={false} tickLine={false} tickFormatter={(value) => Number(value).toLocaleString("en-US")} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <YAxis type="category" dataKey="state" width={38} axisLine={false} tickLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                    <Tooltip formatter={(value) => formatCount(value as number)} contentStyle={tooltipStyle} />
                    <Bar dataKey="count" name="Accidents" fill="#4b8df8" radius={[0, 5, 5, 0]} maxBarSize={16} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">{stateRows.map((row) => <div key={row.state} className="rounded-lg border border-border px-2.5 py-2"><p className="text-[9px] text-muted-foreground">{row.state}</p><p className="mt-0.5 text-[10px] font-semibold">{formatCount(row.count)}</p><p className="text-[9px] text-muted-foreground">{row.percentage === null ? "—" : `${formatPercent(row.percentage)} source`}</p></div>)}</div>
              <p className="mt-3 text-[9px] leading-relaxed text-muted-foreground">These are reported accident counts, not exposure-adjusted risk rates. Percentages are displayed as returned by the source summary.</p>
            </>
          )}
        </InsightPanel>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <InsightPanel title="Time Pattern Insights" eyebrow="Hour and day_name from public.accidents">
          {dimensions.isLoading ? <DataState status="loading" message="Calculating time aggregates in Supabase." /> : dimensions.error ? <DataState status="error" message="The time aggregate RPC could not be read. Apply the new migration and verify authenticated access." /> : !dimensions.data || dimensions.data.totalRecords === 0 ? <DataState status="empty" message="The aggregate returned no accident records." /> : (
            <div className="space-y-4">
              <div className="grid gap-2 sm:grid-cols-2"><Coverage label="Valid hour (0–23)" valid={dimensions.data.hour.validRecords} total={dimensions.data.totalRecords} /><Coverage label="Nonblank day_name" valid={dimensions.data.dayName.validRecords} total={dimensions.data.totalRecords} /></div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div><p className="mb-1 text-[9px] font-medium text-muted-foreground">Count by hour; share denominator is valid hour records</p><div role="img" aria-label="Accident count by valid hour" className="h-[245px] min-w-0"><ResponsiveContainer width="100%" height="100%"><BarChart data={dimensions.data.hour.groups} margin={{ top: 8, right: 5, left: -15, bottom: 0 }}><CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} /><XAxis dataKey="dimension" tickFormatter={(value) => String(value).padStart(2, "0")} interval={2} axisLine={false} tickLine={false} tick={{ fontSize: 8, fill: "var(--muted-foreground)" }} /><YAxis width={54} axisLine={false} tickLine={false} tickFormatter={formatAccidentCountAxisTick} tick={{ fontSize: 8, fill: "var(--muted-foreground)" }} /><Tooltip labelFormatter={(value) => `Hour ${String(value).padStart(2, "0")}:00`} formatter={(value, _name, item) => [`${formatCount(value as number)} · ${formatPercent(Number(item.payload.sharePercent))}`, "Accidents / share"]} contentStyle={tooltipStyle} /><Bar dataKey="accidentCount" name="Accidents" fill="#8172d8" radius={[3, 3, 0, 0]} maxBarSize={14} isAnimationActive={false} /></BarChart></ResponsiveContainer></div><p className="mt-1 text-[9px] text-muted-foreground">NULL: {formatCount(dimensions.data.hour.nullRecords)} · Invalid hour: {formatCount(dimensions.data.hour.invalidRecords)}</p></div>
                <div><p className="mb-1 text-[9px] font-medium text-muted-foreground">Count by stored day_name; share denominator is nonblank day_name records</p><div role="img" aria-label="Accident count by stored day name" className="h-[245px] min-w-0"><ResponsiveContainer width="100%" height="100%"><BarChart data={dimensions.data.dayName.groups} layout="vertical" margin={{ top: 6, right: 8, left: 2, bottom: 4 }}><CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} /><XAxis type="number" axisLine={false} tickLine={false} tickFormatter={(value) => Number(value).toLocaleString("en-US")} tick={{ fontSize: 8, fill: "var(--muted-foreground)" }} /><YAxis type="category" dataKey="dimension" width={68} axisLine={false} tickLine={false} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} /><Tooltip formatter={(value, _name, item) => [`${formatCount(value as number)} · ${formatPercent(Number(item.payload.sharePercent))}`, "Accidents / share"]} contentStyle={tooltipStyle} /><Bar dataKey="accidentCount" name="Accidents" fill="#4b8df8" radius={[0, 4, 4, 0]} maxBarSize={19} isAnimationActive={false} /></BarChart></ResponsiveContainer></div><p className="mt-1 text-[9px] text-muted-foreground">NULL: {formatCount(dimensions.data.dayName.nullRecords)} · Blank: {formatCount(dimensions.data.dayName.blankRecords)}</p></div>
              </div>
              <p className="text-[9px] leading-relaxed text-muted-foreground">Times are grouped by stored columns. No timezone conversion or timezone interpretation is applied.</p>
            </div>
          )}
        </InsightPanel>

        <InsightPanel title="Weather Insights" eyebrow="Accident Distribution by Weather Condition">
          {dimensions.isLoading ? <DataState status="loading" message="Calculating weather aggregates in Supabase." /> : dimensions.error ? <DataState status="error" message="The weather aggregate RPC could not be read. Apply the new migration and verify authenticated access." /> : !dimensions.data || dimensions.data.weatherCondition.nonNullRecords === 0 ? <DataState status="empty" message="No non-NULL weather_condition records are available." /> : (
            <>
              <Coverage label="Non-NULL weather_condition" valid={dimensions.data.weatherCondition.nonNullRecords} total={dimensions.data.totalRecords} />
              <p className="mt-2 text-[9px] leading-relaxed text-muted-foreground">Each bar includes its count and share of all non-NULL weather values, including blank values. Blank values are reported separately and are excluded from categories; displayed category percentages may therefore total less than 100%.</p>
              <div role="img" aria-label="Top weather condition labels by accident count" className="mt-2 h-[330px] min-w-0"><ResponsiveContainer width="100%" height="100%"><BarChart data={weatherRows} layout="vertical" margin={{ top: 6, right: 15, left: 4, bottom: 4 }}><CartesianGrid stroke="var(--border)" strokeDasharray="3 3" horizontal={false} /><XAxis type="number" axisLine={false} tickLine={false} tickFormatter={(value) => Number(value).toLocaleString("en-US")} tick={{ fontSize: 8, fill: "var(--muted-foreground)" }} /><YAxis type="category" dataKey="condition" width={132} axisLine={false} tickLine={false} tick={{ fontSize: 8, fill: "var(--muted-foreground)" }} /><Tooltip formatter={(value, _name, item) => [`${formatCount(value as number)} · ${formatPercent(Number(item.payload.sharePercent))}`, "Accidents / share"]} contentStyle={tooltipStyle} /><Bar dataKey="accidentCount" name="Accidents" fill="#f5a47a" radius={[0, 4, 4, 0]} maxBarSize={18} isAnimationActive={false} /></BarChart></ResponsiveContainer></div>
              <p className="mt-1 text-[9px] text-muted-foreground">NULL: {formatCount(dimensions.data.weatherCondition.nullRecords)} · Blank but non-NULL: {formatCount(dimensions.data.weatherCondition.blankRecords)} · Non-NULL sample: {formatCount(dimensions.data.weatherCondition.nonNullRecords)}</p>
            </>
          )}
        </InsightPanel>
      </div>

      <InsightPanel title="Recommendations" eyebrow="Investigative follow-up from measured data">
        {dimensions.isLoading ? <DataState status="loading" message="Recommendations will be based on the returned summaries and aggregates." /> : dimensions.error ? <DataState status="error" message="Recommendations requiring time and weather coverage are withheld because their aggregate is unavailable." /> : recommendations.length === 0 ? <DataState status="empty" message="No data-supported follow-up was generated from the available metrics." /> : (
          <ul className="grid gap-3 md:grid-cols-2">
            {recommendations.map((recommendation) => <li key={recommendation.key} className="flex gap-2 rounded-xl border border-border bg-muted/20 p-4"><TrendingUp className="mt-0.5 size-4 shrink-0 text-primary" /><p className="text-[10px] leading-relaxed text-foreground">{recommendation.text}</p></li>)}
          </ul>
        )}
      </InsightPanel>
    </div>
  )
}
