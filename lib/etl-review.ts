import {
  accidentTargetSchema,
  type AccidentTargetColumn,
} from "@/lib/accident-column-mapping"
import type {
  AccidentTransformResult,
  TransformedAccidentRecord,
  TransformNormalization,
} from "@/lib/accident-transform"

export const REVIEW_PAGE_SIZE = 50

export const reviewRecordFlags = {
  error: 1,
  warning: 2,
  timestampRounded: 4,
  duplicateId: 8,
  missingAccidentId: 16,
  structureIssue: 32,
} as const

const invalidRecordFlags =
  reviewRecordFlags.error |
  reviewRecordFlags.warning |
  reviewRecordFlags.duplicateId |
  reviewRecordFlags.missingAccidentId |
  reviewRecordFlags.structureIssue

const blockingRecordFlags =
  reviewRecordFlags.error |
  reviewRecordFlags.duplicateId |
  reviewRecordFlags.missingAccidentId |
  reviewRecordFlags.structureIssue

export type ReviewRecordFilter =
  | "all"
  | "valid"
  | "errors"
  | "warnings"
  | "rounded"
  | "duplicates"

export type ReviewAnalysisOptions = {
  chunkSize?: number
  onProgress?: (processed: number, total: number) => void
  shouldCancel?: () => boolean
}

export type TimestampRoundingAuditEntry = {
  accidentId: string | null
  recordNumber: number
  column: AccidentTargetColumn
  originalTimestamp: string | null
  roundedTimestamp: string | null
}

export type DuplicateAccidentIdSample = {
  accidentId: string
  occurrences: number
}

export type ReviewAnalysis = {
  recordFlags: Uint8Array
  recordCount: number
  totalSourceRecords: number
  totalTransformedRecords: number
  errorIssueCount: number
  warningIssueCount: number
  recordsWithErrors: number
  recordsWithWarnings: number
  totalNormalizedTimestamps: number
  valuesChangedByRounding: number
  valuesNormalizedWithoutChangingValue: number
  startTimeNormalized: number
  endTimeNormalized: number
  timestampRoundingSamples: TimestampRoundingAuditEntry[]
  timestampAuditIntegrityIssues: number
  uniqueAccidentIds: number
  duplicateIdCount: number
  duplicateRecordCount: number
  duplicateRecordCountExtra: number
  duplicateIdSamples: DuplicateAccidentIdSample[]
  missingAccidentIdRecords: number
  recordsWithStructureIssues: number
  recordsWithoutIssues: number
  recordsWithHardBlockers: number
  warningOnlyRecords: number
  requiredMappingMissing: string[]
  missingOptionalTargetColumns: string[]
  mappedTargetColumnCount: number
  targetColumnCount: number
  integrityIssues: string[]
  filterCounts: Record<ReviewRecordFilter, number>
}

export type ReviewRecordStatistics = {
  totalRecords: number
  recordsWithoutIssues: number
  warningOnlyRecords: number
  warningOnlyRecordsReviewed: number
  warningOnlyRecordsPendingReview: number
  recordsWithHardBlockers: number
  recordsNotEligibleToContinue: number
}

export function getReviewRecordStatistics(
  analysis: ReviewAnalysis,
  warningOnlyRecordsReviewed: boolean,
): ReviewRecordStatistics {
  const reviewedWarningOnlyRecords = warningOnlyRecordsReviewed
    ? analysis.warningOnlyRecords
    : 0
  const pendingWarningOnlyRecords =
    analysis.warningOnlyRecords - reviewedWarningOnlyRecords

  return {
    totalRecords: analysis.recordCount,
    recordsWithoutIssues: analysis.recordsWithoutIssues,
    warningOnlyRecords: analysis.warningOnlyRecords,
    warningOnlyRecordsReviewed: reviewedWarningOnlyRecords,
    warningOnlyRecordsPendingReview: pendingWarningOnlyRecords,
    recordsWithHardBlockers: analysis.recordsWithHardBlockers,
    recordsNotEligibleToContinue:
      analysis.recordsWithHardBlockers + pendingWarningOnlyRecords,
  }
}

