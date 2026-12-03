"use client"

import useSWR from "swr"
import {
  fetchAccidentDrilldown,
  type AccidentDrilldownPage,
  type AccidentDrilldownQuery,
} from "@/lib/accident-drilldown"

export function useAccidentDrilldown(query: AccidentDrilldownQuery | null) {
  const key = query ? ["accident-drilldown", query] as const : null
  const fetcher = () => {
    if (query === null) {
      throw new Error("A query is required to fetch accident drill-down data.")
    }
    return fetchAccidentDrilldown(query)
  }

  const { data, error, isLoading, isValidating } = useSWR<AccidentDrilldownPage, unknown>(
    key,
    fetcher,
  )

  return {
    data: data ?? null,
    error,
    isLoading,
    isValidating,
    isEmpty: data !== undefined && data.rows.length === 0,
  }
}
