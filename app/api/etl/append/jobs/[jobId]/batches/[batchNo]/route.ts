import { createHash } from "node:crypto"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import {
  appendStageFailureResponse,
  appendJson,
  appendRpcErrorResponse,
  appendValidationFailureResponse,
  appendRequestErrorResponse,
  AppendRequestError,
  authorizeAppendRequest,
  isSameOriginRequest,
  recordAppendJobFailure,
  readAppendJson,
} from "@/lib/etl/server/append-api"
import {
  accidentColumnNames,
  validateAppendRecords,
} from "@/lib/etl/server/append-validation"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type StagedAppendBatch = {
  ok: true
  jobId: string
  batchNo: number
  stagedRows: number
  replayed: boolean
  jobStatus: "receiving" | "failed"
}

type FailedAppendBatch = {
  ok: false
  errorCode: string
  error: string
  failureRecorded: true
  jobStatus: "failed"
}

function isStagedAppendBatch(value: unknown): value is StagedAppendBatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  return result.ok === true &&
    typeof result.jobId === "string" &&
    typeof result.batchNo === "number" &&
    typeof result.stagedRows === "number" &&
    typeof result.replayed === "boolean" &&
    (result.jobStatus === "receiving" ||
      (result.jobStatus === "failed" && result.replayed === true))
}

function isFailedAppendBatch(value: unknown): value is FailedAppendBatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  return result.ok === false &&
    typeof result.errorCode === "string" &&
    typeof result.error === "string" &&
    result.failureRecorded === true &&
    result.jobStatus === "failed"
}

export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string; batchNo: string }> },
) {
  const authorization = await authorizeAppendRequest()
  if (!authorization.ok) return authorization.response

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { jobId, batchNo: batchNoText } = await context.params
  if (!uuidPattern.test(jobId)) {
    return appendJson({ error: "Invalid job or batch identifier." }, 400)
  }

  if (!/^[1-9]\d*$/.test(batchNoText)) {
    const recording = await recordAppendJobFailure(
      jobId,
      null,
      "append_batch_number_invalid",
      "Append batch number is invalid.",
    )
    return appendValidationFailureResponse(recording, 400, {
      error: "Invalid job or batch identifier.",
    })
  }

  const batchNo = Number(batchNoText)
  if (!Number.isSafeInteger(batchNo) || batchNo > 2_000) {
    const recording = await recordAppendJobFailure(
      jobId,
      null,
      "append_batch_number_invalid",
      "Append batch number is outside the supported range.",
    )
    return appendValidationFailureResponse(recording, 400, {
      error: "batchNo is outside the supported range.",
    })
  }

  let body: unknown
  try {
    body = await readAppendJson(request)
  } catch (error) {
    if (error instanceof AppendRequestError) {
      const recording = await recordAppendJobFailure(
        jobId,
        batchNo,
        "append_request_invalid",
        "Append batch request could not be parsed.",
      )
      return appendValidationFailureResponse(recording, error.status, {
        error: error.message,
      })
    }
    return appendRequestErrorResponse(error)
  }

  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== "records")
  ) {
    const recording = await recordAppendJobFailure(
      jobId,
      batchNo,
      "append_payload_invalid",
      "Append batch request must contain only a records array.",
    )
    return appendValidationFailureResponse(recording, 422, {
      error: "Request must contain only a records array.",
    })
  }

  const validation = validateAppendRecords((body as Record<string, unknown>).records)
  if (!validation.ok) {
    const recording = await recordAppendJobFailure(
      jobId,
      batchNo,
      "append_record_validation",
      "Append records failed server validation.",
    )
    return appendValidationFailureResponse(recording, 422, {
      error: "Append records failed server validation.",
      issues: validation.issues,
    })
  }

  const canonicalRows = validation.value.records.map((record) =>
    accidentColumnNames.map((column) => record[column]),
  )
  const payloadSha256 = createHash("sha256")
    .update(`append-batch-v1\n${jobId.toLowerCase()}\n${batchNo}\n${JSON.stringify(canonicalRows)}`)
    .digest("hex")

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch (error) {
    console.error("ETL Append admin client is unavailable.", {
      message: error instanceof Error ? error.message : "Unknown configuration error.",
    })
    return appendJson({ error: "ETL Append storage is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_stage_append_batch", {
      p_job_id: jobId,
      p_batch_no: batchNo,
      p_payload_sha256: payloadSha256,
      p_warning_count: new Set(validation.value.warnings.map((warning) => warning.recordIndex)).size,
      p_validation_report: validation.value.warnings,
      p_records: validation.value.records,
    })
  } catch (error) {
    console.error("ETL Append batch staging request failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({
      error: "Unable to determine whether the ETL Append batch was staged.",
      failureRecorded: false,
      jobStatus: "unknown",
    }, 502)
  }

  if (result.error) {
    return appendRpcErrorResponse(result.error, { includeJobFailureState: true })
  }
  if (isFailedAppendBatch(result.data)) {
    return appendStageFailureResponse(result.data)
  }
  if (!isStagedAppendBatch(result.data)) {
    console.error("ETL Append batch RPC returned an invalid response.")
    return appendJson({
      error: "ETL Append batch service returned an invalid response.",
      failureRecorded: false,
      jobStatus: "unknown",
    }, 502)
  }

  return appendJson(result.data, result.data.replayed ? 200 : 201)
}
