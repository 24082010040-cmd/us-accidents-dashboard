const assert = require("node:assert/strict")
const test = require("node:test")
const { getTimestampErrorDiagnostics } = require("./timestamp-error-diagnostics.ts")

function issue(
  recordNumber: number,
  rawValue: string,
  code: "timestamp_invalid" | "timestamp_precision_exceeds_target" = "timestamp_invalid",
  column: "start_time" | "end_time" = "end_time",
) {
  return {
    recordNumber,
    column,
    sourceHeader: column === "start_time" ? "Start_Time" : "End_Time",
    rawValue,
    code,
    message: code === "timestamp_precision_exceeds_target"
      ? "Source timestamp precision exceeds target; manual review is required."
      : "Invalid or ambiguous local timestamp",
  }
}

function getDiagnostics(
  issues: unknown[],
  originalRows: string[][] = [],
  mapping: { sourceHeader: string; targetColumn: string | null }[] = [],
) {
  return getTimestampErrorDiagnostics(issues, originalRows, mapping)
}

test("classifies end_time fractional precision and overlapping extra-digit checks", () => {
  const rawValues = [
    "2020-01-01 00:00:00",
    "2020-01-01 00:00:00.1",
    "2020-01-01 00:00:00.123456",
    "2020-01-01 00:00:00.1234560",
    "2020-01-01 00:00:00.12345670",
    "2020-01-01 00:00:00.123456789",
    "2020-01-01 00:00:00.1234567890",
    "2020-01-01 00:00:00.123456000",
    "2020-01-01 00:00:00.123456001",
    "2017/01/01 00:00:00.123456789",
  ]

  const diagnostics = getDiagnostics(rawValues.map((value, index) => issue(index + 1, value)))
  const analysis = diagnostics.endTimeFractionalPrecision

  assert.equal(analysis.totalIssueCount, 10)
  assert.equal(analysis.noFractionCount, 1)
  assert.equal(analysis.fraction1To6DigitsCount, 2)
  assert.equal(analysis.fraction7DigitsCount, 1)
  assert.equal(analysis.fraction8DigitsCount, 1)
  assert.equal(analysis.fraction9DigitsCount, 3)
  assert.equal(analysis.fractionMoreThan9DigitsCount, 1)
  assert.equal(analysis.extraDigitsAllZeroCount, 2)
  assert.equal(analysis.extraDigitsContainNonzeroCount, 4)
  assert.equal(analysis.patternMismatchCount, 1)
  assert.equal(diagnostics.endTime.examples[0].rawValue, rawValues[0])
  assert.equal(
    analysis.extraDigitsAllZeroCount + analysis.extraDigitsContainNonzeroCount,
    analysis.fraction7DigitsCount +
      analysis.fraction8DigitsCount +
      analysis.fraction9DigitsCount +
      analysis.fractionMoreThan9DigitsCount,
  )

  const exclusiveBucketTotal =
    analysis.noFractionCount +
    analysis.fraction1To6DigitsCount +
    analysis.fraction7DigitsCount +
    analysis.fraction8DigitsCount +
    analysis.fraction9DigitsCount +
    analysis.fractionMoreThan9DigitsCount +
    analysis.patternMismatchCount
  assert.equal(exclusiveBucketTotal, analysis.totalIssueCount)
})

test("does not include other columns or non-timestamp issues in end_time analysis", () => {
  const otherColumn = { ...issue(1, "2020-01-01 00:00:00.1234567"), column: "start_time" as const }
  const otherCode = { ...issue(2, "2020-01-01 00:00:00.1234567"), code: "integer_invalid" as const }

  const diagnostics = getDiagnostics([otherColumn, otherCode])

  assert.equal(diagnostics.endTimeFractionalPrecision.totalIssueCount, 0)
  assert.equal(diagnostics.endTimeFractionalPrecision.fraction7DigitsCount, 0)
})

