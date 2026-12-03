"use client"

import { useRef, useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import {
  fetchExistingJobReview,
  type ExistingJobReview,
} from "@/lib/etl/client/existing-job-review"
import { approveServerEtlJob } from "@/lib/etl/client/server-approval"
import { finalizeEtlJob } from "@/lib/etl/client/finalize-job"

const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function formatDate(value: string | null) {
  if (!value) return "—"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-US")
}

function statusDescription(review: ExistingJobReview) {
  const { status, last_error_code: errorCode } = review.job
  switch (status) {
    case "review_required":
      return "Staging is provisional and available for review. Approval is a separate action."
    case "ready":
      return "This job has been approved and is ready for a later step. It has not been loaded into public.accidents."
    case "completed":
      return `Finalization completed for ${review.job.staged_rows.toLocaleString("en-US")} rows. This review screen is read-only.`
    case "failed":
      return errorCode ? `This job failed (${errorCode}). Staging remains unchanged by this review.` : "This job failed. Staging remains unchanged by this review."
    case "cancelled":
      return "This job was cancelled. No review or approval action is available."
    case "finalizing":
      return "This job is in finalizing status. This screen does not start or change finalization."
    case "created":
    case "receiving":
    case "validating":
      return "This job is still being prepared. Server Approval is unavailable until review_required."
  }
}

export function EtlExistingJobReview() {
  const [jobId, setJobId] = useState("")
  const [review, setReview] = useState<ExistingJobReview | null>(null)
  const [pageCursors, setPageCursors] = useState<number[]>([0])
  const [pageIndex, setPageIndex] = useState(0)
  const [loading, setLoading] = useState(false)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [finalizationBusy, setFinalizationBusy] = useState(false)
  const [acknowledgeWarnings, setAcknowledgeWarnings] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [approvalError, setApprovalError] = useState<string | null>(null)
  const [finalizationError, setFinalizationError] = useState<string | null>(null)
  const loadActive = useRef(false)
  const approvalActive = useRef(false)
  const finalizationActive = useRef(false)

  async function loadPage(id: string, afterRecordNumber: number, nextIndex: number): Promise<boolean> {
    if (loadActive.current) return false
    loadActive.current = true
    setLoading(true)
    setError(null)
    setApprovalError(null)
    setFinalizationError(null)
    try {
      const result = await fetchExistingJobReview(id, { pageSize: 10, afterRecordNumber })
      setReview(result)
      setPageIndex(nextIndex)
      setJobId(result.job.job_id)
      setAcknowledgeWarnings(false)
      return true
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Unable to load this ETL job.")
      return false
    } finally {
      loadActive.current = false
      setLoading(false)
    }
  }

  function submitReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const requestedJobId = jobId.trim()
    if (!jobIdPattern.test(requestedJobId)) {
      setError("Enter a valid ETL Job ID.")
      setReview(null)
      return
    }
    setReview(null)
    setPageCursors([0])
    setPageIndex(0)
    void loadPage(requestedJobId, 0, 0)
  }

  async function loadNextPage() {
    if (!review?.preview.has_more || review.preview.next_after_record_number === null) return
    const nextCursor = review.preview.next_after_record_number
    const nextIndex = pageIndex + 1
    const loaded = await loadPage(review.job.job_id, nextCursor, nextIndex)
    if (loaded) setPageCursors((current) => current.slice(0, pageIndex + 1).concat(nextCursor))
  }

  async function loadPreviousPage() {
    if (pageIndex < 1) return
    const previousIndex = pageIndex - 1
    const previousCursor = pageCursors[previousIndex]
    if (previousCursor === undefined) return
    await loadPage(review!.job.job_id, previousCursor, previousIndex)
  }

  async function approveReview() {
    if (!review || review.job.status !== "review_required" ||
        !review.job.approval_eligible || approvalActive.current ||
        (review.job.warning_rows > 0 && !acknowledgeWarnings)) return
    approvalActive.current = true
    setApprovalBusy(true)
    setApprovalError(null)
    try {
      const approved = await approveServerEtlJob(review.job.job_id, acknowledgeWarnings)
      if (approved.method !== review.job.method || approved.jobId.toLowerCase() !== review.job.job_id.toLowerCase()) {
        throw new Error("The approval service returned unexpected job details.")
      }
      setReview((current) => current && ({
        ...current,
        job: {
          ...current.job,
          status: "ready",
          review_approved_at: approved.approvedAt,
          approval_eligible: false,
        },
      }))
    } catch (failure) {
      setApprovalError(failure instanceof Error ? failure.message : "Unable to approve this ETL job.")
    } finally {
      approvalActive.current = false
      setApprovalBusy(false)
    }
  }

  async function finalizeReview() {
    if (!review || review.job.status !== "ready" || finalizationActive.current) return
    finalizationActive.current = true
    setFinalizationBusy(true)
    setFinalizationError(null)
    try {
      const result = await finalizeEtlJob(review.job.job_id)
      if (result.method !== review.job.method || result.jobId.toLowerCase() !== review.job.job_id.toLowerCase()) {
        throw new Error("The finalization service returned unexpected job details.")
      }
      setReview((current) => current && ({
        ...current,
        job: {
          ...current.job,
          status: "completed",
          completed_at: result.completedAt,
          approval_eligible: false,
        },
      }))
    } catch (failure) {
      setFinalizationError(failure instanceof Error ? failure.message : "Unable to finalize this ETL job.")
    } finally {
      finalizationActive.current = false
      setFinalizationBusy(false)
    }
  }

  return (
    <Card className="rounded-2xl border-border bg-card py-0 shadow-[0_3px_14px_rgba(32,57,91,0.035)]">
      <CardHeader className="px-5 pt-5 pb-3 sm:px-6">
        <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
          Existing ETL job
        </p>
        <CardTitle className="mt-1 text-[14px] font-semibold text-card-foreground">
          Review saved staging
        </CardTitle>
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          Load a saved job review without resuming mapping, running a worker, or changing staging.
        </p>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5 sm:px-6">
        <form className="flex flex-col gap-2 sm:flex-row" onSubmit={submitReview}>
          <Input
            value={jobId}
            onChange={(event) => setJobId(event.currentTarget.value)}
            placeholder="Enter existing ETL Job ID"
            aria-label="Existing ETL Job ID"
            autoComplete="off"
            disabled={loading || approvalBusy || finalizationBusy}
          />
          <Button type="submit" disabled={loading || approvalBusy || finalizationBusy || !jobId.trim()}>
            {loading ? "Loading review…" : "Load Review"}
          </Button>
        </form>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

        {review && (
          <div className="space-y-4" aria-live="polite">
            <section className="rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <h3 className="font-semibold text-foreground">Job details</h3>
              <dl className="mt-2 grid gap-x-5 gap-y-1.5 sm:grid-cols-2">
                <div><dt className="inline text-muted-foreground">Job ID: </dt><dd className="inline break-all font-mono">{review.job.job_id}</dd></div>
                <div><dt className="inline text-muted-foreground">Method: </dt><dd className="inline capitalize">{review.job.method}</dd></div>
                <div><dt className="inline text-muted-foreground">Status: </dt><dd className="inline">{review.job.status}</dd></div>
                <div><dt className="inline text-muted-foreground">Created: </dt><dd className="inline">{formatDate(review.job.created_at)}</dd></div>
                <div><dt className="inline text-muted-foreground">Updated: </dt><dd className="inline">{formatDate(review.job.updated_at)}</dd></div>
                <div><dt className="inline text-muted-foreground">Completed: </dt><dd className="inline">{formatDate(review.job.completed_at)}</dd></div>
                <div><dt className="inline text-muted-foreground">Expected rows: </dt><dd className="inline">{review.job.expected_rows.toLocaleString("en-US")}</dd></div>
                <div><dt className="inline text-muted-foreground">Expected batches: </dt><dd className="inline">{review.job.expected_batches.toLocaleString("en-US")}</dd></div>
                <div><dt className="inline text-muted-foreground">Staged rows: </dt><dd className="inline">{review.job.staged_rows.toLocaleString("en-US")}</dd></div>
                <div><dt className="inline text-muted-foreground">Actual staging rows: </dt><dd className="inline">{review.job.actual_staging_rows.toLocaleString("en-US")}</dd></div>
                <div><dt className="inline text-muted-foreground">Invalid rows: </dt><dd className="inline">{review.job.invalid_rows.toLocaleString("en-US")}</dd></div>
                <div><dt className="inline text-muted-foreground">Warning rows: </dt><dd className="inline">{review.job.warning_rows.toLocaleString("en-US")}</dd></div>
                {review.job.review_approved_at && (
                  <div><dt className="inline text-muted-foreground">Approved: </dt><dd className="inline">{formatDate(review.job.review_approved_at)}</dd></div>
                )}
              </dl>
              <p className="mt-3 text-muted-foreground">{statusDescription(review)}</p>
            </section>

            <section className="space-y-2">
              <h3 className="text-xs font-semibold">Batch validation summary</h3>
              {review.batches.length === 0 ? (
                <p className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">No batch records are associated with this job.</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <table className="w-full min-w-[680px] text-left text-[10px]">
                    <thead className="bg-muted/40 text-muted-foreground">
                      <tr><th className="px-2 py-2">Batch</th><th className="px-2 py-2">Status</th><th className="px-2 py-2">Records</th><th className="px-2 py-2">Staged</th><th className="px-2 py-2">Invalid</th><th className="px-2 py-2">Warnings</th><th className="px-2 py-2">Validation summary</th></tr>
                    </thead>
                    <tbody>
                      {review.batches.map((batch) => (
                        <tr key={batch.batch_no} className="border-t border-border align-top">
                          <td className="px-2 py-2">{batch.batch_no}</td>
                          <td className="px-2 py-2">{batch.status}</td>
                          <td className="px-2 py-2">{batch.record_count}</td>
                          <td className="px-2 py-2">{batch.staged_count}</td>
                          <td className="px-2 py-2">{batch.invalid_count}</td>
                          <td className="px-2 py-2">{batch.warning_count}</td>
                          <td className="px-2 py-2">
                            {batch.validation_summary.length > 0
                              ? batch.validation_summary.map((item) => `${item.column}: ${item.code} (${item.count})`).join(" · ")
                              : batch.error_code ?? "No validation issues recorded."}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-semibold">Staging preview</h3>
                <span className="text-[10px] text-muted-foreground">Page {pageIndex + 1}</span>
              </div>
              {review.preview.rows.length === 0 ? (
                <p className="rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">No staged rows are available on this page.</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border">
                  <table className="w-full min-w-[920px] text-left text-[10px]">
                    <thead className="bg-muted/40 text-muted-foreground">
                      <tr><th className="px-2 py-2">Record</th><th className="px-2 py-2">Accident ID</th><th className="px-2 py-2">Start time</th><th className="px-2 py-2">State</th><th className="px-2 py-2">City</th><th className="px-2 py-2">Severity</th><th className="px-2 py-2">Category</th><th className="px-2 py-2">Severe</th><th className="px-2 py-2">Weather</th></tr>
                    </thead>
                    <tbody>
                      {review.preview.rows.map((row) => (
                        <tr key={row.record_number} className="border-t border-border align-top">
                          <td className="px-2 py-2">{row.record_number}</td>
                          <td className="max-w-40 break-all px-2 py-2 font-mono">{row.accident_id}</td>
                          <td className="px-2 py-2">{row.start_time ?? "—"}</td>
                          <td className="px-2 py-2">{row.state ?? "—"}</td>
                          <td className="max-w-40 break-words px-2 py-2">{row.city ?? "—"}</td>
                          <td className="px-2 py-2">{row.severity ?? "—"}</td>
                          <td className="px-2 py-2">{row.severity_category ?? "—"}</td>
                          <td className="px-2 py-2">{row.is_severe ?? "—"}</td>
                          <td className="max-w-40 break-words px-2 py-2">{row.weather_condition ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="sm" disabled={loading || pageIndex === 0} onClick={() => void loadPreviousPage()}>
                  Previous
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={loading || !review.preview.has_more} onClick={() => void loadNextPage()}>
                  {loading ? "Loading…" : "Next"}
                </Button>
              </div>
            </section>

            {review.job.status === "review_required" && (
              <section className="space-y-2 rounded-lg border border-primary/20 bg-primary/5 p-3">
                <h3 className="text-xs font-semibold">Server Approval</h3>
                {review.job.warning_rows > 0 && (
                  <label className="flex items-start gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={acknowledgeWarnings}
                      disabled={approvalBusy}
                      onChange={(event) => setAcknowledgeWarnings(event.currentTarget.checked)}
                      className="mt-0.5 size-3.5 shrink-0 accent-primary"
                    />
                    <span>I reviewed and acknowledge the {review.job.warning_rows} warning row(s).</span>
                  </label>
                )}
                {approvalError && <p role="alert" className="text-xs text-destructive">{approvalError}</p>}
                {review.job.approval_eligible ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={approvalBusy ||
                      (review.job.warning_rows > 0 && !acknowledgeWarnings)}
                    onClick={() => void approveReview()}
                  >
                    {approvalBusy ? "Approving server job…" : "Approve server job"}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Approval is unavailable because the job or staging does not meet the server validation requirements.
                  </p>
                )}
                <p className="text-[10px] text-muted-foreground">
                  Approval changes the job to ready only. It does not load data into public.accidents.
                </p>
              </section>
            )}
            {review.job.status === "ready" && (
              <section className="space-y-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3">
                <h3 className="text-xs font-semibold">ETL Finalization / Load</h3>
                {finalizationError && <p role="alert" className="text-xs text-destructive">{finalizationError}</p>}
                <Button
                  type="button"
                  size="sm"
                  disabled={finalizationBusy}
                  onClick={() => void finalizeReview()}
                >
                  {finalizationBusy ? "Finalizing job…" : "Finalize and Load"}
                </Button>
                <p className="text-[10px] text-muted-foreground">
                  This loads the approved staging rows into public.accidents in one transaction. A failure rolls back the target changes.
                </p>
              </section>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
