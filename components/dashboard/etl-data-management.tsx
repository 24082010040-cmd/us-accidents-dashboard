"use client"

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react"
import {
  ArrowRight,
  Check,
  Circle,
  ClipboardPenLine,
  Database,
  FileSpreadsheet,
  ListPlus,
  LockKeyhole,
  RefreshCw,
  Upload,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  accidentTargetSchema,
  detectAccidentColumnMappings,
  isAccidentTargetColumn,
  type AccidentColumnMapping,
  type AccidentTargetColumn,
} from "@/lib/accident-column-mapping"
import {
  transformAccidentCsv,
  type AccidentTransformResult,
  type TransformIssueSummary,
} from "@/lib/accident-transform"
import {
  analyzeAccidentTransformForReview,
  type ReviewAnalysisState,
} from "@/lib/etl-review"
import { extractCsvFile, type ExtractedCsv } from "@/lib/csv-extract"
import { EtlReviewPanel } from "@/components/dashboard/etl-review-panel"
import {
  getTimestampErrorDiagnostics,
  type TimestampColumnDiagnostics,
  type TimestampErrorCategory,
} from "@/lib/timestamp-error-diagnostics"
import { dashboardMetrics } from "@/lib/data"
import { EtlAppendUpload, EtlReplaceUpload } from "@/components/dashboard/etl-append-upload"
import { EtlExistingJobReview } from "@/components/dashboard/etl-existing-job-review"
import {
  validateManualInput,
  type ManualInputIssue,
  type ManualInputValues,
} from "@/lib/etl/manual-input-validation"
import { approveServerEtlJob } from "@/lib/etl/client/server-approval"

type EtlMethod = "replace" | "append" | "manual"

const methods: {
  id: EtlMethod
  title: string
  description: string
  icon: typeof RefreshCw
}[] = [
  {
    id: "replace",
    title: "Replace",
    description: "Prepare a complete dataset to replace the current data.",
    icon: RefreshCw,
  },
  {
    id: "append",
    title: "Append",
    description: "Prepare records to add to the dataset.",
    icon: ListPlus,
  },
  {
    id: "manual",
    title: "Manual Input",
    description: "Enter a single accident record.",
    icon: ClipboardPenLine,
  },
]

const stages = ["Upload", "Extract", "Transform", "Review", "Load"] as const

type ExtractionState =
  | { status: "reading"; fileName: string; fileSize: number }
  | { status: "success"; fileName: string; fileSize: number; data: ExtractedCsv }
  | { status: "error"; fileName: string; fileSize: number; message: string }

type ManualFieldConfig = {
  name: keyof ManualInputValues
  id: string
  label: string
  type?: string
  placeholder?: string
  required?: boolean
  min?: number
  max?: number
  step?: string
  maxLength?: number
}

const manualFieldGroups: Array<{ title: string; fields: ManualFieldConfig[] }> = [
  {
    title: "Accident information",
    fields: [
      { name: "accident_id", id: "accident-id", label: "Accident ID", placeholder: "Enter accident identifier", required: true },
      { name: "start_time", id: "start-time", label: "Start Time", type: "datetime-local", step: "1" },
      { name: "end_time", id: "end-time", label: "End Time", type: "datetime-local", step: "1" },
      { name: "state", id: "state", label: "State", placeholder: "e.g. CA", maxLength: 2 },
      { name: "city", id: "city", label: "City", placeholder: "e.g. Los Angeles" },
      { name: "start_lat", id: "start-lat", label: "Start Latitude", type: "number", placeholder: "Optional", min: -90, max: 90, step: "any" },
      { name: "start_lng", id: "start-lng", label: "Start Longitude", type: "number", placeholder: "Optional", min: -180, max: 180, step: "any" },
      { name: "severity", id: "severity", label: "Severity", type: "number", placeholder: "1-4", min: 1, max: 4, step: "1" },
    ],
  },
  {
    title: "Weather information",
    fields: [
      { name: "weather_condition", id: "weather-condition", label: "Weather Condition", placeholder: "Optional" },
      { name: "temperature", id: "temperature", label: "Temperature", type: "number", placeholder: "Optional", step: "any" },
      { name: "wind_speed", id: "wind-speed", label: "Wind Speed", type: "number", placeholder: "Optional", step: "any" },
      { name: "pressure", id: "pressure", label: "Pressure", type: "number", placeholder: "Optional", step: "any" },
      { name: "visibility", id: "visibility", label: "Visibility", type: "number", placeholder: "Optional", step: "any" },
      { name: "precipitation", id: "precipitation", label: "Precipitation", type: "number", placeholder: "Optional", step: "any" },
    ],
  },
]

const emptyManualInput: ManualInputValues = {
  accident_id: "",
  start_time: "",
  end_time: "",
  state: "",
  city: "",
  start_lat: "",
  start_lng: "",
  severity: "",
  weather_condition: "",
  temperature: "",
  wind_speed: "",
  pressure: "",
  visibility: "",
  precipitation: "",
}

function CsvUploadPanel({
  method,
  extraction,
  columnMappings,
  transformResult,
  isTransforming,
  transformProgress,
  transformError,
  reviewAnalysisState,
  reportReviewed,
  reviewApproved,
  filePickerKey,
  onFileChange,
  onClear,
  onTargetChange,
  onRunTransform,
  onReportReviewedChange,
  onApproveReview,
}: {
  method: "replace" | "append"
  extraction: ExtractionState | null
  columnMappings: AccidentColumnMapping[]
  transformResult: AccidentTransformResult | null
  isTransforming: boolean
  transformProgress: { processed: number; total: number } | null
  transformError: string | null
  reviewAnalysisState: ReviewAnalysisState
  reportReviewed: boolean
  reviewApproved: boolean
  filePickerKey: number
  onFileChange: (event: ChangeEvent<HTMLInputElement>) => void
  onClear: () => void
  onTargetChange: (sourceIndex: number, targetColumn: AccidentTargetColumn | null) => void
  onRunTransform: () => void
  onReportReviewedChange: (reviewed: boolean) => void
  onApproveReview: () => void
}) {
  const isReplace = method === "replace"
  const file = extraction

  return (
    <div className="rounded-xl border border-dashed border-border bg-muted/20 p-5 sm:p-8">
      <div className="mx-auto flex max-w-xl flex-col items-center text-center">
        <span className="flex size-12 items-center justify-center rounded-2xl border border-border bg-card text-primary shadow-sm">
          <Upload aria-hidden="true" className="size-5" />
        </span>
        <h3 className="mt-4 text-[14px] font-semibold text-card-foreground">
          {isReplace ? "Choose a replacement CSV" : "Choose a CSV to append"}
        </h3>
        <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
          {isReplace
            ? "Select the complete candidate dataset. Existing production data will not be changed."
            : "Select records to prepare for append. Existing production data will not be changed."}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <label className="relative inline-flex cursor-pointer items-center gap-2 overflow-hidden rounded-lg border border-border bg-card px-3 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-within:ring-2 focus-within:ring-ring/50">
            <FileSpreadsheet aria-hidden="true" className="size-4 text-primary" />
            {file ? "Choose another CSV" : "Browse CSV"}
            <Input
              key={filePickerKey}
              type="file"
              accept=".csv,text/csv"
              onChange={onFileChange}
              className="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
              aria-label="Select a CSV file"
            />
          </label>
          {file && (
            <Button type="button" variant="outline" size="sm" onClick={onClear}>
              <X aria-hidden="true" />
              Clear file
            </Button>
          )}
        </div>
        <p role="status" className="mt-3 min-h-4 break-all text-[10px] text-muted-foreground">
          {file
            ? `${file.fileName} · ${formatFileSize(file.fileSize)}`
            : "CSV file selection stays in this browser; no file is uploaded."}
        </p>
        <p className="mt-1 text-[10px] text-muted-foreground">
          CSV only · File reading and parsing happen locally in this browser
        </p>
      </div>
      {file?.status === "reading" && (
        <p role="status" className="mt-5 rounded-lg border border-border bg-card px-4 py-3 text-center text-[11px] text-muted-foreground">
          Extracting CSV locally…
        </p>
      )}
      {file?.status === "error" && (
        <div role="alert" className="mt-5 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-[11px] text-destructive">
          <p className="font-semibold">Extract failed</p>
          <p className="mt-1">{file.message}</p>
        </div>
      )}
      {file?.status === "success" && (
        <>
          <CsvExtractResult file={file} />
          <ColumnMappingPanel mappings={columnMappings} onTargetChange={onTargetChange} />
        </>
      )}
      <TransformPanel
        extractionReady={file?.status === "success"}
        hasMappings={columnMappings.length > 0}
        hasRequiredMapping={columnMappings.some((mapping) => mapping.targetColumn === "accident_id")}
        result={transformResult}
        isTransforming={isTransforming}
        progress={transformProgress}
        error={transformError}
        onRun={onRunTransform}
      />
      <EtlReviewPanel
        result={transformResult}
        sourceFileName={file?.status === "success" ? file.fileName : null}
        method={method}
        isTransforming={isTransforming}
        analysisState={reviewAnalysisState}
        reportReviewed={reportReviewed}
        reviewApproved={reviewApproved}
        onReportReviewedChange={onReportReviewedChange}
        onApproveReview={onApproveReview}
      />
    </div>
  )
}

