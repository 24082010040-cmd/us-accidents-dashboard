import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const methods = new Set(["append", "replace", "manual"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finalizationError(code: string) {
  switch (code) {
    case "job_not_found":
      return appendJson({ error: "ETL job was not found.", code }, 404)
    case "status_conflict":
      return appendJson({ error: "Only approved jobs in ready status can be finalized.", code }, 409)
    case "approval_missing":
      return appendJson({ error: "This job does not have a valid server approval.", code }, 409)
    case "staging_incomplete":
      return appendJson({ error: "The staged rows or batches are incomplete or inconsistent.", code }, 409)
    case "worker_lease_active":
      return appendJson({ error: "The ETL worker still has an active lease for this job.", code }, 409)
    case "warning_acknowledgment_missing":
      return appendJson({ error: "The job warning acknowledgment is missing or invalid.", code }, 409)
    case "manual_record_count_invalid":
      return appendJson({ error: "Manual Input finalization requires exactly one staged record.", code }, 409)
    case "duplicate_accident_id":
      return appendJson({ error: "At least one Append or Manual Input accident_id already exists in public.accidents.", code }, 409)
    case "replace_duplicate_accident_id":
      return appendJson({ error: "Replace staging contains duplicate accident_id values.", code }, 409)
    case "replace_foreign_keys_present":
      return appendJson({ error: "Replace is blocked because foreign keys reference public.accidents.", code }, 409)
    case "target_unique_key_missing":
      return appendJson({ error: "Finalization requires a unique accident_id key on public.accidents.", code }, 503)
    case "method_invalid":
      return appendJson({ error: "This ETL method cannot be finalized.", code }, 409)
    case "finalization_request_invalid":
      return appendJson({ error: "The finalization request is invalid.", code }, 400)
    case "completed_job_metadata_invalid":
      return appendJson({ error: "The completed job metadata is inconsistent.", code }, 409)
    default:
      return appendJson({ error: "The ETL job could not be finalized." }, 409)
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) return appendJson({ error: error.message }, error.status)
    console.error("ETL job-finalization authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { jobId } = await context.params
  if (!uuidPattern.test(jobId)) return appendJson({ error: "Invalid ETL job identifier." }, 400)

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL job-finalization Admin client is unavailable.")
    return appendJson({ error: "ETL job-finalization service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_finalize_job", {
      p_job_id: jobId.toLowerCase(),
    })
  } catch {
    console.error("ETL job-finalization RPC did not return a result.")
    return appendJson({ error: "Unable to finalize the ETL job." }, 502)
  }
  if (result.error) {
    console.error("ETL job-finalization RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "") ? result.error.code : "unknown",
    })
    return appendJson({ error: "Unable to finalize the ETL job because of a database error." }, 502)
  }
  if (isRecord(result.data) && result.data.ok === false && typeof result.data.code === "string") {
    return finalizationError(result.data.code)
  }

  if (!isRecord(result.data) || result.data.ok !== true ||
      result.data.jobId !== jobId.toLowerCase() || typeof result.data.method !== "string" ||
      !methods.has(result.data.method) || result.data.jobStatus !== "completed" ||
      typeof result.data.completedAt !== "string" ||
      typeof result.data.completedRows !== "number" || !Number.isSafeInteger(result.data.completedRows) ||
      result.data.completedRows < 1 || typeof result.data.replayed !== "boolean") {
    console.error("ETL job-finalization RPC returned invalid metadata.")
    return appendJson({ error: "ETL job-finalization service returned invalid metadata." }, 502)
  }

  return appendJson({
    job_id: result.data.jobId,
    method: result.data.method,
    status: "completed",
    completed_at: result.data.completedAt,
    completed_rows: result.data.completedRows,
    replayed: result.data.replayed,
  })
}
