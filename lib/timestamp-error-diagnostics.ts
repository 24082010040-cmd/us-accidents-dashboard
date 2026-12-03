import type { AccidentColumnMapping } from "@/lib/accident-column-mapping"
import type { TransformIssue } from "@/lib/accident-transform"

export type TimestampErrorCategory =
  | "format_mismatch"
  | "invalid_calendar_date"
  | "invalid_time"
  | "unclassified"

export type TimestampErrorExample = Pick<
  TransformIssue,
  "recordNumber" | "column" | "rawValue" | "sourceHeader" | "message"
> & {
  accidentId: string
}

export type TimestampColumnDiagnostics = {
  issueCount: number
  invalidTimestampIssueCount: number
  precisionExceedsTargetIssueCount: number
  uniqueRecordCount: number
  examples: TimestampErrorExample[]
  categoryCounts: Record<TimestampErrorCategory, number>
}

export type TimestampErrorDiagnostics = {
  startTime: TimestampColumnDiagnostics
  endTime: TimestampColumnDiagnostics
  invalidTimestampIssueCount: number
  precisionExceedsTargetIssueCount: number
  recordsWithBothErrors: number
  recordsWithStartOnly: number
  recordsWithEndOnly: number
  uniqueRecordsWithTimestampErrors: number
  endTimeFractionalPrecision: EndTimeFractionalPrecisionAnalysis
}

export type EndTimeFractionalPrecisionAnalysis = {
  totalIssueCount: number
  noFractionCount: number
  fraction1To6DigitsCount: number
  fraction7DigitsCount: number
  fraction8DigitsCount: number
  fraction9DigitsCount: number
  fractionMoreThan9DigitsCount: number
  extraDigitsAllZeroCount: number
  extraDigitsContainNonzeroCount: number
  patternMismatchCount: number
}

const timestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/
const fractionalPrecisionPattern =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/

const emptyCategoryCounts = (): Record<TimestampErrorCategory, number> => ({
  format_mismatch: 0,
  invalid_calendar_date: 0,
  invalid_time: 0,
  unclassified: 0,
})

function classifyTimestampValue(rawValue: string): TimestampErrorCategory {
  const match = timestampPattern.exec(rawValue.trim())
  if (!match) return "format_mismatch"

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? "0")
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1]

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    !daysInMonth ||
    day < 1 ||
    day > daysInMonth
  ) {
    return "invalid_calendar_date"
  }

  if (hour > 23 || minute > 59 || second > 59) return "invalid_time"
  return "unclassified"
}

function createColumnDiagnostics(
  issues: TransformIssue[],
  originalRows: readonly (readonly string[])[],
  accidentIdSourceIndex: number,
): TimestampColumnDiagnostics {
  const categoryCounts = emptyCategoryCounts()
  const recordNumbers = new Set<number>()
  let invalidTimestampIssueCount = 0
  let precisionExceedsTargetIssueCount = 0

  for (const issue of issues) {
    recordNumbers.add(issue.recordNumber)
    if (issue.code === "timestamp_invalid") {
      invalidTimestampIssueCount += 1
      categoryCounts[classifyTimestampValue(issue.rawValue)] += 1
    } else {
      precisionExceedsTargetIssueCount += 1
    }
  }

  return {
    issueCount: issues.length,
    invalidTimestampIssueCount,
    precisionExceedsTargetIssueCount,
    uniqueRecordCount: recordNumbers.size,
    examples: issues.slice(0, 10).map((issue) => {
      const sourceRow = originalRows[issue.recordNumber - 1]
      const rawAccidentId = accidentIdSourceIndex >= 0
        ? sourceRow?.[accidentIdSourceIndex]
        : undefined
      return {
        recordNumber: issue.recordNumber,
        accidentId: rawAccidentId && rawAccidentId.trim() ? rawAccidentId : "Unavailable",
        column: issue.column,
        rawValue: issue.rawValue,
        sourceHeader: issue.sourceHeader,
        message: issue.message,
      }
    }),
    categoryCounts,
  }
}

