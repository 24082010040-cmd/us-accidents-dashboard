import type { User } from "@supabase/supabase-js"
import { detectAccidentColumnMappings } from "@/lib/accident-column-mapping"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"
import { readCsvHeaders } from "@/lib/etl/server/upload-job-mapping"
import { openUploadSourceStream } from "@/lib/etl/server/upload-source-stream"
import { createAppendResumeDeadline } from "@/lib/etl/server/append-resume-deadline"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bucketName = "etl-source-files"
const resumeDeadlineMs = 40_000
type ResumeStage = "rpc_context" | "storage_signed_url" | "storage_download" | "csv_headers"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stageFailure(stage: ResumeStage, timedOut: boolean) {
  const label: Record<ResumeStage, string> = {
    rpc_context: "verify the existing job",
    storage_signed_url: "authorize private Storage access",
    storage_download: "download the existing source file",
    csv_headers: "read CSV headers",
  }
  console.error("ETL Append resume stage failed.", {
    stage,
    code: timedOut ? "resume_timeout" : `resume_${stage}_failed`,
  })
  return appendJson({
    error: timedOut
      ? `Resume timed out while trying to ${label[stage]}.`
      : `Resume could not ${label[stage]}.`,
    code: timedOut ? "resume_timeout" : `resume_${stage}_failed`,
    stage,
  }, timedOut ? 504 : stage === "csv_headers" ? 422 : 502)
}

export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) return appendJson({ error: error.message }, error.status)
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }
  if (!isSameOriginRequest(request)) return appendJson({ error: "Cross-origin requests are not allowed." }, 403)

  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return appendJson({ error: "Invalid ETL job identifier." }, 400)
  const normalizedJobId = jobId.toLowerCase()

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    return appendJson({ error: "ETL resume service is not configured." }, 503)
  }

  const deadline = createAppendResumeDeadline(request.signal, resumeDeadlineMs)
  let currentStage: ResumeStage = "rpc_context"
  const startStage = (stage: ResumeStage) => {
    currentStage = stage
    console.info("ETL Append resume stage started.", { stage })
  }
  const finishStage = (stage: ResumeStage) => {
    console.info("ETL Append resume stage completed.", { stage })
  }

  try {
    startStage("rpc_context")
    const result = await admin.rpc("etl_get_upload_job_mapping_context", {
      p_job_id: normalizedJobId,
      p_requested_by: user.id,
    }).abortSignal(deadline.signal)
    finishStage("rpc_context")
    if (result.error) return stageFailure("rpc_context", false)
    if (isRecord(result.data) && result.data.ok === false) {
      if (result.data.code === "job_not_found") return appendJson({ error: "ETL job was not found." }, 404)
      return appendJson({ error: "ETL job is not linked to a completed upload intent." }, 409)
    }

    const value = result.data
    if (
      !isRecord(value) ||
      value.ok !== true ||
      value.jobId !== normalizedJobId ||
      value.method !== "append" ||
      value.jobStatus !== "created" ||
      value.mapping !== null ||
      value.mappingSourceSha256 !== null
    ) {
      return appendJson({ error: "Only an unmapped Append job in created status can be resumed." }, 409)
    }
    if (
      typeof value.uploadId !== "string" || !uuidPattern.test(value.uploadId) ||
      value.bucketId !== bucketName ||
      value.objectPath !== `incoming/v1/${value.uploadId}/source.csv` ||
      typeof value.contentType !== "string" ||
      typeof value.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sourceSha256) ||
      value.jobSourceSha256 !== value.sourceSha256
    ) {
      return appendJson({ error: "Append job source metadata does not match its upload intent." }, 409)
    }

    const source = await openUploadSourceStream(admin, {
      uploadId: value.uploadId,
      bucketId: value.bucketId,
      objectPath: value.objectPath,
      contentType: value.contentType,
    }, {
      signal: deadline.signal,
      onStage: (stage, phase) => phase === "started" ? startStage(stage) : finishStage(stage),
    })
    startStage("csv_headers")
    const headers = await readCsvHeaders(source, deadline.signal)
    finishStage("csv_headers")
    return appendJson({
      job_id: normalizedJobId,
      mapping: detectAccidentColumnMappings(headers),
    })
  } catch {
    if (deadline.timedOut) return stageFailure(currentStage, true)
    if (request.signal.aborted) {
      return appendJson({ error: "Resume request was cancelled.", code: "resume_cancelled", stage: currentStage }, 499)
    }
    return stageFailure(currentStage, false)
  } finally {
    deadline.dispose()
  }
}
