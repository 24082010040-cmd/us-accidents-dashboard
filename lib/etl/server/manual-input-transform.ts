import "server-only"
import { accidentColumnNames, type ValidatedAccidentRecord, validateAppendRecords } from "@/lib/etl/server/append-validation"
import { parseManualTimestamp, type ManualInputRecord } from "@/lib/etl/manual-input-validation"

export type ManualInputTransformResult =
  | {
      ok: true
      record: ValidatedAccidentRecord
      warnings: Array<{ column: string; code: string; message: string }>
    }
  | { ok: false; issues: Array<{ field?: string; message: string }> }

const monthNames = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const
const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const

function weekdayIndex(daysSinceEpoch: number) {
  return ((daysSinceEpoch + 4) % 7 + 7) % 7
}

export function buildManualStagingRecord(input: ManualInputRecord): ManualInputTransformResult {
  const record = Object.fromEntries(
    accidentColumnNames.map((column) => [column, null]),
  ) as ValidatedAccidentRecord

  Object.assign(record, input)

  const start = input.start_time ? parseManualTimestamp(input.start_time.replace(" ", "T")) : null
  const end = input.end_time ? parseManualTimestamp(input.end_time.replace(" ", "T")) : null
  if (input.start_time && !start) {
    return { ok: false, issues: [{ field: "start_time", message: "Start Time is not a valid timestamp." }] }
  }
  if (input.end_time && !end) {
    return { ok: false, issues: [{ field: "end_time", message: "End Time is not a valid timestamp." }] }
  }

  if (start) {
    record.year = start.year
    record.month = start.month
    record.month_name = monthNames[start.month - 1] ?? null
    record.hour = start.hour
    record.day_name = dayNames[weekdayIndex(start.daysSinceEpoch)] ?? null
  }
  if (start && end) {
    record.duration_minutes = (end.daysSinceEpoch - start.daysSinceEpoch) * 1440 +
      (end.hour - start.hour) * 60 +
      (end.minute - start.minute) +
      (end.second - start.second) / 60 +
      (end.microsecond - start.microsecond) / 60_000_000
  }

  // These business rules have not been established in the project, so retain NULL.
  record.time_category = null
  record.severity_category = null
  record.is_severe = null
  record.duration_minutes_clean = null
  record.duration_flag = null
  record.duration_flag_extreme = null

  const checked = validateAppendRecords([record])
  if (!checked.ok) {
    return {
      ok: false,
      issues: checked.issues.map((issue) => ({
        ...(typeof issue.column === "string" ? { field: issue.column } : {}),
        message: issue.message,
      })),
    }
  }

  return {
    ok: true,
    record: checked.value.records[0] as ValidatedAccidentRecord,
    warnings: checked.value.warnings.map(({ column, code, message }) => ({ column, code, message })),
  }
}

