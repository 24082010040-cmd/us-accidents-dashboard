"use client"

import { useState } from "react"
import { Activity, ArrowDownRight, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react"
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { dashboardMetrics } from "@/lib/data"
import { useAccidentKpiSummary, formatCompactCount, formatCount, toFiniteNumber } from "@/lib/dashboard-summaries"
import { calculateWhatIfScenario } from "@/lib/what-if-analysis"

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

const defaultOverallReduction = 10
const defaultAdditionalSevereReduction = 20

type SummaryStateKind = "loading" | "error" | "empty" | "unavailable"

function SummaryState({ kind }: { kind: SummaryStateKind }) {
  const content = {
    loading: {
      title: "Loading actual accident totals",
      description: "Reading the current KPI summary from Supabase.",
      role: "status",
    },
    error: {
      title: "Actual accident totals could not be loaded",
      description: "The Supabase KPI summary request failed. Please try again later.",
      role: "alert",
    },
    empty: {
      title: "No KPI summary is available",
      description: "Supabase returned no row from accident_kpi_summary.",
      role: "status",
    },
    unavailable: {
      title: "Scenario values are unavailable",
      description: "One or more required accident totals are missing or invalid in the KPI summary.",
      role: "status",
    },
  }[kind]

  return (
    <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardContent className="flex min-h-44 flex-col items-center justify-center px-6 py-8 text-center">
        <span className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted text-primary">
          {kind === "error" || kind === "unavailable"
            ? <TriangleAlert className="size-[18px]" />
            : <Activity className="size-[18px]" />}
        </span>
        <p role={content.role} className="text-[13px] font-semibold text-card-foreground">{content.title}</p>
        <p className="mt-1.5 max-w-md text-[11px] leading-relaxed text-muted-foreground">{content.description}</p>
      </CardContent>
    </Card>
  )
}

function ComparisonKpi({
  title,
  actual,
  simulated,
  icon: Icon,
}: {
  title: string
  actual: number
  simulated: number
  icon: typeof Activity
}) {
  return (
    <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardContent className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <p className="text-[11px] font-medium text-muted-foreground">{title}</p>
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Icon className="size-[17px]" />
          </span>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3">
          <div>
            <p className="text-[9px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Actual</p>
            <p className="mt-1 text-[19px] font-semibold tracking-tight text-card-foreground">{formatCount(actual)}</p>
          </div>
          <div>
            <p className="text-[9px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Scenario</p>
            <p className="mt-1 text-[19px] font-semibold tracking-tight text-primary">{formatCount(simulated)}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

export function WhatIfAnalysis() {
  const [overallReduction, setOverallReduction] = useState(defaultOverallReduction)
  const [additionalSevereReduction, setAdditionalSevereReduction] = useState(defaultAdditionalSevereReduction)
  const { data, error, isLoading } = useAccidentKpiSummary()

  const actualTotal = toFiniteNumber(data?.total_accidents)
  const actualSevere = toFiniteNumber(data?.severe_accidents)
  const actualNonSevere = toFiniteNumber(data?.non_severe_accidents)
  const scenario = actualTotal !== null && actualSevere !== null && actualNonSevere !== null
    ? calculateWhatIfScenario({
        actualTotal,
        actualSevere,
        actualNonSevere,
        overallReductionPercent: overallReduction,
        additionalSevereReductionPercent: additionalSevereReduction,
      })
    : null

  let summaryState: SummaryStateKind | null = null
  if (isLoading) summaryState = "loading"
  else if (error) summaryState = "error"
  else if (!data) summaryState = "empty"
  else if (actualTotal === null || actualSevere === null || actualNonSevere === null || scenario === null) {
    summaryState = "unavailable"
  }

  const chartData = scenario && actualSevere !== null && actualNonSevere !== null
    ? [
        { category: "Severe", actual: actualSevere, simulated: scenario.projectedSevere },
        { category: "Non-severe", actual: actualNonSevere, simulated: scenario.projectedNonSevere },
      ]
    : []

  const roundedReduction = scenario === null ? null : Math.round(scenario.totalReduction)
  const impactMessage = roundedReduction === null
    ? ""
    : roundedReduction > 0
      ? `${formatCount(roundedReduction)} fewer accidents in this scenario`
      : roundedReduction < 0
        ? `${formatCount(Math.abs(roundedReduction))} more accidents in this scenario`
        : "No whole-accident difference in this scenario"

  return (
    <div className="flex flex-col gap-4">
      <Card className="rounded-2xl border-primary/15 bg-primary/5 py-0">
        <CardContent className="flex items-start gap-3 px-5 py-4 sm:px-6">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-card text-primary shadow-sm">
            <TriangleAlert className="size-4" />
          </span>
          <div>
            <p className="text-[11px] font-semibold text-foreground">Hypothetical scenario—not a prediction</p>
            <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
              Adjust the reduction assumptions to compare a simulated outcome with actual summary statistics for {dashboardMetrics.period}.
              This scenario does not forecast future accidents.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-2 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">Scenario parameters</p>
          <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">Adjust hypothetical reductions</CardTitle>
          <CardDescription className="text-[11px]">
            Changes recalculate locally; accident summary data is fetched independently.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-5 pb-5 sm:px-6">
          <div className="grid gap-5 md:grid-cols-2">
            <div>
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="overall-reduction" className="text-[11px] font-medium text-foreground">
                  Overall accident reduction
                </label>
                <output htmlFor="overall-reduction" className="rounded-md bg-primary/10 px-2 py-1 text-[11px] font-semibold text-primary">
                  {overallReduction}%
                </output>
              </div>
              <input
                id="overall-reduction"
                type="range"
                min={0}
                max={50}
                step={1}
                value={overallReduction}
                aria-valuetext={`${overallReduction}% overall accident reduction`}
                onChange={(event) => setOverallReduction(Number(event.target.value))}
                className="mt-4 w-full cursor-pointer accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
              />
              <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                Applied proportionally to severe and non-severe accidents.
              </p>
            </div>
            <div>
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="severe-reduction" className="text-[11px] font-medium text-foreground">
                  Additional severe accident reduction
                </label>
                <output htmlFor="severe-reduction" className="rounded-md bg-primary/10 px-2 py-1 text-[11px] font-semibold text-primary">
                  {additionalSevereReduction}%
                </output>
              </div>
              <input
                id="severe-reduction"
                type="range"
                min={0}
                max={50}
                step={1}
                value={additionalSevereReduction}
                aria-valuetext={`${additionalSevereReduction}% additional severe accident reduction`}
                onChange={(event) => setAdditionalSevereReduction(Number(event.target.value))}
                className="mt-4 w-full cursor-pointer accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
              />
              <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                Applied to severe accidents after the overall reduction.
              </p>
            </div>
          </div>
          <div className="mt-4 flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setOverallReduction(defaultOverallReduction)
                setAdditionalSevereReduction(defaultAdditionalSevereReduction)
              }}
            >
              Reset scenario
            </Button>
          </div>
        </CardContent>
      </Card>

      {summaryState ? (
        <SummaryState kind={summaryState} />
      ) : scenario && actualTotal !== null && actualSevere !== null && actualNonSevere !== null ? (
        <>
          <section aria-label="Actual and simulated accident totals" className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <ComparisonKpi title="Total accidents" actual={actualTotal} simulated={scenario.projectedTotal} icon={Activity} />
            <ComparisonKpi title="Severe accidents" actual={actualSevere} simulated={scenario.projectedSevere} icon={ShieldAlert} />
            <ComparisonKpi title="Non-severe accidents" actual={actualNonSevere} simulated={scenario.projectedNonSevere} icon={ShieldCheck} />
          </section>

          <section className="grid grid-cols-1 gap-4 xl:grid-cols-[1.4fr_0.6fr]">
            <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
              <CardHeader className="px-5 pt-5 pb-2 sm:px-6">
                <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">Actual vs scenario</p>
                <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">Severe and non-severe comparison</CardTitle>
                <CardDescription className="text-[10px]">Counts are rounded for display; calculations retain precision.</CardDescription>
              </CardHeader>
              <CardContent className="px-4 pb-5 sm:px-6">
                <div role="img" aria-label="Actual and simulated severe and non-severe accident counts" className="h-[280px] min-w-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartData} margin={{ top: 12, right: 12, left: 0, bottom: 0 }}>
                      <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="category" axisLine={false} tickLine={false} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} />
                      <YAxis width={48} axisLine={false} tickLine={false} tickFormatter={formatCompactCount} tick={{ fontSize: 9, fill: "var(--muted-foreground)" }} />
                      <Tooltip
                        labelFormatter={(label) => `${label} accidents`}
                        formatter={(value) => formatCount(Number(value))}
                        contentStyle={tooltipStyle}
                        itemStyle={tooltipItemStyle}
                        labelStyle={tooltipLabelStyle}
                        cursor={false}
                      />
                      <Legend verticalAlign="bottom" height={28} wrapperStyle={{ fontSize: 10, color: "var(--muted-foreground)" }} />
                      <Bar dataKey="actual" name="Actual" fill="#4b8df8" radius={[5, 5, 0, 0]} maxBarSize={42} isAnimationActive={false} />
                      <Bar dataKey="simulated" name="Simulated scenario" fill="#f97365" radius={[5, 5, 0, 0]} maxBarSize={42} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>

            <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
              <CardHeader className="px-5 pt-5 pb-2 sm:px-6">
                <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">Scenario impact</p>
                <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">Hypothetical difference</CardTitle>
              </CardHeader>
              <CardContent className="px-5 pb-5 sm:px-6">
                <div className="rounded-xl border border-primary/15 bg-primary/5 p-4">
                  <div className="flex items-center gap-2 text-primary">
                    <ArrowDownRight className="size-4" />
                    <span className="text-[10px] font-semibold uppercase tracking-[0.1em]">Simulated impact</span>
                  </div>
                  <p className="mt-3 text-[20px] font-semibold leading-tight tracking-tight text-card-foreground">{impactMessage}</p>
                  <p className="mt-2 text-[11px] text-muted-foreground">
                    {scenario.reductionPercentage === null
                      ? "Reduction percentage is unavailable when the actual total is zero."
                      : `${scenario.reductionPercentage.toFixed(1)}% of actual total accidents`}
                  </p>
                </div>
                <div className="mt-4 space-y-2 text-[10px] text-muted-foreground">
                  <p>Overall reduction: <span className="font-semibold text-foreground">{overallReduction}%</span></p>
                  <p>Additional severe reduction: <span className="font-semibold text-foreground">{additionalSevereReduction}%</span></p>
                  <p className="border-t border-border pt-2">Simulated counts are scenario calculations, not observed outcomes or forecasts.</p>
                </div>
              </CardContent>
            </Card>
          </section>
        </>
      ) : null}
    </div>
  )
}
