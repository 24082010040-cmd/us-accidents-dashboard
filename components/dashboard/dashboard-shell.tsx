"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { useState } from "react"
import {
  Activity,
  BarChart3,
  ChevronDown,
  CircleHelp,
  Database,
  Compass,
  Lightbulb,
  LogOut,
  LayoutDashboard,
  SlidersHorizontal,
  Menu,
  Search,
  ShieldAlert,
  X,
} from "lucide-react"
import { dashboardMetrics } from "@/lib/data"
import { supabase } from "@/lib/supabase/client"

const navigation = [
  { label: "Overview", href: "/dashboard", icon: LayoutDashboard },
  { label: "Accident Trends", href: "/dashboard/accident-trends", icon: Activity },
  { label: "Severity Analysis", href: "/dashboard/severity-analysis", icon: ShieldAlert },
  { label: "Geographic Analysis", href: "/dashboard/geographic-analysis", icon: Compass },
  { label: "Business Insights", href: "/dashboard/business-insights", icon: Lightbulb },
  { label: "Data Explorer", href: "/dashboard/data-explorer", icon: Search },
  { label: "Drill Down Analysis", href: "/dashboard/drill-down-analysis", icon: BarChart3 },
  { label: "What-If Analysis", href: "/dashboard/what-if-analysis", icon: SlidersHorizontal },
  { label: "ETL Data Management", href: "/dashboard/etl-data-management", icon: Database },
]

