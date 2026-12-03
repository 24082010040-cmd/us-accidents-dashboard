import { supabase } from "@/lib/supabase/client"
import type { AccidentRecord, SeverityLevel } from "@/lib/types"

const accidentColumns =
  "accident_id, start_time, end_time, year, state, city, severity, weather_condition, temperature, wind_speed, visibility, duration_minutes"
const maxPageSize = 100
const stateCodes = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL",
  "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT",
  "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI",
  "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC", "PR",
])

type AccidentDatabaseRow = {
  accident_id: string
  start_time: string
  end_time: string
  year: number
  state: string
  city: string
  severity: SeverityLevel
  weather_condition: string | null
  temperature: number | null
  wind_speed: number | null
  visibility: number | null
  duration_minutes: number | null
}

type AccidentDrilldownDatabaseRow = {
  accident_id: string
  start_time: string | null
  severity: SeverityLevel
  weather_condition: string | null
}

export type AccidentRecordsQuery = {
  query: string
  year: string
  severity: string
  page: number
  pageSize: number
}

export type AccidentRecordsPage = {
  records: AccidentRecord[]
  hasNextPage: boolean
  datasetEmpty: boolean
}

export type AccidentDrilldownRecord = {
  accidentId: string
  startTime: string | null
  severity: SeverityLevel
  weatherCondition: string | null
}

export type AccidentDrilldownRecordsPage = {
  records: AccidentDrilldownRecord[]
  hasNextPage: boolean
}

export type AccidentDrilldownRecordsQuery = {
  year: number
  state: string
  city: string
  page: number
}

export const accidentDrilldownRecordPageSize = 50

type AccidentSearchFilter =
  | { kind: "accidentId"; value: string }
  | { kind: "state"; value: string }
  | { kind: "city"; value: string }
  | null

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&")
}

function getSearchFilter(query: string): AccidentSearchFilter {
  const searchQuery = query.trim()
  if (!searchQuery) return null

  if (/^A-\d+$/i.test(searchQuery)) {
    return { kind: "accidentId", value: `A-${searchQuery.slice(2)}` }
  }
  const stateCode = searchQuery.toUpperCase()
  if (stateCodes.has(stateCode)) {
    return { kind: "state", value: stateCode }
  }
  return { kind: "city", value: searchQuery }
}

function getValidatedFilters({ query, year, severity }: Pick<AccidentRecordsQuery, "query" | "year" | "severity">) {
  const yearValue = year === "all" ? null : Number(year)
  if (yearValue !== null && !Number.isInteger(yearValue)) {
    throw new RangeError("Year must be an integer or 'all'.")
  }

  const severityValue = severity === "all" ? null : Number(severity)
  if (severityValue !== null && ![1, 2, 3, 4].includes(severityValue)) {
    throw new RangeError("Severity must be between 1 and 4 or 'all'.")
  }

  return { searchFilter: getSearchFilter(query), yearValue, severityValue }
}

