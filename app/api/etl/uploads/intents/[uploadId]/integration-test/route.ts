import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"

export const runtime = "nodejs"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bucketName = "etl-source-files"

type IntegrationIntent = {
  ok: true
  upload_id: string
  bucket_id: typeof bucketName
  object_path: string
  content_type: string
  declared_size_bytes: number
  status: "authorized"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sanitizeDiagnosticText(value: unknown) {
  if (typeof value !== "string") return null

  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, "[token redacted]")
    .replace(/\bsb[_-]?(?:publishable|secret)[_-][A-Za-z0-9_-]+\b/gi, "[key redacted]")
    .replace(/\bsbp_[A-Za-z0-9_-]+\b/gi, "[key redacted]")
    .replace(/\b[A-Za-z0-9_-]{80,}\b/g, "[opaque value redacted]")
    .replace(/\b(cookie|authorization|token|signature|api[\s_-]?key|service[\s_-]?role[\s_-]?key)\b\s*[:=]\s*[^,\s;]+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 240)
}

function getSafeErrorDetails(error: unknown) {
  if (!isRecord(error)) {
    return { code: "unknown", message: "No error details were provided." }
  }

  const cause = isRecord(error.cause) ? error.cause : null
  const code = sanitizeDiagnosticText(
    error.code ?? error.statusCode ?? cause?.code ?? cause?.statusCode,
  )
  const message = sanitizeDiagnosticText(error.message ?? cause?.message)
  const upstreamStatus = typeof error.status === "number" && Number.isInteger(error.status)
    ? error.status
    : typeof error.statusCode === "string" && /^\d{3}$/.test(error.statusCode)
      ? Number(error.statusCode)
      : null

  return {
    code: code ?? "unknown",
    message: message ?? "No error message was provided.",
    upstreamStatus,
  }
}

function integrationFailureResponse(
  stage: string,
  status: number,
  error: unknown,
  publicError: string,
) {
  const details = getSafeErrorDetails(error)
  const diagnostic = {
    stage,
    http_status: status,
    ...(details.upstreamStatus === null ? {} : { upstream_status: details.upstreamStatus }),
    code: details.code,
    message: details.message,
  }
  console.error("ETL local integration request failed.", diagnostic)
  return appendJson({ error: publicError, diagnostic }, status)
}

function isLocalDevelopmentRequest(request: Request) {
  if (process.env.NODE_ENV !== "development") return false
  try {
    const hostname = new URL(request.url).hostname
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
  } catch {
    return false
  }
}

async function authorizeLocalAdmin(request: Request) {
  let user: User
  try {
    user = await requireEtlAdmin()
  } catch (error) {
    if (error instanceof EtlAuthorizationError) {
      return { user: null, response: appendJson({ error: error.message }, error.status) }
    }

    console.error("ETL local integration authorization failed.", getSafeErrorDetails(error))
    return {
      user: null,
      response: appendJson({ error: "ETL administrator authorization is unavailable." }, 500),
    }
  }

  if (!isSameOriginRequest(request)) {
    return {
      user: null,
      response: appendJson({ error: "Cross-origin requests are not allowed." }, 403),
    }
  }

  if (!isLocalDevelopmentRequest(request)) {
    return {
      user: null,
      response: appendJson({ error: "Local integration endpoint is unavailable." }, 404),
    }
  }

  return { user, response: null }
}

function isIntegrationIntent(value: unknown, requestedUploadId: string): value is IntegrationIntent {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.upload_id === requestedUploadId &&
    value.bucket_id === bucketName &&
    value.object_path === `incoming/v1/${requestedUploadId}/source.csv` &&
    value.content_type === "text/csv" &&
    typeof value.declared_size_bytes === "number" &&
    Number.isSafeInteger(value.declared_size_bytes) &&
    value.declared_size_bytes > 0 &&
    value.declared_size_bytes <= 4096 &&
    value.status === "authorized"
}

function rpcErrorResponse(data: unknown) {
  if (isRecord(data) && data.code === "integration_test_intent_not_found") {
    return appendJson({ error: "Synthetic integration intent was not found." }, 404)
  }
  if (isRecord(data) && data.code === "integration_test_intent_invalid") {
    return appendJson({ error: "Synthetic integration intent is not available." }, 409)
  }
  return null
}