export type ReviewAnalysisState =
  | { status: "idle" }
  | { status: "running"; processed: number; total: number }
  | { status: "ready"; analysis: ReviewAnalysis }
  | { status: "error"; message: string }

export type ReviewPageRecord = {
  index: number
  recordNumber: number
  accidentId: string | null
  flags: number
  record: TransformedAccidentRecord | null
}

export type ReviewPage = {
  records: ReviewPageRecord[]
  page: number
  pageSize: number
  totalRecords: number
  totalPages: number
}

type IdOccurrence = number | { firstIndex: number; count: number }

function isFlagSet(flags: number, flag: number) {
  return (flags & flag) !== 0
}

function getMappedSourceIndex(
  result: AccidentTransformResult,
  targetColumn: AccidentTargetColumn,
  sourceHeader?: string,
) {
  return result.mapping.findIndex((mapping) =>
    mapping.targetColumn === targetColumn &&
    (sourceHeader === undefined || mapping.sourceHeader === sourceHeader),
  )
}

function getOriginalValue(
  result: AccidentTransformResult,
  recordNumber: number,
  sourceIndex: number,
) {
  if (sourceIndex < 0 || recordNumber < 1) return null
  const row = result.originalRows[recordNumber - 1]
  return row && sourceIndex < row.length ? row[sourceIndex] ?? "" : null
}

function canonicalizeTimestampValue(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(value)
  if (!match) return null

  const fraction = (match[2] ?? "").replace(/0+$/, "")
  return fraction ? `${match[1]}.${fraction}` : match[1]
}

function getTimestampAuditEntry(
  result: AccidentTransformResult,
  normalization: TransformNormalization,
): {
  entry: TimestampRoundingAuditEntry
  integrityIssue: boolean
  valueChanged: boolean | null
} {
  const sourceIndex = getMappedSourceIndex(
    result,
    normalization.column,
    normalization.sourceHeader,
  )
  const accidentIdIndex = getMappedSourceIndex(result, "accident_id")
  const originalTimestamp = getOriginalValue(result, normalization.recordNumber, sourceIndex)
  const accidentId = getOriginalValue(result, normalization.recordNumber, accidentIdIndex)
  const transformedRecord = normalization.recordNumber > 0
    ? result.transformedRows[normalization.recordNumber - 1]
    : undefined
  const transformedValue = transformedRecord?.values[normalization.column]
  const roundedTimestamp = typeof transformedValue === "string" ? transformedValue : null
  const originalCanonical = originalTimestamp === null
    ? null
    : canonicalizeTimestampValue(originalTimestamp)
  const transformedCanonical = roundedTimestamp === null
    ? null
    : canonicalizeTimestampValue(roundedTimestamp)
  const valueChanged =
    originalCanonical === null || transformedCanonical === null
      ? null
      : originalCanonical !== transformedCanonical
  const integrityIssue =
    sourceIndex < 0 ||
    originalTimestamp === null ||
    originalCanonical === null ||
    originalTimestamp !== normalization.rawValue ||
    accidentIdIndex < 0 ||
    accidentId === null ||
    transformedRecord?.recordNumber !== normalization.recordNumber ||
    roundedTimestamp === null ||
    transformedCanonical === null ||
    roundedTimestamp !== normalization.normalizedValue

  return {
    entry: {
      accidentId: accidentId && accidentId.trim().length > 0 ? accidentId : null,
      recordNumber: normalization.recordNumber,
      column: normalization.column,
      originalTimestamp,
      roundedTimestamp,
    },
    integrityIssue,
    valueChanged,
  }
}