function TransformPanel({
  extractionReady,
  hasMappings,
  hasRequiredMapping,
  result,
  isTransforming,
  progress,
  error,
  onRun,
}: {
  extractionReady: boolean
  hasMappings: boolean
  hasRequiredMapping: boolean
  result: AccidentTransformResult | null
  isTransforming: boolean
  progress: { processed: number; total: number } | null
  error: string | null
  onRun: () => void
}) {
  const canRun = extractionReady && hasMappings && hasRequiredMapping && !isTransforming
  const unavailableMessage = !extractionReady
    ? "Extract a valid CSV first."
    : !hasMappings
      ? "Column mapping is not available yet."
      : !hasRequiredMapping
        ? "Map the required accident_id column before running Transform."
        : "Ready. Transformation runs locally in this browser."
  const progressPercent = progress && progress.total > 0
    ? Math.min(100, Math.round((progress.processed / progress.total) * 100))
    : 0

  return (
    <section aria-labelledby="transform-title" className="mt-5 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            Transform
          </p>
          <h3 id="transform-title" className="mt-1 text-[13px] font-semibold text-foreground">
            Transform locally
          </h3>
          <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
            Convert mapped values to the target types and validate records. No data is sent to Supabase.
          </p>
        </div>
        <Button type="button" disabled={!canRun} onClick={onRun}>
          {isTransforming
            ? "Transforming…"
            : result
              ? "Run Transform again"
              : "Run Transform"}
        </Button>
      </div>

      <p className="text-[10px] text-muted-foreground">
        {isTransforming ? "Processing records locally. Review will be available when Transform completes; Load remains inactive." : unavailableMessage}
      </p>

      {isTransforming && progress && (
        <div>
          <div className="mb-1 flex justify-between text-[10px] text-muted-foreground">
            <span role="status">Transforming records</span>
            <span>{progress.processed.toLocaleString("en-US")} / {progress.total.toLocaleString("en-US")}</span>
          </div>
          <div
            role="progressbar"
            aria-label="Transform progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progressPercent}%` }} />
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[10px] text-destructive">
          Transform failed: {error}
        </p>
      )}

      {result ? (
        <TransformResultView result={result} />
      ) : (
        <TimestampErrorDiagnosticsPanel result={null} />
      )}
    </section>
  )
}