const pageDescriptions: Record<string, string> = {
  "/dashboard": "A clear view of road safety patterns across the United States.",
  "/dashboard/accident-trends": "Explore how reported incidents change over time.",
  "/dashboard/severity-analysis": "Understand the distribution and impact of accident severity.",
  "/dashboard/geographic-analysis": "Compare accident activity across states.",
  "/dashboard/business-insights": "Review measured trends, patterns, and data coverage from Supabase.",
  "/dashboard/data-explorer": "Search and review the underlying accident records.",
  "/dashboard/drill-down-analysis": "Explore grouped accident totals with focused filters.",
  "/dashboard/what-if-analysis": "Explore hypothetical accident-reduction scenarios.",
  "/dashboard/etl-data-management": "Prepare accident datasets for a controlled ETL workflow.",
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const isEtlPage = pathname === "/dashboard/etl-data-management"
  const [menuOpen, setMenuOpen] = useState(false)
  const [isSigningOut, setIsSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const currentPage = navigation.find((item) => item.href === pathname) ?? navigation[0]
  const currentPageLabel = currentPage.label

  async function signOut() {
    if (isSigningOut) return
    setIsSigningOut(true)
    setSignOutError(null)
    try {
      const { error } = await supabase.auth.signOut({ scope: "local" })
      if (error) {
        setSignOutError("Unable to sign out. Please try again.")
        setIsSigningOut(false)
        return
      }
      window.location.replace("/")
    } catch {
      setSignOutError("Unable to sign out. Please try again.")
      setIsSigningOut(false)
    }
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      {menuOpen && <button aria-label="Close navigation" className="fixed inset-0 z-30 bg-[#091a33]/45 lg:hidden" onClick={() => setMenuOpen(false)} />}
      <aside className={`fixed inset-y-0 left-0 z-40 flex w-[264px] flex-col bg-[#101f38] text-white transition-transform duration-200 lg:translate-x-0 ${menuOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex h-[84px] items-center justify-between border-b border-white/10 px-6">
          <Link href="/dashboard" className="flex items-center gap-3" onClick={() => setMenuOpen(false)}>
            <span className="flex size-10 items-center justify-center rounded-xl border border-white/20 bg-white/10 text-[#f1c879] backdrop-blur-sm"><Activity className="size-5" /></span>
            <span className="leading-tight"><span className="block text-[11px] font-bold tracking-[0.16em] text-white">US ACCIDENTS</span><span className="mt-1 block text-[10px] font-medium tracking-[0.18em] text-[#9aabc4]">ANALYTICS</span></span>
          </Link>
          <button onClick={() => setMenuOpen(false)} className="rounded-md p-2 text-slate-300 hover:bg-white/10 lg:hidden" aria-label="Close menu"><X className="size-5" /></button>
        </div>

        <div className="px-4 pt-8">
          <p className="px-3 pb-3 text-[10px] font-semibold uppercase tracking-[0.2em] text-[#9aabc4]">Workspace</p>
          <nav aria-label="Main navigation" className="flex flex-col gap-1">
            {navigation.map(({ label, href, icon: Icon }) => {
              const active = pathname === href
              return <Link key={href} href={href} onClick={() => setMenuOpen(false)} aria-current={active ? "page" : undefined} className={`group flex items-center gap-3 rounded-lg px-3 py-3 text-[13px] font-medium transition-colors ${active ? "bg-[#2b4770] text-white shadow-sm" : "text-[#aab8cc] hover:bg-white/5 hover:text-white"}`}>
                <Icon className={`size-[17px] ${active ? "text-[#81b2ff]" : "text-[#7d91ad] group-hover:text-[#b6d2ff]"}`} />
                {label}
                {active && <span className="ml-auto size-1.5 rounded-full bg-[#79adff]" />}
              </Link>
            })}
          </nav>
        </div>

        <div className="mt-auto px-4 pb-5">
          <div className="rounded-xl border border-white/10 bg-white/[0.045] p-4">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-white"><CircleHelp className="size-4 text-[#8ab8ff]" /> About this dashboard</div>
            <p className="text-[11px] leading-relaxed text-[#9aabc4]">Executive summary of US road accident records from {dashboardMetrics.period}.</p>
            <div className="mt-4 flex items-center justify-between border-t border-white/10 pt-3 text-[10px] text-[#8193ad]"><span>Dataset coverage</span><span className="font-medium text-[#c6d4e8]">{dashboardMetrics.datasetColumns} fields</span></div>
          </div>
          <div className="mt-4 flex items-center gap-2 px-2 text-[10px] text-[#9aabc4]"><span className="size-1.5 rounded-full bg-[#55c79a]" /> Preview data mode</div>
        </div>
      </aside>

      <div className="min-h-screen lg:pl-[264px]">
        <header className="sticky top-0 z-20 flex h-[76px] items-center justify-between border-b border-border bg-card/95 px-5 backdrop-blur md:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button onClick={() => setMenuOpen(true)} aria-label="Open navigation" className="-ml-2 rounded-lg p-2 text-[#52627a] hover:bg-[#f2f5fa] lg:hidden"><Menu className="size-5" /></button>
            <div className="min-w-0"><div className="flex items-center gap-2 text-[11px] text-muted-foreground"><span className="hidden sm:inline">Executive Analytics</span><span className="hidden sm:inline">/</span><span className="truncate text-foreground">{currentPageLabel}</span></div><div className="mt-0.5 flex items-center gap-2"><h1 className={`${isEtlPage ? "whitespace-normal break-words text-[15px] leading-tight" : "truncate text-[17px]"} font-semibold tracking-[-0.025em] text-foreground sm:text-[19px]`}>{currentPageLabel}</h1><ChevronDown className="hidden size-3.5 text-muted-foreground sm:block" /></div></div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <div className="hidden items-center gap-2 rounded-full border border-border bg-muted px-3 py-1.5 sm:flex"><span className="size-1.5 rounded-full bg-[#4388f5]" /><span className="text-[11px] font-medium text-foreground">{dashboardMetrics.period}</span></div>
            <button type="button" onClick={signOut} disabled={isSigningOut} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-wait disabled:opacity-60 sm:px-3 sm:text-[11px]" aria-label="Sign out">
              <LogOut className="size-3.5" aria-hidden="true" />
              <span>{isSigningOut ? "Signing out…" : "Sign out"}</span>
            </button>
            <div className="flex size-9 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-semibold text-foreground">US</div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1500px] px-5 pb-10 pt-7 md:px-8 md:pt-9">
          {signOutError ? <p role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-destructive">{signOutError}</p> : null}
          <div className="mb-7 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div><p className="text-[11px] font-semibold uppercase tracking-[0.17em] text-primary">Executive overview</p><h2 className="mt-2 text-[25px] font-semibold tracking-[-0.04em] text-foreground md:text-[29px]">{currentPageLabel}</h2><p className="mt-1.5 text-[13px] text-muted-foreground">{pageDescriptions[pathname] ?? pageDescriptions["/dashboard"]}</p></div>
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground"><BarChart3 className="size-4 text-primary" /><span>US Accidents dataset</span><span className="text-border">·</span><span>{dashboardMetrics.period}</span></div>
          </div>
          {children}
          <footer className="mt-9 flex flex-col gap-1 border-t border-border pt-4 text-[10px] text-muted-foreground sm:flex-row sm:items-center sm:justify-between"><span>US Accidents Analytics · Executive Information System</span><span>Preview metrics only · Connect a verified data source for detailed breakdowns</span></footer>
        </main>
      </div>
    </div>
  )
}
