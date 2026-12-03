import type { User } from "@supabase/supabase-js"
import { after } from "next/server"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"
import { openUploadSourceStream } from "@/lib/etl/server/upload-source-stream"
import { runUploadEtlWorker } from "@/lib/etl/server/upload-etl-worker"
import {
  readCsvHeaders,
  readUploadJobMappingRequest,
  UploadJobMappingRequestError,
  validateUploadJobMapping,
} from "@/lib/etl/server/upload-job-mapping"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bucketName = "etl-source-files"
const allowedContentTypes = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream",
  "text/plain",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isMappingContext(value: unknown, jobId: string): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.jobId === jobId &&
    typeof value.uploadId === "string" &&
    uuidPattern.test(value.uploadId) &&
    (value.method === "append" || value.method === "replace") &&
    typeof value.jobStatus === "string" &&
    (value.mapping === null || Array.isArray(value.mapping)) &&
    (value.mappingSourceSha256 === null || typeof value.mappingSourceSha256 === "string") &&
    typeof value.sourceSha256 === "string" &&
    typeof value.jobSourceSha256 === "string" &&
    value.bucketId === bucketName &&
    value.objectPath === `incoming/v1/${value.uploadId}/source.csv` &&
    typeof value.contentType === "string" &&
    allowedContentTypes.has(value.contentType) &&
    typeof value.sourceSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.sourceSha256)
}

function mappingContextError(value: Record<string, unknown>) {
  if (value.code === "job_not_found") {
    return appendJson({ error: "ETL job was not found." }, 404)
  }
  if (value.code === "job_link_invalid") {
    return appendJson({ error: "ETL job is not linked to a completed upload intent." }, 409)
  }
  return appendJson({ error: "ETL job is not available for mapping." }, 409)
}

