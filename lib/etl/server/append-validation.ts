export const APPEND_BATCH_MAX_RECORDS = 500
export const APPEND_REQUEST_MAX_BYTES = 2 * 1024 * 1024
export const APPEND_JOB_MAX_ROWS = 1_000_000

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const timestampPattern =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/

export const accidentColumnNames = [
  "accident_id",
  "start_time",
  "end_time",
  "year",
  "month",
  "month_name",
  "hour",
  "day_name",
  "time_category",
  "state",
  "city",
  "start_lat",
  "start_lng",
  "severity",
  "severity_category",
  "is_severe",
  "weather_condition",
  "temperature",
  "wind_speed",
  "pressure",
  "visibility",
  "precipitation",
  "duration_minutes",
  "duration_minutes_clean",
  "duration_flag",
  "duration_flag_extreme",
] as const

export type AccidentColumn = (typeof accidentColumnNames)[number]
export type AccidentValue = string | number | boolean | null
export type ValidatedAccidentRecord = Record<AccidentColumn, AccidentValue>

export type AppendValidationIssue = {
  recordIndex?: number
  column?: string
  message: string
}

export type AppendValidationWarning = {
  recordIndex: number
  column: "year" | "month" | "hour"
  code: "start_year_mismatch" | "start_month_mismatch" | "start_hour_mismatch"
  message: string
}

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: AppendValidationIssue[] }

const columnNameSet = new Set<string>(accidentColumnNames)
const textColumns = new Set<AccidentColumn>([
  "accident_id",
  "month_name",
  "day_name",
  "time_category",
  "state",
  "city",
  "severity_category",
  "weather_condition",
])
const integerColumns = new Set<AccidentColumn>(["year", "month", "hour"])
const smallintColumns = new Set<AccidentColumn>(["severity", "is_severe"])
const doubleColumns = new Set<AccidentColumn>([
  "start_lat",
  "start_lng",
  "temperature",
  "wind_speed",
  "pressure",
  "visibility",
  "precipitation",
  "duration_minutes",
  "duration_minutes_clean",
])
const booleanColumns = new Set<AccidentColumn>(["duration_flag", "duration_flag_extreme"])

type TimestampParts = [number, number, number, number, number, number, number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseTimestamp(value: string): TimestampParts | null {
  const match = timestampPattern.exec(value)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const microsecond = Number((match[7] ?? "").padEnd(6, "0"))
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysPerMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (daysPerMonth[month - 1] ?? 0) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null
  }

  return [year, month, day, hour, minute, second, microsecond]
}

