import "server-only"

import { parseCsvByteStream } from "@/lib/csv-stream-parser"
import {
  StreamingMappingValidationError,
  validateStreamingColumnMappings,
} from "@/lib/etl/server/stream-mapping-validation"

export const UPLOAD_JOB_MAPPING_MAX_BYTES = 64 * 1024

export class UploadJobMappingRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    message: string,
  ) {
    super(message)
    this.name = "UploadJobMappingRequestError"
  }
}

export async function readUploadJobMappingRequest(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase()
  if (contentType !== "application/json") {
    throw new UploadJobMappingRequestError(415, "Content-Type must be application/json.")
  }

  const contentLength = request.headers.get("content-length")
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) {
      throw new UploadJobMappingRequestError(400, "Invalid Content-Length.")
    }
    const declaredLength = Number(contentLength)
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
      throw new UploadJobMappingRequestError(400, "Invalid Content-Length.")
    }
    if (declaredLength > UPLOAD_JOB_MAPPING_MAX_BYTES) {
      throw new UploadJobMappingRequestError(413, "Mapping request exceeds the allowed size.")
    }
  }

  if (!request.body) {
    throw new UploadJobMappingRequestError(400, "Mapping request body is required.")
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > UPLOAD_JOB_MAPPING_MAX_BYTES) {
      await reader.cancel()
      throw new UploadJobMappingRequestError(413, "Mapping request exceeds the allowed size.")
    }
    chunks.push(value)
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new UploadJobMappingRequestError(400, "Mapping request must be valid UTF-8.")
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new UploadJobMappingRequestError(400, "Mapping request must contain valid JSON.")
  }
}

export function validateUploadJobMapping(headers: readonly string[], input: unknown) {
  return validateStreamingColumnMappings(headers, input)
}

export async function readCsvHeaders(
  source: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<string[]> {
  const iterator = parseCsvByteStream(source, { signal })[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done || first.value.type !== "header") {
      throw new Error("CSV source did not contain a readable header.")
    }
    return first.value.headers
  } catch (error) {
    if (error instanceof StreamingMappingValidationError) throw error
    throw error
  } finally {
    await iterator.return?.(undefined)
  }
}
