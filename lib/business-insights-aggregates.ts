"use client"

import useSWR from "swr"
import { supabase } from "@/lib/supabase/client"

export type BusinessInsightGroup<T> = {
  dimension: T
  accidentCount: number
  sharePercent: number
}

export type BusinessInsightsAggregates = {
  totalRecords: number
  refreshedAt: string | null
  isStale: boolean
  hour: {
    validRecords: number
    nullRecords: number
    invalidRecords: number
    groups: BusinessInsightGroup<number>[]
  }
  dayName: {
    validRecords: number
    nullRecords: number
    blankRecords: number
    groups: BusinessInsightGroup<string>[]
  }
  weatherCondition: {
    nonNullRecords: number
    nullRecords: number
    blankRecords: number
    groups: BusinessInsightGroup<string>[]
  }
}

export type BusinessInsightsYearCoverageRow = {
  year: number | null
  recordCount: number
  minStartTime: string | null
  maxStartTime: string | null
}

export type BusinessInsightsYearCoverage = {
  years: BusinessInsightsYearCoverageRow[]
  refreshedAt: string | null
  isStale: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readCount(value: unknown, field: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer.`)
  }
  return parsed
}

function readPercent(value: unknown, field: string): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    throw new TypeError(`${field} must be a percentage from 0 to 100.`)
  }
  return parsed
}

function parseGroups<T>(
  value: unknown,
  field: string,
  readDimension: (value: unknown, field: string) => T,
): BusinessInsightGroup<T>[] {
  if (!Array.isArray(value) || value.length > 1000) {
    throw new TypeError(`${field} must be an array with no more than 1000 groups.`)
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new TypeError(`${field}[${index}] must be an object.`)
    return {
      dimension: readDimension(entry[field], `${field}[${index}]`),
      accidentCount: readCount(entry.accident_count, `${field}[${index}].accident_count`),
      sharePercent: readPercent(entry.share_percent, `${field}[${index}].share_percent`),
    }
  })
}

function readDimensionString(value: unknown, field: string) {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string.`)
  return value
}

function readDimensionHour(value: unknown, field: string) {
  const hour = readCount(value, field)
  if (hour > 23) throw new RangeError(`${field} must be between 0 and 23.`)
  return hour
}

export function parseBusinessInsightsAggregates(value: unknown): BusinessInsightsAggregates {
  if (!isRecord(value) || !isRecord(value.hour) || !isRecord(value.day_name) || !isRecord(value.weather_condition)) {
    throw new TypeError("Business Insights aggregate response has an invalid shape.")
  }

  const totalRecords = readCount(value.total_records, "total_records")
  const refreshedAt = value.refreshed_at === null
    ? null
    : typeof value.refreshed_at === "string" && Number.isFinite(Date.parse(value.refreshed_at))
      ? value.refreshed_at
      : (() => { throw new TypeError("refreshed_at must be a valid timestamp or null.") })()
  if (typeof value.is_stale !== "boolean") {
    throw new TypeError("is_stale must be a boolean.")
  }
  const hour = {
    validRecords: readCount(value.hour.valid_records, "hour.valid_records"),
    nullRecords: readCount(value.hour.null_records, "hour.null_records"),
    invalidRecords: readCount(value.hour.invalid_records, "hour.invalid_records"),
    groups: parseGroups(value.hour.groups, "hour", readDimensionHour),
  }
  const dayName = {
    validRecords: readCount(value.day_name.valid_records, "day_name.valid_records"),
    nullRecords: readCount(value.day_name.null_records, "day_name.null_records"),
    blankRecords: readCount(value.day_name.blank_records, "day_name.blank_records"),
    groups: parseGroups(value.day_name.groups, "day_name", readDimensionString),
  }
  const weatherCondition = {
    nonNullRecords: readCount(value.weather_condition.non_null_records, "weather_condition.non_null_records"),
    nullRecords: readCount(value.weather_condition.null_records, "weather_condition.null_records"),
    blankRecords: readCount(value.weather_condition.blank_records, "weather_condition.blank_records"),
    groups: parseGroups(value.weather_condition.groups, "weather_condition", readDimensionString),
  }

  if (hour.validRecords + hour.nullRecords + hour.invalidRecords !== totalRecords ||
      dayName.validRecords + dayName.nullRecords + dayName.blankRecords !== totalRecords ||
      weatherCondition.nonNullRecords + weatherCondition.nullRecords !== totalRecords ||
      weatherCondition.blankRecords > weatherCondition.nonNullRecords ||
      hour.groups.reduce((sum, group) => sum + group.accidentCount, 0) !== hour.validRecords ||
      dayName.groups.reduce((sum, group) => sum + group.accidentCount, 0) !== dayName.validRecords ||
      weatherCondition.groups.reduce((sum, group) => sum + group.accidentCount, 0) !== weatherCondition.nonNullRecords) {
    throw new RangeError("Business Insights aggregate totals do not reconcile.")
  }

  return { totalRecords, refreshedAt, isStale: value.is_stale, hour, dayName, weatherCondition }
}