export async function analyzeAccidentTransformForReview(
  result: AccidentTransformResult,
  options: ReviewAnalysisOptions = {},
): Promise<ReviewAnalysis | null> {
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 25_000))
  const recordCount = Math.max(result.originalRows.length, result.transformedRows.length)
  const recordFlags = new Uint8Array(recordCount)
  const issueWorkCount = result.validationErrors.length + result.validationWarnings.length
  const totalWork =
    recordCount + issueWorkCount + result.normalizations.length
  const integrityIssues = new Set<string>()
  const occurrences = new Map<string, IdOccurrence>()
  const requiredMappingMissing = accidentTargetSchema
    .filter((target) => target.required)
    .filter((target) => !result.mapping.some((mapping) => mapping.targetColumn === target.name))
    .map((target) => target.name)
  const mappedTargets = new Set(
    result.mapping.flatMap((mapping) => mapping.targetColumn ? [mapping.targetColumn] : []),
  )
  const mappedTargetColumns = Array.from(mappedTargets)
  const mappedTargetColumnCount = mappedTargets.size
  const missingOptionalTargetColumns = accidentTargetSchema
    .filter((target) => !target.required && !mappedTargets.has(target.name))
    .map((target) => target.name)
  const targetColumns = new Set<string>(accidentTargetSchema.map((target) => target.name))
  const duplicateTargetMapping =
    result.mapping.filter((mapping) => mapping.targetColumn !== null).length !== mappedTargets.size
  const timestampRoundingSamples: TimestampRoundingAuditEntry[] = []
  let processed = 0
  let errorRowIssueCount = 0
  let warningRowIssueCount = 0
  let normalizationRowCount = 0
  let timestampAuditIntegrityIssues = 0
  let totalNormalizedTimestamps = 0
  let valuesChangedByRounding = 0
  let valuesNormalizedWithoutChangingValue = 0
  let startTimeNormalized = 0
  let endTimeNormalized = 0
  let duplicateRecordCountExtra = 0

  if (result.mapping.length !== result.originalHeaders.length) {
    integrityIssues.add("The mapping count does not match the extracted header count.")
  }
  if (duplicateTargetMapping) {
    integrityIssues.add("More than one source column is mapped to the same target column.")
  }
  if (result.summary.totalRecords !== result.originalRows.length) {
    integrityIssues.add("The Transform summary record count does not match originalRows.")
  }
  if (result.transformedRows.length !== result.originalRows.length) {
    integrityIssues.add("The transformed row count does not match the original source row count.")
  }

  const runChunked = async (
    count: number,
    processItem: (index: number) => void,
  ) => {
    for (let start = 0; start < count; start += chunkSize) {
      if (options.shouldCancel?.()) return false
      const end = Math.min(start + chunkSize, count)
      for (let index = start; index < end; index += 1) processItem(index)
      processed += end - start
      options.onProgress?.(processed, totalWork)
      if (end < count) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }
    return !options.shouldCancel?.()
  }

  const rowsComplete = await runChunked(recordCount, (index) => {
    const sourceRow = result.originalRows[index]
    const record = result.transformedRows[index]
    if (!sourceRow || !record) {
      recordFlags[index] = (recordFlags[index] ?? 0) | reviewRecordFlags.structureIssue
      return
    }

    if (
      record.recordNumber !== index + 1 ||
      sourceRow.length !== result.originalHeaders.length
    ) {
      recordFlags[index] = (recordFlags[index] ?? 0) | reviewRecordFlags.structureIssue
    }

    errorRowIssueCount += record.errors.length
    warningRowIssueCount += record.warnings.length
    normalizationRowCount += record.normalizations.length
    let flags = recordFlags[index] ?? 0
    if (record.errors.length > 0) flags |= reviewRecordFlags.error
    if (record.warnings.length > 0) flags |= reviewRecordFlags.warning

    const accidentId = record.values.accident_id
    if (typeof accidentId !== "string" || accidentId.trim().length === 0) {
      flags |= reviewRecordFlags.missingAccidentId
    } else {
      const occurrence = occurrences.get(accidentId)
      if (occurrence === undefined) {
        occurrences.set(accidentId, index)
      } else if (typeof occurrence === "number") {
        occurrences.set(accidentId, { firstIndex: occurrence, count: 2 })
        recordFlags[occurrence] =
          (recordFlags[occurrence] ?? 0) | reviewRecordFlags.duplicateId
        flags |= reviewRecordFlags.duplicateId
        duplicateRecordCountExtra += 1
      } else {
        occurrence.count += 1
        recordFlags[occurrence.firstIndex] =
          (recordFlags[occurrence.firstIndex] ?? 0) | reviewRecordFlags.duplicateId
        flags |= reviewRecordFlags.duplicateId
        duplicateRecordCountExtra += 1
      }
    }

    for (const column in record.values) {
      if (!Object.prototype.hasOwnProperty.call(record.values, column)) continue
      if (!targetColumns.has(column) || !mappedTargets.has(column as AccidentTargetColumn)) {
        flags |= reviewRecordFlags.structureIssue
      }
    }
    for (const target of mappedTargetColumns) {
      const hasValue = Object.prototype.hasOwnProperty.call(record.values, target)
      if (!hasValue && !record.errors.some((issue) => issue.column === target)) {
        flags |= reviewRecordFlags.structureIssue
      }
    }

    recordFlags[index] = flags
  })
  if (!rowsComplete) return null

  const processIssues = async (
    issues: AccidentTransformResult["validationErrors"],
    flag: number,
  ) => runChunked(issues.length, (index) => {
    const issue = issues[index]
    if (!issue || !Number.isInteger(issue.recordNumber) || issue.recordNumber < 1) {
      integrityIssues.add("A validation issue has an invalid record number.")
      return
    }
    const rowIndex = issue.recordNumber - 1
    if (rowIndex >= recordCount) {
      integrityIssues.add("A validation issue references a record outside the transformed data.")
      return
    }
    recordFlags[rowIndex] = (recordFlags[rowIndex] ?? 0) | flag
  })

  if (!(await processIssues(result.validationErrors, reviewRecordFlags.error))) return null
  if (!(await processIssues(result.validationWarnings, reviewRecordFlags.warning))) return null

  const normalizationsComplete = await runChunked(result.normalizations.length, (index) => {
    const normalization = result.normalizations[index]
    if (!normalization || normalization.code !== "timestamp_precision_rounded") return
    totalNormalizedTimestamps += 1
    if (normalization.column === "start_time") startTimeNormalized += 1
    if (normalization.column === "end_time") endTimeNormalized += 1

    const rowIndex = normalization.recordNumber - 1
    if (!Number.isInteger(normalization.recordNumber) || rowIndex < 0 || rowIndex >= recordCount) {
      integrityIssues.add("A timestamp normalization references an invalid record number.")
      timestampAuditIntegrityIssues += 1
      return
    }
    recordFlags[rowIndex] =
      (recordFlags[rowIndex] ?? 0) | reviewRecordFlags.timestampRounded

    const audit = getTimestampAuditEntry(result, normalization)
    if (audit.integrityIssue) timestampAuditIntegrityIssues += 1
    if (audit.valueChanged === true) valuesChangedByRounding += 1
    if (audit.valueChanged === false) valuesNormalizedWithoutChangingValue += 1
    if (timestampRoundingSamples.length < 10) {
      timestampRoundingSamples.push(audit.entry)
    }
  })
  if (!normalizationsComplete) return null
  if (timestampAuditIntegrityIssues > 0) {
    integrityIssues.add("Timestamp rounding audit values do not match their source or transformed record.")
  }

  if (errorRowIssueCount !== result.validationErrors.length) {
    integrityIssues.add("Per-record errors do not match the Transform error list.")
  }
  if (warningRowIssueCount !== result.validationWarnings.length) {
    integrityIssues.add("Per-record warnings do not match the Transform warning list.")
  }
  if (normalizationRowCount !== result.normalizations.length) {
    integrityIssues.add("Per-record normalizations do not match the Transform normalization list.")
  }

  let recordsWithErrors = 0
  let recordsWithWarnings = 0
  let missingAccidentIdRecords = 0
  let recordsWithStructureIssues = 0
  let recordsWithoutIssues = 0
  let recordsWithHardBlockers = 0
  let warningOnlyRecords = 0
  let duplicateRecordCount = 0
  let roundedRecordCount = 0

  for (const flags of recordFlags) {
    if (isFlagSet(flags, reviewRecordFlags.error)) recordsWithErrors += 1
    if (isFlagSet(flags, reviewRecordFlags.warning)) recordsWithWarnings += 1
    if (isFlagSet(flags, reviewRecordFlags.missingAccidentId)) missingAccidentIdRecords += 1
    if (isFlagSet(flags, reviewRecordFlags.structureIssue)) recordsWithStructureIssues += 1
    if (isFlagSet(flags, reviewRecordFlags.duplicateId)) duplicateRecordCount += 1
    if (isFlagSet(flags, reviewRecordFlags.timestampRounded)) roundedRecordCount += 1
    if ((flags & invalidRecordFlags) === 0) recordsWithoutIssues += 1
    if ((flags & blockingRecordFlags) !== 0) recordsWithHardBlockers += 1
    else if (isFlagSet(flags, reviewRecordFlags.warning)) warningOnlyRecords += 1
  }

  if (recordsWithErrors !== result.summary.recordsWithErrors) {
    integrityIssues.add("Unique error records do not match the Transform summary.")
  }
  if (recordsWithWarnings !== result.summary.recordsWithWarnings) {
    integrityIssues.add("Unique warning records do not match the Transform summary.")
  }
  if (
    result.summary.successfulRecords !==
    result.summary.totalRecords - result.summary.recordsWithErrors
  ) {
    integrityIssues.add("Successful record count does not match the Transform summary.")
  }
  const summarizedRoundedCount = result.summary.normalizationTypes
    .filter((normalization) => normalization.code === "timestamp_precision_rounded")
    .reduce((count, normalization) => count + normalization.count, 0)
  if (summarizedRoundedCount !== totalNormalizedTimestamps) {
    integrityIssues.add("Timestamp normalization details do not match the Transform summary.")
  }
  if (requiredMappingMissing.length > 0) {
    integrityIssues.add(`Required target mappings are missing: ${requiredMappingMissing.join(", ")}.`)
    for (let index = 0; index < recordFlags.length; index += 1) {
      recordFlags[index] = (recordFlags[index] ?? 0) | reviewRecordFlags.structureIssue
    }
  }
  if (integrityIssues.size > 0) {
    for (let index = 0; index < recordFlags.length; index += 1) {
      recordFlags[index] = (recordFlags[index] ?? 0) | reviewRecordFlags.structureIssue
    }
    recordsWithoutIssues = 0
    recordsWithHardBlockers = recordFlags.length
    warningOnlyRecords = 0
    recordsWithStructureIssues = recordFlags.length
  }

  const duplicateIdSamples: DuplicateAccidentIdSample[] = []
  for (const [accidentId, occurrence] of occurrences) {
    if (typeof occurrence === "number") continue
    if (duplicateIdSamples.length < 10) {
      duplicateIdSamples.push({ accidentId, occurrences: occurrence.count })
    }
  }

  const filterCounts: Record<ReviewRecordFilter, number> = {
    all: recordCount,
    valid: 0,
    errors: recordsWithErrors,
    warnings: recordsWithWarnings,
    rounded: roundedRecordCount,
    duplicates: duplicateRecordCount,
  }
  filterCounts.valid = recordsWithoutIssues

  options.onProgress?.(totalWork, totalWork)

  return {
    recordFlags,
    recordCount,
    totalSourceRecords: result.originalRows.length,
    totalTransformedRecords: result.transformedRows.length,
    errorIssueCount: result.validationErrors.length,
    warningIssueCount: result.validationWarnings.length,
    recordsWithErrors,
    recordsWithWarnings,
    totalNormalizedTimestamps,
    valuesChangedByRounding,
    valuesNormalizedWithoutChangingValue,
    startTimeNormalized,
    endTimeNormalized,
    timestampRoundingSamples,
    timestampAuditIntegrityIssues,
    uniqueAccidentIds: occurrences.size,
    duplicateIdCount: duplicateIdSamplesCount(occurrences),
    duplicateRecordCount,
    duplicateRecordCountExtra,
    duplicateIdSamples,
    missingAccidentIdRecords,
    recordsWithStructureIssues,
    recordsWithoutIssues,
    recordsWithHardBlockers,
    warningOnlyRecords,
    requiredMappingMissing,
    missingOptionalTargetColumns,
    mappedTargetColumnCount,
    targetColumnCount: accidentTargetSchema.length,
    integrityIssues: Array.from(integrityIssues),
    filterCounts,
  }
}

