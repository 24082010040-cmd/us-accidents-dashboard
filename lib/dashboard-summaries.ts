"use client"

import useSWR from "swr"
import { supabase } from "@/lib/supabase/client"

export type SummaryValue = number | string | null

export type AccidentYearlySummaryRow = {
  year: SummaryValue
  total_accidents: SummaryValue
  severe_accidents: SummaryValue
  non_severe_accidents: SummaryValue
}

export type AccidentSeveritySummaryRow = {
  severity: SummaryValue
  severity_category: string
  total_accidents: SummaryValue
  percentage: SummaryValue
}

export type AccidentStatesSummaryRow = {
  state: string
  total_accidents: SummaryValue
  percentage: SummaryValue
}

export type AccidentKpiSummaryRow = {
  total_accidents: SummaryValue
  severe_accidents: SummaryValue
  non_severe_accidents: SummaryValue
  total_states: SummaryValue
}

async function fetchYearlySummary() {
  const { data, error } = await supabase
    .from("accident_yearly_summary")
    .select("*")
    .order("year", { ascending: true })

  if (error) throw error
  return (data ?? []) as AccidentYearlySummaryRow[]
}

async function fetchSeveritySummary() {
  const { data, error } = await supabase
    .from("accident_severity_summary")
    .select("*")
    .order("severity", { ascending: true })

  if (error) throw error
  return (data ?? []) as AccidentSeveritySummaryRow[]
}

async function fetchStatesSummary() {
  const { data, error } = await supabase
    .from("accident_states_summary")
    .select("*")
    .order("total_accidents", { ascending: false })

  if (error) throw error
  return (data ?? []) as AccidentStatesSummaryRow[]
}

async function fetchKpiSummary(): Promise<AccidentKpiSummaryRow | null> {
  const { data, error } = await supabase
    .from("accident_kpi_summary")
    .select("total_accidents,severe_accidents,non_severe_accidents,total_states")
    .limit(1)

  if (error) throw error
  return (data?.[0] as AccidentKpiSummaryRow | undefined) ?? null
}

export function useAccidentYearlySummary() {
  const { data, error, isLoading } = useSWR<AccidentYearlySummaryRow[]>(
    "dashboard-accident-yearly-summary",
    fetchYearlySummary,
  )

  return { data: data ?? [], error, isLoading }
}

export function useAccidentSeveritySummary() {
  const { data, error, isLoading } = useSWR<AccidentSeveritySummaryRow[]>(
    "dashboard-accident-severity-summary",
    fetchSeveritySummary,
  )

  return { data: data ?? [], error, isLoading }
}

export function useAccidentStatesSummary() {
  const { data, error, isLoading } = useSWR<AccidentStatesSummaryRow[]>(
    "dashboard-accident-states-summary",
    fetchStatesSummary,
  )

  return { data: data ?? [], error, isLoading }
}

export function useAccidentKpiSummary() {
  const { data, error, isLoading } = useSWR<AccidentKpiSummaryRow | null>(
    "accident-kpi",
    fetchKpiSummary,
  )

  return { data: data ?? null, error, isLoading }
}

export function toFiniteNumber(value: SummaryValue | undefined) {
  if (value === null || value === undefined || value === "") return null
  const numberValue = typeof value === "number" ? value : Number(value)
  return Number.isFinite(numberValue) ? numberValue : null
}

export function formatCount(value: SummaryValue | undefined) {
  const numberValue = toFiniteNumber(value)
  return numberValue === null
    ? "—"
    : Math.round(numberValue).toLocaleString("en-US")
}

export function formatCompactCount(value: SummaryValue | undefined) {
  const numberValue = toFiniteNumber(value)
  if (numberValue === null) return "—"
  if (Math.abs(numberValue) >= 1_000_000) return `${(numberValue / 1_000_000).toFixed(1)}m`
  if (Math.abs(numberValue) >= 1_000) return `${(numberValue / 1_000).toFixed(1)}k`
  return Math.round(numberValue).toLocaleString("en-US")
}

export function formatPercent(value: SummaryValue | undefined) {
  const numberValue = toFiniteNumber(value)
  return numberValue === null ? "—" : `${numberValue.toFixed(2)}%`
}
