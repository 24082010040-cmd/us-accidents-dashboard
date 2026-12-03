"use client"

import { useEffect, useMemo, useState } from "react"
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  accidentDrilldownRecordPageSize,
  fetchAccidentDrilldownRecords,
  type AccidentDrilldownRecordsPage,
} from "@/lib/accidents"
import { formatCount, formatPercent } from "@/lib/dashboard-summaries"
import {
  type AccidentDrilldownQuery,
  type AccidentDrilldownRow,
} from "@/lib/accident-drilldown"
import { useAccidentDrilldown } from "@/lib/hooks/use-accident-drilldown"

type DrilldownLevel = "years" | "states" | "cities" | "records"
type RecordRequestState =
  | { key: string; status: "loading" }
  | { key: string; status: "success"; page: AccidentDrilldownRecordsPage }
  | { key: string; status: "error"; error: unknown }

const aggregatePageSize = 50
const chartRowLimit = 10

function getErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message
  }
  return "An unexpected error occurred."
}

function getYearValue(dimensionValue: string) {
  const year = Number(dimensionValue)
  return Number.isSafeInteger(year) && String(year) === dimensionValue ? year : null
}

function isNavigableRow(level: DrilldownLevel, row: AccidentDrilldownRow) {
  if (level === "years") return getYearValue(row.dimensionValue) !== null
  if (level === "states") return row.dimensionValue !== "(Unknown state)"
  if (level === "cities") return row.dimensionValue !== "(Unknown city)"
  return false
}

function getNextLevelLabel(level: DrilldownLevel) {
  if (level === "years") return "states"
  if (level === "states") return "cities"
  return "accident records"
}

function SummaryCard({ title, value }: { title: string; value: string }) {
  return (
    <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardContent className="px-5 py-4">
        <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          {title}
        </p>
        <p className="mt-2 text-[25px] font-semibold tracking-tight text-card-foreground">
          {value}
        </p>
      </CardContent>
    </Card>
  )
}

function TableStatusRow({
  message,
  isError = false,
}: {
  message: string
  isError?: boolean
}) {
  return (
    <TableRow>
      <TableCell
        colSpan={4}
        role={isError ? "alert" : "status"}
        className="h-40 whitespace-normal text-center text-muted-foreground"
      >
        {message}
      </TableCell>
    </TableRow>
  )
}

