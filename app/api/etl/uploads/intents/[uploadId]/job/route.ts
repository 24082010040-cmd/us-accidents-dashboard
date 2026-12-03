import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"
import { APPEND_BATCH_MAX_RECORDS } from "@/lib/etl/server/append-validation"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const jobStatuses = new Set([
  "created",
  "receiving",
  "validating",
  "review_required",
  "ready",
  "finalizing",
  "completed",
  "failed",
  "cancelled",
])

type CreatedUploadJob = {
  ok: true
  uploadId: string
  jobId: string
  method: "append" | "replace"
  jobStatus: string
  expectedRows: number
  expectedBatches: number
  replayed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCreatedUploadJob(value: unknown, uploadId: string): value is CreatedUploadJob {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.uploadId === uploadId &&
    typeof value.jobId === "string" &&
    uuidPattern.test(value.jobId) &&
    (value.method === "append" || value.method === "replace") &&
    typeof value.jobStatus === "string" &&
    jobStatuses.has(value.jobStatus) &&
    typeof value.expectedRows === "number" &&
    Number.isSafeInteger(value.expectedRows) &&
    value.expectedRows > 0 &&
    typeof value.expectedBatches === "number" &&
    Number.isSafeInteger(value.expectedBatches) &&
    value.expectedBatches > 0 &&
    value.expectedBatches === Math.ceil(value.expectedRows / APPEND_BATCH_MAX_RECORDS) &&
    typeof value.replayed === "boolean"
}

function intentErrorResponse(value: Record<string, unknown>) {
  if (value.code === "intent_not_found") {
    return appendJson({ error: "Verified upload intent was not found." }, 404)
  }
  if (value.code === "intent_status_invalid") {
    return appendJson({
      error: "Upload intent must be verified before job creation.",
      status: typeof value.status === "string" ? value.status : "unknown",
    }, 409)
  }
  if (value.code === "intent_metadata_invalid") {
    return appendJson({
      error: "Verified upload intent metadata is invalid.",
      code: value.code,
    }, 422)
  }
  if (value.code === "job_link_invalid") {
    return appendJson({ error: "Upload intent job link is inconsistent." }, 409)
  }
  if (value.code === "invalid_request") {
    return appendJson({ error: "Invalid upload job request." }, 400)
  }
  return null
}

export async function POST(
  request: Request,
  context: { params: Promise<{ uploadId: string }> },
) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return appendJson({ error: error.message }, error.status)
    }

    console.error("ETL upload-job authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { uploadId } = await context.params
  if (!uuidPattern.test(uploadId)) {
    return appendJson({ error: "Invalid upload identifier." }, 400)
  }
  const normalizedUploadId = uploadId.toLowerCase()

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL upload-job Admin client is unavailable.")
    return appendJson({ error: "ETL upload-job service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_create_job_from_verified_upload", {
      p_upload_id: normalizedUploadId,
      p_requested_by: user.id,
    })
  } catch {
    console.error("ETL upload-job RPC did not return a result.")
    return appendJson({ error: "Unable to create the ETL job." }, 502)
  }

  if (result.error) {
    if (result.error.code === "PGRST202") {
      return appendJson({ error: "ETL upload-job RPC is not deployed." }, 503)
    }
    if (result.error.code === "23505") {
      return appendJson({ error: "Upload intent conflicts with an existing ETL job." }, 409)
    }
    console.error("ETL upload-job RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "")
        ? result.error.code
        : "unknown",
    })
    return appendJson({ error: "ETL job creation failed." }, 502)
  }

  if (isRecord(result.data) && result.data.ok === false) {
    const response = intentErrorResponse(result.data)
    if (response) return response
  }

  if (!isCreatedUploadJob(result.data, normalizedUploadId)) {
    console.error("ETL upload-job RPC returned an invalid response.")
    return appendJson({ error: "ETL upload-job service returned an invalid response." }, 502)
  }

  return appendJson({
    upload_id: result.data.uploadId,
    job_id: result.data.jobId,
    method: result.data.method,
    status: result.data.jobStatus,
    expected_rows: result.data.expectedRows,
    expected_batches: result.data.expectedBatches,
    replayed: result.data.replayed,
  }, result.data.replayed ? 200 : 201)
}