export async function fetchAccidentRecords({
  query,
  year,
  severity,
  page,
  pageSize,
}: AccidentRecordsQuery): Promise<AccidentRecordsPage> {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new RangeError("Page must be a positive safe integer.")
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > maxPageSize) {
    throw new RangeError(`Page size must be between 1 and ${maxPageSize}.`)
  }

  const offset = (page - 1) * pageSize
  if (!Number.isSafeInteger(offset + pageSize)) {
    throw new RangeError("Requested page is outside the supported range.")
  }

  const { searchFilter, yearValue, severityValue } = getValidatedFilters({ query, year, severity })

  let request = supabase.from("accidents").select(accidentColumns)

  if (searchFilter?.kind === "accidentId") {
    request = request.eq("accident_id", searchFilter.value)
  } else if (searchFilter?.kind === "state") {
    request = request.eq("state", searchFilter.value)
  } else if (searchFilter?.kind === "city") {
    request = request.ilike("city", `%${escapeLikePattern(searchFilter.value)}%`)
  }
  if (yearValue !== null) request = request.eq("year", yearValue)
  if (severityValue !== null) request = request.eq("severity", severityValue)

  const { data, error } = await request
    .order("accident_id", { ascending: true })
    .range(offset, offset + pageSize)

  if (error) throw error

  const rows: AccidentDatabaseRow[] = data ?? []
  const hasNextPage = rows.length > pageSize
  const records = rows.slice(0, pageSize).map((row) => ({
    accidentId: row.accident_id,
    startTime: row.start_time,
    endTime: row.end_time,
    year: row.year,
    state: row.state,
    city: row.city,
    severity: row.severity,
    weatherCondition: row.weather_condition,
    temperatureF: row.temperature,
    windSpeedMph: row.wind_speed,
    visibilityMiles: row.visibility,
    durationMinutes: row.duration_minutes,
  }))

  let datasetEmpty = false
  if (page === 1 && records.length === 0) {
    const { data: firstRecord, error: existenceError } = await supabase
      .from("accidents")
      .select("accident_id")
      .limit(1)

    if (existenceError) throw existenceError
    datasetEmpty = (firstRecord?.length ?? 0) === 0
  }

  return {
    records,
    hasNextPage,
    datasetEmpty,
  }
}

export async function fetchEstimatedAccidentCount({
  query,
  year,
  severity,
}: Pick<AccidentRecordsQuery, "query" | "year" | "severity">): Promise<number | null> {
  const { searchFilter, yearValue, severityValue } = getValidatedFilters({ query, year, severity })
  let request = supabase.from("accidents").select("accident_id", { count: "planned", head: true })

  if (searchFilter?.kind === "accidentId") {
    request = request.eq("accident_id", searchFilter.value)
  } else if (searchFilter?.kind === "state") {
    request = request.eq("state", searchFilter.value)
  } else if (searchFilter?.kind === "city") {
    request = request.ilike("city", `%${escapeLikePattern(searchFilter.value)}%`)
  }
  if (yearValue !== null) request = request.eq("year", yearValue)
  if (severityValue !== null) request = request.eq("severity", severityValue)

  const { count, error } = await request
  if (error) throw error
  return count
}

export async function fetchAccidentDrilldownRecords({
  year,
  state,
  city,
  page,
}: AccidentDrilldownRecordsQuery): Promise<AccidentDrilldownRecordsPage> {
  if (!Number.isSafeInteger(year) || year < -2147483648 || year > 2147483647) {
    throw new RangeError("Year must be a PostgreSQL integer.")
  }
  if (typeof state !== "string" || state.trim().length === 0) {
    throw new TypeError("State must be a non-empty string.")
  }
  if (typeof city !== "string" || city.trim().length === 0) {
    throw new TypeError("City must be a non-empty string.")
  }
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new RangeError("Page must be a positive safe integer.")
  }

  const offset = (page - 1) * accidentDrilldownRecordPageSize
  if (!Number.isSafeInteger(offset + accidentDrilldownRecordPageSize)) {
    throw new RangeError("Requested page is outside the supported range.")
  }

  const { data, error } = await supabase
    .from("accidents")
    .select("accident_id, start_time, severity, weather_condition")
    .eq("year", year)
    .eq("state", state)
    .eq("city", city)
    .order("accident_id", { ascending: true })
    .range(offset, offset + accidentDrilldownRecordPageSize)

  if (error) throw error

  const rows: AccidentDrilldownDatabaseRow[] = data ?? []
  return {
    records: rows.slice(0, accidentDrilldownRecordPageSize).map((row) => ({
      accidentId: row.accident_id,
      startTime: row.start_time,
      severity: row.severity,
      weatherCondition: row.weather_condition,
    })),
    hasNextPage: rows.length > accidentDrilldownRecordPageSize,
  }
}
