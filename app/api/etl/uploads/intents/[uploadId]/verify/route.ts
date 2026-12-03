import type { User } from "@supabase/supabase-js"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import { EtlAuthorizationError, requireEtlAdmin } from "@/lib/etl/server/authorization"
import { appendJson, isSameOriginRequest } from "@/lib/etl/server/append-api"
import {
  UPLOAD_BATCH_MAX_RECORDS,
  UPLOAD_MAX_APPEND_ROWS,
  UPLOAD_MAX_SIZE_BYTES,
  UploadVerificationError,
  verifyUploadedCsvStream,
} from "@/lib/etl/server/upload-verification"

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

type VerificationLease = {
  ok: true
  already_verified: false
  upload_id: string
  method: "append" | "replace"
  bucket_id: typeof bucketName
  object_path: string
  content_type: string
  declared_size_bytes: number
  status: "verifying"
  verification_token: string
  verification_lease_expires_at: string
}

type VerifiedMetadata = {
  upload_id: string
  status: "verified"
  source_sha256: string
  actual_size_bytes: number
  expected_rows: number
  expected_batches: number
  verified_at: string
}

type VerifiedIntent = VerifiedMetadata & {
  ok: true
  already_verified: true
}

type CompletedVerification = VerifiedMetadata & {
  ok: true
  already_verified: boolean
}

class VerificationRequestFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly retryable = false,
  ) {
    super(message)
    this.name = "VerificationRequestFailure"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isVerificationLease(value: unknown, uploadId: string): value is VerificationLease {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.already_verified === false &&
    value.upload_id === uploadId &&
    (value.method === "append" || value.method === "replace") &&
    value.bucket_id === bucketName &&
    value.object_path === `incoming/v1/${uploadId}/source.csv` &&
    typeof value.content_type === "string" &&
    allowedContentTypes.has(value.content_type) &&
    typeof value.declared_size_bytes === "number" &&
    Number.isSafeInteger(value.declared_size_bytes) &&
    value.declared_size_bytes > 0 &&
    value.declared_size_bytes <= UPLOAD_MAX_SIZE_BYTES &&
    value.status === "verifying" &&
    typeof value.verification_token === "string" &&
    uuidPattern.test(value.verification_token) &&
    typeof value.verification_lease_expires_at === "string" &&
    Number.isFinite(Date.parse(value.verification_lease_expires_at))
}

function isVerifiedIntent(value: unknown, uploadId: string): value is VerifiedIntent {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.already_verified === true &&
    value.upload_id === uploadId &&
    value.status === "verified" &&
    typeof value.source_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.source_sha256) &&
    typeof value.actual_size_bytes === "number" &&
    Number.isSafeInteger(value.actual_size_bytes) &&
    value.actual_size_bytes > 0 &&
    typeof value.expected_rows === "number" &&
    Number.isSafeInteger(value.expected_rows) &&
    value.expected_rows > 0 &&
    typeof value.expected_batches === "number" &&
    Number.isSafeInteger(value.expected_batches) &&
    value.expected_batches > 0 &&
    typeof value.verified_at === "string" &&
    Number.isFinite(Date.parse(value.verified_at))
}

function isCompletedVerification(value: unknown, uploadId: string): value is CompletedVerification {
  if (!isRecord(value)) return false
  const rows = value.expected_rows
  const batches = value.expected_batches
  return value.ok === true &&
    value.upload_id === uploadId &&
    value.status === "verified" &&
    typeof value.already_verified === "boolean" &&
    typeof value.source_sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.source_sha256) &&
    typeof value.actual_size_bytes === "number" &&
    Number.isSafeInteger(value.actual_size_bytes) &&
    value.actual_size_bytes > 0 &&
    value.actual_size_bytes <= UPLOAD_MAX_SIZE_BYTES &&
    typeof rows === "number" &&
    Number.isSafeInteger(rows) &&
    rows > 0 &&
    typeof batches === "number" &&
    Number.isSafeInteger(batches) &&
    batches > 0 &&
    batches === Math.ceil(rows / UPLOAD_BATCH_MAX_RECORDS) &&
    typeof value.verified_at === "string" &&
    Number.isFinite(Date.parse(value.verified_at))
}

