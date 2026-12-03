import type { TestContext } from "node:test"

const { test } = require("node:test")
const assert: typeof import("node:assert/strict") = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

type AccidentTransformResult = import("./accident-transform").AccidentTransformResult
type TransformIssue = import("./accident-transform").TransformIssue
type TransformIssueCode = import("./accident-transform").TransformIssueCode
type TransformNormalization = import("./accident-transform").TransformNormalization
type TestContextType = TestContext

type TestModule = {
  exports: Record<string, unknown>
  filename: string
  paths: string[]
  _compile: (source: string, filename: string) => void
}

type ModuleApi = {
  new (filename: string, parent: unknown): TestModule
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
  _nodeModulePaths: (from: string) => string[]
}

const Module = require("node:module") as ModuleApi

const compileOptions = {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}

function compileModule(sourcePath: string, virtualPath: string) {
  const source = fs.readFileSync(sourcePath, "utf8")
  const output = ts.transpileModule(source, compileOptions).outputText
  const loaded = new Module(virtualPath, module)
  loaded.filename = virtualPath
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(output, virtualPath)
  return loaded
}

const mappingModulePath = path.join(__dirname, "accident-column-mapping-under-test.cjs")
const reviewModulePath = path.join(__dirname, "etl-review-under-test.cjs")
const mappingModule = compileModule(
  path.join(__dirname, "accident-column-mapping.ts"),
  mappingModulePath,
)
const originalLoad = Module._load
let reviewModule: TestModule

try {
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "@/lib/accident-column-mapping") return mappingModule.exports
    return originalLoad.call(this, request, parent, isMain)
  }
  reviewModule = compileModule(path.join(__dirname, "etl-review.ts"), reviewModulePath)
} finally {
  Module._load = originalLoad
}

const {
  analyzeAccidentTransformForReview,
  createReviewSummaryReport,
  createTimestampRoundingAuditCsv,
  getReviewRecordStatistics,
  getReviewPage,
  reviewRecordFlags,
} = reviewModule.exports as typeof import("./etl-review")

type FixtureRow = {
  accidentId: string | null
  rawStartTime?: string
  transformedStartTime?: string | null
  rawEndTime?: string
  transformedEndTime?: string | null
  errors?: TransformIssue[]
  warnings?: TransformIssue[]
  normalizations?: TransformNormalization[]
}

function createIssue(
  recordNumber: number,
  column: TransformIssue["column"],
  code: TransformIssueCode,
): TransformIssue {
  const sourceHeader = column === "start_time"
    ? "Start_Time"
    : column === "end_time"
      ? "End_Time"
      : "Crash_ID"
  return {
    recordNumber,
    column,
    sourceHeader,
    rawValue: "invalid",
    code,
    message: `Issue in ${column}`,
  }
}

function createResult(rows: FixtureRow[]): AccidentTransformResult {
  const transformedRows = rows.map((row, index) => ({
    recordNumber: index + 1,
    values: {
      accident_id: row.accidentId,
      start_time: row.transformedStartTime ?? null,
      end_time: row.transformedEndTime ?? null,
    },
    errors: row.errors ?? [],
    warnings: row.warnings ?? [],
    normalizations: row.normalizations ?? [],
  }))
  const validationErrors = transformedRows.flatMap((row) => row.errors)
  const validationWarnings = transformedRows.flatMap((row) => row.warnings)
  const normalizations = transformedRows.flatMap((row) => row.normalizations)
  const errorRecords = new Set(validationErrors.map((issue) => issue.recordNumber))
  const warningRecords = new Set(validationWarnings.map((issue) => issue.recordNumber))

  return {
    originalHeaders: ["Crash_ID", "Start_Time", "End_Time"],
    originalRows: rows.map((row) => [
      row.accidentId ?? "",
      row.rawStartTime ?? "",
      row.rawEndTime ?? "",
    ]),
    mapping: [
      { sourceHeader: "Crash_ID", targetColumn: "accident_id", suggestedTarget: null },
      { sourceHeader: "Start_Time", targetColumn: "start_time", suggestedTarget: null },
      { sourceHeader: "End_Time", targetColumn: "end_time", suggestedTarget: null },
    ],
    transformedRows,
    normalizations,
    validationErrors,
    validationWarnings,
    semanticValidationNotes: [],
    summary: {
      totalRecords: rows.length,
      successfulRecords: rows.length - errorRecords.size,
      recordsWithErrors: errorRecords.size,
      recordsWithWarnings: warningRecords.size,
      convertedValueCount: 0,
      nullValueCount: 0,
      errorTypes: [],
      warningTypes: [],
      normalizationTypes: normalizations.length > 0
        ? [{
            code: "timestamp_precision_rounded",
            label: "Timestamp precision rounded to microseconds",
            count: normalizations.length,
          }]
        : [],
    },
  }
}

