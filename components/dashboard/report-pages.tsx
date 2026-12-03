"use client"

import { ArrowDownRight, MapPinned, ShieldAlert } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  formatCount,
  formatPercent,
  toFiniteNumber,
  useAccidentSeveritySummary,
  useAccidentStatesSummary,
  useAccidentYearlySummary,
} from "@/lib/dashboard-summaries"
import {
  AnnualAccidentChart,
  SeverityDistributionChart,
  SeverityDonut,
  TopStatesChart,
  YearlySeverityChart,
} from "@/components/dashboard/analytics-charts"

function Panel({ title, eyebrow, children, className = "" }: { title: string; eyebrow: string; children: React.ReactNode; className?: string }) {
  return <Card className={`rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)] ${className}`}><CardHeader className="px-5 pt-5 pb-2 sm:px-6"><p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">{eyebrow}</p><CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">{title}</CardTitle></CardHeader><CardContent className="px-5 pb-5 sm:px-6">{children}</CardContent></Card>
}

function TableStatusRow({ colSpan, message, isError = false }: { colSpan: number; message: string; isError?: boolean }) {
  return <TableRow><TableCell colSpan={colSpan} role={isError ? "alert" : "status"} className="h-28 text-center text-[11px] text-muted-foreground">{message}</TableCell></TableRow>
}

function tableStatusMessage(isLoading: boolean, error: unknown, isEmpty: boolean, label: string) {
  if (isLoading) return `Loading ${label} from Supabase…`
  if (error) return `Unable to load ${label} from Supabase.`
  if (isEmpty) return `No ${label} rows were returned from Supabase.`
  return null
}

function calculateShare(part: number | null, total: number | null) {
  return part === null || total === null || total === 0 ? "—" : formatPercent((part / total) * 100)
}

export function TrendsPage() {
  const { data, error, isLoading } = useAccidentYearlySummary()
  const statusMessage = tableStatusMessage(isLoading, error, data.length === 0, "annual summary")

  return <div className="flex flex-col gap-4">
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.5fr_1fr]">
      <Panel title="Annual accident volume" eyebrow="2016–2023"><AnnualAccidentChart /></Panel>
      <Panel title="Severe vs non-severe by year" eyebrow="Year-over-year comparison"><YearlySeverityChart /></Panel>
    </div>
    <Panel title="Annual statistics" eyebrow="Yearly summary">
      <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Year</TableHead><TableHead className="text-right">Total accidents</TableHead><TableHead className="text-right">Severe</TableHead><TableHead className="text-right">Non-severe</TableHead><TableHead className="text-right">Severe share</TableHead></TableRow></TableHeader><TableBody>{statusMessage ? <TableStatusRow colSpan={5} message={statusMessage} isError={Boolean(error)} /> : data.map((row) => <TableRow key={String(row.year)}><TableCell className="font-medium text-foreground">{row.year}</TableCell><TableCell className="text-right">{formatCount(row.total_accidents)}</TableCell><TableCell className="text-right">{formatCount(row.severe_accidents)}</TableCell><TableCell className="text-right">{formatCount(row.non_severe_accidents)}</TableCell><TableCell className="text-right">{calculateShare(toFiniteNumber(row.severe_accidents), toFiniteNumber(row.total_accidents))}</TableCell></TableRow>)}</TableBody></Table></div>
      <p className="mt-3 text-[10px] text-muted-foreground">Annual totals and severity counts are read from the Supabase yearly summary.</p>
    </Panel>
  </div>
}

type SeverityGroup = { name: string; total: number; percentage: number }

function aggregateSeverityGroups(rows: ReturnType<typeof useAccidentSeveritySummary>["data"]): SeverityGroup[] {
  const groups = new Map<string, SeverityGroup>()

  for (const row of rows) {
    const total = toFiniteNumber(row.total_accidents)
    const percentage = toFiniteNumber(row.percentage)
    if (total === null) continue

    const group = groups.get(row.severity_category) ?? { name: row.severity_category, total: 0, percentage: 0 }
    group.total += total
    if (percentage !== null) group.percentage += percentage
    groups.set(row.severity_category, group)
  }

  return Array.from(groups.values()).sort((a, b) => Number(a.name.startsWith("Non-")) - Number(b.name.startsWith("Non-")))
}

