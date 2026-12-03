import { createHash } from "node:crypto"
import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import {
  AppendRequestError,
  appendJson,
  isSameOriginRequest,
  readAppendJson,
} from "@/lib/etl/server/append-api"
import { validateManualInput } from "@/lib/etl/manual-input-validation"
import { buildManualStagingRecord } from "@/lib/etl/server/manual-input-transform"

export const runtime = "nodejs"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCreatedManualJob(value: unknown): value is Record<string, unknown> & {
  ok: true
  jobId: string
  method: "manual"
  jobStatus: "review_required"
  stagedRows: 1
  warningRows: number
} {
  if (!isRecord(value)) return false
  return value.ok === true &&
    typeof value.jobId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.jobId) &&
    value.method === "manual" &&
    value.jobStatus === "review_required" &&
    value.stagedRows === 1 &&
    typeof value.warningRows === "number" &&
    Number.isSafeInteger(value.warningRows) &&
    value.warningRows >= 0
}

export async function POST(request: Request) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) return appendJson({ error: error.message }, error.status)
    console.error("ETL Manual Input authorization failed.")
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  let input: unknown
  try {
    input = await readAppendJson(request)
  } catch (error) {
    if (error instanceof AppendRequestError) {
      return appendJson({ error: error.message }, error.status)
    }
    console.error("ETL Manual Input request could not be read.")
    return appendJson({ error: "Unable to read the manual record request." }, 400)
  }

  const validation = validateManualInput(input)
  if (!validation.ok) {
    return appendJson({
      error: "The manual record failed validation.",
      issues: validation.issues,
    }, 422)
  }

  const transformed = buildManualStagingRecord(validation.input)
  if (!transformed.ok) {
    return appendJson({
      error: "The manual record failed validation.",
      issues: transformed.issues,
    }, 422)
  }

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch {
    console.error("ETL Manual Input Admin client is unavailable.")
    return appendJson({ error: "ETL Manual Input service is not configured." }, 503)
  }

  const payloadSha256 = createHash("sha256")
    .update(JSON.stringify(transformed.record), "utf8")
    .digest("hex")

  let result
  try {
    result = await admin.rpc("etl_create_manual_input_job", {
      p_requested_by: user.id,
      p_record: transformed.record,
      p_payload_sha256: payloadSha256,
      p_validation_report: transformed.warnings,
    })
  } catch {
    console.error("ETL Manual Input RPC did not return a result.")
    return appendJson({ error: "Unable to save the manual record." }, 502)
  }

  if (result.error) {
    console.error("ETL Manual Input RPC failed.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(result.error.code ?? "")
        ? result.error.code
        : "unknown",
    })
    return appendJson({ error: "Unable to save the manual record." }, 502)
  }

  if (isRecord(result.data) && result.data.ok === false) {
    if (result.data.code === "manual_record_invalid") {
      return appendJson({ error: "The manual record failed database validation." }, 422)
    }
    return appendJson({ error: "The Manual Input job could not be created." }, 409)
  }

  if (!isCreatedManualJob(result.data)) {
    console.error("ETL Manual Input RPC returned an invalid response.")
    return appendJson({ error: "ETL Manual Input service returned an invalid response." }, 502)
  }

  return appendJson({
    job_id: result.data.jobId,
    method: result.data.method,
    status: result.data.jobStatus,
    staged_rows: result.data.stagedRows,
    warning_rows: result.data.warningRows,
    invalid_rows: 0,
  }, 201)
}