export function DrillDownAnalysis() {
  const [level, setLevel] = useState<DrilldownLevel>("years")
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const [selectedState, setSelectedState] = useState<string | null>(null)
  const [selectedCity, setSelectedCity] = useState<string | null>(null)
  const [selectedCityAccidentCount, setSelectedCityAccidentCount] = useState<number | null>(null)
  const [aggregateOffset, setAggregateOffset] = useState(0)
  const [recordPageNumber, setRecordPageNumber] = useState(1)

  const aggregateQuery = useMemo<AccidentDrilldownQuery | null>(() => {
    if (level === "years") {
      return {
        groupBy: "year",
        limit: aggregatePageSize,
        offset: aggregateOffset,
      }
    }
    if (level === "states" && selectedYear !== null) {
      return {
        groupBy: "state",
        year: selectedYear,
        limit: aggregatePageSize,
        offset: aggregateOffset,
      }
    }
    if (level === "cities" && selectedYear !== null && selectedState !== null) {
      return {
        groupBy: "city",
        year: selectedYear,
        state: selectedState,
        limit: aggregatePageSize,
        offset: aggregateOffset,
      }
    }
    return null
  }, [level, selectedYear, selectedState, aggregateOffset])

  const aggregate = useAccidentDrilldown(aggregateQuery)
  const aggregateRows = aggregate.data?.rows ?? []
  const aggregateStatusMessage = aggregate.isLoading
    ? "Loading grouped accident totals from Supabase…"
    : aggregate.error
      ? `Unable to load grouped accident totals: ${getErrorMessage(aggregate.error)}`
      : aggregate.isEmpty
        ? "No accident groups were returned for this level."
        : null

  const recordRequestKey =
    level === "records" &&
    selectedYear !== null &&
    selectedState !== null &&
    selectedCity !== null
      ? JSON.stringify([selectedYear, selectedState, selectedCity, recordPageNumber])
      : null
  const [recordRequestState, setRecordRequestState] = useState<RecordRequestState | null>(null)
  const currentRecordRequestState =
    recordRequestKey !== null && recordRequestState?.key === recordRequestKey
      ? recordRequestState
      : null
  const recordPage =
    currentRecordRequestState?.status === "success" ? currentRecordRequestState.page : null
  const recordLoading =
    recordRequestKey !== null &&
    (currentRecordRequestState === null || currentRecordRequestState.status === "loading")
  const recordHasError = currentRecordRequestState?.status === "error"
  const recordError =
    currentRecordRequestState?.status === "error" ? currentRecordRequestState.error : null

  useEffect(() => {
    if (
      recordRequestKey === null ||
      selectedYear === null ||
      selectedState === null ||
      selectedCity === null
    ) {
      setRecordRequestState(null)
      return
    }

    let isCurrentRequest = true
    setRecordRequestState({ key: recordRequestKey, status: "loading" })

    void fetchAccidentDrilldownRecords({
      year: selectedYear,
      state: selectedState,
      city: selectedCity,
      page: recordPageNumber,
    })
      .then((result) => {
        if (isCurrentRequest) {
          setRecordRequestState({ key: recordRequestKey, status: "success", page: result })
        }
      })
      .catch((error: unknown) => {
        if (isCurrentRequest) {
          setRecordRequestState({ key: recordRequestKey, status: "error", error })
        }
      })

    return () => {
      isCurrentRequest = false
    }
  }, [level, selectedYear, selectedState, selectedCity, recordPageNumber, recordRequestKey])

  function showYears() {
    setLevel("years")
    setSelectedYear(null)
    setSelectedState(null)
    setSelectedCity(null)
    setSelectedCityAccidentCount(null)
    setAggregateOffset(0)
    setRecordPageNumber(1)
  }

  function showStates() {
    if (selectedYear === null) return
    setLevel("states")
    setSelectedState(null)
    setSelectedCity(null)
    setSelectedCityAccidentCount(null)
    setAggregateOffset(0)
    setRecordPageNumber(1)
  }

  function showCities() {
    if (selectedYear === null || selectedState === null) return
    setLevel("cities")
    setSelectedCity(null)
    setSelectedCityAccidentCount(null)
    setAggregateOffset(0)
    setRecordPageNumber(1)
  }

  function drillIntoRow(row: AccidentDrilldownRow) {
    if (!isNavigableRow(level, row)) return

    if (level === "years") {
      const year = getYearValue(row.dimensionValue)
      if (year === null) return
      setSelectedYear(year)
      setSelectedState(null)
      setSelectedCity(null)
      setSelectedCityAccidentCount(null)
      setLevel("states")
      setAggregateOffset(0)
      setRecordPageNumber(1)
      return
    }

    if (level === "states") {
      setSelectedState(row.dimensionValue)
      setSelectedCity(null)
      setSelectedCityAccidentCount(null)
      setLevel("cities")
      setAggregateOffset(0)
      setRecordPageNumber(1)
      return
    }

    if (level === "cities") {
      setSelectedCity(row.dimensionValue)
      setSelectedCityAccidentCount(row.accidentCount)
      setLevel("records")
      setAggregateOffset(0)
      setRecordPageNumber(1)
    }
  }

  function goBack() {
    if (level === "records") {
      showCities()
    } else if (level === "cities") {
      showStates()
    } else if (level === "states") {
      showYears()
    }
  }

  const levelTitle = level === "years"
    ? "All Accidents"
    : level === "states"
      ? `Accidents in ${selectedYear}`
      : level === "cities"
        ? `Accidents in ${selectedState}, ${selectedYear}`
        : `Accidents in ${selectedCity}, ${selectedState}`
  const dimensionLabel = level === "years" ? "Year" : level === "states" ? "State" : "City"
  const breadcrumbs = [
    { label: "All Accidents", current: level === "years", onClick: showYears },
    ...(selectedYear === null
      ? []
      : [{ label: String(selectedYear), current: level === "states", onClick: showStates }]),
    ...(selectedState === null
      ? []
      : [{ label: selectedState, current: level === "cities", onClick: showCities }]),
    ...(selectedCity === null
      ? []
      : [{ label: selectedCity, current: level === "records", onClick: null }]),
  ]
  const aggregateTotalValue = aggregate.isLoading
    ? "Loading…"
    : aggregate.error
      ? "Unavailable"
      : formatCount(aggregate.data?.filteredTotal)
  const aggregateGroupsValue = aggregate.isLoading
    ? "Loading…"
    : aggregate.error
      ? "Unavailable"
      : formatCount(aggregate.data?.totalGroups)
  const recordErrorMessage = recordHasError
    ? `Unable to load accident records: ${getErrorMessage(recordError)}`
    : null
  const recordStatusMessage = recordLoading
    ? "Loading accident records from Supabase…"
    : recordErrorMessage
      ? recordErrorMessage
      : recordPage?.records.length === 0
        ? "No accident records were returned for this city."
        : null

  return (
    <div className="flex flex-col gap-4">
      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardContent className="px-5 py-5 sm:px-6">
          <nav aria-label="Drill-down breadcrumbs" className="flex flex-wrap items-center gap-1 text-[11px]">
            {breadcrumbs.map((breadcrumb, index) => (
              <span key={breadcrumb.label} className="inline-flex items-center gap-1">
                {index > 0 && <ChevronRight aria-hidden="true" className="size-3.5 text-muted-foreground" />}
                {breadcrumb.current || breadcrumb.onClick === null ? (
                  <span
                    aria-current={breadcrumb.current ? "page" : undefined}
                    className={breadcrumb.current ? "font-semibold text-foreground" : "text-muted-foreground"}
                  >
                    {breadcrumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={breadcrumb.onClick}
                    className="rounded-sm text-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    {breadcrumb.label}
                  </button>
                )}
              </span>
            ))}
          </nav>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
                {level === "years" ? "Level 1 · All records" : level === "states" ? "Level 2 · Year" : level === "cities" ? "Level 3 · State" : "Level 4 · City"}
              </p>
              <h3 className="mt-1 text-[18px] font-semibold tracking-tight text-card-foreground">
                {levelTitle}
              </h3>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {level === "records"
                  ? `Showing individual records for ${selectedCity}, ${selectedState} in ${selectedYear}.`
                  : `Select a ${dimensionLabel.toLowerCase()} to drill into ${getNextLevelLabel(level)}.`}
              </p>
            </div>
            {level !== "years" && (
              <Button type="button" variant="outline" size="sm" onClick={goBack}>
                <ArrowLeft className="size-3.5" />
                Back
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {level === "records" ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <SummaryCard
            title="Accidents in selected city"
            value={recordLoading
              ? "Loading…"
              : recordError
                ? "Unavailable"
                : formatCount(selectedCityAccidentCount)}
          />
          <SummaryCard
            title="Page"
            value={`${recordPageNumber} · ${accidentDrilldownRecordPageSize} rows per page`}
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <SummaryCard title="Filtered Accidents" value={aggregateTotalValue} />
          <SummaryCard title="Total Groups" value={aggregateGroupsValue} />
        </div>
      )}

      {level !== "records" && (
        <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
          <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
            <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
              Distribution
            </p>
            <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
              Accident share by {dimensionLabel.toLowerCase()}
            </CardTitle>
          </CardHeader>
          <CardContent className="px-5 pb-5 sm:px-6">
            {aggregateStatusMessage ? (
              <div
                role={aggregate.error ? "alert" : "status"}
                className="flex min-h-36 items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 px-5 text-center text-[11px] text-muted-foreground"
              >
                {aggregateStatusMessage}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {aggregateRows.slice(0, chartRowLimit).map((row, index) => {
                  const navigable = isNavigableRow(level, row)
                  return (
                    <button
                      key={`${row.dimensionValue}-${index}`}
                      type="button"
                      disabled={!navigable}
                      onClick={() => drillIntoRow(row)}
                      aria-label={navigable
                        ? `Drill into ${row.dimensionValue}, ${formatCount(row.accidentCount)} accidents`
                        : `${row.dimensionValue} cannot be drilled into`}
                      className="grid w-full grid-cols-[minmax(4.5rem,7rem)_1fr_auto] items-center gap-3 rounded-md text-left disabled:cursor-not-allowed enabled:hover:bg-muted/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      <span className="truncate text-[11px] font-medium text-foreground" title={row.dimensionValue}>
                        {row.dimensionValue}
                      </span>
                      <span className="h-2.5 overflow-hidden rounded-full bg-muted">
                        <span
                          className="block h-full rounded-full bg-primary transition-[width]"
                          style={{ width: `${Math.min(100, Math.max(0, row.sharePercent))}%` }}
                        />
                      </span>
                      <span className="min-w-14 text-right text-[10px] tabular-nums text-muted-foreground">
                        {formatPercent(row.sharePercent)}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
            {!aggregateStatusMessage && (
              <p className="mt-4 text-[10px] text-muted-foreground">
                Bars show the RPC share of filtered accidents. Select a bar to open the next level.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <Card className="overflow-hidden rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            {level === "records" ? "Accident records" : `${dimensionLabel} groups`}
          </p>
          <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
            {level === "records" ? "Individual accidents" : `Accidents grouped by ${dimensionLabel.toLowerCase()}`}
          </CardTitle>
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <div className="w-full overflow-x-auto">
            <Table>
              <TableHeader>
                {level === "records" ? (
                  <TableRow>
                    <TableHead>Accident ID</TableHead>
                    <TableHead>Start Time</TableHead>
                    <TableHead className="text-right">Severity</TableHead>
                    <TableHead>Weather Condition</TableHead>
                  </TableRow>
                ) : (
                  <TableRow>
                    <TableHead className="w-20">Rank</TableHead>
                    <TableHead>{dimensionLabel}</TableHead>
                    <TableHead className="text-right">Accident Count</TableHead>
                    <TableHead className="text-right">Share Percentage</TableHead>
                  </TableRow>
                )}
              </TableHeader>
              <TableBody>
                {level === "records" ? (
                  recordStatusMessage ? (
                    <TableStatusRow message={recordStatusMessage} isError={recordHasError} />
                  ) : (
                    recordPage?.records.map((record) => (
                      <TableRow key={record.accidentId}>
                        <TableCell className="font-medium text-foreground">{record.accidentId}</TableCell>
                        <TableCell>{record.startTime}</TableCell>
                        <TableCell className="text-right tabular-nums">{record.severity}</TableCell>
                        <TableCell>{record.weatherCondition ?? "—"}</TableCell>
                      </TableRow>
                    ))
                  )
                ) : aggregateStatusMessage ? (
                  <TableStatusRow
                    message={aggregateStatusMessage}
                    isError={Boolean(aggregate.error)}
                  />
                ) : (
                  aggregateRows.map((row, index) => {
                    const navigable = isNavigableRow(level, row)
                    return (
                      <TableRow
                        key={`${row.dimensionValue}-${aggregateOffset + index}`}
                        tabIndex={navigable ? 0 : undefined}
                        aria-disabled={!navigable || undefined}
                        aria-label={navigable
                          ? `Drill into ${row.dimensionValue}`
                          : `${row.dimensionValue} cannot be drilled into`}
                        onClick={navigable ? () => drillIntoRow(row) : undefined}
                        onKeyDown={navigable ? (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault()
                            drillIntoRow(row)
                          }
                        } : undefined}
                        className={navigable ? "cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary" : ""}
                      >
                        <TableCell className="font-medium text-foreground">
                          {aggregateOffset + index + 1}
                        </TableCell>
                        <TableCell>
                          <span className={navigable ? "font-medium text-primary" : "font-medium text-muted-foreground"}>
                            {row.dimensionValue}
                            {navigable && <ChevronRight aria-hidden="true" className="ml-1 inline size-3.5" />}
                          </span>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatCount(row.accidentCount)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatPercent(row.sharePercent)}
                        </TableCell>
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-col gap-3 border-t border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-[10px] text-muted-foreground">
              {level === "records"
                ? `Showing ${recordPage?.records.length ? (recordPageNumber - 1) * accidentDrilldownRecordPageSize + 1 : 0}–${(recordPageNumber - 1) * accidentDrilldownRecordPageSize + (recordPage?.records.length ?? 0)} records`
                : aggregate.data?.rows.length
                  ? `Showing ${aggregateOffset + 1}–${aggregateOffset + aggregate.data.rows.length} of ${formatCount(aggregate.data.totalGroups)} groups`
                  : "Showing 0 groups"}
            </p>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Previous page"
                disabled={level === "records"
                  ? recordPageNumber <= 1 || recordLoading
                  : aggregateOffset === 0 || aggregate.isLoading}
                onClick={() => {
                  if (level === "records") {
                    setRecordPageNumber((current) => Math.max(1, current - 1))
                  } else {
                    setAggregateOffset((current) => Math.max(0, current - aggregatePageSize))
                  }
                }}
              >
                <ChevronLeft className="size-4" />
                Previous
              </Button>
              <span className="min-w-14 text-center text-[10px] text-muted-foreground">
                Page {level === "records"
                  ? recordPageNumber
                  : Math.floor(aggregateOffset / aggregatePageSize) + 1}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Next page"
                disabled={level === "records"
                  ? !recordPage?.hasNextPage || recordLoading
                  : !aggregate.data?.hasNextPage || aggregate.isLoading}
                onClick={() => {
                  if (level === "records") {
                    setRecordPageNumber((current) => current + 1)
                  } else {
                    setAggregateOffset((current) => current + aggregatePageSize)
                  }
                }}
              >
                Next
                <ChevronRight className="size-4" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