function TransformResultView({ result }: { result: AccidentTransformResult }) {
  const { summary } = result
  const previewRecords = result.transformedRows.slice(0, 10)
  const timestampPrecisionRoundedCount = summary.normalizationTypes.find(
    (normalization) => normalization.code === "timestamp_precision_rounded",
  )?.count ?? 0

  return (
    <div className="space-y-4">
      <div role="status" className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-[10px] text-foreground">
        Transform completed locally. Rows with errors are retained in the preview and were not discarded.
        Review is available locally; Load remains inactive.
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-7">
        <MappingSummary label="Total records" value={summary.totalRecords} />
        <MappingSummary label="Transformed" value={summary.successfulRecords} />
        <MappingSummary label="Records with errors" value={summary.recordsWithErrors} alert={summary.recordsWithErrors > 0} />
        <MappingSummary label="Records with warnings" value={summary.recordsWithWarnings} />
        <MappingSummary label="Values converted" value={summary.convertedValueCount} />
        <MappingSummary label="Empty values to null" value={summary.nullValueCount} />
        <MappingSummary label="Timestamps rounded" value={timestampPrecisionRoundedCount} />
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <TransformIssueSummaryList title="Error types" issues={summary.errorTypes} />
        <TransformIssueSummaryList title="Warning types" issues={summary.warningTypes} />
      </div>

      <TimestampErrorDiagnosticsPanel result={result} />

      {result.semanticValidationNotes.length > 0 && (
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="text-[10px] font-semibold text-foreground">Semantic validation unavailable</p>
          <ul className="mt-2 list-inside list-disc space-y-1 text-[9px] leading-relaxed text-muted-foreground">
            {result.semanticValidationNotes.map((note) => <li key={note}>{note}</li>)}
          </ul>
        </div>
      )}

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[11px] font-semibold text-foreground">Before and after preview</h4>
          <p className="text-[10px] text-muted-foreground">
            Showing {previewRecords.length} of {summary.totalRecords.toLocaleString("en-US")} records
          </p>
        </div>
        <div className="max-w-full overflow-x-auto rounded-lg border border-border">
          <Table className="table-fixed">
            <colgroup>
              <col className="w-[6%]" />
              <col className="w-[31%]" />
              <col className="w-[31%]" />
              <col className="w-[32%]" />
            </colgroup>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Original values</TableHead>
                <TableHead>Transformed values</TableHead>
                <TableHead>Validation</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {previewRecords.map((record) => {
                const originalRow = result.originalRows[record.recordNumber - 1] ?? []
                const originalItems = result.mapping.map((mapping, sourceIndex) => {
                  const rawValue = originalRow[sourceIndex] ?? ""
                  return {
                    label: mapping.sourceHeader,
                    value: rawValue.length === 0 ? '"" (empty)' : JSON.stringify(rawValue),
                  }
                })
                const transformedItems = result.mapping.map((mapping, sourceIndex) => {
                  if (!mapping.targetColumn) {
                    return { label: mapping.sourceHeader, value: "Not mapped" }
                  }
                  if (mapping.targetColumn in record.values) {
                    return {
                      label: mapping.targetColumn,
                      value: formatTransformedValue(record.values[mapping.targetColumn]),
                    }
                  }
                  const hasConversionError = record.errors.some(
                    (issue) => issue.column === mapping.targetColumn && issue.sourceHeader === mapping.sourceHeader,
                  )
                  return {
                    label: mapping.targetColumn,
                    value: hasConversionError ? "Invalid (not converted)" : "Not produced",
                  }
                })
                const recordIssues = [...record.errors, ...record.warnings]

                return (
                  <TableRow key={record.recordNumber}>
                    <TableCell className="align-top text-[10px] tabular-nums whitespace-normal">
                      {record.recordNumber}
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <TransformValueList items={originalItems} />
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <TransformValueList items={transformedItems} />
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      {recordIssues.length === 0 && record.normalizations.length === 0 ? (
                        <span className="text-[10px] text-muted-foreground">No issues</span>
                      ) : (
                        <div className="space-y-1">
                          {recordIssues.length > 0 && (
                            <ul className="space-y-1">
                              {recordIssues.map((issue, issueIndex) => (
                                <li
                                  key={`${issue.code}-${issue.column}-${issueIndex}`}
                                  className={`break-words text-[9px] leading-relaxed ${
                                    record.errors.includes(issue) ? "text-destructive" : "text-amber-800 dark:text-amber-300"
                                  }`}
                                >
                                  <span className="font-semibold">{issue.column}:</span> {issue.message}
                                </li>
                              ))}
                            </ul>
                          )}
                          {record.normalizations.length > 0 && (
                            <ul className="space-y-1">
                              {record.normalizations.map((normalization, normalizationIndex) => (
                                <li
                                  key={`${normalization.code}-${normalization.column}-${normalizationIndex}`}
                                  className="break-words text-[9px] leading-relaxed text-primary"
                                >
                                  <span className="font-semibold">{normalization.column}:</span>{" "}
                                  Timestamp precision rounded to microseconds.
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
              {previewRecords.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="h-16 text-center text-muted-foreground">
                    No data records were available to transform.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  )
}

const timestampCategoryLabels: Record<TimestampErrorCategory, string> = {
  format_mismatch: "Does not match accepted format",
  invalid_calendar_date: "Invalid calendar date",
  invalid_time: "Invalid hour, minute, or second",
  unclassified: "Unclassified",
}

function TimestampErrorDiagnosticsPanel({
  result,
}: {
  result: AccidentTransformResult | null
}) {
  const diagnostics = useMemo(
    () => result
      ? getTimestampErrorDiagnostics(result.validationErrors, result.originalRows, result.mapping)
      : null,
    [result],
  )

  return (
    <section
      aria-labelledby="timestamp-error-diagnostics-title"
      className="space-y-3 rounded-xl border border-border bg-card p-3 sm:p-4"
    >
      <div>
        <h4 id="timestamp-error-diagnostics-title" className="text-[11px] font-semibold text-foreground">
          Timestamp Error Diagnostics
        </h4>
        <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
          Read-only summary of timestamp issues already stored in this browser session. No records are changed or sent.
        </p>
      </div>

      {!diagnostics ? (
        <p role="status" className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-[10px] text-muted-foreground">
          No Transform result is available in browser state. Run Extract and Transform again to generate timestamp diagnostics.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
            <MappingSummary label="Invalid timestamp issues" value={diagnostics.invalidTimestampIssueCount} />
            <MappingSummary label="Timestamp precision exceeds target" value={diagnostics.precisionExceedsTargetIssueCount} alert={diagnostics.precisionExceedsTargetIssueCount > 0} />
            <MappingSummary label="start_time issues" value={diagnostics.startTime.issueCount} />
            <MappingSummary label="end_time issues" value={diagnostics.endTime.issueCount} />
            <MappingSummary label="Unique start_time records" value={diagnostics.startTime.uniqueRecordCount} />
            <MappingSummary label="Unique end_time records" value={diagnostics.endTime.uniqueRecordCount} />
            <MappingSummary label="Both timestamp columns errored" value={diagnostics.recordsWithBothErrors} />
            <MappingSummary label="Only start_time errored" value={diagnostics.recordsWithStartOnly} />
            <MappingSummary label="Only end_time errored" value={diagnostics.recordsWithEndOnly} />
            <MappingSummary
              label="Unique records with timestamp errors"
              value={diagnostics.uniqueRecordsWithTimestampErrors}
              alert={diagnostics.uniqueRecordsWithTimestampErrors > 0}
            />
          </div>

          <div className="rounded-lg border border-border bg-muted/10 p-3">
            <h5 className="text-[10px] font-semibold text-foreground">Invalid timestamp diagnostics</h5>
            <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
              Format categories below include only Invalid or ambiguous local timestamp issues. Precision-exceeds-target errors are counted separately above.
              Categories are inferred from saved raw values; they were not stored as parser reasons during Transform.
            </p>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              <TimestampCategoryCounts title="start_time" diagnostics={diagnostics.startTime} />
              <TimestampCategoryCounts title="end_time" diagnostics={diagnostics.endTime} />
            </div>
          </div>

          <EndTimeFractionalPrecisionAnalysis
            analysis={diagnostics.endTimeFractionalPrecision}
          />

          <div className="grid gap-3 xl:grid-cols-2">
            <TimestampErrorExamples title="start_time examples" diagnostics={diagnostics.startTime} />
            <TimestampErrorExamples title="end_time examples" diagnostics={diagnostics.endTime} />
          </div>
        </>
      )}
    </section>
  )
}

function EndTimeFractionalPrecisionAnalysis({
  analysis,
}: {
  analysis: ReturnType<typeof getTimestampErrorDiagnostics>["endTimeFractionalPrecision"]
}) {
  const rows = [
    { label: "Without fractional seconds", count: analysis.noFractionCount },
    { label: "1–6 fractional digits", count: analysis.fraction1To6DigitsCount },
    { label: "7 fractional digits", count: analysis.fraction7DigitsCount },
    { label: "8 fractional digits", count: analysis.fraction8DigitsCount },
    { label: "9 fractional digits", count: analysis.fraction9DigitsCount },
    { label: "More than 9 fractional digits", count: analysis.fractionMoreThan9DigitsCount },
    { label: "More than 6 digits; extra digits all zero", count: analysis.extraDigitsAllZeroCount },
    { label: "More than 6 digits; contains nonzero extra digit", count: analysis.extraDigitsContainNonzeroCount },
    { label: "Does not match YYYY-MM-DD HH:mm:ss[.fraction]", count: analysis.patternMismatchCount },
  ]

  return (
    <div className="rounded-lg border border-border bg-muted/10 p-3">
      <div>
        <h5 className="text-[10px] font-semibold text-foreground">
          End Time Fractional Precision Analysis
        </h5>
        <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
          Format-only analysis of saved raw values; this does not alter or normalize data. Precision buckets are exclusive.
          The extra-digit checks are overlapping subgroups of values with more than 6 digits and are not added again to the total.
          The denominator includes both timestamp error codes; raw-value examples are limited to 10 in the end_time examples below.
        </p>
      </div>
      <ul className="mt-2 grid gap-1.5 sm:grid-cols-2">
        {rows.map(({ label, count }) => {
          const percentage = analysis.totalIssueCount === 0
            ? "0.00%"
            : `${((count / analysis.totalIssueCount) * 100).toFixed(2)}%`
          return (
            <li
              key={label}
              className="flex items-start justify-between gap-3 rounded-md border border-border bg-card px-2.5 py-2 text-[9px]"
            >
              <span className="text-muted-foreground">{label}</span>
              <span className="shrink-0 text-right font-medium tabular-nums text-foreground">
                {count.toLocaleString("en-US")} <span className="text-muted-foreground">({percentage})</span>
              </span>
            </li>
          )
        })}
      </ul>
      <p className="mt-2 text-[9px] text-muted-foreground">
        Denominator: {analysis.totalIssueCount.toLocaleString("en-US")} end_time issues
        (timestamp_invalid + timestamp_precision_exceeds_target), counted per issue rather than per unique record.
      </p>
    </div>
  )
}

function TimestampCategoryCounts({
  title,
  diagnostics,
}: {
  title: string
  diagnostics: TimestampColumnDiagnostics
}) {
  return (
    <div className="rounded-md border border-border bg-card p-2.5">
      <h6 className="text-[9px] font-semibold text-foreground">{title}</h6>
      <p className="mt-1 text-[9px] text-muted-foreground">
        Invalid: {diagnostics.invalidTimestampIssueCount.toLocaleString("en-US")} ·
        Precision exceeds target: {diagnostics.precisionExceedsTargetIssueCount.toLocaleString("en-US")}
      </p>
      <ul className="mt-1.5 space-y-1">
        {(Object.keys(timestampCategoryLabels) as TimestampErrorCategory[]).map((category) => (
          <li key={category} className="flex items-start justify-between gap-2 text-[9px]">
            <span className="text-muted-foreground">{timestampCategoryLabels[category]}</span>
            <span className="shrink-0 font-medium tabular-nums text-foreground">
              {diagnostics.categoryCounts[category].toLocaleString("en-US")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function TimestampErrorExamples({
  title,
  diagnostics,
}: {
  title: string
  diagnostics: TimestampColumnDiagnostics
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-muted/10 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h5 className="text-[10px] font-semibold text-foreground">{title}</h5>
        <span className="text-[9px] tabular-nums text-muted-foreground">
          {diagnostics.examples.length} / {Math.min(diagnostics.issueCount, 10)} shown
        </span>
      </div>
      {diagnostics.examples.length > 0 ? (
        <div className="max-w-full overflow-x-auto rounded-md border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Record</TableHead>
                <TableHead>Accident ID</TableHead>
                <TableHead>Column</TableHead>
                <TableHead>Raw value</TableHead>
                <TableHead>Source header</TableHead>
                <TableHead>Parser message</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {diagnostics.examples.map((example, index) => (
                <TableRow key={`${example.recordNumber}-${example.column}-${index}`}>
                  <TableCell className="whitespace-nowrap text-[9px] tabular-nums">
                    {example.recordNumber.toLocaleString("en-US")}
                  </TableCell>
                  <TableCell className="max-w-40 whitespace-pre-wrap break-all text-[9px]">
                    {example.accidentId}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-[9px]">{example.column}</TableCell>
                  <TableCell className="max-w-48 whitespace-pre-wrap break-all text-[9px]">
                    <code>{example.rawValue}</code>
                  </TableCell>
                  <TableCell className="max-w-40 whitespace-pre-wrap break-all text-[9px]">
                    {example.sourceHeader}
                  </TableCell>
                  <TableCell className="min-w-48 whitespace-normal text-[9px]">
                    {example.message}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <p className="rounded-md border border-border bg-card px-3 py-2 text-[9px] text-muted-foreground">
          No timestamp issues for this column.
        </p>
      )}
    </div>
  )
}

function formatTransformedValue(value: string | number | boolean | null | undefined) {
  if (value === null) return "null"
  if (value === undefined) return "Not produced"
  return typeof value === "string" ? JSON.stringify(value) : String(value)
}

function TransformValueList({
  items,
}: {
  items: { label: string; value: string }[]
}) {
  return (
    <dl className="min-w-0 space-y-1">
      {items.map((item, index) => (
        <div key={`${item.label}-${index}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0 border-b border-border/60 pb-1 last:border-0">
          <dt className="break-all text-[9px] font-medium text-muted-foreground">{item.label}</dt>
          <dd className="break-all text-[9px] leading-relaxed text-foreground">
            <code className="whitespace-pre-wrap">{item.value}</code>
          </dd>
        </div>
      ))}
    </dl>
  )
}

function TransformIssueSummaryList({
  title,
  issues,
}: {
  title: string
  issues: TransformIssueSummary[]
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/10 p-3">
      <h4 className="text-[10px] font-semibold text-foreground">{title}</h4>
      {issues.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {issues.map((issue) => (
            <li key={issue.code} className="flex items-start justify-between gap-3 text-[9px] text-muted-foreground">
              <span>{issue.label}</span>
              <span className="shrink-0 font-medium tabular-nums text-foreground">
                {issue.count.toLocaleString("en-US")}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[9px] text-muted-foreground">None detected.</p>
      )}
    </div>
  )
}

function ColumnMappingPanel({
  mappings,
  onTargetChange,
}: {
  mappings: AccidentColumnMapping[]
  onTargetChange: (sourceIndex: number, targetColumn: AccidentTargetColumn | null) => void
}) {
  const mappedTargets = new Set(
    mappings.flatMap((mapping) => mapping.targetColumn ? [mapping.targetColumn] : []),
  )
  const missingRequired = accidentTargetSchema.filter(
    (target) => target.required && !mappedTargets.has(target.name),
  )
  const missingOptional = accidentTargetSchema.filter(
    (target) => !target.required && !mappedTargets.has(target.name),
  )
  const extraSourceCount = mappings.filter((mapping) => mapping.targetColumn === null).length
  const mappingRows = mappings.map((mapping, sourceIndex) => {
    const occupiedTargets = new Set(
      mappings.flatMap((entry, index) =>
        index !== sourceIndex && entry.targetColumn ? [entry.targetColumn] : [],
      ),
    )
    const suggestedTarget = mapping.suggestedTarget
    const status = mapping.targetColumn
      ? "Mapped"
      : suggestedTarget
        ? "Suggested"
        : "Unmapped"
    const badgeClass = mapping.targetColumn
      ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300"
      : suggestedTarget
        ? "border-amber-500/30 bg-amber-500/5 text-amber-800 dark:text-amber-300"
        : "border-border bg-muted/30 text-muted-foreground"

    return {
      mapping,
      sourceIndex,
      occupiedTargets,
      availableTargets: accidentTargetSchema.filter(
        (target) => !occupiedTargets.has(target.name),
      ),
      suggestedDefinition: accidentTargetSchema.find(
        (target) => target.name === suggestedTarget,
      ),
      status,
      badgeClass,
    }
  })

  return (
    <section aria-labelledby="column-mapping-title" className="mt-5 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div>
        <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
          Schema detection
        </p>
        <h3 id="column-mapping-title" className="mt-1 text-[13px] font-semibold text-foreground">
          Column mapping
        </h3>
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          Exact names are matched automatically. Suggested matches are not applied until confirmed.
        </p>
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          Schema Detection and Column Mapping are preparation before Transform, not an additional ETL stage.
          Transform and Load remain inactive.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <MappingSummary label="Source columns" value={mappings.length} />
        <MappingSummary label="Mapped" value={mappedTargets.size} />
        <MappingSummary
          label="Required missing"
          value={missingRequired.length}
          alert={missingRequired.length > 0}
        />
        <MappingSummary label="Optional targets unmapped" value={missingOptional.length} />
        <MappingSummary label="Unused source" value={extraSourceCount} />
      </div>

      {missingRequired.length > 0 && (
        <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[10px] text-foreground">
          Required missing: {missingRequired.map((target) => target.name).join(", ")}. Map
          {" "}accident_id before this dataset can proceed.
        </p>
      )}

      {missingOptional.length > 0 && (
        <details className="rounded-lg border border-border bg-muted/20 px-3 py-2">
          <summary className="cursor-pointer text-[10px] font-medium text-muted-foreground">
            Optional target columns not mapped ({missingOptional.length})
          </summary>
          <p className="mt-2 break-words text-[10px] leading-relaxed text-muted-foreground">
            {missingOptional.map((target) => target.name).join(", ")}
          </p>
        </details>
      )}

      <div className="hidden overflow-hidden rounded-lg border border-border lg:block">
        <Table className="table-fixed">
          <colgroup>
            <col className="w-[21%]" />
            <col className="w-[30%]" />
            <col className="w-[24%]" />
            <col className="w-[25%]" />
          </colgroup>
          <TableHeader>
            <TableRow>
              <TableHead>Source column</TableHead>
              <TableHead>Target column</TableHead>
              <TableHead>Target type</TableHead>
              <TableHead>Mapping status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {mappingRows.map((row) => (
              <TableRow key={`${row.mapping.sourceHeader}-${row.sourceIndex}`}>
                <TableCell className="break-all font-medium whitespace-normal">
                  {row.mapping.sourceHeader}
                </TableCell>
                <TableCell className="min-w-0">
                  <MappingTargetSelect
                    mapping={row.mapping}
                    sourceIndex={row.sourceIndex}
                    availableTargets={row.availableTargets}
                    onTargetChange={onTargetChange}
                  />
                </TableCell>
                <TableCell className="break-words text-[10px] whitespace-normal">
                  <MappingTargetType
                    mapping={row.mapping}
                    suggestedDefinition={row.suggestedDefinition}
                  />
                </TableCell>
                <TableCell className="min-w-0">
                  <MappingStatusActions
                    mapping={row.mapping}
                    sourceIndex={row.sourceIndex}
                    occupiedTargets={row.occupiedTargets}
                    status={row.status}
                    badgeClass={row.badgeClass}
                    onTargetChange={onTargetChange}
                  />
                </TableCell>
              </TableRow>
            ))}
            {mappings.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="h-16 text-center text-muted-foreground">
                  No source columns were detected.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <div className="space-y-3 lg:hidden">
        {mappingRows.map((row) => (
          <article
            key={`${row.mapping.sourceHeader}-${row.sourceIndex}`}
            className="rounded-lg border border-border bg-muted/10 p-3"
          >
            <div className="min-w-0">
              <p className="text-[9px] font-medium text-muted-foreground">Source column</p>
              <p className="mt-1 break-all text-[11px] font-semibold text-foreground">
                {row.mapping.sourceHeader}
              </p>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <p className="mb-1 text-[9px] font-medium text-muted-foreground">Target column</p>
                <MappingTargetSelect
                  mapping={row.mapping}
                  sourceIndex={row.sourceIndex}
                  availableTargets={row.availableTargets}
                  onTargetChange={onTargetChange}
                />
              </div>
              <div className="min-w-0">
                <p className="mb-1 text-[9px] font-medium text-muted-foreground">Target type</p>
                <p className="min-h-9 break-words rounded-lg border border-border bg-card px-3 py-2 text-[10px] text-foreground">
                  <MappingTargetType
                    mapping={row.mapping}
                    suggestedDefinition={row.suggestedDefinition}
                  />
                </p>
              </div>
            </div>
            <div className="mt-3 border-t border-border pt-3">
              <p className="mb-1 text-[9px] font-medium text-muted-foreground">Mapping status</p>
              <MappingStatusActions
                mapping={row.mapping}
                sourceIndex={row.sourceIndex}
                occupiedTargets={row.occupiedTargets}
                status={row.status}
                badgeClass={row.badgeClass}
                onTargetChange={onTargetChange}
              />
            </div>
          </article>
        ))}
        {mappings.length === 0 && (
          <p className="rounded-lg border border-border bg-muted/10 px-3 py-5 text-center text-[10px] text-muted-foreground">
            No source columns were detected.
          </p>
        )}
      </div>
      <p className="text-[10px] text-muted-foreground">
        Each target column can be assigned to only one source column. Unmapped source columns remain available for review.
      </p>
    </section>
  )
}

function MappingTargetSelect({
  mapping,
  sourceIndex,
  availableTargets,
  onTargetChange,
}: {
  mapping: AccidentColumnMapping
  sourceIndex: number
  availableTargets: (typeof accidentTargetSchema)[number][]
  onTargetChange: (sourceIndex: number, targetColumn: AccidentTargetColumn | null) => void
}) {
  return (
    <Select
      value={mapping.targetColumn}
      onValueChange={(value) => {
        onTargetChange(
          sourceIndex,
          value === null
            ? null
            : isAccidentTargetColumn(value)
              ? value
              : null,
        )
      }}
    >
      <SelectTrigger
        aria-label={`Target for ${mapping.sourceHeader}`}
        className="h-9 w-full min-w-0 rounded-lg text-[11px]"
      >
        <SelectValue placeholder="Not mapped" />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {availableTargets.map((target) => (
            <SelectItem key={target.name} value={target.name}>
              {target.name}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function MappingTargetType({
  mapping,
  suggestedDefinition,
}: {
  mapping: AccidentColumnMapping
  suggestedDefinition: (typeof accidentTargetSchema)[number] | undefined
}) {
  if (mapping.targetColumn) {
    return accidentTargetSchema.find((target) => target.name === mapping.targetColumn)?.postgresType
  }
  if (!suggestedDefinition) return <span className="text-muted-foreground">—</span>

  return (
    <>
      {suggestedDefinition.postgresType}
      <span className="ml-1 text-muted-foreground">(suggested)</span>
    </>
  )
}

function MappingStatusActions({
  mapping,
  sourceIndex,
  occupiedTargets,
  status,
  badgeClass,
  onTargetChange,
}: {
  mapping: AccidentColumnMapping
  sourceIndex: number
  occupiedTargets: Set<AccidentTargetColumn>
  status: string
  badgeClass: string
  onTargetChange: (sourceIndex: number, targetColumn: AccidentTargetColumn | null) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className={`inline-flex rounded-full border px-2 py-1 text-[9px] font-medium ${badgeClass}`}>
        {status}
      </span>
      {mapping.targetColumn && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Clear mapping for ${mapping.sourceHeader}`}
          onClick={() => onTargetChange(sourceIndex, null)}
        >
          Clear
        </Button>
      )}
      {!mapping.targetColumn && mapping.suggestedTarget && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={occupiedTargets.has(mapping.suggestedTarget)}
          onClick={() => onTargetChange(sourceIndex, mapping.suggestedTarget)}
        >
          Use {mapping.suggestedTarget}
        </Button>
      )}
    </div>
  )
}

function MappingSummary({
  label,
  value,
  alert = false,
}: {
  label: string
  value: number
  alert?: boolean
}) {
  return (
    <div className={`rounded-lg border px-3 py-2.5 ${alert ? "border-amber-500/30 bg-amber-500/5" : "border-border bg-muted/20"}`}>
      <p className="text-[9px] font-medium text-muted-foreground">{label}</p>
      <p className={`mt-1 text-[13px] font-semibold tabular-nums ${alert ? "text-amber-800 dark:text-amber-300" : "text-foreground"}`}>
        {value.toLocaleString("en-US")}
      </p>
    </div>
  )
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function CsvExtractResult({
  file,
}: {
  file: Extract<ExtractionState, { status: "success" }>
}) {
  const previewRows = file.data.rows.slice(0, 10)
  const dataRowLabel = file.data.dataRowCount === 1 ? "row" : "rows"

  return (
    <div className="mt-5 space-y-4">
      <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-4 py-3 text-[11px] text-foreground">
        <Check aria-hidden="true" className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span className="font-semibold">Extract succeeded</span>
        <span className="text-muted-foreground">· {file.data.dataRowCount.toLocaleString("en-US")} data {dataRowLabel} ready in browser state</span>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        {[
          { label: "Data rows", value: file.data.dataRowCount.toLocaleString("en-US") },
          { label: "Columns", value: file.data.columnCount.toLocaleString("en-US") },
          { label: "File size", value: formatFileSize(file.fileSize) },
        ].map((item) => (
          <div key={item.label} className="rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">{item.label}</p>
            <p className="mt-1 text-[12px] font-semibold tabular-nums text-foreground">{item.value}</p>
          </div>
        ))}
      </div>

      <div>
        <p className="mb-2 text-[10px] font-semibold text-foreground">Column names</p>
        <ul className="flex flex-wrap gap-1.5" aria-label="CSV column names">
          {file.data.headers.map((header, index) => (
            <li
              key={`${header}-${index}`}
              title={header}
              className="max-w-full break-all rounded-md border border-border bg-card px-2 py-1 text-[10px] text-muted-foreground"
            >
              {header}
            </li>
          ))}
        </ul>
      </div>

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-semibold text-foreground">Data preview</p>
          <p className="text-[10px] text-muted-foreground">
            Showing {previewRows.length} of {file.data.dataRowCount.toLocaleString("en-US")} {dataRowLabel}
          </p>
        </div>
        <div className="max-w-full overflow-x-auto rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-12">#</TableHead>
                {file.data.headers.map((header, index) => (
                  <TableHead key={`${header}-${index}`} title={header}>{header}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {previewRows.length > 0 ? previewRows.map((row, rowIndex) => (
                <TableRow key={rowIndex}>
                  <TableCell className="text-muted-foreground">{rowIndex + 1}</TableCell>
                  {row.map((value, columnIndex) => (
                    <TableCell
                      key={columnIndex}
                      title={value}
                      className="max-w-64 whitespace-pre-wrap break-words align-top"
                    >
                      {value}
                    </TableCell>
                  ))}
                </TableRow>
              )) : (
                <TableRow>
                  <TableCell colSpan={file.data.columnCount + 1} className="h-16 text-center text-muted-foreground">
                    The CSV contains a header but no data rows.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  )
}

function ManualEntryPanel({
  values,
  issues,
  error,
  result,
  saving,
  approvalBusy,
  approvalAcknowledged,
  approvalError,
  onChange,
  onSubmit,
  onClear,
  onApprovalAcknowledgedChange,
  onApproveServerJob,
}: {
  values: ManualInputValues
  issues: ManualInputIssue[]
  error: string | null
  result: { jobId: string; status: string; warningRows: number; invalidRows: number } | null
  saving: boolean
  approvalBusy: boolean
  approvalAcknowledged: boolean
  approvalError: string | null
  onChange: (field: keyof ManualInputValues, value: string) => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  onClear: () => void
  onApprovalAcknowledgedChange: (acknowledged: boolean) => void
  onApproveServerJob: () => void
}) {
  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
        <p className="text-[11px] font-medium text-foreground">Single-record entry</p>
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          Enter one accident record. Calendar fields and duration are derived on the server from the timestamps; unsupported classifications remain empty. The validated record is saved to provisional staging for review.
        </p>
      </div>
      <form className="space-y-5" onSubmit={onSubmit}>
        {manualFieldGroups.map((group) => (
          <fieldset key={group.title} className="rounded-xl border border-border p-4">
            <legend className="px-1 text-[11px] font-semibold text-foreground">{group.title}</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {group.fields.map((field) => (
                <div key={field.id} className="space-y-1.5">
                  <label htmlFor={field.id} className="text-[10px] font-medium text-muted-foreground">
                    {field.label}{field.required ? " *" : ""}
                  </label>
                  <Input
                    id={field.id}
                    name={field.name}
                    type={field.type ?? "text"}
                    placeholder={field.placeholder}
                    value={values[field.name]}
                    required={field.required}
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    maxLength={field.maxLength}
                    aria-invalid={issues.some((issue) => issue.field === field.name)}
                    aria-describedby={issues.some((issue) => issue.field === field.name) ? `${field.id}-error` : undefined}
                    onChange={(event) => onChange(field.name, event.target.value)}
                    className="h-10 rounded-lg text-xs"
                  />
                  {issues.filter((issue) => issue.field === field.name).map((issue, index) => (
                    <p id={`${field.id}-error`} key={`${field.id}-${index}`} className="text-xs text-destructive">{issue.message}</p>
                  ))}
                </div>
              ))}
            </div>
          </fieldset>
        ))}
        {issues.some((issue) => !issue.field) ? (
          <p className="text-xs text-destructive sm:col-span-2" role="alert">{issues.find((issue) => !issue.field)?.message}</p>
        ) : null}
        {error ? <p className="text-xs text-destructive sm:col-span-2" role="alert">{error}</p> : null}
        {result ? (
          <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs sm:col-span-2" role="status">
            <p className="font-medium">Manual record saved for review.</p>
            <p className="mt-1 text-muted-foreground">Job ID: <span className="font-mono">{result.jobId}</span></p>
            <p className="text-muted-foreground">Status: {result.status}</p>
            <p className="text-muted-foreground">Warning rows: {result.warningRows.toLocaleString("en-US")}</p>
            <p className="text-muted-foreground">Invalid rows: {result.invalidRows.toLocaleString("en-US")}</p>
            {result.status === "review_required" ? (
              <div className="mt-3 space-y-2 border-t border-border pt-3">
                <p className="font-semibold text-foreground">Server approval</p>
                {result.warningRows > 0 && (
                  <label className="flex items-start gap-2 text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={approvalAcknowledged}
                      disabled={approvalBusy}
                      onChange={(event) => onApprovalAcknowledgedChange(event.currentTarget.checked)}
                      className="mt-0.5 size-3.5 shrink-0 accent-primary"
                    />
                    <span>I reviewed and acknowledge the {result.warningRows} warning row(s).</span>
                  </label>
                )}
                {approvalError && <p role="alert" className="text-destructive">{approvalError}</p>}
                <Button
                  type="button"
                  size="sm"
                  disabled={approvalBusy || (result.warningRows > 0 && !approvalAcknowledged)}
                  onClick={onApproveServerJob}
                >
                  {approvalBusy ? "Approving server job…" : "Approve server job"}
                </Button>
                <p className="text-muted-foreground">
                  Approval marks this job ready for a later step. It does not load data into public.accidents.
                </p>
              </div>
            ) : result.status === "ready" ? (
              <p className="mt-2 text-emerald-700 dark:text-emerald-300">
                Server approval is recorded. The job is ready for a later step; production data has not been changed.
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-col justify-end gap-2 sm:col-span-2 sm:flex-row">
          <Button type="button" variant="outline" size="sm" disabled={saving || approvalBusy} onClick={onClear}>
            Clear form
          </Button>
          <Button type="submit" size="sm" disabled={saving || result !== null}>
            {saving ? "Saving…" : "Save record"}
          </Button>
        </div>
      </form>
    </div>
  )
}

export function EtlDataManagement() {
  const [method, setMethod] = useState<EtlMethod>("replace")
  const [appendStageIndex, setAppendStageIndex] = useState(0)
  const [replaceStageIndex, setReplaceStageIndex] = useState(0)
  const [extraction, setExtraction] = useState<ExtractionState | null>(null)
  const [columnMappings, setColumnMappings] = useState<AccidentColumnMapping[]>([])
  const [transformResult, setTransformResult] = useState<AccidentTransformResult | null>(null)
  const [isTransforming, setIsTransforming] = useState(false)
  const [transformProgress, setTransformProgress] = useState<{ processed: number; total: number } | null>(null)
  const [transformError, setTransformError] = useState<string | null>(null)
  const [reviewAnalysisState, setReviewAnalysisState] = useState<ReviewAnalysisState>({ status: "idle" })
  const [reviewReportReviewed, setReviewReportReviewed] = useState(false)
  const [reviewApproved, setReviewApproved] = useState(false)
  const [filePickerKey, setFilePickerKey] = useState(0)
  const [manualValues, setManualValues] = useState<ManualInputValues>(emptyManualInput)
  const [manualIssues, setManualIssues] = useState<ManualInputIssue[]>([])
  const [manualError, setManualError] = useState<string | null>(null)
  const [manualSaving, setManualSaving] = useState(false)
  const [manualResult, setManualResult] = useState<{
    jobId: string
    status: string
    warningRows: number
    invalidRows: number
  } | null>(null)
  const [manualApprovalAcknowledged, setManualApprovalAcknowledged] = useState(false)
  const [manualApprovalBusy, setManualApprovalBusy] = useState(false)
  const [manualApprovalError, setManualApprovalError] = useState<string | null>(null)
  const extractionRequestId = useRef(0)
  const transformRequestId = useRef(0)
  const manualSubmitActive = useRef(false)
  const manualApprovalActive = useRef(false)

  function changeManualValue(field: keyof ManualInputValues, value: string) {
    setManualValues((current) => ({ ...current, [field]: value }))
    setManualIssues((current) => current.filter((issue) => issue.field !== field))
    setManualError(null)
  }

  async function submitManualInput(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (manualSubmitActive.current || manualResult) return
    manualSubmitActive.current = true
    setManualSaving(true)
    setManualIssues([])
    setManualError(null)
    try {
      const validation = validateManualInput(manualValues)
      if (!validation.ok) {
        setManualIssues(validation.issues)
        return
      }

      const response = await fetch("/api/etl/manual/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(manualValues),
      })
      const body: unknown = await response.json().catch(() => null)
      if (!response.ok) {
        if (typeof body === "object" && body !== null && "issues" in body && Array.isArray(body.issues)) {
          const safeIssues = body.issues.filter((issue): issue is ManualInputIssue =>
            typeof issue === "object" && issue !== null && "message" in issue && typeof issue.message === "string",
          )
          if (safeIssues.length > 0) setManualIssues(safeIssues)
        }
        const message = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
          ? body.error
          : "Unable to save the manual record. Try again."
        setManualError(message)
        return
      }
      if (typeof body !== "object" || body === null || !("job_id" in body) || typeof body.job_id !== "string" ||
          !("status" in body) || body.status !== "review_required" || !("method" in body) || body.method !== "manual" ||
          !("warning_rows" in body) || typeof body.warning_rows !== "number" || !Number.isSafeInteger(body.warning_rows) || body.warning_rows < 0 ||
          !("invalid_rows" in body) || body.invalid_rows !== 0) {
        setManualError("The server returned an unexpected response. Check ETL jobs before retrying.")
        return
      }
      setManualResult({ jobId: body.job_id, status: body.status, warningRows: body.warning_rows, invalidRows: 0 })
      setManualApprovalAcknowledged(false)
      setManualApprovalError(null)
    } catch {
      setManualError("The request could not be completed. Check your connection and try again.")
    } finally {
      manualSubmitActive.current = false
      setManualSaving(false)
    }
  }

  async function approveManualJob() {
    if (!manualResult || manualResult.status !== "review_required" || manualApprovalActive.current) return
    manualApprovalActive.current = true
    setManualApprovalBusy(true)
    setManualApprovalError(null)
    try {
      const result = await approveServerEtlJob(manualResult.jobId, manualApprovalAcknowledged)
      if (result.method !== "manual" || result.jobId.toLowerCase() !== manualResult.jobId.toLowerCase()) {
        throw new Error("The approval response did not match this Manual Input job.")
      }
      setManualResult((current) => current && current.jobId === manualResult.jobId
        ? { ...current, status: "ready" }
        : current)
    } catch (failure) {
      setManualApprovalError(failure instanceof Error ? failure.message : "Unable to approve the Manual Input job.")
    } finally {
      manualApprovalActive.current = false
      setManualApprovalBusy(false)
    }
  }

  function clearManualInput() {
    if (manualApprovalActive.current) return
    setManualValues(emptyManualInput)
    setManualIssues([])
    setManualError(null)
    setManualResult(null)
    setManualApprovalAcknowledged(false)
    setManualApprovalError(null)
  }

  useEffect(() => {
    let cancelled = false

    if (!transformResult) {
      setReviewAnalysisState({ status: "idle" })
      return () => {
        cancelled = true
      }
    }

    const total = Math.max(transformResult.originalRows.length, transformResult.transformedRows.length) +
      transformResult.validationErrors.length +
      transformResult.validationWarnings.length +
      transformResult.normalizations.length
    setReviewAnalysisState({ status: "running", processed: 0, total })
    setReviewReportReviewed(false)
    setReviewApproved(false)

    void analyzeAccidentTransformForReview(transformResult, {
      onProgress: (processed, workTotal) => {
        if (!cancelled) {
          setReviewAnalysisState({ status: "running", processed, total: workTotal })
        }
      },
      shouldCancel: () => cancelled,
    })
      .then((analysis) => {
        if (!cancelled && analysis) setReviewAnalysisState({ status: "ready", analysis })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "Unexpected local Review failure."
          setReviewAnalysisState({ status: "error", message })
        }
      })

    return () => {
      cancelled = true
    }
  }, [transformResult])

  function invalidateTransform() {
    transformRequestId.current += 1
    setTransformResult(null)
    setIsTransforming(false)
    setTransformProgress(null)
    setTransformError(null)
    setReviewAnalysisState({ status: "idle" })
    setReviewReportReviewed(false)
    setReviewApproved(false)
  }

  function selectMethod(nextMethod: EtlMethod) {
    if (nextMethod === method) return
    extractionRequestId.current += 1
    invalidateTransform()
    setMethod(nextMethod)
    setExtraction(null)
    setColumnMappings([])
    setFilePickerKey((current) => current + 1)
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const file = input.files?.[0]
    input.value = ""
    if (!file) return

    const requestId = ++extractionRequestId.current
    invalidateTransform()
    setExtraction({ status: "reading", fileName: file.name, fileSize: file.size })
    setColumnMappings([])

    void extractCsvFile(file)
      .then((data) => {
        if (extractionRequestId.current === requestId) {
          setExtraction({ status: "success", fileName: file.name, fileSize: file.size, data })
          setColumnMappings(detectAccidentColumnMappings(data.headers))
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Unable to process the CSV file."
        if (extractionRequestId.current === requestId) {
          setExtraction({ status: "error", fileName: file.name, fileSize: file.size, message })
          setColumnMappings([])
        }
      })
  }

  function clearExtractedFile() {
    extractionRequestId.current += 1
    invalidateTransform()
    setExtraction(null)
    setColumnMappings([])
    setFilePickerKey((current) => current + 1)
  }

  function changeColumnMapping(
    sourceIndex: number,
    targetColumn: AccidentTargetColumn | null,
  ) {
    invalidateTransform()
    setColumnMappings((current) => {
      if (!current[sourceIndex]) return current
      if (
        targetColumn &&
        current.some((mapping, index) => index !== sourceIndex && mapping.targetColumn === targetColumn)
      ) {
        return current
      }

      return current.map((mapping, index) =>
        index === sourceIndex ? { ...mapping, targetColumn } : mapping,
      )
    })
  }

  function runTransform() {
    if (
      method === "manual" ||
      extraction?.status !== "success" ||
      !columnMappings.some((mapping) => mapping.targetColumn === "accident_id") ||
      isTransforming
    ) {
      return
    }

    const requestId = ++transformRequestId.current
    setTransformResult(null)
    setTransformError(null)
    setReviewAnalysisState({ status: "idle" })
    setReviewReportReviewed(false)
    setReviewApproved(false)
    setIsTransforming(true)
    setTransformProgress({ processed: 0, total: extraction.data.rows.length })

    void transformAccidentCsv(extraction.data, columnMappings, {
      onProgress: (processed, total) => {
        if (transformRequestId.current === requestId) {
          setTransformProgress({ processed, total })
        }
      },
      shouldCancel: () => transformRequestId.current !== requestId,
    })
      .then((result) => {
        if (transformRequestId.current === requestId && result) {
          setTransformResult(result)
        }
      })
      .catch((error: unknown) => {
        if (transformRequestId.current === requestId) {
          const message = error instanceof Error ? error.message : "Unexpected transform failure."
          setTransformError(message)
        }
      })
      .finally(() => {
        if (transformRequestId.current === requestId) {
          setIsTransforming(false)
          setTransformProgress(null)
        }
      })
  }

  function handleReviewReportReviewedChange(reviewed: boolean) {
    setReviewReportReviewed(reviewed)
    if (!reviewed) setReviewApproved(false)
  }

  function approveLocalReview() {
    if (reviewAnalysisState.status !== "ready" || !reviewReportReviewed) return
    const { analysis } = reviewAnalysisState
    if (
      analysis.recordsWithHardBlockers > 0 ||
      analysis.requiredMappingMissing.length > 0 ||
      analysis.integrityIssues.length > 0
    ) {
      return
    }
    setReviewApproved(true)
  }

  const canTransform = method !== "manual" &&
    extraction?.status === "success" &&
    columnMappings.some((mapping) => mapping.targetColumn === "accident_id")
  const isServerUploadMethod = method === "append" || method === "replace"
  const methodLabel = method === "replace" ? "Replace" : "Append"
  const uploadStageIndex = method === "replace" ? replaceStageIndex : appendStageIndex
  const currentStageIndex = isServerUploadMethod
    ? uploadStageIndex
    : method !== "manual" && transformResult
      ? 3
      : method !== "manual" && extraction?.status === "success"
        ? 2
        : method !== "manual" && extraction
          ? 1
          : 0
  const stageDescription = isServerUploadMethod
    ? uploadStageIndex === 3
      ? `The ${methodLabel} job is in review_required status. Batches remain provisional and have not been finalized.`
      : uploadStageIndex === 2
        ? `${methodLabel} mapping and processing are running on the server; production data is unchanged.`
        : uploadStageIndex === 1
          ? "The file upload is complete; the server is verifying the CSV and preparing the ETL job."
          : `Choose a CSV to upload for ${methodLabel.toLowerCase()}.`
    : method === "manual"
      ? manualResult
          ? manualResult.status === "ready"
            ? "Manual Input server approval is complete. The job is ready for a later step; production data is unchanged."
            : `Manual record saved to provisional staging with status ${manualResult.status}.`
        : "Manual Input validates one record and saves it to provisional staging for review."
    : isTransforming
      ? "Transform is running locally. Review will start when Transform completes; Load remains inactive."
      : transformResult
        ? reviewApproved
          ? "Review passed locally. Load remains unavailable and no data has been sent."
          : `Transform complete: ${transformResult.summary.successfulRecords.toLocaleString("en-US")} of ${transformResult.summary.totalRecords.toLocaleString("en-US")} records have no errors. Review is available locally; Load remains inactive.`
        : transformError
          ? "Transform failed. Check the error details and run Transform again."
    : extraction?.status === "reading"
      ? "The selected CSV is being read and parsed locally in this browser."
      : extraction?.status === "success"
        ? canTransform
          ? "Extract and required mapping are ready. Run Transform locally; Review and Load remain inactive."
          : "Extract is complete. Map the required accident_id column before Transform can run."
        : extraction?.status === "error"
          ? "Extract failed. Choose another CSV or clear the current selection; later stages remain inactive."
          : "Upload is the current stage. Files are not sent to Supabase."

  return (
    <div className="flex flex-col gap-4">
      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-2 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            Data operations
          </p>
          <CardTitle className="mt-1 text-[18px] font-semibold tracking-tight text-card-foreground">
            ETL Data Management
          </CardTitle>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Prepare accident data for review through a controlled extract, transform, and load workflow.
          </p>
        </CardHeader>
        <CardContent className="px-5 pb-5 sm:px-6">
          <div className="flex items-start gap-3 rounded-xl border border-primary/15 bg-primary/5 p-3.5">
            <Database aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold text-foreground">
                Current dataset snapshot
              </p>
              <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                {`Dashboard coverage: ${dashboardMetrics.period} · ${dashboardMetrics.datasetColumns} tracked fields. Record totals are not available in the current dashboard summary.`}
              </p>
            </div>
            <span className="shrink-0 rounded-full border border-border bg-card px-2 py-1 text-[9px] font-medium text-muted-foreground">
              Read-only
            </span>
          </div>
        </CardContent>
      </Card>

      <EtlExistingJobReview />

      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            Workflow
          </p>
          <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
            ETL Stages
          </CardTitle>
        </CardHeader>
        <CardContent className="px-5 pb-5 sm:px-6">
          <ol
            aria-label="ETL workflow stages"
            className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          >
            {stages.map((stage, index) => {
              const stageLabel = stage
              const isCurrent = index === currentStageIndex
              const isCompleted = isServerUploadMethod
                ? index < uploadStageIndex
                : index === 0
                  ? extraction !== null
                  : index === 1
                    ? extraction?.status === "success"
                    : index === 2
                      ? transformResult !== null
                      : index === 3
                        ? reviewApproved
                        : false
              const isFailed = !isServerUploadMethod && (
                (isCurrent && extraction?.status === "error") ||
                (index === 2 && Boolean(transformError))
              )
              const StageIcon = isCompleted ? Check : Circle
              return (
                <li
                  key={stage}
                  aria-current={isCurrent ? "step" : undefined}
                  className={`flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2.5 text-[10px] font-medium ${
                    isFailed
                      ? "border-destructive/30 bg-destructive/5 text-destructive"
                      : isCurrent || isCompleted
                        ? "border-primary/30 bg-primary/5 text-foreground"
                        : "border-border bg-muted/20 text-muted-foreground"
                  }`}
                >
                  <StageIcon
                    aria-hidden="true"
                    className={`size-3.5 shrink-0 ${isFailed ? "text-destructive" : isCurrent || isCompleted ? "text-primary" : ""}`}
                  />
                  <span className="shrink-0 text-muted-foreground">{index + 1}.</span>
                  <span className="min-w-0 break-words">{stageLabel}</span>
                  {index < stages.length - 1 && (
                    <ArrowRight aria-hidden="true" className="ml-auto hidden size-3 text-border sm:block" />
                  )}
                </li>
              )
            })}
          </ol>
          <p className="mt-3 text-[10px] text-muted-foreground">
            {stageDescription}
          </p>
        </CardContent>
      </Card>

      <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            Import method
          </p>
          <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
            Choose Import Method
          </CardTitle>
        </CardHeader>
        <CardContent className="px-5 pb-5 sm:px-6">
          <div
            role="group"
            aria-label="ETL method"
            className="grid gap-2 md:grid-cols-3"
          >
            {methods.map(({ id, title, description, icon: Icon }) => {
              const selected = method === id
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => selectMethod(id)}
                  className={`flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                    selected
                      ? "border-primary/40 bg-primary/5"
                      : "border-border bg-card hover:bg-muted/40"
                  }`}
                >
                  <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${
                    selected ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"
                  }`}>
                    <Icon aria-hidden="true" className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11px] font-semibold text-foreground">{title}</span>
                    <span className="mt-1 block text-[10px] leading-relaxed text-muted-foreground">
                      {description}
                    </span>
                  </span>
                  {selected && <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />}
                </button>
              )
            })}
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
        <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            {method === "manual" ? "Manual Input" : "CSV Source"}
          </p>
          <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
            {method === "replace"
              ? "Replace dataset"
              : method === "append"
                ? "Records to Append"
                : "Enter One Record"}
          </CardTitle>
        </CardHeader>
        <CardContent className="px-5 pb-5 sm:px-6">
          <div hidden={method !== "append"}>
            <EtlAppendUpload onStageChange={setAppendStageIndex} />
          </div>
          <div hidden={method !== "replace"}>
            <EtlReplaceUpload onStageChange={setReplaceStageIndex} />
          </div>
          {method === "manual" ? (
            <ManualEntryPanel
              values={manualValues}
              issues={manualIssues}
              error={manualError}
              result={manualResult}
              saving={manualSaving}
              approvalBusy={manualApprovalBusy}
              approvalAcknowledged={manualApprovalAcknowledged}
              approvalError={manualApprovalError}
              onChange={changeManualValue}
              onSubmit={submitManualInput}
              onClear={clearManualInput}
              onApprovalAcknowledgedChange={setManualApprovalAcknowledged}
              onApproveServerJob={() => void approveManualJob()}
            />
          ) : null}

          <div hidden aria-hidden="true">
            <CsvUploadPanel
              method="replace"
              extraction={extraction}
              columnMappings={columnMappings}
              transformResult={transformResult}
              isTransforming={isTransforming}
              transformProgress={transformProgress}
              transformError={transformError}
              reviewAnalysisState={reviewAnalysisState}
              reportReviewed={reviewReportReviewed}
              reviewApproved={reviewApproved}
              filePickerKey={filePickerKey}
              onFileChange={handleFileChange}
              onClear={clearExtractedFile}
              onTargetChange={changeColumnMapping}
              onRunTransform={runTransform}
              onReportReviewedChange={handleReviewReportReviewedChange}
              onApproveReview={approveLocalReview}
            />
          </div>

          <div className="mt-4 flex items-start gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-3">
            <LockKeyhole aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              {method === "append"
                ? "Append uses private Storage and server-side streaming to provisional staging. Production data has not been finalized."
                : method === "replace"
                  ? "Replace uses private Storage and server-side validation and streaming to provisional staging. Production data has not been finalized."
                  : "Manual Input saves one validated record to provisional ETL staging for review. Production data is unchanged."}
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
