import type { AccidentYearlySummaryRow } from "@/lib/dashboard-summaries"

export type YearlyInsightRow = {
  year: number
  totalAccidents: number
  severeAccidents: number | null
  nonSevereAccidents: number | null
  coverageStatus: "Partial Year" | "Full-Year Date Span" | "Unknown"
  coverageStartTime: string | null
  coverageEndTime: string | null
  coverageQualifier: "Q1" | null
  changeAbsolute: number | null
  changePercent: number | null
  changePercentUnavailableReason: "Previous Year Partial" | "Current Year Partial" | "Coverage Unknown" | null
}

type YearlyCoverageSnapshot = {
  years: Array<{
    year: number | null
    recordCount: number
    minStartTime: string | null
    maxStartTime: string | null
  }>
  isStale: boolean
} | null

export function toInsightNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function formatSeverityInsightLabel(category: unknown, severity: unknown): string {
  const severityValue = toInsightNumber(severity)
  const categoryLabel = typeof category === "string" ? category.trim() : ""
  if (categoryLabel) {
    return severityValue === null ? categoryLabel : `${categoryLabel} · Severity ${severityValue}`
  }
  return severityValue === null ? "Unlabeled severity" : `Severity ${severityValue}`
}

export function formatAccidentCountAxisTick(value: unknown): string {
  const normalized = typeof value === "string" ? value.replaceAll(",", "").trim() : value
  const count = toInsightNumber(normalized)
  return count === null ? "—" : Math.round(count).toLocaleString("en-US")
}

function observedDate(value: string | null): { date: string; year: number; month: number } | null {
  if (!value || !Number.isFinite(Date.parse(value))) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value)
  if (!match) return null
  const date = `${match[1]}-${match[2]}-${match[3]}`
  const parsedDate = new Date(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) return null
  return { date, year: Number(match[1]), month: Number(match[2]) }
}

function resolveYearCoverage(year: number, totalAccidents: number, snapshot: YearlyCoverageSnapshot) {
  const matches = snapshot?.years.filter((entry) => entry.year === year) ?? []
  const entry = matches.length === 1 ? matches[0] : null
  const minDate = observedDate(entry?.minStartTime ?? null)
  const maxDate = observedDate(entry?.maxStartTime ?? null)
  let coverageStatus: YearlyInsightRow["coverageStatus"] = "Unknown"

  if (entry && !snapshot?.isStale && entry.recordCount === totalAccidents && minDate && maxDate &&
      minDate.year === year && maxDate.year === year &&
      Date.parse(entry.minStartTime!) <= Date.parse(entry.maxStartTime!)) {
    const firstCalendarDay = `${String(year).padStart(4, "0")}-01-01`
    const lastCalendarDay = `${String(year).padStart(4, "0")}-12-31`
    coverageStatus = minDate.date === firstCalendarDay && maxDate.date === lastCalendarDay
      ? "Full-Year Date Span"
      : "Partial Year"
  }

  const coverageQualifier: YearlyInsightRow["coverageQualifier"] = coverageStatus === "Partial Year" && minDate?.month === 1 && maxDate?.month === 3
    ? "Q1"
    : null
  return {
    coverageStatus,
    coverageStartTime: entry?.minStartTime ?? null,
    coverageEndTime: entry?.maxStartTime ?? null,
    coverageQualifier,
  }
}

export function buildYearlyInsightRows(
  rows: AccidentYearlySummaryRow[],
  coverageSnapshot: YearlyCoverageSnapshot = null,
): YearlyInsightRow[] {
  const usableRows = rows.flatMap((row) => {
    const year = toInsightNumber(row.year)
    const totalAccidents = toInsightNumber(row.total_accidents)
    if (year === null || !Number.isInteger(year) || totalAccidents === null || totalAccidents < 0) return []
    return [{
      year,
      totalAccidents,
      severeAccidents: toInsightNumber(row.severe_accidents),
      nonSevereAccidents: toInsightNumber(row.non_severe_accidents),
      ...resolveYearCoverage(year, totalAccidents, coverageSnapshot),
    }]
  }).sort((left, right) => left.year - right.year)

  const rowsByYear = new Map(usableRows.map((row) => [row.year, row]))
  return usableRows.map((row) => {
    const previousRow = rowsByYear.get(row.year - 1)
    const previousTotal = previousRow?.totalAccidents
    const changeAbsolute = previousTotal === undefined ? null : row.totalAccidents - previousTotal
    let changePercentUnavailableReason: YearlyInsightRow["changePercentUnavailableReason"] = null
    if (previousTotal !== undefined && previousTotal !== 0) {
      if (row.coverageStatus === "Partial Year") {
        changePercentUnavailableReason = "Current Year Partial"
      } else if (previousRow?.coverageStatus === "Partial Year") {
        changePercentUnavailableReason = "Previous Year Partial"
      } else if (row.coverageStatus !== "Full-Year Date Span" || previousRow?.coverageStatus !== "Full-Year Date Span") {
        changePercentUnavailableReason = "Coverage Unknown"
      }
    }
    const canCompareYearOverYear = previousTotal !== undefined && previousTotal !== 0 &&
      row.coverageStatus === "Full-Year Date Span" && previousRow?.coverageStatus === "Full-Year Date Span"
    return {
      ...row,
      changeAbsolute,
      changePercent: canCompareYearOverYear ? (changeAbsolute! / previousTotal!) * 100 : null,
      changePercentUnavailableReason,
    }
  })
}

