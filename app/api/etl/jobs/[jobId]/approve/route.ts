import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import {
  AppendRequestError,
  appendJson,
  isSameOriginRequest,
  readAppendJson,
} from "@/lib/etl/server/append-api"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const methods = new Set(["append", "replace", "manual"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function rpcErrorResponse(code: string) {
  switch (code) {
    case "job_not_found":
      return appendJson({ error: "ETL job was not found.", code }, 404)
    case "status_conflict":
      return appendJson({ error: "Only jobs in review_required status can be approved.", code }, 409)
    case "staging_incomplete":
      return appendJson({ error: "The job staging data is incomplete or inconsistent.", code }, 409)
    case "invalid_rows_present":
      return appendJson({ error: "Jobs with invalid rows cannot be approved.", code }, 409)
    case "warning_acknowledgment_required":
      return appendJson({ error: "Acknowledge the job warnings before approval.", code }, 422)
    case "manual_record_count_invalid":
      return appendJson({ error: "Manual Input approval requires exactly one staged record.", code }, 409)
    case "worker_lease_active":
      return appendJson({ error: "The ETL worker still has an active lease for this job.", code }, 409)
    case "approval_already_recorded":
      return appendJson({ error: "This job already has an approval record.", code }, 409)
    case "warning_count_mismatch":
      return appendJson({ error: "The job warning totals do not match its staged batches.", code }, 409)
    case "method_invalid":
      return appendJson({ error: "This ETL job method cannot be approved.", code }, 409)
    case "approval_request_invalid":
      return appendJson({ error: "The approval request is invalid.", code }, 400)
    default:
      return appendJson({ error: "The ETL job could not be approved.", code: "approval_rejected" }, 409)
  }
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
    console.error("ETL job-approval authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return appendJson({ error: "Invalid ETL job identifier." }, 400)
  const normalizedJobId = jobId.toLowerCase()

  let body: unknown
  try {
    body = await readAppendJson(request)
  } catch (error) {
    if (error instanceof AppendRequestError) return appendJson({ error: error.message }, error.status)
    return appendJson({ error: "Unable to read the approval request." }, 400)
  }
  if (!isRecord(body) || Object.keys(body).some((key) => key !== "acknowledge_warnings") ||
      ("acknowledge_warnings" in body && typeof body.acknowledge_warnings !== "boolean")) {
    return appendJson({ error: "Approval body may contain only a boolean acknowledge_warnings field." }, 400)
  }
  const acknowledgeWarnings = body.acknowledge_warnings === true

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL job-approval Admin client is unavailable.")
    return appendJson({ error: "ETL job-approval service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_approve_job", {
      p_job_id: normalizedJobId,
      p_approved_by: user.id,
      p_acknowledge_warnings: acknowledgeWarnings,
    })
  } catch {
    console.error("ETL job-approval RPC did not return a result.")
    return appendJson({ error: "Unable to approve the ETL job." }, 502)
  }
  if (result.error) {
    console.error("ETL job-approval RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "") ? result.error.code : "unknown",
    })
    return appendJson({ error: "Unable to approve the ETL job because of a database error." }, 502)
  }

  if (isRecord(result.data) && result.data.ok === false && typeof result.data.code === "string") {
    return rpcErrorResponse(result.data.code)
  }
  if (!isRecord(result.data) || result.data.ok !== true ||
      result.data.jobId !== normalizedJobId || !methods.has(String(result.data.method)) ||
      result.data.jobStatus !== "ready" || typeof result.data.approvedAt !== "string" ||
      typeof result.data.warningsAcknowledged !== "boolean") {
    console.error("ETL job-approval RPC returned invalid metadata.")
    return appendJson({ error: "ETL job-approval service returned invalid metadata." }, 502)
  }

  return appendJson({
    job_id: normalizedJobId,
    method: result.data.method,
    status: "ready",
    approved_at: result.data.approvedAt,
    warnings_acknowledged: result.data.warningsAcknowledged,
  })
}
