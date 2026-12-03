export type ExistingJobMethod = "append" | "replace" | "manual"
export type ExistingJobStatus =
  | "created"
  | "receiving"
  | "validating"
  | "review_required"
  | "ready"
  | "finalizing"
  | "completed"
  | "failed"
  | "cancelled"

export type ExistingJobValidationSummary = {
  column: string
  code: string
  count: number
}

export type ExistingJobReviewBatch = {
  batch_no: number
  first_record_number: number
  record_count: number
  status: "pending" | "staged" | "failed"
  staged_count: number
  invalid_count: number
  warning_count: number
  staged_at: string | null
  error_code: string | null
  validation_summary: ExistingJobValidationSummary[]
}

export type ExistingJobPreviewRow = {
  record_number: number
  accident_id: string
  start_time: string | null
  state: string | null
  city: string | null
  severity: number | null
  severity_category: string | null
  is_severe: number | null
  weather_condition: string | null
}

export type ExistingJobReview = {
  job: {
    job_id: string
    method: ExistingJobMethod
    status: ExistingJobStatus
    created_at: string
    updated_at: string
    completed_at: string | null
    expected_rows: number
    expected_batches: number
    staged_rows: number
    actual_staging_rows: number
    invalid_rows: number
    warning_rows: number
    review_approved_at: string | null
    last_error_code: string | null
    approval_eligible: boolean
  }
  batches: ExistingJobReviewBatch[]
  preview: {
    rows: ExistingJobPreviewRow[]
    page_size: number
    has_more: boolean
    next_after_record_number: number | null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export async function fetchExistingJobReview(
  jobId: string,
  page: { pageSize?: number; afterRecordNumber?: number } = {},
  fetcher: typeof fetch = fetch,
): Promise<ExistingJobReview> {
  const pageSize = page.pageSize ?? 10
  const afterRecordNumber = page.afterRecordNumber ?? 0
  const query = new URLSearchParams({ page_size: String(pageSize) })
  if (afterRecordNumber > 0) query.set("after_record_number", String(afterRecordNumber))

  let response: Response
  try {
    response = await fetcher(`/api/etl/jobs/${encodeURIComponent(jobId)}/review?${query}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    })
  } catch {
    throw new Error("Unable to connect to the ETL review service.")
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error("The ETL review service returned an invalid response.")
  }
  if (!isRecord(payload)) throw new Error("The ETL review service returned an invalid response.")
  if (!response.ok) {
    throw new Error(typeof payload.error === "string"
      ? payload.error
      : `Unable to load this ETL job (HTTP ${response.status}).`)
  }
  if (
    !isRecord(payload.job) ||
    !Array.isArray(payload.batches) ||
    !isRecord(payload.preview) ||
    typeof payload.job.job_id !== "string" ||
    payload.job.job_id.toLowerCase() !== jobId.toLowerCase()
  ) {
    throw new Error("The ETL review service returned an invalid response.")
  }

  return payload as unknown as ExistingJobReview
}