function errorResponseForBegin(value: unknown) {
  if (!isRecord(value) || value.ok !== false) return null

  if (value.code === "intent_not_found") {
    return appendJson({ error: "Upload intent was not found." }, 404)
  }
  if (value.code === "intent_expired") {
    return appendJson({ error: "Upload intent has expired." }, 410)
  }
  if (value.code === "verification_in_progress") {
    return appendJson({ error: "Upload intent is already being verified." }, 409)
  }
  if (value.code === "intent_status_invalid") {
    return appendJson({
      error: "Upload intent is not available for verification.",
      status: typeof value.status === "string" ? value.status : "unknown",
    }, 409)
  }
  if (value.code === "intent_metadata_invalid" || value.code === "invalid_request") {
    return appendJson({ error: "Upload intent metadata is invalid." }, 409)
  }
  return null
}

function validateSignedDownloadUrl(signedUrl: string, objectPath: string) {
  const configuredUrl = process.env.SUPABASE_URL?.trim()
  if (!configuredUrl) return false

  try {
    const base = new URL(configuredUrl)
    const signed = new URL(signedUrl, base)
    const pathname = decodeURIComponent(signed.pathname)
    const expectedPath =
      `${base.pathname.replace(/\/+$/, "")}/storage/v1/object/sign/${bucketName}/${objectPath}`

    return signed.origin === base.origin &&
      signed.protocol === base.protocol &&
      signed.username === "" &&
      signed.password === "" &&
      pathname === expectedPath &&
      Boolean(signed.searchParams.get("token"))
  } catch {
    return false
  }
}

function mapParserFailure(error: UploadVerificationError) {
  if (error.retryable) {
    return new VerificationRequestFailure(error.code, error.message, 502, true)
  }
  return new VerificationRequestFailure(error.code, error.message, 422)
}

async function releaseLease(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  uploadId: string,
  requestedBy: string,
  verificationToken: string,
) {
  try {
    const result = await admin.rpc("etl_release_upload_verification", {
      p_upload_id: uploadId,
      p_requested_by: requestedBy,
      p_verification_token: verificationToken,
    })
    return !result.error && isRecord(result.data) &&
      result.data.ok === true &&
      result.data.already_verified !== true
  } catch {
    return false
  }
}

async function markVerificationFailed(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  uploadId: string,
  requestedBy: string,
  verificationToken: string,
  errorCode: string,
) {
  try {
    const result = await admin.rpc("etl_fail_upload_verification", {
      p_upload_id: uploadId,
      p_requested_by: requestedBy,
      p_verification_token: verificationToken,
      p_error_code: errorCode,
    })
    return !result.error && isRecord(result.data) &&
      result.data.ok === true &&
      result.data.already_verified !== true
  } catch {
    return false
  }
}

async function renewVerificationLease(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  uploadId: string,
  requestedBy: string,
  verificationToken: string,
) {
  const result = await admin.rpc("etl_renew_upload_verification", {
    p_upload_id: uploadId,
    p_requested_by: requestedBy,
    p_verification_token: verificationToken,
  })
  if (
    result.error ||
    !isRecord(result.data) ||
    result.data.ok !== true
  ) {
    throw new Error("Verification lease could not be renewed.")
  }
}