test("counts both timestamp error codes and deduplicates unique records across columns", () => {
  const rawPrecisionValue = "2017-06-17 05:01:47.123456789"
  const precisionIssues = Array.from({ length: 50 }, (_, index) =>
    issue(index + 1, rawPrecisionValue, "timestamp_precision_exceeds_target"),
  )
  const invalidIssues = [
    issue(1, "invalid start timestamp", "timestamp_invalid", "start_time"),
    issue(51, "invalid end timestamp", "timestamp_invalid", "end_time"),
    issue(52, "invalid start timestamp", "timestamp_invalid", "start_time"),
  ]

  const diagnostics = getDiagnostics([...precisionIssues, ...invalidIssues])

  assert.equal(diagnostics.invalidTimestampIssueCount, 3)
  assert.equal(diagnostics.precisionExceedsTargetIssueCount, 50)
  assert.equal(diagnostics.startTime.issueCount, 2)
  assert.equal(diagnostics.endTime.issueCount, 51)
  assert.equal(diagnostics.startTime.uniqueRecordCount, 2)
  assert.equal(diagnostics.endTime.uniqueRecordCount, 51)
  assert.equal(diagnostics.recordsWithBothErrors, 1)
  assert.equal(diagnostics.recordsWithStartOnly, 1)
  assert.equal(diagnostics.recordsWithEndOnly, 50)
  assert.equal(diagnostics.uniqueRecordsWithTimestampErrors, 52)
  assert.equal(diagnostics.endTimeFractionalPrecision.totalIssueCount, 51)
  assert.equal(diagnostics.endTimeFractionalPrecision.fraction9DigitsCount, 50)
  assert.equal(diagnostics.endTimeFractionalPrecision.extraDigitsContainNonzeroCount, 50)
  assert.equal(diagnostics.endTime.examples.length, 10)
  assert.equal(diagnostics.endTime.examples[0].recordNumber, 1)
  assert.equal(diagnostics.endTime.examples[0].column, "end_time")
  assert.equal(diagnostics.endTime.examples[0].sourceHeader, "End_Time")
  assert.equal(diagnostics.endTime.examples[0].rawValue, rawPrecisionValue)
  assert.match(diagnostics.endTime.examples[0].message, /manual review is required/)
})

test("limits raw-value examples to the first 10 issues without changing their values", () => {
  const rawValues = Array.from({ length: 12 }, (_, index) =>
    `2020-01-01 00:00:00.${String(index).padStart(7, "0")}`,
  )
  const diagnostics = getDiagnostics(rawValues.map((value, index) => issue(index + 1, value)))

  assert.equal(diagnostics.endTime.examples.length, 10)
  assert.equal(diagnostics.endTime.examples[0].rawValue, rawValues[0])
  assert.equal(diagnostics.endTime.examples[9].rawValue, rawValues[9])
})

test("maps the original accident ID using recordNumber minus one", () => {
  const rawTimestamp = "2017-06-17 05:01:47.123456789"
  const diagnostics = getTimestampErrorDiagnostics(
    [issue(2, rawTimestamp, "timestamp_precision_exceeds_target")],
    [
      ["ACC-001", "unused-start", "unused-end"],
      ["ACC-002", "unused-start", rawTimestamp],
    ],
    [
      { sourceHeader: "Crash_ID", targetColumn: "accident_id" },
      { sourceHeader: "Start_Time", targetColumn: "start_time" },
      { sourceHeader: "End_Time", targetColumn: "end_time" },
    ],
  )

  assert.equal(diagnostics.endTime.examples[0].recordNumber, 2)
  assert.equal(diagnostics.endTime.examples[0].accidentId, "ACC-002")
  assert.equal(diagnostics.endTime.examples[0].rawValue, rawTimestamp)
})

test("uses Unavailable if the original accident ID cannot be read", () => {
  const timestampIssue = issue(1, "raw timestamp", "timestamp_invalid")
  const noMapping = getTimestampErrorDiagnostics([timestampIssue], [["ACC-001"]], [])
  const missingRow = getTimestampErrorDiagnostics(
    [issue(2, "raw timestamp", "timestamp_invalid")],
    [["ACC-001"]],
    [{ sourceHeader: "Crash_ID", targetColumn: "accident_id" }],
  )
  const emptyId = getTimestampErrorDiagnostics(
    [timestampIssue],
    [["   ", "raw timestamp"]],
    [
      { sourceHeader: "Crash_ID", targetColumn: "accident_id" },
      { sourceHeader: "End_Time", targetColumn: "end_time" },
    ],
  )

  assert.equal(noMapping.endTime.examples[0].accidentId, "Unavailable")
  assert.equal(missingRow.endTime.examples[0].accidentId, "Unavailable")
  assert.equal(emptyId.endTime.examples[0].accidentId, "Unavailable")
})
