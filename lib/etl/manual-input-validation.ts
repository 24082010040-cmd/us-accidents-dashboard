export type ManualInputValues = {
  accident_id: string
  start_time: string
  end_time: string
  state: string
  city: string
  start_lat: string
  start_lng: string
  severity: string
  weather_condition: string
  temperature: string
  wind_speed: string
  pressure: string
  visibility: string
  precipitation: string
}

export type ManualInputRecord = {
  accident_id: string
  start_time: string | null
  end_time: string | null
  state: string | null
  city: string | null
  start_lat: number | null
  start_lng: number | null
  severity: number | null
  weather_condition: string | null
  temperature: number | null
  wind_speed: number | null
  pressure: number | null
  visibility: number | null
  precipitation: number | null
}

export type ManualInputIssue = {
  field?: keyof ManualInputValues
  message: string
}

export type ParsedManualTimestamp = {
  normalized: string
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  microsecond: number
  secondsOfDay: number
  daysSinceEpoch: number
}

export type ManualInputValidation =
  | { ok: true; input: ManualInputRecord }
  | { ok: false; issues: ManualInputIssue[] }

export const manualInputFields = [
  "accident_id",
  "start_time",
  "end_time",
  "state",
  "city",
  "start_lat",
  "start_lng",
  "severity",
  "weather_condition",
  "temperature",
  "wind_speed",
  "pressure",
  "visibility",
  "precipitation",
] as const satisfies readonly (keyof ManualInputValues)[]

const dateTimeLocalPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/
const decimalPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
const integerPattern = /^\d+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function daysFromCivil(year: number, month: number, day: number) {
  const adjustedYear = year - (month <= 2 ? 1 : 0)
  const era = Math.floor(adjustedYear / 400)
  const yearOfEra = adjustedYear - era * 400
  const adjustedMonth = month + (month > 2 ? -3 : 9)
  const dayOfYear = Math.floor((153 * adjustedMonth + 2) / 5) + day - 1
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

export function parseManualTimestamp(value: string): ParsedManualTimestamp | null {
  const match = dateTimeLocalPattern.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? "0")
  const fraction = match[7] ?? ""
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysPerMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

  if (
    year < 1 || year > 9999 || month < 1 || month > 12 ||
    day < 1 || day > (daysPerMonth[month - 1] ?? 0) ||
    hour > 23 || minute > 59 || second > 59
  ) return null

  const microsecond = Number(fraction.padEnd(6, "0") || "0")
  const daysSinceEpoch = daysFromCivil(year, month, day)
  const secondsOfDay = hour * 3600 + minute * 60 + second + microsecond / 1_000_000
  const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`
  const normalized = `${date} ${time}${fraction ? `.${fraction}` : ""}`

  return { normalized, year, month, day, hour, minute, second, microsecond, secondsOfDay, daysSinceEpoch }
}

function parseNumericField(
  value: string,
  field: keyof ManualInputValues,
  options: { integer?: boolean; minimum?: number; maximum?: number } = {},
): { ok: true; value: number | null } | { ok: false; issue: ManualInputIssue } {
  const trimmed = value.trim()
  if (trimmed === "") return { ok: true, value: null }
  if (!(options.integer ? integerPattern : decimalPattern).test(trimmed)) {
    return { ok: false, issue: { field, message: options.integer ? "Enter a whole number." : "Enter a valid number." } }
  }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || (options.minimum !== undefined && parsed < options.minimum) ||
      (options.maximum !== undefined && parsed > options.maximum)) {
    const range = options.minimum !== undefined && options.maximum !== undefined
      ? ` from ${options.minimum} to ${options.maximum}`
      : ""
    return { ok: false, issue: { field, message: `Enter a valid number${range}.` } }
  }
  return { ok: true, value: parsed }
}

export function validateManualInput(value: unknown): ManualInputValidation {
  if (!isRecord(value)) {
    return { ok: false, issues: [{ message: "Submit the manual record as a JSON object." }] }
  }

  const issues: ManualInputIssue[] = []
  for (const key of Object.keys(value)) {
    if (!manualInputFields.includes(key as keyof ManualInputValues)) {
      issues.push({ message: "The request contains an unsupported field." })
      break
    }
  }
  for (const field of manualInputFields) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      issues.push({ field, message: "This field is required in the request." })
    } else if (typeof value[field] !== "string") {
      issues.push({ field, message: "Enter this value as text." })
    }
  }
  if (issues.length > 0) return { ok: false, issues }

  const values = value as unknown as ManualInputValues
  const accidentId = values.accident_id.trim()
  if (!accidentId) issues.push({ field: "accident_id", message: "Accident ID is required." })

  const timestamps: Partial<Record<"start_time" | "end_time", ParsedManualTimestamp | null>> = {}
  for (const field of ["start_time", "end_time"] as const) {
    const entered = values[field].trim()
    timestamps[field] = entered ? parseManualTimestamp(entered) : null
    if (entered && !timestamps[field]) {
      issues.push({ field, message: "Enter a valid local date and time, including seconds when needed." })
    }
  }
  const startTimestamp = timestamps.start_time
  const endTimestamp = timestamps.end_time
  if (startTimestamp && endTimestamp && (
    endTimestamp.daysSinceEpoch < startTimestamp.daysSinceEpoch ||
    (endTimestamp.daysSinceEpoch === startTimestamp.daysSinceEpoch && endTimestamp.secondsOfDay < startTimestamp.secondsOfDay)
  )) {
    issues.push({ field: "end_time", message: "End Time cannot precede Start Time." })
  }

  const state = values.state.trim() || null
  if (state !== null && Array.from(state).length > 2) {
    issues.push({ field: "state", message: "State must contain no more than two characters." })
  }
  const severity = parseNumericField(values.severity, "severity", { integer: true, minimum: 1, maximum: 4 })
  const startLat = parseNumericField(values.start_lat, "start_lat", { minimum: -90, maximum: 90 })
  const startLng = parseNumericField(values.start_lng, "start_lng", { minimum: -180, maximum: 180 })
  const temperature = parseNumericField(values.temperature, "temperature")
  const windSpeed = parseNumericField(values.wind_speed, "wind_speed")
  const pressure = parseNumericField(values.pressure, "pressure")
  const visibility = parseNumericField(values.visibility, "visibility")
  const precipitation = parseNumericField(values.precipitation, "precipitation")
  for (const parsed of [severity, startLat, startLng, temperature, windSpeed, pressure, visibility, precipitation]) {
    if (!parsed.ok) issues.push(parsed.issue)
  }
  if (issues.length > 0) return { ok: false, issues }

  return {
    ok: true,
    input: {
      accident_id: accidentId,
      start_time: startTimestamp?.normalized ?? null,
      end_time: endTimestamp?.normalized ?? null,
      state,
      city: values.city.trim() || null,
      start_lat: startLat.ok ? startLat.value : null,
      start_lng: startLng.ok ? startLng.value : null,
      severity: severity.ok ? severity.value : null,
      weather_condition: values.weather_condition.trim() || null,
      temperature: temperature.ok ? temperature.value : null,
      wind_speed: windSpeed.ok ? windSpeed.value : null,
      pressure: pressure.ok ? pressure.value : null,
      visibility: visibility.ok ? visibility.value : null,
      precipitation: precipitation.ok ? precipitation.value : null,
    },
  }
}