function readNullableTimestamp(value: unknown, field: string): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${field} must be a valid timestamp or null.`)
  }
  const dateMatch = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(value)
  if (!dateMatch) throw new TypeError(`${field} must be a valid timestamp or null.`)
  const parsedDate = new Date(`${dateMatch[1]}T00:00:00.000Z`)
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dateMatch[1]) {
    throw new TypeError(`${field} must be a valid timestamp or null.`)
  }
  return value
}

export function parseBusinessInsightsYearCoverage(value: unknown): BusinessInsightsYearCoverage {
  if (!isRecord(value) || !Array.isArray(value.years) || value.years.length > 1000) {
    throw new TypeError("Business Insights yearly coverage response has an invalid shape.")
  }
  const refreshedAt = value.refreshed_at === null
    ? null
    : typeof value.refreshed_at === "string" && Number.isFinite(Date.parse(value.refreshed_at))
      ? value.refreshed_at
      : (() => { throw new TypeError("refreshed_at must be a valid timestamp or null.") })()
  if (typeof value.is_stale !== "boolean") throw new TypeError("is_stale must be a boolean.")

  const years = value.years.map((entry, index): BusinessInsightsYearCoverageRow => {
    if (!isRecord(entry)) throw new TypeError(`years[${index}] must be an object.`)
    let year: number | null = null
    if (entry.year !== null) {
      const parsedYear = typeof entry.year === "number" ? entry.year : typeof entry.year === "string" ? Number(entry.year) : NaN
      if (!Number.isSafeInteger(parsedYear)) throw new TypeError(`years[${index}].year must be an integer or null.`)
      year = parsedYear
    }
    return {
      year,
      recordCount: readCount(entry.record_count, `years[${index}].record_count`),
      minStartTime: readNullableTimestamp(entry.min_start_time, `years[${index}].min_start_time`),
      maxStartTime: readNullableTimestamp(entry.max_start_time, `years[${index}].max_start_time`),
    }
  })

  const yearKeys = years.map(({ year }) => year === null ? "null" : String(year))
  if (new Set(yearKeys).size !== yearKeys.length) throw new RangeError("Business Insights yearly coverage contains duplicate years.")
  return { years, refreshedAt, isStale: value.is_stale }
}

export async function fetchBusinessInsightsAggregates(): Promise<BusinessInsightsAggregates> {
  const { data, error } = await supabase.rpc("get_business_insights_aggregates")
  if (error) throw error
  return parseBusinessInsightsAggregates(data)
}

export function useBusinessInsightsAggregates() {
  const { data, error, isLoading } = useSWR<BusinessInsightsAggregates>(
    "business-insights-time-weather-aggregates",
    fetchBusinessInsightsAggregates,
  )
  return { data: data ?? null, error, isLoading }
}

export async function fetchBusinessInsightsYearCoverage(): Promise<BusinessInsightsYearCoverage> {
  const { data, error } = await supabase.rpc("get_business_insights_yearly_coverage")
  if (error) throw error
  return parseBusinessInsightsYearCoverage(data)
}

export function useBusinessInsightsYearCoverage() {
  const { data, error, isLoading } = useSWR<BusinessInsightsYearCoverage>(
    "business-insights-yearly-date-coverage",
    fetchBusinessInsightsYearCoverage,
  )
  return { data: data ?? null, error, isLoading }
}