function duplicateIdSamplesCount(occurrences: Map<string, IdOccurrence>) {
  let count = 0
  for (const occurrence of occurrences.values()) {
    if (typeof occurrence !== "number") count += 1
  }
  return count
}

function matchesReviewFilter(flags: number, filter: ReviewRecordFilter) {
  switch (filter) {
    case "all":
      return true
    case "valid":
      return (flags & invalidRecordFlags) === 0
    case "errors":
      return isFlagSet(flags, reviewRecordFlags.error)
    case "warnings":
      return isFlagSet(flags, reviewRecordFlags.warning)
    case "rounded":
      return isFlagSet(flags, reviewRecordFlags.timestampRounded)
    case "duplicates":
      return isFlagSet(flags, reviewRecordFlags.duplicateId)
  }
}

export function getReviewPage(
  result: AccidentTransformResult,
  analysis: ReviewAnalysis,
  filter: ReviewRecordFilter,
  requestedPage: number,
  requestedPageSize = REVIEW_PAGE_SIZE,
): ReviewPage {
  const pageSize = Math.min(REVIEW_PAGE_SIZE, Math.max(1, Math.floor(requestedPageSize)))
  const totalRecords = analysis.filterCounts[filter]
  const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize))
  const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage)))
  const startRecord = (page - 1) * pageSize
  const endRecord = Math.min(startRecord + pageSize, totalRecords)
  const records: ReviewPageRecord[] = []
  let matched = 0

  for (let index = 0; index < analysis.recordCount && matched < endRecord; index += 1) {
    const flags = analysis.recordFlags[index] ?? 0
    if (!matchesReviewFilter(flags, filter)) continue
    if (matched >= startRecord) {
      const record = result.transformedRows[index] ?? null
      const sourceIndex = getMappedSourceIndex(result, "accident_id")
      const sourceId = getOriginalValue(result, index + 1, sourceIndex)
      const transformedId = record?.values.accident_id
      const accidentId = typeof transformedId === "string"
        ? transformedId
        : sourceId
      records.push({
        index,
        recordNumber: record?.recordNumber ?? index + 1,
        accidentId,
        flags,
        record,
      })
    }
    matched += 1
  }

  return { records, page, pageSize, totalRecords, totalPages }
}

