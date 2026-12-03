import { Activity, ArrowUpRight, TriangleAlert } from "lucide-react"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { AnnualAccidentChart, SeverityDonut, TopStatesChart } from "@/components/dashboard/analytics-charts"
import { OverviewKpis } from "@/components/dashboard/overview-kpis"



function SectionHeading({ title, eyebrow, action }: { title: string; eyebrow: string; action?: string }) {
  return <div className="flex items-start justify-between gap-3"><div><p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">{eyebrow}</p><h3 className="mt-1 text-[14px] font-semibold tracking-[-0.02em] text-card-foreground">{title}</h3></div>{action && <span className="shrink-0 rounded-md bg-muted px-2 py-1 text-[9px] font-medium text-muted-foreground">{action}</span>}</div>
}

export function OverviewContent() {
  return <div className="flex flex-col gap-5">
    <OverviewKpis />

    <section className="grid grid-cols-1 gap-4 xl:grid-cols-[1.55fr_1fr]">
      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="flex-row items-start justify-between px-5 pt-5 pb-1 sm:px-6"><SectionHeading eyebrow="Historical pattern" title="Annual Accident Trends" action="2016 — 2023" /><span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary"><Activity className="size-4" /></span></CardHeader>
        <CardContent className="px-5 pb-5 pt-3 sm:px-6"><AnnualAccidentChart compact /></CardContent>
      </Card>
      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-1 sm:px-6"><SectionHeading eyebrow="Severity levels" title="Accident Severity Overview" action="Severity 1–4" /></CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-5"><SeverityDonut compact /></CardContent>
      </Card>
    </section>

    <section className="grid grid-cols-1 gap-4">
      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="flex-row items-start justify-between px-5 pt-5 pb-1 sm:px-6"><SectionHeading eyebrow="State comparison" title="Top 15 States" action="Ranked by incidents" /><span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary"><ArrowUpRight className="size-4" /></span></CardHeader>
        <CardContent className="px-5 pb-5 pt-3 sm:px-6"><TopStatesChart compact /></CardContent>
      </Card>
    </section>

    <div className="flex flex-col gap-3 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3.5 sm:flex-row sm:items-center">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-card text-primary shadow-sm"><TriangleAlert className="size-4" /></span>
      <div><p className="text-[11px] font-semibold text-foreground">Data coverage note</p><p className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">Annual, severity, and state charts are populated from the corresponding Supabase summary tables.</p></div>
    </div>
  </div>
}