function compareTimestamps(left: TimestampParts, right: TimestampParts) {
  for (let index = 0; index < left.length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

function validateColumnValue(
  column: AccidentColumn,
  value: unknown,
): { ok: true; value: AccidentValue } | { ok: false; message: string } {
  if (value === null) {
    return column === "accident_id"
      ? { ok: false, message: "accident_id is required." }
      : { ok: true, value: null }
  }

  if (textColumns.has(column)) {
    if (typeof value !== "string") {
      return { ok: false, message: "Expected a text value or null." }
    }
    if (column === "accident_id" && value.trim().length === 0) {
      return { ok: false, message: "accident_id cannot be empty." }
    }
    if (column === "state" && Array.from(value).length > 2) {
      return { ok: false, message: "state cannot exceed two characters." }
    }
    return { ok: true, value }
  }

  if (column === "start_time" || column === "end_time") {
    return typeof value === "string" && parseTimestamp(value)
      ? { ok: true, value }
      : { ok: false, message: "Expected a valid timestamp without a time-zone offset." }
  }

  if (integerColumns.has(column)) {
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -2_147_483_648 &&
      value <= 2_147_483_647
      ? { ok: true, value }
      : { ok: false, message: "Expected a PostgreSQL integer or null." }
  }

  if (smallintColumns.has(column)) {
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= -32_768 &&
      value <= 32_767
      ? { ok: true, value }
      : { ok: false, message: "Expected a PostgreSQL smallint or null." }
  }

  if (doubleColumns.has(column)) {
    return typeof value === "number" && Number.isFinite(value)
      ? { ok: true, value }
      : { ok: false, message: "Expected a finite number or null." }
  }

  if (booleanColumns.has(column)) {
    return typeof value === "boolean"
      ? { ok: true, value }
      : { ok: false, message: "Expected a boolean or null." }
  }

  return { ok: false, message: "Unsupported target column." }
}

export function validateAppendJobRequest(
  input: unknown,
): ValidationResult<{ requestKey: string; expectedRows: number }> {
  if (!isRecord(input)) {
    return { ok: false, issues: [{ message: "Expected a JSON object." }] }
  }

  const extraKeys = Object.keys(input).filter((key) => key !== "requestKey" && key !== "expectedRows")
  if (extraKeys.length > 0) {
    return { ok: false, issues: [{ message: "Unexpected request properties." }] }
  }

  if (typeof input.requestKey !== "string" || !uuidPattern.test(input.requestKey)) {
    return { ok: false, issues: [{ column: "requestKey", message: "requestKey must be a UUID." }] }
  }

  if (
    typeof input.expectedRows !== "number" ||
    !Number.isSafeInteger(input.expectedRows) ||
    input.expectedRows < 1 ||
    input.expectedRows > APPEND_JOB_MAX_ROWS
  ) {
    return {
      ok: false,
      issues: [{
        column: "expectedRows",
        message: `expectedRows must be an integer between 1 and ${APPEND_JOB_MAX_ROWS}.`,
      }],
    }
  }

  return {
    ok: true,
    value: { requestKey: input.requestKey, expectedRows: input.expectedRows },
  }
}

export function validateAppendRecords(
  input: unknown,
): ValidationResult<{ records: ValidatedAccidentRecord[]; warnings: AppendValidationWarning[] }> {
  if (!Array.isArray(input) || input.length < 1 || input.length > APPEND_BATCH_MAX_RECORDS) {
    return {
      ok: false,
      issues: [{
        column: "records",
        message: `records must contain between 1 and ${APPEND_BATCH_MAX_RECORDS} items.`,
      }],
    }
  }

  const issues: AppendValidationIssue[] = []
  const records: ValidatedAccidentRecord[] = []
  const recordIndexes: number[] = []
  const seenIds = new Map<string, number>()
  const warnings: AppendValidationWarning[] = []

  const addIssue = (issue: AppendValidationIssue) => {
    if (issues.length < 100) issues.push(issue)
  }

  input.forEach((value, recordIndex) => {
    if (!isRecord(value)) {
      addIssue({ recordIndex, message: "Each record must be a JSON object." })
      return
    }

    if (Object.keys(value).some((key) => !columnNameSet.has(key))) {
      addIssue({ recordIndex, message: "Record contains an unsupported target column." })
      return
    }

    const missingColumns = accidentColumnNames.filter(
      (column) => !Object.prototype.hasOwnProperty.call(value, column),
    )
    if (missingColumns.length > 0) {
      addIssue({
        recordIndex,
        column: missingColumns[0],
        message: `Record is missing required column properties: ${missingColumns.join(", ")}.`,
      })
      return
    }

    const record = {} as ValidatedAccidentRecord
    let recordValid = true

    for (const column of accidentColumnNames) {
      const rawValue = value[column]
      const checked = validateColumnValue(column, rawValue)

      if (!checked.ok) {
        recordValid = false
        addIssue({ recordIndex, column, message: checked.message })
      } else {
        record[column] = checked.value
      }
    }

    if (!recordValid) return

    const accidentId = record.accident_id
    if (typeof accidentId !== "string") return

    const firstOccurrence = seenIds.get(accidentId)
    if (firstOccurrence !== undefined) {
      addIssue({
        recordIndex,
        column: "accident_id",
        message: `Duplicate accident_id within this batch (first seen at record ${firstOccurrence + 1}).`,
      })
      return
    }

    seenIds.set(accidentId, recordIndex)
    records.push(record)
    recordIndexes.push(recordIndex)
  })

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record) continue
    const recordIndex = recordIndexes[index] ?? index

    if (typeof record.start_lat === "number" && (record.start_lat < -90 || record.start_lat > 90)) {
      addIssue({ recordIndex, column: "start_lat", message: "start_lat must be between -90 and 90." })
    }
    if (typeof record.start_lng === "number" && (record.start_lng < -180 || record.start_lng > 180)) {
      addIssue({ recordIndex, column: "start_lng", message: "start_lng must be between -180 and 180." })
    }
    if (typeof record.month === "number" && (record.month < 1 || record.month > 12)) {
      addIssue({ recordIndex, column: "month", message: "month must be between 1 and 12." })
    }
    if (typeof record.hour === "number" && (record.hour < 0 || record.hour > 23)) {
      addIssue({ recordIndex, column: "hour", message: "hour must be between 0 and 23." })
    }
    if (typeof record.severity === "number" && (record.severity < 1 || record.severity > 4)) {
      addIssue({ recordIndex, column: "severity", message: "severity must be between 1 and 4." })
    }
    if (typeof record.is_severe === "number" && record.is_severe !== 0 && record.is_severe !== 1) {
      addIssue({ recordIndex, column: "is_severe", message: "is_severe must be 0 or 1." })
    }

    const startParts = typeof record.start_time === "string"
      ? parseTimestamp(record.start_time)
      : null
    const endParts = typeof record.end_time === "string"
      ? parseTimestamp(record.end_time)
      : null

    if (startParts && endParts && compareTimestamps(endParts, startParts) < 0) {
      addIssue({ recordIndex, column: "end_time", message: "end_time cannot precede start_time." })
    }
    if (startParts) {
      const dateChecks = [
        {
          column: "year" as const,
          value: record.year,
          expected: startParts[0],
          code: "start_year_mismatch" as const,
        },
        {
          column: "month" as const,
          value: record.month,
          expected: startParts[1],
          code: "start_month_mismatch" as const,
        },
        {
          column: "hour" as const,
          value: record.hour,
          expected: startParts[3],
          code: "start_hour_mismatch" as const,
        },
      ]

      for (const check of dateChecks) {
        if (typeof check.value === "number" && check.value !== check.expected) {
          warnings.push({
            recordIndex,
            column: check.column,
            code: check.code,
            message: `${check.column} does not match start_time.`,
          })
        }
      }
    }
  }

  return issues.length > 0
    ? { ok: false, issues }
    : { ok: true, value: { records, warnings } }
}
