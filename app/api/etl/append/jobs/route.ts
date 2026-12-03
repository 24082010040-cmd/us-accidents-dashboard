import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import {
  appendJson,
  appendRpcErrorResponse,
  appendRequestErrorResponse,
  authorizeAppendRequest,
  isSameOriginRequest,
  readAppendJson,
} from "@/lib/etl/server/append-api"
import { validateAppendJobRequest } from "@/lib/etl/server/append-validation"

export const runtime = "nodejs"

type CreatedAppendJob = {
  jobId: string
  expectedRows: number
  expectedBatches: number
  replayed: boolean
}

function isCreatedAppendJob(value: unknown): value is CreatedAppendJob {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  return typeof result.jobId === "string" &&
    typeof result.expectedRows === "number" &&
    typeof result.expectedBatches === "number" &&
    typeof result.replayed === "boolean"
}

export async function POST(request: Request) {
  const authorization = await authorizeAppendRequest()
  if (!authorization.ok) return authorization.response

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  let body: unknown
  try {
    body = await readAppendJson(request)
  } catch (error) {
    return appendRequestErrorResponse(error)
  }

  const validation = validateAppendJobRequest(body)
  if (!validation.ok) {
    return appendJson({ error: "Invalid Append job request.", issues: validation.issues }, 422)
  }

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
    result = await admin.rpc("etl_create_append_job", {
      p_request_key: validation.value.requestKey,
      p_requested_by: authorization.user.id,
      p_expected_rows: validation.value.expectedRows,
    })
  } catch (error) {
    console.error("ETL Append job creation request failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({ error: "Unable to create the ETL Append job." }, 502)
  }

  if (result.error) return appendRpcErrorResponse(result.error)
  if (!isCreatedAppendJob(result.data)) {
    console.error("ETL Append job RPC returned an invalid response.")
    return appendJson({ error: "ETL Append job service returned an invalid response." }, 502)
  }

  return appendJson(result.data, result.data.replayed ? 200 : 201)
}