export async function GET(
  request: Request,
  context: { params: Promise<{ uploadId: string }> },
) {
  const authorization = await authorizeLocalAdmin(request)
  if (authorization.response) return authorization.response

  const { uploadId } = await context.params
  if (!uuidPattern.test(uploadId)) {
    return appendJson({ error: "Invalid upload identifier." }, 400)
  }
  const normalizedUploadId = uploadId.toLowerCase()

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch (error) {
    return integrationFailureResponse(
      "admin_client",
      503,
      error,
      "ETL integration metadata service is unavailable.",
    )
  }

  let result
  try {
    result = await admin.rpc("etl_inspect_upload_integration_test", {
      p_upload_id: normalizedUploadId,
      p_requested_by: authorization.user!.id,
    })
  } catch (error) {
    return integrationFailureResponse(
      "inspection_rpc_transport",
      502,
      error,
      "Unable to inspect the synthetic upload intent.",
    )
  }

  if (result.error) {
    return integrationFailureResponse(
      "inspection_rpc",
      502,
      result.error,
      "Unable to inspect the synthetic upload intent.",
    )
  }

  const rejected = rpcErrorResponse(result.data)
  if (rejected) return rejected
  if (!isIntegrationIntent(result.data, normalizedUploadId)) {
    return integrationFailureResponse(
      "inspection_rpc_contract",
      502,
      {
        code: "invalid_rpc_response",
        message: "RPC returned data outside the expected synthetic intent contract.",
      },
      "Integration metadata service returned an invalid response.",
    )
  }

  let info
  try {
    info = await admin.storage.from(bucketName).info(result.data.object_path)
  } catch (error) {
    return integrationFailureResponse(
      "storage_info_transport",
      502,
      error,
      "Unable to inspect the uploaded object.",
    )
  }

  if (info.error) {
    const status = info.error.status === 404 || info.error.statusCode === "404"
      ? 404
      : 502
    return integrationFailureResponse(
      "storage_info",
      status,
      info.error,
      "Uploaded object metadata is unavailable.",
    )
  }

  const matchesIntent =
    info.data.size === result.data.declared_size_bytes &&
    info.data.contentType === result.data.content_type

  if (!matchesIntent) {
    return integrationFailureResponse(
      "storage_metadata_mismatch",
      409,
      {
        code: "metadata_mismatch",
        message: "Storage object size or content type does not match the upload intent.",
      },
      "Uploaded object metadata does not match the upload intent.",
    )
  }

  return appendJson({
    upload_id: normalizedUploadId,
    object_path: result.data.object_path,
    status: result.data.status,
    metadata: {
      size: info.data.size,
      content_type: info.data.contentType,
      last_modified: info.data.lastModified,
    },
    matches_intent: matchesIntent,
  }, 200)
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ uploadId: string }> },
) {
  const authorization = await authorizeLocalAdmin(request)
  if (authorization.response) return authorization.response

  const { uploadId } = await context.params
  if (!uuidPattern.test(uploadId)) {
    return appendJson({ error: "Invalid upload identifier." }, 400)
  }
  const normalizedUploadId = uploadId.toLowerCase()

  let admin
  try {
    admin = getSupabaseAdminClient()
  } catch (error) {
    console.error("ETL integration cleanup client is unavailable.", {
      message: error instanceof Error ? error.message : "Unknown configuration error.",
    })
    return appendJson({ error: "ETL integration cleanup service is unavailable." }, 503)
  }

  let prepared
  try {
    prepared = await admin.rpc("etl_begin_upload_integration_cleanup", {
      p_upload_id: normalizedUploadId,
      p_requested_by: authorization.user!.id,
    })
  } catch (error) {
    console.error("ETL integration cleanup preparation failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({ error: "Unable to prepare synthetic object cleanup." }, 502)
  }

  if (prepared.error) {
    console.error("ETL integration cleanup preparation returned an error.", {
      code: prepared.error.code ?? "unknown",
    })
    return appendJson({ error: "Unable to prepare synthetic object cleanup." }, 502)
  }

  const rejected = rpcErrorResponse(prepared.data)
  if (rejected) return rejected
  if (!isRecord(prepared.data) || prepared.data.ok !== true) {
    return appendJson({ error: "Synthetic upload is not eligible for cleanup." }, 409)
  }
  if (prepared.data.already_cleaned === true) {
    return appendJson({ status: "cleaned", already_cleaned: true }, 200)
  }

  const expectedObjectPath = `incoming/v1/${normalizedUploadId}/source.csv`
  const expectedOverridePath = `incoming/v1/${normalizedUploadId}/path-override.csv`
  if (
    prepared.data.object_path !== expectedObjectPath ||
    prepared.data.path_override_test !== expectedOverridePath
  ) {
    console.error("ETL integration cleanup RPC returned an invalid object path.")
    return appendJson({ error: "Cleanup service returned an invalid object path." }, 502)
  }

  let removal
  try {
    removal = await admin.storage.from(bucketName).remove([
      expectedObjectPath,
      expectedOverridePath,
    ])
  } catch {
    console.error("ETL integration object cleanup failed.")
    return appendJson({ error: "Unable to remove the synthetic test objects." }, 502)
  }

  if (removal.error) {
    console.error("ETL integration object cleanup returned an error.", {
      statusCode: removal.error.statusCode ?? "unknown",
    })
    return appendJson({ error: "Unable to remove the synthetic test objects." }, 502)
  }

  let completed
  try {
    completed = await admin.rpc("etl_complete_upload_integration_cleanup", {
      p_upload_id: normalizedUploadId,
      p_requested_by: authorization.user!.id,
    })
  } catch (error) {
    console.error("ETL integration cleanup completion failed.", {
      message: error instanceof Error ? error.message : "Unknown RPC error.",
    })
    return appendJson({
      error: "Object removal succeeded, but cleanup status could not be confirmed.",
      status: "cleanup_pending",
    }, 502)
  }

  if (completed.error || !isRecord(completed.data) || completed.data.ok !== true) {
    console.error("ETL integration cleanup completion was not confirmed.", {
      code: completed.error?.code ?? "unknown",
    })
    return appendJson({
      error: "Object removal succeeded, but cleanup status could not be confirmed.",
      status: "cleanup_pending",
    }, 502)
  }

  return appendJson({
    upload_id: normalizedUploadId,
    status: "cleaned",
    removed_object_paths: [expectedObjectPath, expectedOverridePath],
  }, 200)
}
