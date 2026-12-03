import "server-only"

import type { User } from "@supabase/supabase-js"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { APPEND_REQUEST_MAX_BYTES } from "@/lib/etl/server/append-validation"

export class AppendRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    message: string,
  ) {
    super(message)
    this.name = "AppendRequestError"
  }
}

export type AppendAuthorizationResult =
  | { ok: true; user: User }
  | { ok: false; response: Response }

export async function authorizeAppendRequest(): Promise<AppendAuthorizationResult> {
  try {
    return { ok: true, user: await requireEtlAdmin() }
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return {
        ok: false,
        response: appendJson({ error: error.message }, error.status),
      }
    }

    console.error("ETL Append authorization failed.", {
      message: error instanceof Error ? error.message : "Unknown authorization error.",
    })
    return {
      ok: false,
      response: appendJson({ error: "ETL administrator authorization is unavailable." }, 500),
    }
  }
}

export function isSameOriginRequest(request: Request) {
  const origin = request.headers.get("origin")
  if (!origin) return false

  try {
    return new URL(origin).origin === new URL(request.url).origin
  } catch {
    return false
  }
}

export async function readAppendJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (contentType !== "application/json") {
    throw new AppendRequestError(415, "Content-Type must be application/json.")
  }

  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      throw new AppendRequestError(400, "Invalid Content-Length.")
    }
    const declaredLength = Number(contentLength)
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      throw new AppendRequestError(400, "Invalid Content-Length.")
    }
    if (declaredLength > APPEND_REQUEST_MAX_BYTES) {
      throw new AppendRequestError(413, "Request body exceeds the allowed size.")
    }
  }

  if (!request.body) {
    throw new AppendRequestError(400, "Request body is required.")
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > APPEND_REQUEST_MAX_BYTES) {
      await reader.cancel()
      throw new AppendRequestError(413, "Request body exceeds the allowed size.")
    }
    chunks.push(value)
  }

  const bodyBytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bodyBytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes)
  } catch {
    throw new AppendRequestError(400, "Request body must be valid UTF-8.")
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new AppendRequestError(400, "Request body must contain valid JSON.")
  }
}

export function appendJson(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store" },
  })
}

export type AppendJobFailureRecording =
  | { state: "confirmed" }
  | { state: "not_recorded"; code: string; jobStatus?: string }
  | { state: "unknown" }

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function recordAppendJobFailure(
  jobId: string,
  batchNo: number | null,
  errorCode: string,
  errorMessage: string,
): Promise<AppendJobFailureRecording> {
  let result
  try {
    const admin = getSupabaseAdminClient()
    result = await admin.rpc("etl_fail_append_job", {
      p_job_id: jobId,
      p_batch_no: batchNo,
      p_error_code: errorCode,
      p_error_message: errorMessage,
    })
  } catch (error) {
    console.error("ETL Append failure-recording RPC did not return a result.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return { state: "unknown" }
  }

  if (result.error) {
    console.error("ETL Append failure-recording RPC failed.", {
      code: result.error.code ?? "unknown",
    })
    return { state: "unknown" }
  }

  if (!isObjectRecord(result.data)) return { state: "unknown" }

  if (
    result.data.ok === true &&
    result.data.failureRecorded === true &&
    result.data.jobStatus === "failed"
  ) {
    return { state: "confirmed" }
  }

  if (
    result.data.ok === false &&
    typeof result.data.code === "string" &&
    ["invalid_failure_request", "job_not_found", "job_is_not_append", "job_not_active"]
      .includes(result.data.code)
  ) {
    return {
      state: "not_recorded",
      code: result.data.code,
      ...(typeof result.data.jobStatus === "string"
        ? { jobStatus: result.data.jobStatus }
        : {}),
    }
  }

  return { state: "unknown" }
}

export function appendValidationFailureResponse(
  recording: AppendJobFailureRecording,
  status: number,
  payload: Record<string, unknown>,
) {
  if (recording.state === "confirmed") {
    return appendJson({
      ...payload,
      failureRecorded: true,
      jobStatus: "failed",
    }, status)
  }

  if (recording.state === "not_recorded") {
    const responseStatus = recording.code === "job_not_found" ? 404 : 409
    return appendJson({
      ...payload,
      failureRecorded: false,
      jobStatus: recording.jobStatus ?? "unchanged",
      jobFailureCode: recording.code,
    }, responseStatus)
  }

  return appendJson({
    error: "Append validation failed, but the job failure status could not be confirmed.",
    failureRecorded: false,
    jobStatus: "unknown",
  }, 503)
}

export function appendStageFailureResponse(value: {
  errorCode: string
  error: string
}) {
  const status =
    value.errorCode === "append_duplicate_id" ||
    value.errorCode === "staged_batch_payload_conflict" ||
    value.errorCode === "append_job_failed"
      ? 409
      : value.errorCode === "append_batch_invalid"
        ? 422
        : 500

  return appendJson({
    error: value.error,
    errorCode: value.errorCode,
    failureRecorded: true,
    jobStatus: "failed",
  }, status)
}

export function appendRpcErrorResponse(
  error: { code?: string; message?: string },
  options: { includeJobFailureState?: boolean } = {},
) {
  const respond = (message: string, status: number) => appendJson({
    error: message,
    ...(options.includeJobFailureState
      ? {
          failureRecorded: false,
          jobStatus: status >= 500 ? "unknown" : "unchanged",
        }
      : {}),
  }, status)

  if (error.code === "23505") {
    if (error.message?.includes("ETL_APPEND_REQUEST_KEY_CONFLICT")) {
      return respond("requestKey is already associated with a different ETL job.", 409)
    }
    if (error.message?.includes("ETL_APPEND_STAGED_BATCH_PAYLOAD_CONFLICT")) {
      return respond("A staged batch cannot be replaced with a different payload.", 409)
    }
    return respond("An accident_id conflicts with this staged job or with production data.", 409)
  }
  if (error.code === "P0002") {
    return respond("ETL Append job was not found.", 404)
  }
  if (error.code === "55000") {
    return respond("ETL Append job is not accepting batches in its current state.", 409)
  }
  if (error.code === "PGRST202") {
    return respond("ETL Append staging RPC is not deployed.", 503)
  }
  if (
    error.code === "22023" ||
    error.code === "22P02" ||
    error.code === "22007" ||
    error.code === "22008" ||
    error.code === "22003" ||
    error.code === "22001" ||
    error.code === "23502" ||
    error.code === "23514"
  ) {
    return respond("The Append payload does not satisfy the staging contract.", 422)
  }

  console.error("ETL Append database operation failed.", { code: error.code ?? "unknown" })
  return respond("ETL Append staging failed.", 500)
}

export function appendRequestErrorResponse(error: unknown) {
  if (error instanceof AppendRequestError) {
    return appendJson({ error: error.message }, error.status)
  }
  console.error("ETL Append request parsing failed.", {
    message: error instanceof Error ? error.message : "Unknown request parsing error.",
  })
  return appendJson({ error: "Unable to read the Append request." }, 400)
}