export type BusinessInsightFinding = {
  key: string
  title: string
  detail: string
}

export type BusinessInsightRecommendation = {
  key: string
  text: string
}

export function getWeatherCategoryGroups<T extends { dimension: string }>(groups: T[]): T[] {
  return groups.filter((group) => group.dimension.trim().length > 0)
}

export function buildBusinessInsightFindings(input: {
  kpi: { totalAccidents: unknown; totalStates: unknown } | null
  periodLabel: string | null
  yearlyRows: YearlyInsightRow[]
  severityRows: Array<{ severity: unknown; severity_category?: unknown; total_accidents: unknown; percentage: unknown }>
  stateRows: Array<{ state: string; total_accidents: unknown; percentage: unknown }>
  hourGroups: Array<{ dimension: number; accidentCount: number; sharePercent: number }>
}): BusinessInsightFinding[] {
  const findings: BusinessInsightFinding[] = []
  const totalAccidents = toInsightNumber(input.kpi?.totalAccidents)
  const totalStates = toInsightNumber(input.kpi?.totalStates)
  if (totalAccidents !== null) {
    findings.push({
      key: "dataset-total",
      title: `${Math.round(totalAccidents).toLocaleString("en-US")} accidents in the available summary`,
      detail: input.periodLabel
        ? `The yearly summary contains records from ${input.periodLabel}.${totalStates === null ? "" : ` The KPI summary reports ${Math.round(totalStates).toLocaleString("en-US")} states.`}`
        : "Period information is unavailable in the yearly summary.",
    })
  }
  const latestYear = input.yearlyRows.at(-1)
  if (latestYear) {
    const isQ1Partial2023 = latestYear.year === 2023 && latestYear.coverageStatus === "Partial Year" && latestYear.coverageQualifier === "Q1"
    const absoluteChange = latestYear.changeAbsolute === null
      ? null
      : `${latestYear.changeAbsolute > 0 ? "+" : ""}${Math.round(latestYear.changeAbsolute).toLocaleString("en-US")}`
    findings.push({
      key: "latest-year",
      title: `${latestYear.year} recorded ${Math.round(latestYear.totalAccidents).toLocaleString("en-US")} accidents${isQ1Partial2023 ? " (Q1 only)" : ""}`,
      detail: isQ1Partial2023 && absoluteChange !== null
        ? `The available data covers January–March ${latestYear.year}. Absolute difference from ${latestYear.year - 1}: ${absoluteChange} accidents. YoY is not comparable because ${latestYear.year} is a partial year.`
        : latestYear.changeAbsolute === null
          ? "No immediately preceding year is available for comparison."
        : `Change from ${latestYear.year - 1}: ${latestYear.changeAbsolute > 0 ? "+" : ""}${Math.round(latestYear.changeAbsolute).toLocaleString("en-US")} accidents${latestYear.changePercent === null ? ` (YoY: N/A${latestYear.changePercentUnavailableReason ? ` — ${latestYear.changePercentUnavailableReason}` : ""})` : ` (${latestYear.changePercent > 0 ? "+" : ""}${latestYear.changePercent.toFixed(2)}% YoY)`}.`,
    })
  }

  const validSeverityRows = input.severityRows.flatMap((row) => {
    const count = toInsightNumber(row.total_accidents)
    if (count === null || count < 0) return []
    const severity = toInsightNumber(row.severity)
    const label = typeof row.severity_category === "string" && row.severity_category.trim()
      ? row.severity_category.trim()
      : severity === null ? null : `Severity ${severity}`
    return label ? [{ label, severity, count, percentage: toInsightNumber(row.percentage) }] : []
  })
  const leadingSeverity = validSeverityRows.sort((left, right) => right.count - left.count)[0]
  if (leadingSeverity) {
    findings.push({
      key: "severity",
      title: leadingSeverity.severity === null
        ? `${leadingSeverity.label} has the highest available severity count`
        : `Severity ${leadingSeverity.severity} has the highest reported accident count`,
      detail: `${Math.round(leadingSeverity.count).toLocaleString("en-US")} accidents${leadingSeverity.percentage === null ? "" : `, representing ${leadingSeverity.percentage.toFixed(2)}% as reported by the summary source`}.`,
    })
  }

  const leadingState = [...input.stateRows]
    .map((row) => ({ ...row, count: toInsightNumber(row.total_accidents), percentage: toInsightNumber(row.percentage) }))
    .filter((row): row is typeof row & { count: number } => row.count !== null && row.count >= 0)
    .sort((left, right) => right.count - left.count)[0]
  if (leadingState) {
    findings.push({
      key: "state-count",
      title: `${leadingState.state} has the highest reported accident count`,
      detail: `${Math.round(leadingState.count).toLocaleString("en-US")} accidents${leadingState.percentage === null ? "" : `; ${leadingState.percentage.toFixed(2)}% as reported by the summary source`}. This is a count, not an exposure-adjusted risk rate.`,
    })
  }

  const peakHour = [...input.hourGroups].sort((left, right) => right.accidentCount - left.accidentCount)[0]
  if (peakHour) {
    findings.push({
      key: "peak-hour",
      title: `Hour ${String(peakHour.dimension).padStart(2, "0")}:00 has the highest valid-hour count`,
      detail: `${peakHour.accidentCount.toLocaleString("en-US")} accidents; ${peakHour.sharePercent.toFixed(2)}% of records with a valid hour.`,
    })
  }

  return findings.slice(0, 5)
}

