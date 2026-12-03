import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import {
  appendJson,
  isSameOriginRequest,
} from "@/lib/etl/server/append-api"
import {
  readUploadIntentJson,
  UploadIntentRequestError,
  validateUploadIntentRequest,
} from "@/lib/etl/server/upload-intent-validation"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uploadIntentStatuses = new Set([
  "pending",
  "authorized",
  "uploaded",
  "verifying",
  "verified",
  "job_created",
  "failed",
  "cancelled",
  "expired",
  "cleanup_pending",
  "cleaned",
])

type CreatedUploadIntent = {
  ok: true
  upload_id: string
  object_path: string
  status: string
  expires_at: string
  replayed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCreatedUploadIntent(value: unknown): value is CreatedUploadIntent {
  if (!isRecord(value)) return false
  return value.ok === true &&
    typeof value.upload_id === "string" &&
    uuidPattern.test(value.upload_id) &&
    typeof value.object_path === "string" &&
    value.object_path === `incoming/v1/${value.upload_id}/source.csv` &&
    typeof value.status === "string" &&
    uploadIntentStatuses.has(value.status) &&
    typeof value.expires_at === "string" &&
    Number.isFinite(Date.parse(value.expires_at)) &&
    typeof value.replayed === "boolean"
}

export async function POST(request: Request) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return appendJson({ error: error.message }, error.status)
    }

    console.error("ETL upload-intent authorization failed.", {
      message: error instanceof Error ? error.message : "Unknown authorization error.",
    })
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  let body: unknown
  try {
    body = await readUploadIntentJson(request)
  } catch (error) {
    if (error instanceof UploadIntentRequestError) {
      return appendJson({ error: error.message }, error.status)
    }
    console.error("ETL upload-intent request parsing failed.", {
      message: error instanceof Error ? error.message : "Unknown request parsing error.",
    })
    return appendJson({ error: "Unable to read the upload-intent request." }, 400)
  }

  const validation = validateUploadIntentRequest(body)
  if (!validation.ok) {
    return appendJson({
      error: "Invalid upload-intent request.",
      issues: validation.issues,
    }, 422)
  }

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch (error) {
    console.error("ETL upload-intent admin client is unavailable.", {
      message: error instanceof Error ? error.message : "Unknown configuration error.",
    })
    return appendJson({ error: "ETL upload-intent service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_create_upload_intent", {
      p_request_key: validation.value.requestKey,
      p_requested_by: user.id,
      p_method: validation.value.method,
      p_original_file_name: validation.value.originalFileName,
      p_declared_size_bytes: validation.value.declaredSizeBytes,
      p_content_type: validation.value.contentType,
    })
  } catch (error) {
    console.error("ETL upload-intent RPC request failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({ error: "Unable to create the upload intent." }, 502)
  }

  if (result.error) {
    if (result.error.code === "22023") {
      return appendJson({ error: "Invalid upload-intent request." }, 422)
    }
    if (result.error.code === "PGRST202") {
      return appendJson({ error: "ETL upload-intent RPC is not deployed." }, 503)
    }
    console.error("ETL upload-intent RPC failed.", {
      code: result.error.code ?? "unknown",
    })
    return appendJson({ error: "Upload-intent creation failed." }, 502)
  }

  if (isRecord(result.data) && result.data.ok === false) {
    if (result.data.code === "request_key_conflict") {
      return appendJson({
        error: "requestKey is already associated with different upload metadata.",
        code: "request_key_conflict",
      }, 409)
    }
    if (result.data.code === "invalid_upload_intent") {
      return appendJson({ error: "Invalid upload-intent request." }, 422)
    }
  }

  if (!isCreatedUploadIntent(result.data)) {
    console.error("ETL upload-intent RPC returned an invalid response.")
    return appendJson({ error: "ETL upload-intent service returned an invalid response." }, 502)
  }

  return appendJson({
    upload_id: result.data.upload_id,
    object_path: result.data.object_path,
    status: result.data.status,
    expires_at: result.data.expires_at,
    replayed: result.data.replayed,
  }, result.data.replayed ? 200 : 201)
}
