import type { AccidentColumnMapping, AccidentTargetColumn } from "@/lib/accident-column-mapping"
import type { ExtractedCsv } from "@/lib/csv-extract"
import {
  createAccidentRowTransformer,
  type TransformIssueCode,
  type TransformIssue,
  type TransformNormalization,
} from "./accident-row-transform"

export type {
  TransformIssueCode,
  TransformIssue,
  TransformNormalizationCode,
  TransformNormalization,
  AccidentRowValues,
  AccidentRowTransformResult,
} from "./accident-row-transform"

export type TransformedValue = string | number | boolean | null

export type TransformIssueSummary = {
  code: TransformIssueCode
  label: string
  count: number
}

export type TransformNormalizationSummary = {
  code: "timestamp_precision_rounded"
  label: string
  count: number
}

export type TransformedAccidentRecord = {
  recordNumber: number
  values: Partial<Record<AccidentTargetColumn, TransformedValue>>
  errors: TransformIssue[]
  warnings: TransformIssue[]
  normalizations: TransformNormalization[]
}

export type AccidentTransformResult = {
  originalHeaders: string[]
  originalRows: string[][]
  mapping: AccidentColumnMapping[]
  transformedRows: TransformedAccidentRecord[]
  normalizations: TransformNormalization[]
  validationErrors: TransformIssue[]
  validationWarnings: TransformIssue[]
  semanticValidationNotes: string[]
  summary: {
    totalRecords: number
    successfulRecords: number
    recordsWithErrors: number
    recordsWithWarnings: number
    convertedValueCount: number
    nullValueCount: number
    errorTypes: TransformIssueSummary[]
    warningTypes: TransformIssueSummary[]
    normalizationTypes: TransformNormalizationSummary[]
  }
}

type TransformOptions = {
  onProgress?: (processed: number, total: number) => void
  shouldCancel?: () => boolean
}

const issueLabels: Record<TransformIssueCode, string> = {
  required_empty: "Required value is empty",
  integer_invalid: "Invalid integer",
  integer_out_of_range: "Integer outside PostgreSQL range",
  smallint_invalid: "Invalid smallint",
  smallint_out_of_range: "Smallint outside PostgreSQL range",
  number_invalid: "Invalid number",
  number_non_finite: "Non-finite number",
  timestamp_invalid: "Invalid or ambiguous local timestamp",
  timestamp_precision_exceeds_target: "Timestamp precision exceeds target",
  boolean_invalid: "Invalid boolean",
  latitude_out_of_range: "Latitude outside -90 to 90",
  longitude_out_of_range: "Longitude outside -180 to 180",
  month_out_of_range: "Month outside 1 to 12",
  hour_out_of_range: "Hour outside 0 to 23",
  severity_out_of_range: "Severity outside 1 to 4",
  is_severe_out_of_range: "is_severe outside 0 or 1",
  end_before_start: "end_time is earlier than start_time",
  start_year_mismatch: "year does not match start_time",
  start_month_mismatch: "month does not match start_time",
  start_hour_mismatch: "hour does not match start_time",
}

function summarizeIssues(issues: TransformIssue[]): TransformIssueSummary[] {
  const counts = new Map<TransformIssueCode, number>()
  for (const issue of issues) {
    counts.set(issue.code, (counts.get(issue.code) ?? 0) + 1)
  }
  return Array.from(counts, ([code, count]) => ({
    code,
    label: issueLabels[code],
    count,
  }))
}

function summarizeNormalizations(
  normalizations: TransformNormalization[],
): TransformNormalizationSummary[] {
  const timestampPrecisionRoundedCount = normalizations.filter(
    (normalization) => normalization.code === "timestamp_precision_rounded",
  ).length

  return timestampPrecisionRoundedCount > 0
    ? [{
        code: "timestamp_precision_rounded",
        label: "Timestamp precision rounded to microseconds",
        count: timestampPrecisionRoundedCount,
      }]
    : []
}

function countDistinctRecords(issues: TransformIssue[]) {
  return new Set(issues.map((issue) => issue.recordNumber)).size
}

export async function transformAccidentCsv(
  extracted: ExtractedCsv,
  mappings: AccidentColumnMapping[],
  options: TransformOptions = {},
): Promise<AccidentTransformResult | null> {
  const rowTransformer = createAccidentRowTransformer(extracted.headers, mappings)
  const mappingSnapshot = mappings.map((mapping) => ({ ...mapping }))
  const mappedTargets = new Set(
    mappingSnapshot.flatMap((mapping) => mapping.targetColumn ? [mapping.targetColumn] : []),
  )
  const semanticValidationNotes = [
    ...(mappedTargets.has("start_time") && mappedTargets.has("month_name")
      ? ["month_name is not checked against start_time because the approved naming convention is not specified."]
      : []),
    ...(mappedTargets.has("start_time") && mappedTargets.has("day_name")
      ? ["day_name is not checked against start_time because the approved naming convention is not specified."]
      : []),
    ...(mappedTargets.has("start_time") && mappedTargets.has("time_category")
      ? ["time_category is not checked against start_time because its business formula is not specified."]
      : []),
    ...(mappedTargets.has("severity") && mappedTargets.has("severity_category")
      ? ["severity_category is not checked against severity because its business mapping is not specified."]
      : []),
    ...(mappedTargets.has("severity") && mappedTargets.has("is_severe")
      ? ["is_severe is not checked against severity because its business rule is not specified."]
      : []),
  ]
  const transformedRows: TransformedAccidentRecord[] = []
  const normalizations: TransformNormalization[] = []
  const validationErrors: TransformIssue[] = []
  const validationWarnings: TransformIssue[] = []
  let convertedValueCount = 0
  let nullValueCount = 0
  const chunkSize = 5000

  for (let chunkStart = 0; chunkStart < extracted.rows.length; chunkStart += chunkSize) {
    if (options.shouldCancel?.()) return null
    const chunkEnd = Math.min(chunkStart + chunkSize, extracted.rows.length)

    for (let rowIndex = chunkStart; rowIndex < chunkEnd; rowIndex += 1) {
      const sourceRow = extracted.rows[rowIndex] ?? []
      const recordNumber = rowIndex + 1
      const rowResult = rowTransformer(sourceRow, recordNumber)

      convertedValueCount += rowResult.convertedValueCount
      nullValueCount += rowResult.nullValueCount
      normalizations.push(...rowResult.normalizations)
      validationErrors.push(...rowResult.errors)
      validationWarnings.push(...rowResult.warnings)
      transformedRows.push({
        recordNumber,
        values: rowResult.legacyValues,
        errors: rowResult.errors,
        warnings: rowResult.warnings,
        normalizations: rowResult.normalizations,
      })
    }

    options.onProgress?.(chunkEnd, extracted.rows.length)
    if (chunkEnd < extracted.rows.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
  }

  if (options.shouldCancel?.()) return null
  const recordsWithErrors = countDistinctRecords(validationErrors)
  const recordsWithWarnings = countDistinctRecords(validationWarnings)

  return {
    originalHeaders: [...extracted.headers],
    originalRows: extracted.rows,
    mapping: mappingSnapshot,
    transformedRows,
    normalizations,
    validationErrors,
    validationWarnings,
    semanticValidationNotes,
    summary: {
      totalRecords: extracted.rows.length,
      successfulRecords: extracted.rows.length - recordsWithErrors,
      recordsWithErrors,
      recordsWithWarnings,
      convertedValueCount,
      nullValueCount,
      errorTypes: summarizeIssues(validationErrors),
      warningTypes: summarizeIssues(validationWarnings),
      normalizationTypes: summarizeNormalizations(normalizations),
    },
  }
}
