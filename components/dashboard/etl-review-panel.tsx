"use client"

import { useMemo, useState, type ReactNode } from "react"
import { Check, ChevronLeft, ChevronRight, Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { AccidentTransformResult } from "@/lib/accident-transform"
import {
  createReviewSummaryReport,
  createTimestampRoundingAuditCsv,
  getReviewRecordStatistics,
  getReviewPage,
  reviewRecordFlags,
  type ReviewAnalysis,
  type ReviewAnalysisState,
  type ReviewRecordFilter,
} from "@/lib/etl-review"
import type { TransformedAccidentRecord } from "@/lib/accident-transform"

type EtlReviewPanelProps = {
  result: AccidentTransformResult | null
  sourceFileName: string | null
  method: "replace" | "append"
  isTransforming: boolean
  analysisState: ReviewAnalysisState
  reportReviewed: boolean
  reviewApproved: boolean
  onReportReviewedChange: (reviewed: boolean) => void
  onApproveReview: () => void
}

const reviewFilters: { id: ReviewRecordFilter; label: string }[] = [
  { id: "all", label: "All records" },
  { id: "valid", label: "Valid records" },
  { id: "errors", label: "With errors" },
  { id: "warnings", label: "With warnings" },
  { id: "rounded", label: "Normalized timestamps" },
  { id: "duplicates", label: "Duplicate records" },
]

function formatNumber(value: number) {
  return value.toLocaleString("en-US")
}

function getStatusText(flags: number) {
  if ((flags & reviewRecordFlags.structureIssue) !== 0) return "Structure issue"
  if ((flags & reviewRecordFlags.error) !== 0) return "Error"
  if ((flags & reviewRecordFlags.missingAccidentId) !== 0) return "Missing accident_id"
  if ((flags & reviewRecordFlags.duplicateId) !== 0) return "Duplicate ID"
  if ((flags & reviewRecordFlags.warning) !== 0) return "Warning"
  if ((flags & reviewRecordFlags.timestampRounded) !== 0) return "Valid · normalized"
  return "Valid"
}

function getStatusClass(flags: number) {
  if ((flags & (reviewRecordFlags.error | reviewRecordFlags.structureIssue | reviewRecordFlags.missingAccidentId)) !== 0) {
    return "text-destructive"
  }
  if ((flags & (reviewRecordFlags.warning | reviewRecordFlags.duplicateId)) !== 0) {
    return "text-amber-800 dark:text-amber-300"
  }
  return "text-foreground"
}

function getIssueSummary(record: TransformedAccidentRecord) {
  const firstError = record.errors[0]
  const firstWarning = record.warnings[0]
  return [
    ...(firstError
      ? [`Error: ${firstError.column} — ${firstError.message}${record.errors.length > 1 ? ` (+${record.errors.length - 1} more)` : ""}`]
      : []),
    ...(firstWarning
      ? [`Warning: ${firstWarning.column} — ${firstWarning.message}${record.warnings.length > 1 ? ` (+${record.warnings.length - 1} more)` : ""}`]
      : []),
  ]
}

function ReviewMetric({
  label,
  value,
  alert = false,
}: {
  label: string
  value: string | number
  alert?: boolean
}) {
  return (
    <div className={`rounded-lg border px-3 py-2.5 ${alert ? "border-destructive/25 bg-destructive/5" : "border-border bg-muted/10"}`}>
      <p className="text-[9px] leading-relaxed text-muted-foreground">{label}</p>
      <p className={`mt-1 text-[14px] font-semibold tabular-nums ${alert ? "text-destructive" : "text-foreground"}`}>
        {typeof value === "number" ? formatNumber(value) : value}
      </p>
    </div>
  )
}

function downloadTextFile(fileName: string, mimeType: string, content: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function makeExportBaseName(sourceFileName: string | null) {
  const baseName = (sourceFileName ?? "etl-review")
    .replace(/\.csv$/i, "")
    .replace(/[^a-z0-9._-]+/gi, "_")
    .replace(/^_+|_+$/g, "")
  return baseName || "etl-review"
}

function ReviewResults({
  result,
  sourceFileName,
  method,
  analysis,
  reportReviewed,
  reviewApproved,
  onReportReviewedChange,
  onApproveReview,
}: Omit<EtlReviewPanelProps, "result" | "isTransforming" | "analysisState"> & {
  result: AccidentTransformResult
  analysis: ReviewAnalysis
}) {
  const [filter, setFilter] = useState<ReviewRecordFilter>("all")
  const [pageNumber, setPageNumber] = useState(1)
  const page = useMemo(
    () => getReviewPage(result, analysis, filter, pageNumber),
    [result, analysis, filter, pageNumber],
  )
  const hasHardBlockers =
    analysis.recordsWithHardBlockers > 0 ||
    analysis.requiredMappingMissing.length > 0 ||
    analysis.integrityIssues.length > 0
  const warningsReviewed = analysis.recordsWithWarnings === 0 || reportReviewed
  const canApprove = !hasHardBlockers && warningsReviewed && reportReviewed
  const isLocallyApproved = reviewApproved && canApprove
  const recordStatistics = getReviewRecordStatistics(analysis, reportReviewed)
  const reviewStatus = hasHardBlockers
    ? "Not eligible"
    : isLocallyApproved
      ? "Review passed locally"
      : "Review needs attention"
  const statusClass = hasHardBlockers
    ? "border-destructive/30 bg-destructive/5 text-destructive"
    : isLocallyApproved
      ? "border-emerald-600/25 bg-emerald-600/5 text-emerald-800 dark:text-emerald-200"
      : "border-amber-600/25 bg-amber-500/5 text-amber-900 dark:text-amber-200"
  const exportBaseName = makeExportBaseName(sourceFileName)

  function downloadSummary() {
    const report = createReviewSummaryReport({
      sourceFileName: sourceFileName ?? "Unavailable",
      method,
      analysis,
      reportReviewed,
      reviewApproved: isLocallyApproved,
    })
    downloadTextFile(
      `${exportBaseName}-review-summary.json`,
      "application/json;charset=utf-8",
      `${JSON.stringify(report, null, 2)}\n`,
    )
  }

  function downloadTimestampAudit() {
    downloadTextFile(
      `${exportBaseName}-timestamp-rounding-audit.csv`,
      "text/csv;charset=utf-8",
      createTimestampRoundingAuditCsv(result),
    )
  }

  return (
    <div className="space-y-4">
      <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-[10px] ${statusClass}`}>
        <span className="font-semibold">{reviewStatus}</span>
        <span>
          Checks run locally against this file only. Review approval does not enable Load.
        </span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-border bg-muted/10 p-3">
          <h5 className="text-[10px] font-semibold text-foreground">Review source</h5>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[9px]">
            <dt className="text-muted-foreground">File</dt>
            <dd className="break-all font-medium text-foreground">{sourceFileName ?? "Unavailable"}</dd>
            <dt className="text-muted-foreground">Import method</dt>
            <dd className="font-medium text-foreground">{method === "replace" ? "Replace" : "Append"}</dd>
            <dt className="text-muted-foreground">Target schema</dt>
            <dd className="font-medium text-foreground">
              public.accidents · {analysis.mappedTargetColumnCount}/{analysis.targetColumnCount} columns mapped
            </dd>
          </dl>
        </div>
        <div className="rounded-lg border border-border bg-muted/10 p-3">
          <h5 className="text-[10px] font-semibold text-foreground">Data quality checks</h5>
          <ul className="mt-2 space-y-1.5 text-[9px]">
            <QualityCheck
              label="Required target mapping"
              passed={analysis.requiredMappingMissing.length === 0}
              detail={analysis.requiredMappingMissing.length > 0
                ? `Missing: ${analysis.requiredMappingMissing.join(", ")}`
                : "accident_id is mapped"}
            />
            <QualityCheck
              label="Mapped target columns"
              passed={analysis.mappedTargetColumnCount === analysis.targetColumnCount}
              detail={`${analysis.mappedTargetColumnCount}/${analysis.targetColumnCount} mapped; ${analysis.missingOptionalTargetColumns.length} optional unmapped`}
            />
            <QualityCheck
              label="Record structure"
              passed={analysis.recordsWithStructureIssues === 0 && analysis.integrityIssues.length === 0}
              detail={`${formatNumber(analysis.recordsWithStructureIssues)} records with structure issues`}
            />
            <QualityCheck
              label="Unconverted values"
              passed={analysis.errorIssueCount === 0}
              detail={`${formatNumber(analysis.errorIssueCount)} Transform errors`}
            />
            <QualityCheck
              label="Warnings"
              passed={analysis.recordsWithWarnings === 0 || reportReviewed}
              detail={analysis.recordsWithWarnings === 0
                ? "No warning records"
                : reportReviewed
                  ? `${formatNumber(analysis.recordsWithWarnings)} records reviewed`
                  : `${formatNumber(analysis.recordsWithWarnings)} records require review`}
            />
          </ul>
          {analysis.missingOptionalTargetColumns.length > 0 ? (
            <details className="mt-2 rounded-md border border-border bg-card px-2.5 py-2">
              <summary className="cursor-pointer text-[9px] font-medium text-foreground">
                  Missing optional target columns ({analysis.missingOptionalTargetColumns.length})
              </summary>
              <p className="mt-1.5 text-[8px] leading-relaxed text-muted-foreground">
                  These optional columns are not mapped; this is shown as incomplete schema coverage, not as a required-mapping failure.
              </p>
              <ul className="mt-1.5 grid gap-x-3 gap-y-1 text-[8px] text-muted-foreground sm:grid-cols-2">
                  {analysis.missingOptionalTargetColumns.map((column) => (
                    <li key={column} className="break-all">{column}</li>
                  ))}
              </ul>
            </details>
          ) : (
            <p className="mt-2 text-[8px] text-muted-foreground">
              All optional target columns are mapped.
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
        <ReviewMetric label="Total source records" value={analysis.totalSourceRecords} />
        <ReviewMetric label="Transformed records" value={analysis.totalTransformedRecords} />
        <ReviewMetric label="Records with errors" value={analysis.recordsWithErrors} alert={analysis.recordsWithErrors > 0} />
        <ReviewMetric label="Records with warnings" value={analysis.recordsWithWarnings} alert={analysis.recordsWithWarnings > 0} />
        <ReviewMetric
          label="Timestamps normalized to microsecond precision"
          value={analysis.totalNormalizedTimestamps}
        />
        <ReviewMetric label="Duplicate accident_id values" value={analysis.duplicateIdCount} alert={analysis.duplicateIdCount > 0} />
        <ReviewMetric label="Unique accident_id values" value={analysis.uniqueAccidentIds} />
        <ReviewMetric label="Additional duplicate records" value={analysis.duplicateRecordCountExtra} />
      </div>

      <section aria-labelledby="review-record-outcomes-title" className="space-y-2 rounded-lg border border-border bg-muted/10 p-3">
        <div>
          <h5 id="review-record-outcomes-title" className="text-[10px] font-semibold text-foreground">
            Record outcomes
          </h5>
          <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
            These categories are exclusive: records without issues + warning-only records + records with hard blockers = total records.
            A record with both a warning and a blocker is counted as a hard blocker. Timestamp rounding alone is a normalization, not an issue.
            Warning-only records remain ineligible until reviewed and accepted.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
          <ReviewMetric label="Total records" value={recordStatistics.totalRecords} />
          <ReviewMetric label="Records without issues" value={recordStatistics.recordsWithoutIssues} />
          <ReviewMetric label="Warning-only records" value={recordStatistics.warningOnlyRecords} />
          <ReviewMetric
            label="Warning-only reviewed / accepted"
            value={`${formatNumber(recordStatistics.warningOnlyRecordsReviewed)} / ${formatNumber(recordStatistics.warningOnlyRecords)}`}
          />
          <ReviewMetric
            label="Records with hard blockers"
            value={recordStatistics.recordsWithHardBlockers}
            alert={recordStatistics.recordsWithHardBlockers > 0}
          />
          <ReviewMetric
            label="Records not eligible to continue"
            value={recordStatistics.recordsNotEligibleToContinue}
            alert={recordStatistics.recordsNotEligibleToContinue > 0}
          />
        </div>
        {recordStatistics.warningOnlyRecordsPendingReview > 0 && (
          <p className="text-[9px] font-medium text-amber-900 dark:text-amber-200">
            {formatNumber(recordStatistics.warningOnlyRecordsPendingReview)} warning-only records are pending review.
          </p>
        )}
      </section>

      {analysis.integrityIssues.length > 0 && (
        <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[9px] text-destructive">
          <p className="font-semibold">Transform result consistency needs attention</p>
          <ul className="mt-1 list-inside list-disc space-y-0.5">
            {analysis.integrityIssues.map((issue) => <li key={issue}>{issue}</li>)}
          </ul>
        </div>
      )}

      <section aria-labelledby="review-duplicate-title" className="space-y-2 rounded-lg border border-border bg-muted/10 p-3">
        <div>
          <h5 id="review-duplicate-title" className="text-[10px] font-semibold text-foreground">
            Duplicate detection · accident_id
          </h5>
          <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
            Duplicates are checked only inside this input file. No production Supabase data was checked.
          </p>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[9px]">
          <span><span className="text-muted-foreground">Unique IDs:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.uniqueAccidentIds)}</strong></span>
          <span><span className="text-muted-foreground">Duplicate ID groups:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.duplicateIdCount)}</strong></span>
          <span><span className="text-muted-foreground">Rows beyond first occurrence:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.duplicateRecordCountExtra)}</strong></span>
          <span><span className="text-muted-foreground">Rows in duplicate groups:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.duplicateRecordCount)}</strong></span>
        </div>
        {analysis.duplicateIdSamples.length > 0 ? (
          <div className="max-w-full overflow-x-auto rounded-md border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Duplicate accident_id</TableHead>
                  <TableHead>Occurrences</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {analysis.duplicateIdSamples.map((sample) => (
                  <TableRow key={sample.accidentId}>
                    <TableCell className="max-w-72 break-all text-[9px]">{sample.accidentId}</TableCell>
                    <TableCell className="text-[9px] tabular-nums">{formatNumber(sample.occurrences)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <p className="text-[9px] text-muted-foreground">No duplicate IDs found in this input file.</p>
        )}
      </section>

      <section aria-labelledby="review-timestamp-title" className="space-y-2 rounded-lg border border-border bg-muted/10 p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h5 id="review-timestamp-title" className="text-[10px] font-semibold text-foreground">
              Timestamp Rounding Audit
            </h5>
            <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
              Values are normalized to microsecond precision using PostgreSQL-compatible nearest, ties-to-even behavior.
              Counts compare originalRows with transformed values. Removing trailing zeros is counted as normalization without a value change.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={downloadTimestampAudit}>
            <Download aria-hidden="true" />
            Download audit CSV
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[9px] sm:grid-cols-3">
          <span><span className="text-muted-foreground">Total normalized:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.totalNormalizedTimestamps)}</strong></span>
          <span><span className="text-muted-foreground">Values changed by rounding:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.valuesChangedByRounding)}</strong></span>
          <span><span className="text-muted-foreground">Normalized without changing timestamp value:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.valuesNormalizedWithoutChangingValue)}</strong></span>
          <span><span className="text-muted-foreground">start_time normalized:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.startTimeNormalized)}</strong></span>
          <span><span className="text-muted-foreground">end_time normalized:</span> <strong className="tabular-nums text-foreground">{formatNumber(analysis.endTimeNormalized)}</strong></span>
        </div>
        {analysis.timestampAuditIntegrityIssues > 0 && (
          <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-[9px] text-destructive">
            {formatNumber(analysis.timestampAuditIntegrityIssues)} normalization audit entries do not match their source or transformed row.
          </p>
        )}
        {analysis.timestampRoundingSamples.length > 0 ? (
          <div className="max-w-full overflow-x-auto rounded-md border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Accident ID</TableHead>
                  <TableHead>Record</TableHead>
                  <TableHead>Column</TableHead>
                  <TableHead>Original timestamp</TableHead>
                  <TableHead>Normalized timestamp</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {analysis.timestampRoundingSamples.map((sample, index) => (
                  <TableRow key={`${sample.recordNumber}-${sample.column}-${index}`}>
                    <TableCell className="max-w-40 break-all text-[9px]">
                      {sample.accidentId ?? "Unavailable"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-[9px] tabular-nums">
                      {formatNumber(sample.recordNumber)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-[9px]">{sample.column}</TableCell>
                    <TableCell className="max-w-56 break-all text-[9px]">
                      <code>{sample.originalTimestamp ?? "Unavailable"}</code>
                    </TableCell>
                    <TableCell className="max-w-56 break-all text-[9px]">
                      <code>{sample.roundedTimestamp ?? "Unavailable"}</code>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <p className="text-[9px] text-muted-foreground">No timestamp precision normalization was recorded.</p>
        )}
      </section>

      <section aria-labelledby="review-eligibility-title" className="space-y-3 rounded-lg border border-border bg-card p-3">
        <div>
          <h5 id="review-eligibility-title" className="text-[10px] font-semibold text-foreground">
            Local Review eligibility
          </h5>
          <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
            A local approval records only that this browser session's Review was checked. It does not write data or activate Load.
          </p>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <EligibilityCard title="REPLACE" status={reviewStatus} statusClass={statusClass}>
            Replacement checks use the current input file and target schema only.
          </EligibilityCard>
          <EligibilityCard title="APPEND" status={reviewStatus} statusClass={statusClass}>
            Production duplicate check not performed. This local result is not Append/Load readiness.
          </EligibilityCard>
        </div>
        <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border bg-muted/10 px-3 py-2.5 text-[9px] text-foreground">
          <input
            type="checkbox"
            checked={reportReviewed}
            onChange={(event) => onReportReviewedChange(event.currentTarget.checked)}
            className="mt-0.5 size-3.5 shrink-0 accent-primary"
          />
          <span>
            I reviewed the summary, errors, warnings, duplicate findings, and timestamp rounding samples.
            {analysis.recordsWithWarnings > 0 && (
              <span className="mt-1 block font-medium text-amber-900 dark:text-amber-200">
                Warning records must be reviewed before local approval.
              </span>
            )}
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!canApprove || reviewApproved}
            onClick={onApproveReview}
          >
            <Check aria-hidden="true" />
            {isLocallyApproved ? "Review approved locally" : "Approve Review locally"}
          </Button>
          {hasHardBlockers && (
            <p role="status" className="text-[9px] text-destructive">
              Resolve errors, duplicate or missing IDs, required mappings, and structure issues before approval.
            </p>
          )}
        </div>
      </section>

      <section aria-labelledby="review-records-title" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h5 id="review-records-title" className="text-[10px] font-semibold text-foreground">
              Review records
            </h5>
            <p className="mt-1 text-[9px] text-muted-foreground">
              Showing at most 50 records per page; row issues are summarized without expanding the full dataset.
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={downloadSummary}>
            <Download aria-hidden="true" />
            Download JSON summary
          </Button>
        </div>
        <div role="group" aria-label="Filter review records" className="flex flex-wrap gap-1.5">
          {reviewFilters.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id)
                setPageNumber(1)
              }}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[9px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
                filter === id
                  ? "border-primary/40 bg-primary/10 text-foreground"
                  : "border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground"
              }`}
            >
              {label}
              <span className="tabular-nums">{formatNumber(analysis.filterCounts[id])}</span>
            </button>
          ))}
        </div>
        <div className="max-w-full overflow-x-auto rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Record</TableHead>
                <TableHead>accident_id</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Error / warning summary</TableHead>
                <TableHead>Timestamp normalized</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.records.map((entry) => {
                const issueSummary = entry.record ? getIssueSummary(entry.record) : ["Transformed row unavailable."]
                const hasRoundedTimestamp =
                  (entry.flags & reviewRecordFlags.timestampRounded) !== 0
                return (
                  <TableRow key={`${entry.recordNumber}-${entry.index}`}>
                    <TableCell className="whitespace-nowrap text-[9px] tabular-nums">
                      {formatNumber(entry.recordNumber)}
                    </TableCell>
                    <TableCell className="max-w-44 break-all text-[9px]">
                      {entry.accidentId === null
                        ? "Unavailable"
                        : entry.accidentId.trim().length === 0
                          ? "Empty"
                          : entry.accidentId}
                    </TableCell>
                    <TableCell className={`whitespace-nowrap text-[9px] font-medium ${getStatusClass(entry.flags)}`}>
                      {getStatusText(entry.flags)}
                    </TableCell>
                    <TableCell className="min-w-64 max-w-[32rem] whitespace-normal text-[9px]">
                      {issueSummary.length > 0
                        ? issueSummary.map((summary, index) => <p key={`${index}-${summary}`}>{summary}</p>)
                        : "No errors or warnings"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-[9px]">
                      {hasRoundedTimestamp
                        ? <span className="font-medium text-primary">Yes</span>
                        : <span className="text-muted-foreground">No</span>}
                    </TableCell>
                  </TableRow>
                )
              })}
              {page.records.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="h-16 text-center text-[9px] text-muted-foreground">
                    No records match this filter.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[9px] text-muted-foreground">
          <span>
            {page.totalRecords === 0
              ? "0 records"
              : `${formatNumber((page.page - 1) * page.pageSize + 1)}–${formatNumber(Math.min(page.page * page.pageSize, page.totalRecords))} of ${formatNumber(page.totalRecords)}`}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page.page <= 1}
              aria-label="Previous review page"
              onClick={() => setPageNumber((current) => Math.max(1, current - 1))}
            >
              <ChevronLeft aria-hidden="true" />
              Previous
            </Button>
            <span className="tabular-nums">Page {page.page} of {page.totalPages}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page.page >= page.totalPages}
              aria-label="Next review page"
              onClick={() => setPageNumber((current) => Math.min(page.totalPages, current + 1))}
            >
              Next
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        </div>
      </section>
    </div>
  )
}