export function SeverityPage() {
  const { data, error, isLoading } = useAccidentSeveritySummary()
  const groups = aggregateSeverityGroups(data)
  const statusMessage = tableStatusMessage(isLoading, error, data.length === 0, "severity summary")
  const severe = groups.find((group) => !group.name.startsWith("Non-"))
  const nonSevere = groups.find((group) => group.name.startsWith("Non-"))

  return <div className="flex flex-col gap-4">
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Panel title="Severity groups" eyebrow="Live distribution"><div className="py-1"><SeverityDonut /></div></Panel>
      <Panel title="Severity 1–4 breakdown" eyebrow="Category counts"><SeverityDistributionChart /></Panel>
    </div>
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.15fr_0.85fr]">
      <Panel title="Severity category totals" eyebrow="From Supabase summary">
        <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Group</TableHead><TableHead className="text-right">Accidents</TableHead><TableHead className="text-right">Share</TableHead></TableRow></TableHeader><TableBody>{statusMessage ? <TableStatusRow colSpan={3} message={statusMessage} isError={Boolean(error)} /> : groups.map((group) => <TableRow key={group.name}><TableCell><span className="inline-flex items-center gap-2 font-medium"><span className={`size-2 rounded-full ${group.name.startsWith("Non-") ? "bg-[#4b8df8]" : "bg-[#f97365]"}`} />{group.name}</span></TableCell><TableCell className="text-right font-medium">{formatCount(group.total)}</TableCell><TableCell className="text-right">{formatPercent(group.percentage)}</TableCell></TableRow>)}</TableBody></Table></div>
      </Panel>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-1">
        <div className="rounded-2xl border border-destructive/20 bg-destructive/5 p-5"><div className="flex items-center gap-2 text-destructive"><ShieldAlert className="size-4" /><span className="text-[11px] font-semibold">Severe incidents</span></div><p className="mt-3 text-[27px] font-semibold tracking-tight text-card-foreground">{isLoading ? "Loading…" : error ? "Unavailable" : formatPercent(severe?.percentage ?? null)}</p><p className="mt-1 text-[10px] text-muted-foreground">{isLoading ? "Reading severity summary" : error ? "Summary request failed" : `${formatCount(severe?.total ?? null)} reported accidents`}</p></div>
        <div className="rounded-2xl border border-primary/20 bg-primary/5 p-5"><div className="flex items-center gap-2 text-primary"><ArrowDownRight className="size-4" /><span className="text-[11px] font-semibold">Non-severe incidents</span></div><p className="mt-3 text-[27px] font-semibold tracking-tight text-card-foreground">{isLoading ? "Loading…" : error ? "Unavailable" : formatPercent(nonSevere?.percentage ?? null)}</p><p className="mt-1 text-[10px] text-muted-foreground">{isLoading ? "Reading severity summary" : error ? "Summary request failed" : `${formatCount(nonSevere?.total ?? null)} reported accidents`}</p></div>
      </div>
    </div>
  </div>
}

export function GeographicPage() {
  const { data, error, isLoading } = useAccidentStatesSummary()
  const topState = data[0]
  const statusMessage = tableStatusMessage(isLoading, error, data.length === 0, "state summary")

  return <div className="flex flex-col gap-4">
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.25fr_0.75fr]">
      <Panel title="Top 15 states by accidents" eyebrow="Geographic ranking"><TopStatesChart /></Panel>
      <Panel title="State contribution" eyebrow="Share of all incidents"><div className="flex min-h-[248px] flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-6 text-center"><span className="mb-3 flex size-10 items-center justify-center rounded-xl bg-card text-primary shadow-sm ring-1 ring-border"><MapPinned className="size-[18px]" /></span>{isLoading ? <p role="status" className="text-[11px] text-muted-foreground">Loading state summary…</p> : error ? <p role="alert" className="text-[11px] text-muted-foreground">Unable to load state share.</p> : topState ? <><p className="text-[13px] font-semibold text-card-foreground">{topState.state} leads the ranking</p><p className="mt-1.5 text-[23px] font-semibold tracking-tight text-foreground">{formatPercent(topState.percentage)}</p><p className="mt-1 text-[10px] text-muted-foreground">{formatCount(topState.total_accidents)} accidents</p></> : <p role="status" className="text-[11px] text-muted-foreground">No state summary rows were returned from Supabase.</p>}</div></Panel>
    </div>
    <Panel title="State ranking" eyebrow="Accident volume by location">
      <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead className="w-20">Rank</TableHead><TableHead>State</TableHead><TableHead className="text-right">Accidents</TableHead><TableHead className="text-right">Share of total</TableHead></TableRow></TableHeader><TableBody>{statusMessage ? <TableStatusRow colSpan={4} message={statusMessage} isError={Boolean(error)} /> : data.map((row, index) => <TableRow key={row.state}><TableCell className="font-medium text-foreground">{index + 1}</TableCell><TableCell className="font-medium">{row.state}</TableCell><TableCell className="text-right">{formatCount(row.total_accidents)}</TableCell><TableCell className="text-right">{formatPercent(row.percentage)}</TableCell></TableRow>)}</TableBody></Table></div>
    </Panel>
  </div>
}