function formatVerifiedResponse(value: VerifiedMetadata, alreadyVerified: boolean) {
  return {
    upload_id: value.upload_id,
    status: value.status,
    actual_size_bytes: value.actual_size_bytes,
    source_sha256: value.source_sha256,
    expected_rows: value.expected_rows,
    expected_batches: value.expected_batches,
    verified_at: value.verified_at,
    already_verified: alreadyVerified,
  }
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

    console.error("ETL upload verification authorization failed.")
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
  } catch {
    console.error("ETL upload verification Admin client is unavailable.")
    return appendJson({ error: "ETL upload verification service is not configured." }, 503)
  }

  let begun
  try {
    begun = await admin.rpc("etl_begin_upload_verification", {
      p_upload_id: normalizedUploadId,
      p_requested_by: user.id,
    })
  } catch {
    console.error("ETL upload verification claim RPC failed.")
    return appendJson({ error: "Unable to begin upload verification." }, 502)
  }

  if (begun.error) {
    console.error("ETL upload verification claim RPC returned an error.", {
      code: /^[A-Za-z0-9_-]{1,32}$/.test(begun.error.code ?? "")
        ? begun.error.code
        : "unknown",
    })
    return appendJson(
      { error: "Unable to begin upload verification." },
      begun.error.code === "PGRST202" ? 503 : 502,
    )
  }

  const beginError = errorResponseForBegin(begun.data)
  if (beginError) return beginError

  if (isVerifiedIntent(begun.data, normalizedUploadId)) {
    return appendJson(formatVerifiedResponse(begun.data, true), 200)
  }

  if (!isVerificationLease(begun.data, normalizedUploadId)) {
    if (
      isRecord(begun.data) &&
      typeof begun.data.verification_token === "string" &&
      uuidPattern.test(begun.data.verification_token)
    ) {
      await releaseLease(
        admin,
        normalizedUploadId,
        user.id,
        begun.data.verification_token,
      )
    }
    console.error("ETL upload verification claim RPC returned invalid metadata.")
    return appendJson({ error: "Upload verification service returned an invalid response." }, 502)
  }

  const lease = begun.data
  let failure: VerificationRequestFailure | null = null
  try {
    let objectInfo
    try {
      objectInfo = await admin.storage.from(bucketName).info(lease.object_path)
    } catch {
      throw new VerificationRequestFailure(
        "storage_object_metadata_unavailable",
        "Unable to confirm uploaded source metadata; verification can be retried.",
        502,
        true,
      )
    }

    if (objectInfo.error) {
      const missingObject = objectInfo.error.statusCode === "404"
      throw new VerificationRequestFailure(
        missingObject ? "source_file_not_found" : "storage_object_metadata_unavailable",
        missingObject
          ? "Uploaded source file was not found in private Storage."
          : "Unable to confirm uploaded source metadata; verification can be retried.",
        missingObject ? 404 : 502,
        true,
      )
    }

    const uploadedAt = objectInfo.data.createdAt
    if (
      typeof uploadedAt !== "string" ||
      !Number.isFinite(Date.parse(uploadedAt))
    ) {
      throw new VerificationRequestFailure(
        "storage_object_metadata_invalid",
        "Storage returned invalid uploaded source metadata; verification can be retried.",
        502,
        true,
      )
    }

    let signed
    try {
      signed = await admin.storage
        .from(bucketName)
        .createSignedUrl(lease.object_path, 300)
    } catch {
      throw new VerificationRequestFailure(
        "storage_signed_download_failed",
        "Unable to obtain a temporary source stream; verification can be retried.",
        502,
        true,
      )
    }

    if (signed.error) {
      const missingObject = signed.error.statusCode === "404"
      throw new VerificationRequestFailure(
        missingObject ? "source_file_not_found" : "storage_signed_download_failed",
        missingObject
          ? "Uploaded source file was not found in private Storage."
          : "Unable to obtain a temporary source stream; verification can be retried.",
        missingObject ? 404 : 502,
        true,
      )
    }

    if (!validateSignedDownloadUrl(signed.data.signedUrl, lease.object_path)) {
      throw new VerificationRequestFailure(
        "storage_signed_url_invalid",
        "Storage returned an invalid temporary source URL.",
        502,
        true,
      )
    }

    let response: Response
    try {
      response = await fetch(signed.data.signedUrl, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
      })
    } catch {
      throw new VerificationRequestFailure(
        "source_stream_unavailable",
        "Unable to stream the uploaded source; verification can be retried.",
        502,
        true,
      )
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const missingObject = response.status === 404
      throw new VerificationRequestFailure(
        missingObject ? "source_file_not_found" : "source_stream_unavailable",
        missingObject
          ? "Uploaded source file was not found in private Storage."
          : "Storage could not stream the uploaded source; verification can be retried.",
        missingObject ? 404 : 502,
        true,
      )
    }

    const actualContentType = response.headers.get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase()
    if (!actualContentType || actualContentType !== lease.content_type) {
      await response.body?.cancel().catch(() => {})
      throw new VerificationRequestFailure(
        "source_content_type_mismatch",
        "Uploaded source content type does not match the upload intent.",
        422,
      )
    }
    if (!response.body) {
      throw new VerificationRequestFailure(
        "source_stream_empty",
        "Storage did not provide an uploaded source stream.",
        502,
        true,
      )
    }

    const metadata = await verifyUploadedCsvStream(response.body, {
      declaredSizeBytes: lease.declared_size_bytes,
      ...(lease.method === "append" ? { maxRows: UPLOAD_MAX_APPEND_ROWS } : {}),
      renewLease: () => renewVerificationLease(
        admin,
        normalizedUploadId,
        user.id,
        lease.verification_token,
      ),
    }).catch((error: unknown) => {
      if (error instanceof UploadVerificationError) throw mapParserFailure(error)
      throw new VerificationRequestFailure(
        "source_stream_unavailable",
        "Unable to verify the uploaded source stream.",
        502,
        true,
      )
    })

    let completed
    try {
      completed = await admin.rpc("etl_complete_upload_verification", {
        p_upload_id: normalizedUploadId,
        p_requested_by: user.id,
        p_verification_token: lease.verification_token,
        p_uploaded_at: uploadedAt,
        p_actual_size_bytes: metadata.actualSizeBytes,
        p_content_type: actualContentType,
        p_source_sha256: metadata.sourceSha256,
        p_expected_rows: metadata.expectedRows,
        p_expected_batches: metadata.expectedBatches,
      })
    } catch {
      await releaseLease(admin, normalizedUploadId, user.id, lease.verification_token)
      console.error("ETL upload verification completion RPC did not return a result.")
      return appendJson({
        error: "Verification completed locally, but its database status could not be confirmed.",
        status: "unknown",
      }, 503)
    }

    if (completed.error) {
      await releaseLease(admin, normalizedUploadId, user.id, lease.verification_token)
      console.error("ETL upload verification completion RPC returned an error.", {
        code: /^[A-Za-z0-9_-]{1,32}$/.test(completed.error.code ?? "")
          ? completed.error.code
          : "unknown",
      })
      return appendJson({
        error: "Verification completed locally, but its database status could not be confirmed.",
        status: "unknown",
      }, 503)
    }

    if (
      isRecord(completed.data) &&
      completed.data.ok === false &&
      completed.data.code === "verification_lease_lost"
    ) {
      return appendJson({
        error: "Upload verification lease expired before completion; retry verification.",
        code: "verification_lease_lost",
      }, 409)
    }

    if (!isCompletedVerification(completed.data, normalizedUploadId)) {
      await releaseLease(admin, normalizedUploadId, user.id, lease.verification_token)
      console.error("ETL upload verification completion RPC returned invalid metadata.")
      return appendJson({
        error: "Verification completed locally, but its database status could not be confirmed.",
        status: "unknown",
      }, 503)
    }

    return appendJson(
      formatVerifiedResponse(completed.data, completed.data.already_verified),
      200,
    )
  } catch (error) {
    failure = error instanceof VerificationRequestFailure
      ? error
      : new VerificationRequestFailure(
        "verification_unavailable",
        "Upload verification was interrupted unexpectedly; retry verification.",
        502,
        true,
      )
  }

  const stateRecorded = failure.retryable
    ? await releaseLease(admin, normalizedUploadId, user.id, lease.verification_token)
    : await markVerificationFailed(
      admin,
      normalizedUploadId,
      user.id,
      lease.verification_token,
      failure.code,
    )

  if (!stateRecorded) {
    console.error("ETL upload verification failure state could not be confirmed.", {
      code: failure.code,
    })
    return appendJson({
      error: "Upload verification failed and its intent state could not be confirmed.",
      code: "verification_state_unknown",
      status: "unknown",
    }, 503)
  }

  return appendJson({
    error: failure.message,
    code: failure.code,
    status: failure.retryable ? "retryable" : "failed",
  }, failure.status)
}