export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return appendJson({ error: error.message }, error.status)
    }
    console.error("ETL job-mapping authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) {
    return appendJson({ error: "Invalid ETL job identifier." }, 400)
  }
  const normalizedJobId = jobId.toLowerCase()

  let input: unknown
  try {
    input = await readUploadJobMappingRequest(request)
  } catch (error) {
    if (error instanceof UploadJobMappingRequestError) {
      return appendJson({ error: error.message }, error.status)
    }
    console.error("ETL job-mapping request could not be read.")
    return appendJson({ error: "Unable to read the mapping request." }, 400)
  }

  if (
    !isRecord(input) ||
    Object.keys(input).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(input, "mapping")
  ) {
    return appendJson({ error: "Request must contain only a mapping array." }, 422)
  }

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL job-mapping Admin client is unavailable.")
    return appendJson({ error: "ETL job-mapping service is not configured." }, 503)
  }

  let contextResult
  try {
    contextResult = await admin.rpc("etl_get_upload_job_mapping_context", {
      p_job_id: normalizedJobId,
      p_requested_by: user.id,
    })
  } catch {
    console.error("ETL job-mapping context RPC did not return a result.")
    return appendJson({ error: "Unable to verify the ETL job mapping context." }, 502)
  }
  if (contextResult.error) {
    console.error("ETL job-mapping context RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(contextResult.error.code ?? "")
        ? contextResult.error.code
        : "unknown",
    })
    return appendJson({ error: "Unable to verify the ETL job mapping context." }, 502)
  }
  if (isRecord(contextResult.data) && contextResult.data.ok === false) {
    return mappingContextError(contextResult.data)
  }
  if (!isMappingContext(contextResult.data, normalizedJobId)) {
    console.error("ETL job-mapping context RPC returned invalid metadata.")
    return appendJson({ error: "ETL job-mapping service returned invalid metadata." }, 502)
  }
  if (contextResult.data.method === "append" && (
    contextResult.data.jobStatus !== "created" ||
    contextResult.data.mapping !== null ||
    contextResult.data.mappingSourceSha256 !== null
  )) {
    return appendJson({ error: "Only an unmapped Append job in created status can accept a mapping." }, 409)
  }
  if (contextResult.data.method === "append" && (
    contextResult.data.sourceSha256 !== contextResult.data.jobSourceSha256 ||
    !/^[0-9a-f]{64}$/.test(contextResult.data.sourceSha256 as string)
  )) {
    return appendJson({ error: "Append job source metadata does not match its upload intent." }, 409)
  }

  let headers: string[]
  try {
    const source = await openUploadSourceStream(admin, {
      uploadId: contextResult.data.uploadId as string,
      bucketId: contextResult.data.bucketId as string,
      objectPath: contextResult.data.objectPath as string,
      contentType: contextResult.data.contentType as string,
    })
    headers = await readCsvHeaders(source)
  } catch (error) {
    if (error instanceof Error && "status" in error && typeof error.status === "number") {
      const code = "code" in error && typeof error.code === "string" ? error.code : "source_header_invalid"
      const status = "retryable" in error && error.retryable === true ? 502 : 422
      return appendJson({ error: "Unable to validate the CSV mapping against the upload source.", code }, status)
    }
    console.error("ETL job-mapping source header could not be read.")
    return appendJson({ error: "Unable to read CSV headers from the upload source." }, 422)
  }

  let mapping
  try {
    mapping = validateUploadJobMapping(headers, input.mapping)
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "mapping_invalid"
    return appendJson({
      error: "Column mapping does not match the verified CSV header.",
      code,
    }, 422)
  }

  let saved
  try {
    saved = await admin.rpc("etl_save_upload_job_mapping", {
      p_job_id: normalizedJobId,
      p_requested_by: user.id,
      p_source_headers: headers,
      p_mapping: mapping,
    })
  } catch {
    console.error("ETL job-mapping persistence RPC did not return a result.")
    return appendJson({ error: "Unable to save the validated column mapping." }, 502)
  }
  if (saved.error) {
    const safeErrorCode = /^[A-Za-z0-9_-]{1,32}$/.test(saved.error.code ?? "")
      ? saved.error.code
      : "unknown"
    const diagnostic = {
      code: safeErrorCode,
      status: Number.isInteger(saved.status) ? saved.status : null,
    }
    console.error(`ETL job-mapping persistence RPC failed. ${JSON.stringify(diagnostic)}`)
    return appendJson({ error: "Unable to save the validated column mapping." }, 502)
  }
  if (!isRecord(saved.data) || saved.data.ok !== true || typeof saved.data.replayed !== "boolean") {
    if (isRecord(saved.data) && saved.data.ok === false) {
      if (saved.data.code === "mapping_conflict") {
        return appendJson({ error: "A different mapping is already saved for this job." }, 409)
      }
      if (saved.data.code === "job_status_invalid") {
        return appendJson({ error: "Mapping cannot be changed after worker processing begins." }, 409)
      }
      if (saved.data.code === "mapping_invalid" ||
          saved.data.code === "mapping_headers_invalid" ||
          saved.data.code === "mapping_source_invalid" ||
          saved.data.code === "mapping_target_invalid" ||
          saved.data.code === "mapping_suggestion_invalid" ||
          saved.data.code === "accident_id_mapping_required") {
        return appendJson({ error: "Server rejected the column mapping.", code: saved.data.code }, 422)
      }
      return appendJson({ error: "ETL job is not available for mapping." }, 409)
    }
    console.error("ETL job-mapping persistence RPC returned an invalid response.")
    return appendJson({ error: "ETL job-mapping service returned an invalid response." }, 502)
  }

  if (contextResult.data.method === "append" && saved.data.replayed) {
    return appendJson({
      job_id: normalizedJobId,
      mapping_saved: true,
      replayed: true,
    })
  }

  after(async () => {
    try {
      const workerResult = await runUploadEtlWorker(normalizedJobId)
      if (!workerResult.ok) {
        console.error("ETL upload worker did not complete successfully.", {
          jobId: normalizedJobId,
          code: /^[a-z0-9_]{1,64}$/.test(workerResult.code) ? workerResult.code : "unknown",
          jobStatus: workerResult.jobStatus,
        })
      }
    } catch {
      console.error("ETL upload worker runtime failed.", { jobId: normalizedJobId })
    }
  })

  return appendJson({
    job_id: normalizedJobId,
    mapping_saved: true,
    replayed: saved.data.replayed,
  }, saved.data.replayed ? 200 : 201)
}
