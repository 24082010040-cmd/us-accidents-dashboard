"use client"

import { Upload } from "tus-js-client"

export const ETL_SOURCE_BUCKET = "etl-source-files"
export const TUS_CHUNK_SIZE = 6 * 1024 * 1024
export const TUS_RETRY_DELAYS = [0, 3_000, 5_000, 10_000, 20_000]

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const allowedContentTypes = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream",
  "text/plain",
])

export type SignedCsvUploadAuthorization = {
  upload_id: string
  token: string
  bucket_name: string
  object_name: string
  content_type: string
  declared_size_bytes: number
  expires_at: string
}

export type TusUploadState =
  | "idle"
  | "uploading"
  | "paused"
  | "completed"
  | "cancelled"
  | "error"

export type TusUploadCallbacks = {
  onProgress?: (bytesUploaded: number, bytesTotal: number) => void
  onStateChange?: (state: TusUploadState) => void
  onComplete?: () => void
  onError?: (error: Error) => void
}

export type TusUploadController = {
  start: () => void
  pause: () => Promise<void>
  resume: () => void
  cancel: () => Promise<void>
}

export function getSupabaseTusEndpoint(supabaseUrl: string) {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(supabaseUrl)
  } catch {
    throw new Error("Supabase URL is invalid.")
  }

  const projectMatch = /^([a-z0-9-]+)\.supabase\.co$/i.exec(parsedUrl.hostname)
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    !projectMatch?.[1]
  ) {
    throw new Error("A hosted Supabase project URL is required for TUS uploads.")
  }

  return `https://${projectMatch[1]}.storage.supabase.co/storage/v1/upload/resumable/sign`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sanitizeTusDiagnosticText(value: unknown) {
  if (typeof value !== "string") return null

  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, "[token redacted]")
    .replace(/\b(?:sb_publishable|sb_secret|sbp)_[A-Za-z0-9_-]+\b/gi, "[key redacted]")
    .replace(/\b[A-Za-z0-9_-]{80,}\b/g, "[opaque value redacted]")
    .replace(/\b(cookie|authorization|token|signature|api[_-]?key|service[_-]?role[_-]?key)\b\s*[:=]\s*[^,\s;]+/gi, "$1=[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 240)
}

function getTusFailureSummary(error: unknown) {
  if (!isRecord(error) || !isRecord(error.originalResponse)) {
    return { status: null, details: [] as string[] }
  }

  const response = error.originalResponse
  let status: number | null = null
  let body: string | null = null

  try {
    if (typeof response.getStatus === "function") {
      const responseStatus = response.getStatus()
      if (typeof responseStatus === "number") status = responseStatus
    }
    if (typeof response.getBody === "function") {
      const responseBody = response.getBody()
      if (typeof responseBody === "string") body = responseBody
    }
  } catch {
    return { status, details: [] as string[] }
  }

  if (!body) return { status, details: [] as string[] }

  try {
    const parsed: unknown = JSON.parse(body)
    if (!isRecord(parsed)) return { status, details: [] as string[] }

    const details = ["code", "error", "message"]
      .map((key) => sanitizeTusDiagnosticText(parsed[key]))
      .filter((value): value is string => value !== null)
    return { status, details }
  } catch {
    return { status, details: [] as string[] }
  }
}

function validateAuthorization(file: File, authorization: SignedCsvUploadAuthorization) {
  if (
    authorization.bucket_name !== ETL_SOURCE_BUCKET ||
    !uuidPattern.test(authorization.upload_id) ||
    authorization.object_name !==
      `incoming/v1/${authorization.upload_id.toLowerCase()}/source.csv` ||
    typeof authorization.token !== "string" ||
    authorization.token.length === 0 ||
    !Number.isSafeInteger(authorization.declared_size_bytes) ||
    authorization.declared_size_bytes < 1 ||
    file.size !== authorization.declared_size_bytes ||
    !allowedContentTypes.has(authorization.content_type)
  ) {
    throw new Error("Signed upload authorization does not match this CSV file.")
  }
}

export function createTusCsvUpload(
  file: File,
  authorization: SignedCsvUploadAuthorization,
  callbacks: TusUploadCallbacks = {},
): TusUploadController {
  validateAuthorization(file, authorization)

  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim()
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()
  if (!publishableKey) {
    throw new Error("Supabase publishable key is not configured in the browser.")
  }
  if (!supabaseUrl) {
    throw new Error("Supabase URL is not configured in the browser.")
  }

  const endpoint = getSupabaseTusEndpoint(supabaseUrl)
  let state: TusUploadState = "idle"
  const setState = (nextState: TusUploadState) => {
    state = nextState
    callbacks.onStateChange?.(state)
  }
  const reportError = (error?: unknown) => {
    if (state === "cancelled" || state === "completed") return
    setState("error")
    const diagnostic = getTusFailureSummary(error)
    const detail = diagnostic.details.length > 0
      ? `: ${diagnostic.details.join(" — ")}`
      : ""
    callbacks.onError?.(
      new Error(
        `Resumable CSV upload failed${diagnostic.status ? ` (HTTP ${diagnostic.status})` : ""}${detail}.`,
      ),
    )
  }

  const upload = new Upload(file, {
    endpoint,
    retryDelays: [...TUS_RETRY_DELAYS],
    chunkSize: TUS_CHUNK_SIZE,
    uploadDataDuringCreation: true,
    removeFingerprintOnSuccess: true,
    storeFingerprintForResuming: false,
    headers: {
      apikey: publishableKey,
      "x-signature": authorization.token,
      "x-upsert": "false",
    },
    metadata: {
      bucketName: authorization.bucket_name,
      objectName: authorization.object_name,
      contentType: authorization.content_type,
    },
    onProgress(bytesUploaded, bytesTotal) {
      callbacks.onProgress?.(bytesUploaded, bytesTotal)
    },
    onSuccess() {
      if (state === "cancelled") return
      setState("completed")
      callbacks.onComplete?.()
    },
    onError(error) {
      reportError(error)
    },
    onShouldRetry(error) {
      const status = error.originalResponse?.getStatus()
      return status === undefined ||
        status === 0 ||
        status === 408 ||
        status === 423 ||
        status === 429 ||
        status >= 500
    },
  })

  return {
    start() {
      if (state !== "idle") {
        throw new Error("Upload can only be started from the idle state.")
      }
      setState("uploading")
      try {
        upload.start()
      } catch {
        reportError()
      }
    },
    async pause() {
      if (state !== "uploading") {
        throw new Error("Only an active upload can be paused.")
      }
      try {
        await upload.abort(false)
        if (state === "uploading") setState("paused")
      } catch {
        reportError()
        throw new Error("Unable to pause the resumable CSV upload.")
      }
    },
    resume() {
      if (state !== "paused" && state !== "error") {
        throw new Error("Only a paused or interrupted upload can be resumed.")
      }
      setState("uploading")
      try {
        upload.start()
      } catch {
        reportError()
      }
    },
    async cancel() {
      if (state === "cancelled" || state === "completed") return
      try {
        await upload.abort(true)
        setState("cancelled")
      } catch {
        reportError()
        throw new Error("Unable to cancel the resumable CSV upload.")
      }
    },
  }
}