function QualityCheck({
  label,
  passed,
  detail,
}: {
  label: string
  passed: boolean
  detail: string
}) {
  return (
    <li className="flex items-start justify-between gap-2">
      <span className="font-medium text-foreground">{label}</span>
      <span className={`text-right ${passed ? "text-emerald-800 dark:text-emerald-200" : "text-destructive"}`}>
        {passed ? "Passed" : "Needs attention"} · {detail}
      </span>
    </li>
  )
}

function EligibilityCard({
  title,
  status,
  statusClass,
  children,
}: {
  title: string
  status: string
  statusClass: string
  children: ReactNode
}) {
  return (
    <div className="rounded-md border border-border bg-muted/10 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <p className="text-[9px] font-semibold text-foreground">{title}</p>
        <span className={`rounded-full border px-2 py-0.5 text-[8px] font-semibold ${statusClass}`}>
          {status}
        </span>
      </div>
      <p className="mt-1.5 text-[9px] leading-relaxed text-muted-foreground">{children}</p>
    </div>
  )
}

export function EtlReviewPanel({
  result,
  sourceFileName,
  method,
  isTransforming,
  analysisState,
  reportReviewed,
  reviewApproved,
  onReportReviewedChange,
  onApproveReview,
}: EtlReviewPanelProps) {
  const analysis = analysisState.status === "ready" ? analysisState.analysis : null

  return (
    <section
      aria-labelledby="etl-review-title"
      className="space-y-3 rounded-xl border border-border bg-card p-3 sm:p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
            Review
          </p>
          <h4 id="etl-review-title" className="mt-1 text-[11px] font-semibold text-foreground">
            Review Transform results
          </h4>
          <p className="mt-1 text-[9px] leading-relaxed text-muted-foreground">
            Review reads the existing Transform result in this browser. No rows are changed or sent to Supabase.
          </p>
        </div>
      </div>

      {!result ? (
        <p role="status" className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-[10px] text-muted-foreground">
          {isTransforming
            ? "Review will be available after Transform completes."
            : "No Transform result is available. Extract, map the source columns, and complete Transform before Review."}
        </p>
      ) : analysisState.status === "running" ? (
        <ReviewProgress processed={analysisState.processed} total={analysisState.total} />
      ) : analysisState.status === "error" ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[10px] text-destructive">
          Review analysis failed: {analysisState.message}
        </p>
      ) : analysis ? (
        <ReviewResults
          result={result}
          sourceFileName={sourceFileName}
          method={method}
          analysis={analysis}
          reportReviewed={reportReviewed}
          reviewApproved={reviewApproved}
          onReportReviewedChange={onReportReviewedChange}
          onApproveReview={onApproveReview}
        />
      ) : (
        <p role="status" className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-[10px] text-muted-foreground">
          Waiting to start local Review analysis.
        </p>
      )}
    </section>
  )
}

function ReviewProgress({ processed, total }: { processed: number; total: number }) {
  const progressPercent = total > 0
    ? Math.min(100, Math.round((processed / total) * 100))
    : 0

  return (
    <div role="status" className="rounded-lg border border-border bg-muted/20 px-3 py-3">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[9px] text-muted-foreground">
        <span>Checking transformed records locally…</span>
        <span className="tabular-nums">
          {formatNumber(processed)} / {formatNumber(total)}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Review analysis progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progressPercent}
        className="h-1.5 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progressPercent}%` }} />
      </div>
    </div>
  )
}