export function buildBusinessInsightRecommendations(input: {
  yearlyRows: YearlyInsightRow[]
  leadingState: { state: string; accidentCount: number } | null
  hour: { validRecords: number; nullRecords: number; invalidRecords: number }
  dayName: { validRecords: number; nullRecords: number; blankRecords: number }
  weatherCondition: { nonNullRecords: number; nullRecords: number; blankRecords: number; leadingGroup: { dimension: string; accidentCount: number } | null }
  totalRecords: number
}): BusinessInsightRecommendation[] {
  const recommendations: BusinessInsightRecommendation[] = []
  const latestYear = input.yearlyRows.at(-1)
  if (latestYear?.changeAbsolute !== null && latestYear?.changeAbsolute !== undefined && latestYear.changeAbsolute !== 0) {
    recommendations.push({
      key: "yearly-review",
      text: `The reported count changed by ${Math.abs(Math.round(latestYear.changeAbsolute)).toLocaleString("en-US")} between ${latestYear.year - 1} and ${latestYear.year}. Review period coverage and source records before interpreting that change.`,
    })
  }

  const missingTime = input.hour.nullRecords + input.hour.invalidRecords + input.dayName.nullRecords + input.dayName.blankRecords
  if (missingTime > 0) {
    recommendations.push({
      key: "time-coverage",
      text: `${missingTime.toLocaleString("en-US")} time-field observations are NULL, blank, or outside the valid hour range. Review time-field coverage before comparing time patterns.`,
    })
  }

  const leadingWeatherGroup = input.weatherCondition.leadingGroup?.dimension.trim()
    ? input.weatherCondition.leadingGroup
    : null
  if (leadingWeatherGroup) {
    recommendations.push({
      key: "weather-sample",
      text: `The most frequent recorded weather label is “${leadingWeatherGroup.dimension}” (${leadingWeatherGroup.accidentCount.toLocaleString("en-US")} records). Review category coverage and sample sizes; these counts do not establish weather-related risk.`,
    })
  } else if (input.totalRecords > 0 && input.weatherCondition.nullRecords > 0) {
    recommendations.push({
      key: "weather-coverage",
      text: `${input.weatherCondition.nullRecords.toLocaleString("en-US")} records have NULL weather_condition. Review weather-field coverage before comparing categories.`,
    })
  }

  if (input.leadingState) {
    recommendations.push({
      key: "geographic-context",
      text: `${input.leadingState.state} has ${input.leadingState.accidentCount.toLocaleString("en-US")} reported accidents. Use an exposure denominator before making geographic risk comparisons.`,
    })
  }

  return recommendations.slice(0, 4)
}
