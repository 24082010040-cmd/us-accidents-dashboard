import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function contextError(value: Record<string, unknown>) {
  if (value.code === "job_not_found") {
    return appendJson({ error: "ETL job was not found." }, 404)
  }
  if (value.code === "job_link_invalid") {
    return appendJson({ error: "ETL job is not linked to a completed upload intent." }, 409)
  }
  return appendJson({ error: "ETL job is not available for status monitoring." }, 409)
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
    console.error("ETL Append job-status authorization failed.")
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

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL Append job-status Admin client is unavailable.")
    return appendJson({ error: "ETL job-status service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_get_upload_job_mapping_context", {
      p_job_id: normalizedJobId,
      p_requested_by: user.id,
    })
  } catch {
    console.error("ETL Append job-status RPC did not return a result.")
    return appendJson({ error: "Unable to read the ETL job status." }, 502)
  }
  if (result.error) {
    console.error("ETL Append job-status RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "")
        ? result.error.code
        : "unknown",
    })
    return appendJson({ error: "Unable to read the ETL job status." }, 502)
  }
  if (isRecord(result.data) && result.data.ok === false) {
    return contextError(result.data)
  }
  if (
    !isRecord(result.data) ||
    result.data.ok !== true ||
    result.data.jobId !== normalizedJobId ||
    result.data.method !== "append" ||
    typeof result.data.jobStatus !== "string" ||
    !jobStatuses.has(result.data.jobStatus)
  ) {
    console.error("ETL Append job-status RPC returned invalid metadata.")
    return appendJson({ error: "ETL job-status service returned invalid metadata." }, 502)
  }

  return appendJson({
    job_id: normalizedJobId,
    method: result.data.method,
    status: result.data.jobStatus,
  })
}
