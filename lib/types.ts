export type SeverityLevel = 1 | 2 | 3 | 4

export interface AccidentRecord {
  accidentId: string
  startTime: string
  endTime: string
  year: number
  state: string
  city: string
  severity: SeverityLevel
  weatherCondition: string | null
  temperatureF: number | null
  windSpeedMph: number | null
  visibilityMiles: number | null
  durationMinutes: number | null
}

export interface AnnualAccidentSummary {
  year: number
  total: number
  severe: number
  nonSevere: number
  severePercent: number
}

export interface StateAccidentSummary {
  state: string
  accidents: number
  sharePercent: number
}
