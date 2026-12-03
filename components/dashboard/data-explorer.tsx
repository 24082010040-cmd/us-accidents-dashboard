"use client"

import { useEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, FilterX, Search } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { fetchAccidentRecords, fetchEstimatedAccidentCount } from "@/lib/accidents"
import { availableYears } from "@/lib/data"
import type { AccidentRecord } from "@/lib/types"

const pageSize = 10
type CountStatus = "loading" | "available" | "unavailable"

function getErrorMessage(fetchError: unknown) {
  if (fetchError instanceof Error) return fetchError.message
  if (
    typeof fetchError === "object" &&
    fetchError !== null &&
    "message" in fetchError &&
    typeof fetchError.message === "string"
  ) {
    return fetchError.message
  }
  return "An unexpected error occurred."
}

export function DataExplorer() {
  const [query, setQuery] = useState("")
  const countRequestId = useRef(0)
  const normalizedQuery = query.trim()
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [year, setYear] = useState("all")
  const [severity, setSeverity] = useState("all")
  const [page, setPage] = useState(1)
  const [records, setRecords] = useState<AccidentRecord[]>([])
  const [estimatedTotal, setEstimatedTotal] = useState<number | null>(null)
  const [countStatus, setCountStatus] = useState<CountStatus>("loading")
  const [hasNextPage, setHasNextPage] = useState(false)
  const [datasetEmpty, setDatasetEmpty] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedQuery(normalizedQuery), 300)
    return () => window.clearTimeout(timeout)
  }, [normalizedQuery])

  useEffect(() => {
    let isCurrent = true

    if (normalizedQuery !== debouncedQuery) {
      setIsLoading(true)
      setError(null)
      countRequestId.current += 1
      setEstimatedTotal(null)
      setCountStatus("loading")
      return () => {
        isCurrent = false
      }
    }

    setIsLoading(true)
    setError(null)
    if (page === 1) {
      setEstimatedTotal(null)
      setCountStatus("loading")
    }

    fetchAccidentRecords({ query: debouncedQuery, year, severity, page, pageSize })
      .then((result) => {
        if (!isCurrent) return
        if (result.records.length === 0 && page > 1) {
          setPage(1)
          return
        }
        setRecords(result.records)
        setHasNextPage(result.hasNextPage)
        setDatasetEmpty(result.datasetEmpty)
        if (page === 1) {
          const currentCountRequest = ++countRequestId.current
          void fetchEstimatedAccidentCount({ query: debouncedQuery, year, severity })
            .then((count) => {
              if (currentCountRequest !== countRequestId.current) return
              setEstimatedTotal(count)
              setCountStatus(count === null ? "unavailable" : "available")
            })
            .catch(() => {
              if (currentCountRequest !== countRequestId.current) return
              setEstimatedTotal(null)
              setCountStatus("unavailable")
            })
        }
      })
      .catch((fetchError: unknown) => {
        if (!isCurrent) return
        setRecords([])
        setHasNextPage(false)
        setDatasetEmpty(false)
        setError(getErrorMessage(fetchError))
        if (page === 1) {
          setEstimatedTotal(null)
          setCountStatus("unavailable")
        }
      })
      .finally(() => {
        if (isCurrent) setIsLoading(false)
      })

    return () => {
      isCurrent = false
    }
  }, [debouncedQuery, normalizedQuery, year, severity, page])

  function resetFilters() {
    if (normalizedQuery || year !== "all" || severity !== "all") {
      invalidateCountRequest()
    }
    setQuery("")
    setYear("all")
    setSeverity("all")
    setPage(1)
  }

  function invalidateCountRequest() {
    countRequestId.current += 1
    setEstimatedTotal(null)
    setCountStatus("loading")
  }

  const estimatedCountLabel = countStatus === "loading"
    ? "Estimated total loading…"
    : estimatedTotal === null
      ? "Estimated total unavailable"
      : `Estimated ~${estimatedTotal.toLocaleString("en-US")} matching records`

  return <div className="flex flex-col gap-4">
    <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardHeader className="px-5 pt-5 pb-3 sm:px-6"><div className="flex flex-col justify-between gap-1 sm:flex-row sm:items-end"><div><p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">Record search</p><CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">Find an accident</CardTitle></div><span className="text-[10px] text-muted-foreground">{estimatedCountLabel}</span></div></CardHeader>
      <CardContent className="px-5 pb-5 sm:px-6">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(220px,1.5fr)_1fr_1fr_auto] md:items-end">
          <div><label htmlFor="record-search" className="mb-1.5 block text-[10px] font-medium text-muted-foreground">Search records</label><div className="relative"><Search aria-hidden="true" className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input id="record-search" value={query} onChange={(event) => { invalidateCountRequest(); setQuery(event.target.value); setPage(1) }} placeholder="Accident ID, city, state..." className="h-10 rounded-lg border-input pl-9 text-xs" /></div></div>
          <div><label htmlFor="year-filter" className="mb-1.5 block text-[10px] font-medium text-muted-foreground">Year</label><Select value={year} onValueChange={(value) => { invalidateCountRequest(); setYear(value ?? "all"); setPage(1) }}><SelectTrigger id="year-filter" className="h-10 w-full rounded-lg border-input text-xs"><SelectValue placeholder="All years" /></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All years</SelectItem>{availableYears.map((availableYear) => <SelectItem key={availableYear} value={String(availableYear)}>{availableYear}</SelectItem>)}</SelectGroup></SelectContent></Select></div>
          <div><label htmlFor="severity-filter" className="mb-1.5 block text-[10px] font-medium text-muted-foreground">Severity</label><Select value={severity} onValueChange={(value) => { invalidateCountRequest(); setSeverity(value ?? "all"); setPage(1) }}><SelectTrigger id="severity-filter" className="h-10 w-full rounded-lg border-input text-xs"><SelectValue placeholder="All severity levels" /></SelectTrigger><SelectContent><SelectGroup><SelectItem value="all">All severity levels</SelectItem><SelectItem value="1">Severity 1</SelectItem><SelectItem value="2">Severity 2</SelectItem><SelectItem value="3">Severity 3</SelectItem><SelectItem value="4">Severity 4</SelectItem></SelectGroup></SelectContent></Select></div>
          <button onClick={resetFilters} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-border px-3 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted" type="button"><FilterX className="size-3.5" /> Reset</button>
        </div>
      </CardContent>
    </Card>

    <Card className="overflow-hidden rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardHeader className="px-5 pt-5 pb-3 sm:px-6"><p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">Dataset rows</p><CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">Accident records</CardTitle></CardHeader>
      <CardContent className="px-0 pb-0">
        <div className="w-full overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Accident ID</TableHead><TableHead>Start Time</TableHead><TableHead>End Time</TableHead><TableHead>Year</TableHead><TableHead>State</TableHead><TableHead>City</TableHead><TableHead>Severity</TableHead><TableHead>Weather Condition</TableHead><TableHead>Temperature</TableHead><TableHead>Wind Speed</TableHead><TableHead>Visibility</TableHead><TableHead>Duration Minutes</TableHead></TableRow></TableHeader><TableBody>{isLoading ? <TableRow><TableCell colSpan={12} role="status" className="h-52 whitespace-normal text-center text-muted-foreground">Loading accident records…</TableCell></TableRow> : error ? <TableRow><TableCell colSpan={12} role="alert" className="h-52 whitespace-normal text-center text-destructive">Unable to load accident records: {error}</TableCell></TableRow> : records.length ? records.map((row) => <TableRow key={row.accidentId}><TableCell>{row.accidentId}</TableCell><TableCell>{row.startTime}</TableCell><TableCell>{row.endTime}</TableCell><TableCell>{row.year}</TableCell><TableCell>{row.state}</TableCell><TableCell>{row.city}</TableCell><TableCell>{row.severity}</TableCell><TableCell>{row.weatherCondition ?? "—"}</TableCell><TableCell>{row.temperatureF ?? "—"}</TableCell><TableCell>{row.windSpeedMph ?? "—"}</TableCell><TableCell>{row.visibilityMiles ?? "—"}</TableCell><TableCell>{row.durationMinutes ?? "—"}</TableCell></TableRow>) : <TableRow><TableCell colSpan={12} role="status" className="h-52 whitespace-normal text-center"><div className="mx-auto flex max-w-sm flex-col items-center"><span className="flex size-10 items-center justify-center rounded-xl bg-muted text-primary"><Search className="size-[18px]" /></span><p className="mt-3 text-[12px] font-semibold text-foreground">{datasetEmpty ? "No accident records are available" : "No records match your search and filters"}</p><p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">{datasetEmpty ? "No records are currently available from Supabase." : "Try adjusting or resetting your search and filters."}</p></div></TableCell></TableRow>}</TableBody></Table></div>
        <div className="flex flex-col gap-3 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between"><p className="text-[10px] text-muted-foreground">{records.length ? `Showing ${(page - 1) * pageSize + 1}–${(page - 1) * pageSize + records.length}` : "Showing 0 records"} · {estimatedCountLabel.toLowerCase()}</p><div className="flex items-center gap-2"><button type="button" aria-label="Previous page" disabled={page <= 1 || isLoading} onClick={() => setPage((current) => Math.max(1, current - 1))} className="flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground disabled:cursor-not-allowed disabled:opacity-40"><ChevronLeft className="size-4" /></button><span className="min-w-14 text-center text-[10px] text-muted-foreground">Page {page}</span><button type="button" aria-label="Next page" disabled={!hasNextPage || isLoading} onClick={() => setPage((current) => current + 1)} className="flex size-8 items-center justify-center rounded-md border border-border text-muted-foreground disabled:cursor-not-allowed disabled:opacity-40"><ChevronRight className="size-4" /></button></div></div>
      </CardContent>
    </Card>
  </div>
}
