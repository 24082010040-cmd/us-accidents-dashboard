import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"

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

type PreparedSignedUpload = {
  ok: true
  upload_id: string
  method: "append" | "replace"
  bucket_id: typeof bucketName
  object_path: string
  content_type: string
  declared_size_bytes: number
  status: "authorized"
  expires_at: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPreparedSignedUpload(
  value: unknown,
  requestedUploadId: string,
): value is PreparedSignedUpload {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.upload_id === requestedUploadId &&
    (value.method === "append" || value.method === "replace") &&
    value.bucket_id === bucketName &&
    value.object_path === `incoming/v1/${requestedUploadId}/source.csv` &&
    typeof value.content_type === "string" &&
    allowedContentTypes.has(value.content_type) &&
    typeof value.declared_size_bytes === "number" &&
    Number.isSafeInteger(value.declared_size_bytes) &&
    value.declared_size_bytes > 0 &&
    value.declared_size_bytes <= 5 * 1024 ** 3 &&
    value.status === "authorized" &&
    typeof value.expires_at === "string" &&
    Number.isFinite(Date.parse(value.expires_at))
}

export async function POST(
  request: Request,
  context: { params: Promise<{ uploadId: string }> },
) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return appendJson({ error: error.message }, error.status)
    }

    console.error("ETL signed-upload authorization failed.", {
      message: error instanceof Error ? error.message : "Unknown authorization error.",
    })
    return appendJson({ error: "ETL administrator authorization is unavailable." }, 500)
  }

  if (!isSameOriginRequest(request)) {
    return appendJson({ error: "Cross-origin requests are not allowed." }, 403)
  }

  const { uploadId } = await context.params
  if (!uuidPattern.test(uploadId)) {
    return appendJson({ error: "Invalid upload identifier." }, 400)
  }
  const normalizedUploadId = uploadId.toLowerCase()

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch (error) {
    console.error("ETL signed-upload admin client is unavailable.", {
      message: error instanceof Error ? error.message : "Unknown configuration error.",
    })
    return appendJson({ error: "ETL signed-upload service is not configured." }, 503)
  }

  let result
  try {
    result = await admin.rpc("etl_prepare_signed_upload", {
      p_upload_id: normalizedUploadId,
      p_requested_by: user.id,
    })
  } catch (error) {
    console.error("ETL signed-upload authorization RPC failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({ error: "Unable to authorize this upload intent." }, 502)
  }

  if (result.error) {
    if (result.error.code === "PGRST202") {
      return appendJson({ error: "ETL signed-upload RPC is not deployed." }, 503)
    }
    console.error("ETL signed-upload authorization RPC returned an error.", {
      code: result.error.code ?? "unknown",
    })
    return appendJson({ error: "Unable to authorize this upload intent." }, 502)
  }

  if (isRecord(result.data) && result.data.ok === false) {
    if (result.data.code === "intent_not_found") {
      return appendJson({ error: "Upload intent was not found." }, 404)
    }
    if (result.data.code === "intent_expired") {
      return appendJson({ error: "Upload intent has expired." }, 410)
    }
    if (result.data.code === "intent_status_invalid") {
      return appendJson({
        error: "Upload intent is not accepting an upload.",
        status: result.data.status,
      }, 409)
    }
    if (
      result.data.code === "invalid_request" ||
      result.data.code === "intent_storage_metadata_invalid"
    ) {
      return appendJson({ error: "Upload intent is invalid." }, 409)
    }
  }

  if (!isPreparedSignedUpload(result.data, normalizedUploadId)) {
    console.error("ETL signed-upload authorization RPC returned an invalid response.")
    return appendJson({ error: "ETL signed-upload service returned an invalid response." }, 502)
  }

  let signedUpload
  try {
    signedUpload = await admin.storage
      .from(bucketName)
      .createSignedUploadUrl(result.data.object_path, { upsert: false })
  } catch {
    console.error("ETL Storage signed-upload request failed.")
    return appendJson({ error: "Unable to create signed upload authorization." }, 502)
  }

  if (signedUpload.error) {
    console.error("ETL Storage rejected the signed-upload request.", {
      statusCode: signedUpload.error.statusCode ?? "unknown",
    })
    return appendJson({ error: "Unable to create signed upload authorization." }, 502)
  }

  if (
    typeof signedUpload.data.token !== "string" ||
    signedUpload.data.token.length === 0 ||
    signedUpload.data.path !== result.data.object_path
  ) {
    console.error("ETL Storage returned invalid signed-upload metadata.")
    return appendJson({ error: "Storage returned invalid signed upload authorization." }, 502)
  }

  return appendJson({
    upload_id: result.data.upload_id,
    token: signedUpload.data.token,
    bucket_name: bucketName,
    object_name: result.data.object_path,
    content_type: result.data.content_type,
    declared_size_bytes: result.data.declared_size_bytes,
    expires_at: result.data.expires_at,
  }, 200)
}
