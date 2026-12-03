export const UPLOAD_INTENT_MAX_BODY_BYTES = 16 * 1024
export const UPLOAD_INTENT_MAX_FILE_BYTES = 5 * 1024 ** 3

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const allowedContentTypes = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream",
  "text/plain",
])

export type UploadIntentMethod = "append" | "replace"

export type UploadIntentInput = {
  requestKey: string
  method: UploadIntentMethod
  originalFileName: string
  declaredSizeBytes: number
  contentType: string
}

export type UploadIntentValidationIssue = {
  field?: string
  message: string
}

export type UploadIntentValidationResult =
  | { ok: true; value: UploadIntentInput }
  | { ok: false; issues: UploadIntentValidationIssue[] }

export class UploadIntentRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    message: string,
  ) {
    super(message)
    this.name = "UploadIntentRequestError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function validateUploadIntentRequest(input: unknown): UploadIntentValidationResult {
  if (!isRecord(input)) {
    return { ok: false, issues: [{ message: "Expected a JSON object." }] }
  }

  const allowedKeys = new Set([
    "requestKey",
    "method",
    "originalFileName",
    "declaredSizeBytes",
    "contentType",
  ])
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    return { ok: false, issues: [{ message: "Unexpected request properties." }] }
  }

  if (typeof input.requestKey !== "string" || !uuidPattern.test(input.requestKey)) {
    return {
      ok: false,
      issues: [{ field: "requestKey", message: "requestKey must be a UUID." }],
    }
  }

  if (input.method !== "append" && input.method !== "replace") {
    return {
      ok: false,
      issues: [{ field: "method", message: "method must be append or replace." }],
    }
  }

  if (typeof input.originalFileName !== "string") {
    return {
      ok: false,
      issues: [{ field: "originalFileName", message: "originalFileName must be text." }],
    }
  }
  const originalFileName = input.originalFileName.trim()
  if (
    originalFileName.length === 0 ||
    Array.from(originalFileName).length > 255 ||
    /[\\/\u0000-\u001f\u007f]/.test(originalFileName)
  ) {
    return {
      ok: false,
      issues: [{
        field: "originalFileName",
        message: "originalFileName must be a non-empty filename of at most 255 characters.",
      }],
    }
  }

  if (
    typeof input.declaredSizeBytes !== "number" ||
    !Number.isSafeInteger(input.declaredSizeBytes) ||
    input.declaredSizeBytes < 1 ||
    input.declaredSizeBytes > UPLOAD_INTENT_MAX_FILE_BYTES
  ) {
    return {
      ok: false,
      issues: [{
        field: "declaredSizeBytes",
        message: `declaredSizeBytes must be an integer between 1 and ${UPLOAD_INTENT_MAX_FILE_BYTES}.`,
      }],
    }
  }

  if (typeof input.contentType !== "string") {
    return {
      ok: false,
      issues: [{ field: "contentType", message: "contentType must be text." }],
    }
  }
  const contentType = input.contentType
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase()
  if (!contentType || !allowedContentTypes.has(contentType)) {
    return {
      ok: false,
      issues: [{ field: "contentType", message: "contentType is not an allowed CSV media type." }],
    }
  }

  return {
    ok: true,
    value: {
      requestKey: input.requestKey.toLowerCase(),
      method: input.method,
      originalFileName,
      declaredSizeBytes: input.declaredSizeBytes,
      contentType,
    },
  }
}

export async function readUploadIntentJson(request: Request): Promise<unknown> {
  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase()
  if (contentType !== "application/json") {
    throw new UploadIntentRequestError(415, "Content-Type must be application/json.")
  }

  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      throw new UploadIntentRequestError(400, "Invalid Content-Length.")
    }
    const declaredLength = Number(contentLength)
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      throw new UploadIntentRequestError(400, "Invalid Content-Length.")
    }
    if (declaredLength > UPLOAD_INTENT_MAX_BODY_BYTES) {
      throw new UploadIntentRequestError(413, "Request body exceeds the allowed size.")
    }
  }

  if (!request.body) {
    throw new UploadIntentRequestError(400, "Request body is required.")
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > UPLOAD_INTENT_MAX_BODY_BYTES) {
      await reader.cancel()
      throw new UploadIntentRequestError(413, "Request body exceeds the allowed size.")
    }
    chunks.push(value)
  }

  const bodyBytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bodyBytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes)
  } catch {
    throw new UploadIntentRequestError(400, "Request body must be valid UTF-8.")
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new UploadIntentRequestError(400, "Request body must contain valid JSON.")
  }
}