export function createReviewSummaryReport(input: {
  sourceFileName: string
  method: "replace" | "append"
  analysis: ReviewAnalysis
  reportReviewed: boolean
  reviewApproved: boolean
}) {
  const { analysis } = input
  const recordStatistics = getReviewRecordStatistics(analysis, input.reportReviewed)
  const reviewedWarningsAccepted = analysis.recordsWithWarnings === 0 || input.reportReviewed
  const localChecksPassed =
    analysis.recordsWithHardBlockers === 0 &&
    analysis.integrityIssues.length === 0 &&
    reviewedWarningsAccepted
  const reviewStatus = input.reviewApproved && localChecksPassed
    ? "Review passed locally"
    : analysis.recordsWithHardBlockers > 0 || analysis.integrityIssues.length > 0
      ? "Not eligible"
      : "Review needs attention"

  return {
    sourceFile: input.sourceFileName,
    importMethod: input.method === "replace" ? "Replace" : "Append",
    scope: "Local file only. Production duplicate checks were not performed.",
    reviewStatus,
    reportReviewed: input.reportReviewed,
    reviewApprovedLocally: input.reviewApproved && localChecksPassed,
    summary: {
      totalSourceRecords: analysis.totalSourceRecords,
      totalTransformedRecords: analysis.totalTransformedRecords,
      totalRecords: recordStatistics.totalRecords,
      totalRecordsWithErrors: analysis.recordsWithErrors,
      totalErrorIssues: analysis.errorIssueCount,
      totalRecordsWithWarnings: analysis.recordsWithWarnings,
      totalWarningIssues: analysis.warningIssueCount,
      totalNormalizedTimestamps: analysis.totalNormalizedTimestamps,
      valuesChangedByRounding: analysis.valuesChangedByRounding,
      valuesNormalizedWithoutChangingValue: analysis.valuesNormalizedWithoutChangingValue,
      totalUniqueAccidentIds: analysis.uniqueAccidentIds,
      totalDuplicateAccidentIds: analysis.duplicateIdCount,
      duplicateRecordsBeyondFirst: analysis.duplicateRecordCountExtra,
      totalMissingAccidentIds: analysis.missingAccidentIdRecords,
      totalRecordsWithStructureIssues: analysis.recordsWithStructureIssues,
      timestampsNormalizedInStartTime: analysis.startTimeNormalized,
      timestampsNormalizedInEndTime: analysis.endTimeNormalized,
      timestampAuditIntegrityIssues: analysis.timestampAuditIntegrityIssues,
    },
    recordClassification: recordStatistics,
    targetSchema: {
      columnCount: analysis.targetColumnCount,
      mappedColumnCount: analysis.mappedTargetColumnCount,
      missingRequiredMappings: analysis.requiredMappingMissing,
      missingOptionalColumns: analysis.missingOptionalTargetColumns,
    },
    duplicateDetection: {
      scope: "Current input file only",
      productionCheckPerformed: false,
      uniqueAccidentIds: analysis.uniqueAccidentIds,
      duplicateIdCount: analysis.duplicateIdCount,
      duplicateRecordsBeyondFirst: analysis.duplicateRecordCountExtra,
      samples: analysis.duplicateIdSamples,
    },
    timestampNormalization: {
      policy: "PostgreSQL-compatible nearest, ties-to-even rounding to microsecond precision.",
      totalNormalized: analysis.totalNormalizedTimestamps,
      valuesChangedByRounding: analysis.valuesChangedByRounding,
      valuesNormalizedWithoutChangingValue: analysis.valuesNormalizedWithoutChangingValue,
      startTimeCount: analysis.startTimeNormalized,
      endTimeCount: analysis.endTimeNormalized,
      samples: analysis.timestampRoundingSamples,
    },
    eligibility: {
      replace: {
        status: reviewStatus,
        locallyEligible: input.reviewApproved && localChecksPassed,
      },
      append: {
        status: reviewStatus,
        locallyEligible: input.reviewApproved && localChecksPassed,
        productionDuplicateCheckPerformed: false,
        loadEligible: false,
      },
    },
    integrityIssues: analysis.integrityIssues,
  }
}

function escapeCsvField(value: string) {
  return `"${value.replace(/"/g, '""')}"`
}

export function createTimestampRoundingAuditCsv(result: AccidentTransformResult) {
  const lines = [
    ["accident_id", "record_number", "column", "original_timestamp", "rounded_timestamp"]
      .map(escapeCsvField)
      .join(","),
  ]

  for (const normalization of result.normalizations) {
    if (normalization.code !== "timestamp_precision_rounded") continue
    const audit = getTimestampAuditEntry(result, normalization).entry
    lines.push([
      audit.accidentId ?? "Unavailable",
      String(audit.recordNumber),
      audit.column,
      audit.originalTimestamp ?? "Unavailable",
      audit.roundedTimestamp ?? "Unavailable",
    ].map(escapeCsvField).join(","))
  }

  return `${lines.join("\r\n")}\r\n`
}
