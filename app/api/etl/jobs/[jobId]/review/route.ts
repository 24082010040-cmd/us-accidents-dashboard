import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const methods = new Set(["append", "replace", "manual"])
const statuses = new Set([
  "created", "receiving", "validating", "review_required", "ready",
  "finalizing", "completed", "failed", "cancelled",
])
const batchStatuses = new Set(["pending", "staged", "failed"])
const validationColumns = new Set([
  "accident_id", "start_time", "end_time", "year", "month", "month_name", "hour",
  "day_name", "time_category", "state", "city", "start_lat", "start_lng", "severity",
  "severity_category", "is_severe", "weather_condition", "temperature", "wind_speed",
  "pressure", "visibility", "precipitation", "duration_minutes", "duration_minutes_clean",
  "duration_flag", "duration_flag_extreme", "other",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isNullableString(value: unknown, maxLength: number): value is string | null {
  return value === null || (typeof value === "string" && value.length <= maxLength)
}

function isSameOriginReadRequest(request: Request) {
  if (isSameOriginRequest(request)) return true
  if (request.headers.has("origin")) return false

  // Browsers may omit Origin on same-origin GET fetches. Require both Fetch Metadata
  // and a matching Referer before accepting that read-only request.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false
  const referer = request.headers.get("referer")
  if (!referer) return false
  try {
    return new URL(referer).origin === new URL(request.url).origin
  } catch {
    return false
  }
}

function parseQuery(request: Request) {
  const url = new URL(request.url)
  for (const key of url.searchParams.keys()) {
    if (key !== "page_size" && key !== "after_record_number") return null
  }
  const rawPageSize = url.searchParams.get("page_size")
  const rawAfter = url.searchParams.get("after_record_number")
  const pageSize = rawPageSize === null ? 10 : Number(rawPageSize)
  const afterRecordNumber = rawAfter === null ? 0 : Number(rawAfter)
  if (
    (rawPageSize !== null && !/^\d+$/.test(rawPageSize)) ||
    (rawAfter !== null && !/^\d+$/.test(rawAfter)) ||
    !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 25 ||
    !Number.isSafeInteger(afterRecordNumber) || afterRecordNumber < 0
  ) return null
  return { pageSize, afterRecordNumber }
}

function sanitizeReview(value: unknown, jobId: string) {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.job) ||
      !Array.isArray(value.batches) || !isRecord(value.preview)) return null
  const job = value.job
  if (
    typeof job.job_id !== "string" || job.job_id.toLowerCase() !== jobId ||
    typeof job.method !== "string" || !methods.has(job.method) ||
    typeof job.status !== "string" || !statuses.has(job.status) ||
    typeof job.created_at !== "string" || typeof job.updated_at !== "string" ||
    !isNullableString(job.completed_at, 64) ||
    !isCount(job.expected_rows) || !isCount(job.expected_batches) ||
    !isCount(job.staged_rows) || !isCount(job.actual_staging_rows) ||
    !isCount(job.invalid_rows) || !isCount(job.warning_rows) ||
    !isNullableString(job.review_approved_at, 64) ||
    !isNullableString(job.last_error_code, 64) ||
    (job.last_error_code !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(job.last_error_code)) ||
    typeof job.approval_eligible !== "boolean"
  ) return null

  const batches = []
  for (const rawBatch of value.batches) {
    if (!isRecord(rawBatch) || typeof rawBatch.status !== "string" || !batchStatuses.has(rawBatch.status) ||
        !isCount(rawBatch.batch_no) || rawBatch.batch_no < 1 ||
        !isCount(rawBatch.first_record_number) || rawBatch.first_record_number < 1 ||
        !isCount(rawBatch.record_count) || !isCount(rawBatch.staged_count) ||
        !isCount(rawBatch.invalid_count) || !isCount(rawBatch.warning_count) ||
        !isNullableString(rawBatch.staged_at, 64) ||
        !isNullableString(rawBatch.error_code, 64) ||
        (rawBatch.error_code !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(rawBatch.error_code)) ||
        !Array.isArray(rawBatch.validation_summary) || rawBatch.validation_summary.length > 20) return null

    const validationSummary = []
    for (const issue of rawBatch.validation_summary) {
      if (!isRecord(issue) || typeof issue.column !== "string" || !validationColumns.has(issue.column) ||
          typeof issue.code !== "string" || !/^[a-z0-9_-]{1,64}$/.test(issue.code) ||
          !isCount(issue.count)) return null
      validationSummary.push({ column: issue.column, code: issue.code, count: issue.count })
    }
    batches.push({
      batch_no: rawBatch.batch_no,
      first_record_number: rawBatch.first_record_number,
      record_count: rawBatch.record_count,
      status: rawBatch.status,
      staged_count: rawBatch.staged_count,
      invalid_count: rawBatch.invalid_count,
      warning_count: rawBatch.warning_count,
      staged_at: rawBatch.staged_at,
      error_code: rawBatch.error_code,
      validation_summary: validationSummary,
    })
  }

  const preview = value.preview
  if (!Array.isArray(preview.rows) || preview.rows.length > 25 ||
      !isCount(preview.page_size) || preview.page_size < 1 || preview.page_size > 25 ||
      typeof preview.has_more !== "boolean" ||
      (preview.next_after_record_number !== null && !isCount(preview.next_after_record_number))) return null

  const rows = []
  for (const row of preview.rows) {
    if (!isRecord(row) || !isCount(row.record_number) || row.record_number < 1 ||
        typeof row.accident_id !== "string" || row.accident_id.length > 128 ||
        !isNullableString(row.start_time, 64) || !isNullableString(row.state, 2) ||
        !isNullableString(row.city, 160) ||
        (row.severity !== null && !Number.isSafeInteger(row.severity)) ||
        !isNullableString(row.severity_category, 120) ||
        (row.is_severe !== null && !Number.isSafeInteger(row.is_severe)) ||
        !isNullableString(row.weather_condition, 160)) return null
    rows.push({
      record_number: row.record_number,
      accident_id: row.accident_id,
      start_time: row.start_time,
      state: row.state,
      city: row.city,
      severity: row.severity,
      severity_category: row.severity_category,
      is_severe: row.is_severe,
      weather_condition: row.weather_condition,
    })
  }

  return {
    job: {
      job_id: job.job_id,
      method: job.method,
      status: job.status,
      created_at: job.created_at,
      updated_at: job.updated_at,
      completed_at: job.completed_at,
      expected_rows: job.expected_rows,
      expected_batches: job.expected_batches,
      staged_rows: job.staged_rows,
      actual_staging_rows: job.actual_staging_rows,
      invalid_rows: job.invalid_rows,
      warning_rows: job.warning_rows,
      review_approved_at: job.review_approved_at,
      last_error_code: job.last_error_code,
      approval_eligible: job.approval_eligible,
    },
    batches,
    preview: {
      rows,
      page_size: preview.page_size,
      has_more: preview.has_more,
      next_after_record_number: preview.next_after_record_number,
    },
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) return appendJson({ error: error.message }, error.status)
    console.error("ETL job-review authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginReadRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return appendJson({ error: "Invalid ETL job identifier." }, 400)
  const query = parseQuery(request)
  if (!query) return appendJson({ error: "Invalid review pagination parameters." }, 400)

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL job-review Admin client is unavailable.")
    return appendJson({ error: "ETL job-review service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_get_job_review", {
      p_job_id: jobId.toLowerCase(),
      p_page_size: query.pageSize,
      p_after_record_number: query.afterRecordNumber,
    })
  } catch {
    console.error("ETL job-review RPC did not return a result.")
    return appendJson({ error: "Unable to read the ETL job review." }, 502)
  }
  if (result.error) {
    console.error("ETL job-review RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "") ? result.error.code : "unknown",
    })
    return appendJson({ error: "Unable to read the ETL job review." }, 502)
  }
  if (isRecord(result.data) && result.data.ok === false) {
    if (result.data.code === "job_not_found") return appendJson({ error: "ETL job was not found." }, 404)
    if (result.data.code === "review_request_invalid") return appendJson({ error: "Invalid review pagination parameters." }, 400)
    return appendJson({ error: "The ETL job review request was rejected." }, 400)
  }

  const safeReview = sanitizeReview(result.data, jobId.toLowerCase())
  if (!safeReview) {
    console.error("ETL job-review RPC returned invalid metadata.")
    return appendJson({ error: "ETL job-review service returned invalid metadata." }, 502)
  }

  // All allowlisted admins may review any job. The requester's identity is verified
  // above; no caller-supplied owner identity is accepted or forwarded to the RPC.
  void user
  return appendJson(safeReview)
}