function analyzeEndTimeFractionalPrecision(
  issues: readonly TransformIssue[],
): EndTimeFractionalPrecisionAnalysis {
  const analysis: EndTimeFractionalPrecisionAnalysis = {
    totalIssueCount: issues.length,
    noFractionCount: 0,
    fraction1To6DigitsCount: 0,
    fraction7DigitsCount: 0,
    fraction8DigitsCount: 0,
    fraction9DigitsCount: 0,
    fractionMoreThan9DigitsCount: 0,
    extraDigitsAllZeroCount: 0,
    extraDigitsContainNonzeroCount: 0,
    patternMismatchCount: 0,
  }

  for (const issue of issues) {
    const match = fractionalPrecisionPattern.exec(issue.rawValue)
    if (!match) {
      analysis.patternMismatchCount += 1
      continue
    }

    const fraction = match[7]
    if (fraction === undefined) {
      analysis.noFractionCount += 1
    } else if (fraction.length <= 6) {
      analysis.fraction1To6DigitsCount += 1
    } else {
      if (fraction.length === 7) analysis.fraction7DigitsCount += 1
      else if (fraction.length === 8) analysis.fraction8DigitsCount += 1
      else if (fraction.length === 9) analysis.fraction9DigitsCount += 1
      else analysis.fractionMoreThan9DigitsCount += 1

      const additionalDigits = fraction.slice(6)
      if ([...additionalDigits].every((digit) => digit === "0")) {
        analysis.extraDigitsAllZeroCount += 1
      } else {
        analysis.extraDigitsContainNonzeroCount += 1
      }
    }
  }

  return analysis
}

export function getTimestampErrorDiagnostics(
  issues: readonly TransformIssue[],
  originalRows: readonly (readonly string[])[],
  mapping: readonly AccidentColumnMapping[],
): TimestampErrorDiagnostics {
  const startTimeIssues: TransformIssue[] = []
  const endTimeIssues: TransformIssue[] = []

  for (const issue of issues) {
    if (
      issue.code !== "timestamp_invalid" &&
      issue.code !== "timestamp_precision_exceeds_target"
    ) {
      continue
    }
    if (issue.column === "start_time") startTimeIssues.push(issue)
    else if (issue.column === "end_time") endTimeIssues.push(issue)
  }

  const accidentIdSourceIndex = mapping.findIndex(
    (columnMapping) => columnMapping.targetColumn === "accident_id",
  )
  const startTime = createColumnDiagnostics(
    startTimeIssues,
    originalRows,
    accidentIdSourceIndex,
  )
  const endTime = createColumnDiagnostics(
    endTimeIssues,
    originalRows,
    accidentIdSourceIndex,
  )
  const startTimeRecords = new Set(startTimeIssues.map((issue) => issue.recordNumber))
  const endTimeRecords = new Set(endTimeIssues.map((issue) => issue.recordNumber))
  let recordsWithBothErrors = 0
  let recordsWithStartOnly = 0
  let recordsWithEndOnly = 0

  for (const recordNumber of startTimeRecords) {
    if (endTimeRecords.has(recordNumber)) recordsWithBothErrors += 1
    else recordsWithStartOnly += 1
  }
  for (const recordNumber of endTimeRecords) {
    if (!startTimeRecords.has(recordNumber)) recordsWithEndOnly += 1
  }

  return {
    startTime,
    endTime,
    invalidTimestampIssueCount:
      startTime.invalidTimestampIssueCount + endTime.invalidTimestampIssueCount,
    precisionExceedsTargetIssueCount:
      startTime.precisionExceedsTargetIssueCount + endTime.precisionExceedsTargetIssueCount,
    recordsWithBothErrors,
    recordsWithStartOnly,
    recordsWithEndOnly,
    uniqueRecordsWithTimestampErrors:
      startTimeRecords.size + endTimeRecords.size - recordsWithBothErrors,
    endTimeFractionalPrecision: analyzeEndTimeFractionalPrecision(endTimeIssues),
  }
}