test("counts unique IDs and flags each row in duplicate groups", async () => {
  const result = createResult([
    { accidentId: "A-1" },
    { accidentId: "A-1" },
    { accidentId: "A-2" },
  ])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.uniqueAccidentIds, 2)
  assert.equal(analysis.duplicateIdCount, 1)
  assert.equal(analysis.duplicateRecordCount, 2)
  assert.equal(analysis.duplicateRecordCountExtra, 1)
  assert.deepEqual(analysis.duplicateIdSamples, [{ accidentId: "A-1", occurrences: 2 }])
})

test("counts record errors and warnings uniquely when they overlap", async () => {
  const result = createResult([{
    accidentId: "A-1",
    errors: [createIssue(1, "end_time", "timestamp_invalid")],
    warnings: [createIssue(1, "end_time", "end_before_start")],
  }, { accidentId: "A-2" }])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.errorIssueCount, 1)
  assert.equal(analysis.warningIssueCount, 1)
  assert.equal(analysis.recordsWithErrors, 1)
  assert.equal(analysis.recordsWithWarnings, 1)
  assert.equal(analysis.recordsWithoutIssues, 1)
  assert.equal(analysis.recordsWithHardBlockers, 1)
})

test("treats missing accident IDs as ineligible records", async () => {
  const result = createResult([{ accidentId: " " }, { accidentId: "A-2" }])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.missingAccidentIdRecords, 1)
  assert.equal(analysis.recordsWithHardBlockers, 1)
  assert.equal(analysis.recordsWithoutIssues, 1)
})

test("classifies records exclusively and clears warning-only eligibility after review", async () => {
  const result = createResult([
    { accidentId: "A-clean" },
    {
      accidentId: "A-warning",
      warnings: [createIssue(2, "end_time", "end_before_start")],
    },
    {
      accidentId: "A-error",
      errors: [createIssue(3, "end_time", "timestamp_invalid")],
    },
    {
      accidentId: "A-error-warning",
      errors: [createIssue(4, "end_time", "timestamp_invalid")],
      warnings: [createIssue(4, "end_time", "end_before_start")],
    },
  ])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.recordCount, 4)
  assert.equal(analysis.recordsWithoutIssues, 1)
  assert.equal(analysis.warningOnlyRecords, 1)
  assert.equal(analysis.recordsWithHardBlockers, 2)
  assert.equal(
    analysis.recordsWithoutIssues + analysis.warningOnlyRecords + analysis.recordsWithHardBlockers,
    analysis.recordCount,
  )

  const pending = getReviewRecordStatistics(analysis, false)
  assert.equal(pending.warningOnlyRecordsReviewed, 0)
  assert.equal(pending.warningOnlyRecordsPendingReview, 1)
  assert.equal(pending.recordsNotEligibleToContinue, 3)

  const accepted = getReviewRecordStatistics(analysis, true)
  assert.equal(accepted.warningOnlyRecordsReviewed, 1)
  assert.equal(accepted.warningOnlyRecordsPendingReview, 0)
  assert.equal(accepted.recordsNotEligibleToContinue, 2)
})

test("reports required mappings separately from optional target coverage", async () => {
  const analysis = await analyzeAccidentTransformForReview(createResult([
    { accidentId: "A-1" },
  ]))

  assert.ok(analysis)
  assert.deepEqual(analysis.requiredMappingMissing, [])
  assert.equal(analysis.mappedTargetColumnCount, 3)
  assert.equal(analysis.targetColumnCount, 26)
  assert.equal(analysis.missingOptionalTargetColumns.length, 23)
  assert.ok(analysis.missingOptionalTargetColumns.includes("temperature"))
  assert.equal(analysis.recordsWithHardBlockers, 0)
})

test("flags duplicate target mappings as an integrity issue", async () => {
  const result = createResult([{ accidentId: "A-1" }])
  result.mapping[1]!.targetColumn = "accident_id"

  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.ok(
    analysis.integrityIssues.includes(
      "More than one source column is mapped to the same target column.",
    ),
  )
})

