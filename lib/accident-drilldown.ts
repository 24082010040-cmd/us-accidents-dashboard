import { supabase } from "@/lib/supabase/client"
import type { SeverityLevel } from "@/lib/types"

export type AccidentDrilldownGroupBy = "year" | "state" | "city"
export type SevereIndicator = 0 | 1

export type AccidentDrilldownQuery = {
  groupBy: AccidentDrilldownGroupBy
  year?: number | null
  state?: string | null
  severity?: SeverityLevel | null
  isSevere?: SevereIndicator | null
  weatherCondition?: string | null
  limit?: number
  offset?: number
}

export type AccidentDrilldownRpcParams = {
  p_group_by: AccidentDrilldownGroupBy
  p_year: number | null
  p_state: string | null
  p_severity: SeverityLevel | null
  p_is_severe: SevereIndicator | null
  p_weather_condition: string | null
  p_limit: number
  p_offset: number
}

export type AccidentDrilldownRow = {
  dimensionValue: string
  accidentCount: number
  filteredTotal: number
  sharePercent: number
  totalGroups: number
}

export type AccidentDrilldownPage = {
  rows: AccidentDrilldownRow[]
  filteredTotal: number | null
  totalGroups: number | null
  hasNextPage: boolean
}

const groupByValues = new Set<AccidentDrilldownGroupBy>(["year", "state", "city"])
const severityValues = new Set<number>([1, 2, 3, 4])
const severeIndicatorValues = new Set<number>([0, 1])
const defaultLimit = 50
const maximumLimit = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getSafeNonNegativeInteger(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${fieldName} must be a non-negative safe integer.`)
  }
  return value
}

function getRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${fieldName} must be a string.`)
  }
  return value
}

function getRpcParams(query: AccidentDrilldownQuery): AccidentDrilldownRpcParams {
  if (!groupByValues.has(query.groupBy)) {
    throw new RangeError("groupBy must be 'year', 'state', or 'city'.")
  }

  const year = query.year ?? null
  if (
    year !== null &&
    (!Number.isSafeInteger(year) || year < -2147483648 || year > 2147483647)
  ) {
    throw new RangeError("year must be a PostgreSQL integer or null.")
  }

  const severity = query.severity ?? null
  if (severity !== null && !severityValues.has(severity)) {
    throw new RangeError("severity must be between 1 and 4 or null.")
  }

  const isSevere = query.isSevere ?? null
  if (isSevere !== null && !severeIndicatorValues.has(isSevere)) {
    throw new RangeError("isSevere must be 0, 1, or null.")
  }

  const state = query.state ?? null
  if (state !== null && typeof state !== "string") {
    throw new TypeError("state must be a string or null.")
  }

  const weatherCondition = query.weatherCondition ?? null
  if (weatherCondition !== null && typeof weatherCondition !== "string") {
    throw new TypeError("weatherCondition must be a string or null.")
  }

  const limit = query.limit ?? defaultLimit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximumLimit) {
    throw new RangeError(`limit must be between 1 and ${maximumLimit}.`)
  }

  const offset = query.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + limit)) {
    throw new RangeError("offset must be a non-negative safe integer.")
  }

  return {
    p_group_by: query.groupBy,
    p_year: year,
    p_state: state,
    p_severity: severity,
    p_is_severe: isSevere,
    p_weather_condition: weatherCondition,
    p_limit: limit,
    p_offset: offset,
  }
}

function parseRpcRow(value: unknown, rowIndex: number): AccidentDrilldownRow {
  if (!isRecord(value)) {
    throw new TypeError(`RPC row ${rowIndex} must be an object.`)
  }

  const accidentCount = getSafeNonNegativeInteger(value.accident_count, "accident_count")
  const filteredTotal = getSafeNonNegativeInteger(value.filtered_total, "filtered_total")
  const totalGroups = getSafeNonNegativeInteger(value.total_groups, "total_groups")
  const sharePercent = value.share_percent

  if (typeof sharePercent !== "number" || !Number.isFinite(sharePercent) || sharePercent < 0 || sharePercent > 100) {
    throw new TypeError("share_percent must be a finite number between 0 and 100.")
  }
  if (accidentCount < 1 || filteredTotal < accidentCount || totalGroups < 1) {
    throw new RangeError(`RPC row ${rowIndex} contains inconsistent totals.`)
  }

  return {
    dimensionValue: getRequiredString(value.dimension_value, "dimension_value"),
    accidentCount,
    filteredTotal,
    sharePercent,
    totalGroups,
  }
}

function parseRpcResponse(
  response: unknown,
  params: AccidentDrilldownRpcParams,
): AccidentDrilldownPage {
  if (!Array.isArray(response)) {
    throw new TypeError("The accident drill-down RPC response must be an array.")
  }

  if (response.length === 0) {
    const hasNoMatchingGroups = params.p_offset === 0
    return {
      rows: [],
      filteredTotal: hasNoMatchingGroups ? 0 : null,
      totalGroups: hasNoMatchingGroups ? 0 : null,
      hasNextPage: false,
    }
  }

  if (response.length > params.p_limit) {
    throw new RangeError("The accident drill-down RPC returned more rows than requested.")
  }

  const rows = response.map(parseRpcRow)
  const firstRow = rows[0]

  if (!firstRow) {
    throw new TypeError("The accident drill-down RPC returned an invalid page.")
  }

  for (const row of rows) {
    if (row.filteredTotal !== firstRow.filteredTotal || row.totalGroups !== firstRow.totalGroups) {
      throw new TypeError("RPC rows contain inconsistent page totals.")
    }
  }

  if (params.p_offset + rows.length > firstRow.totalGroups) {
    throw new RangeError("The accident drill-down RPC returned rows beyond total_groups.")
  }

  return {
    rows,
    filteredTotal: firstRow.filteredTotal,
    totalGroups: firstRow.totalGroups,
    hasNextPage: params.p_offset + rows.length < firstRow.totalGroups,
  }
}

export async function fetchAccidentDrilldown(
  query: AccidentDrilldownQuery,
): Promise<AccidentDrilldownPage> {
  const params = getRpcParams(query)
  const { data, error } = await supabase.rpc("get_accident_drilldown", params)

  if (error) throw error

  return parseRpcResponse(data, params)
}