test("separates normalized timestamp count from actual value changes", async () => {
  const startNormalization: TransformNormalization = {
    recordNumber: 1,
    column: "start_time",
    sourceHeader: "Start_Time",
    rawValue: "2020-01-01 00:00:00.123456700",
    normalizedValue: "2020-01-01 00:00:00.123457",
    code: "timestamp_precision_rounded",
  }
  const endNormalization: TransformNormalization = {
    recordNumber: 2,
    column: "end_time",
    sourceHeader: "End_Time",
    rawValue: "2020-01-02 00:00:00.987654000",
    normalizedValue: "2020-01-02 00:00:00.987654",
    code: "timestamp_precision_rounded",
  }
  const result = createResult([
    {
      accidentId: "A-1",
      rawStartTime: startNormalization.rawValue,
      transformedStartTime: startNormalization.normalizedValue,
      normalizations: [startNormalization],
    },
    {
      accidentId: "A-2",
      rawEndTime: endNormalization.rawValue,
      transformedEndTime: endNormalization.normalizedValue,
      normalizations: [endNormalization],
    },
  ])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.totalNormalizedTimestamps, 2)
  assert.equal(analysis.valuesChangedByRounding, 1)
  assert.equal(analysis.valuesNormalizedWithoutChangingValue, 1)
  assert.equal(analysis.startTimeNormalized, 1)
  assert.equal(analysis.endTimeNormalized, 1)
  assert.deepEqual(
    analysis.timestampRoundingSamples.map((sample) => [
      sample.accidentId,
      sample.recordNumber,
      sample.column,
      sample.originalTimestamp,
      sample.roundedTimestamp,
    ]),
    [
      ["A-1", 1, "start_time", startNormalization.rawValue, startNormalization.normalizedValue],
      ["A-2", 2, "end_time", endNormalization.rawValue, endNormalization.normalizedValue],
    ],
  )

  const csv = createTimestampRoundingAuditCsv(result)
  assert.match(csv, /"A-1","1","start_time","2020-01-01 00:00:00\.123456700","2020-01-01 00:00:00\.123457"/)
  assert.match(csv, /"A-2","2","end_time","2020-01-02 00:00:00\.987654000","2020-01-02 00:00:00\.987654"/)
})

test("paginates at no more than 50 records and filters errors", async () => {
  const result = createResult(Array.from({ length: 123 }, (_, index) => ({
    accidentId: `A-${index + 1}`,
    errors: index === 1 || index === 61
      ? [createIssue(index + 1, "end_time", "timestamp_invalid")]
      : [],
  })))
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  const secondPage = getReviewPage(result, analysis, "all", 2, 100)
  assert.equal(secondPage.pageSize, 50)
  assert.equal(secondPage.records.length, 50)
  assert.equal(secondPage.records[0]?.recordNumber, 51)
  assert.equal(secondPage.records[49]?.recordNumber, 100)

  const errorPage = getReviewPage(result, analysis, "errors", 1)
  assert.deepEqual(errorPage.records.map((record) => record.recordNumber), [2, 62])
  assert.equal(errorPage.totalRecords, 2)
})

test("filters valid, warning, rounded, and duplicate records", async () => {
  const normalization: TransformNormalization = {
    recordNumber: 4,
    column: "end_time",
    sourceHeader: "End_Time",
    rawValue: "2020-01-04 00:00:00.123456700",
    normalizedValue: "2020-01-04 00:00:00.123457",
    code: "timestamp_precision_rounded",
  }
  const result = createResult([
    { accidentId: "A-1" },
    {
      accidentId: "A-2",
      errors: [createIssue(2, "end_time", "timestamp_invalid")],
    },
    {
      accidentId: "A-3",
      warnings: [createIssue(3, "end_time", "end_before_start")],
    },
    {
      accidentId: "A-4",
      rawEndTime: normalization.rawValue,
      transformedEndTime: normalization.normalizedValue,
      normalizations: [normalization],
    },
    { accidentId: "A-5" },
    { accidentId: "A-5" },
  ])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.deepEqual(
    getReviewPage(result, analysis, "valid", 1).records.map((record) => record.recordNumber),
    [1, 4],
  )
  assert.deepEqual(
    getReviewPage(result, analysis, "warnings", 1).records.map((record) => record.recordNumber),
    [3],
  )
  assert.deepEqual(
    getReviewPage(result, analysis, "rounded", 1).records.map((record) => record.recordNumber),
    [4],
  )
  assert.deepEqual(
    getReviewPage(result, analysis, "duplicates", 1).records.map((record) => record.recordNumber),
    [5, 6],
  )
})

test("exports a JSON summary that never claims production duplicate checks", async () => {
  const result = createResult([{
    accidentId: "A-1",
    warnings: [createIssue(1, "end_time", "end_before_start")],
  }])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  const report = createReviewSummaryReport({
    sourceFileName: "candidate.csv",
    method: "append",
    analysis,
    reportReviewed: true,
    reviewApproved: true,
  })
  const serializedReport = JSON.parse(JSON.stringify(report)) as typeof report

  assert.equal(serializedReport.sourceFile, "candidate.csv")
  assert.equal(serializedReport.reviewStatus, "Review passed locally")
  assert.equal(serializedReport.eligibility.append.productionDuplicateCheckPerformed, false)
  assert.equal(serializedReport.eligibility.append.loadEligible, false)
  assert.equal(serializedReport.recordClassification.warningOnlyRecords, 1)
  assert.equal(serializedReport.recordClassification.warningOnlyRecordsReviewed, 1)
  assert.equal(serializedReport.recordClassification.recordsNotEligibleToContinue, 0)
  assert.equal(serializedReport.summary.totalNormalizedTimestamps, 0)
  assert.equal(serializedReport.summary.valuesChangedByRounding, 0)
  assert.equal(serializedReport.timestampNormalization.totalNormalized, 0)
})

test("limits retained duplicate and timestamp examples to ten", async () => {
  const rows = Array.from({ length: 22 }, (_, index) => {
    const group = Math.floor(index / 2)
    const accidentId = `D-${group}`
    const rawTimestamp = `2020-01-${String(group + 1).padStart(2, "0")} 00:00:00.123456700`
    const normalizedValue = rawTimestamp.replace(".123456700", ".123457")
    const normalization: TransformNormalization = {
      recordNumber: index + 1,
      column: "end_time",
      sourceHeader: "End_Time",
      rawValue: rawTimestamp,
      normalizedValue,
      code: "timestamp_precision_rounded",
    }
    return {
      accidentId,
      rawEndTime: rawTimestamp,
      transformedEndTime: normalizedValue,
      normalizations: [normalization],
    }
  })
  const analysis = await analyzeAccidentTransformForReview(createResult(rows))

  assert.ok(analysis)
  assert.equal(analysis.duplicateIdCount, 11)
  assert.equal(analysis.duplicateIdSamples.length, 10)
  assert.equal(analysis.timestampRoundingSamples.length, 10)
  assert.equal(analysis.totalNormalizedTimestamps, 22)
  assert.equal(analysis.valuesChangedByRounding, 22)
  assert.equal(analysis.valuesNormalizedWithoutChangingValue, 0)
})

test("reports progress in chunks and supports cancellation", async () => {
  const result = createResult(Array.from({ length: 5 }, (_, index) => ({
    accidentId: `A-${index + 1}`,
  })))
  const progress: Array<[number, number]> = []
  const analysis = await analyzeAccidentTransformForReview(result, {
    chunkSize: 2,
    onProgress: (processed, total) => progress.push([processed, total]),
  })

  assert.ok(analysis)
  assert.ok(progress.length > 1)
  assert.equal(progress[progress.length - 1]?.[0], progress[progress.length - 1]?.[1])

  const cancelled = await analyzeAccidentTransformForReview(result, {
    chunkSize: 1,
    shouldCancel: () => true,
  })
  assert.equal(cancelled, null)
})

test("reports rounded timestamp normalizations without treating them as issues", async () => {
  const normalization: TransformNormalization = {
    recordNumber: 1,
    column: "end_time",
    sourceHeader: "End_Time",
    rawValue: "2024-01-01 00:00:00.123456700",
    normalizedValue: "2024-01-01 00:00:00.123457",
    code: "timestamp_precision_rounded",
  }
  const result = createResult([{
    accidentId: "A-1",
    rawEndTime: normalization.rawValue,
    transformedEndTime: normalization.normalizedValue,
    normalizations: [normalization],
  }])
  const analysis = await analyzeAccidentTransformForReview(result)

  assert.ok(analysis)
  assert.equal(analysis.recordsWithErrors, 0)
  assert.equal(analysis.recordsWithoutIssues, 1)
  assert.equal(analysis.filterCounts.rounded, 1)
  assert.equal(analysis.recordFlags[0], reviewRecordFlags.timestampRounded)
})
