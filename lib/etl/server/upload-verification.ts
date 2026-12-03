import "server-only"

import { createHash, type Hash } from "node:crypto"
import {
  CsvStreamParseError,
  parseCsvByteStream,
  type CsvByteStream,
} from "@/lib/csv-stream-parser"
import { APPEND_BATCH_MAX_RECORDS } from "@/lib/etl/server/append-validation"

export const UPLOAD_MAX_SIZE_BYTES = 5 * 1024 ** 3
export const UPLOAD_MAX_APPEND_ROWS = 1_000_000
export const UPLOAD_MAX_BATCHES = 2_147_483_647
export const UPLOAD_BATCH_MAX_RECORDS = APPEND_BATCH_MAX_RECORDS
export const UPLOAD_VERIFICATION_LEASE_RENEW_INTERVAL_MS = 5 * 60 * 1000

export type UploadVerificationFailureCode =
  | "invalid_file_size"
  | "source_too_large"
  | "source_size_mismatch"
  | "no_data_records"
  | "row_count_limit_exceeded"
  | "too_many_batches"
  | "invalid_utf8"
  | "stream_interrupted"
  | "no_header"
  | "empty_header"
  | "duplicate_header"
  | "quote_not_at_field_start"
  | "characters_after_closing_quote"
  | "unterminated_quote"
  | "column_count_mismatch"
  | "record_too_large"
  | "too_many_columns"

export class UploadVerificationError extends Error {
  constructor(
    readonly code: UploadVerificationFailureCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message)
    this.name = "UploadVerificationError"
  }
}

export type VerifiedCsvMetadata = {
  actualSizeBytes: number
  sourceSha256: string
  expectedRows: number
  expectedBatches: number
}

type UploadStreamMetrics = {
  actualSizeBytes: number
  exceededLimit: boolean
}

async function* hashAndLimitStream(
  source: CsvByteStream,
  hash: Hash,
  metrics: UploadStreamMetrics,
  maxSizeBytes: number,
  declaredSizeBytes: number,
  renewLease?: () => Promise<void>,
): AsyncGenerator<Uint8Array> {
  let lastLeaseRenewalAt = Date.now()
  const readChunk = (chunk: Uint8Array) => {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError("Storage response stream returned a non-byte chunk.")
    }

    metrics.actualSizeBytes += chunk.byteLength
    if (
      metrics.actualSizeBytes > maxSizeBytes ||
      metrics.actualSizeBytes > declaredSizeBytes
    ) {
      metrics.exceededLimit = true
      throw new Error("Uploaded source exceeds its allowed size.")
    }
    hash.update(chunk)
    return chunk
  }

  const measureChunk = async (chunk: Uint8Array) => {
    if (
      renewLease &&
      Date.now() - lastLeaseRenewalAt >= UPLOAD_VERIFICATION_LEASE_RENEW_INTERVAL_MS
    ) {
      await renewLease()
      lastLeaseRenewalAt = Date.now()
    }
    return readChunk(chunk)
  }

  if (typeof (source as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (source as ReadableStream<Uint8Array>).getReader()
    let completed = false
    try {
      while (true) {
        const result = await reader.read()
        if (result.done) {
          completed = true
          return
        }
        yield await measureChunk(result.value)
      }
    } finally {
      try {
        if (!completed) await reader.cancel()
      } finally {
        reader.releaseLock()
      }
    }
  }

  for await (const chunk of source as AsyncIterable<Uint8Array>) {
    yield await measureChunk(chunk)
  }
}

export async function verifyUploadedCsvStream(
  source: CsvByteStream,
  options: {
    declaredSizeBytes: number
    maxSizeBytes?: number
    maxRows?: number
    renewLease?: () => Promise<void>
  },
): Promise<VerifiedCsvMetadata> {
  const maxSizeBytes = options.maxSizeBytes ?? UPLOAD_MAX_SIZE_BYTES
  if (
    !Number.isSafeInteger(options.declaredSizeBytes) ||
    options.declaredSizeBytes < 1 ||
    options.declaredSizeBytes > maxSizeBytes
  ) {
    throw new UploadVerificationError(
      "invalid_file_size",
      "Declared source size is outside the allowed limit.",
    )
  }

  const hash = createHash("sha256")
  const metrics: UploadStreamMetrics = {
    actualSizeBytes: 0,
    exceededLimit: false,
  }
  let expectedRows = 0
  let headerSeen = false

  try {
    for await (const event of parseCsvByteStream(
      hashAndLimitStream(
        source,
        hash,
        metrics,
        maxSizeBytes,
        options.declaredSizeBytes,
        options.renewLease,
      ),
    )) {
      if (event.type === "header") {
        headerSeen = true
      } else {
        expectedRows += 1
        if (options.maxRows !== undefined && expectedRows > options.maxRows) {
          throw new UploadVerificationError(
            "row_count_limit_exceeded",
            "CSV exceeds the maximum record count accepted by ETL.",
          )
        }
        if (!Number.isSafeInteger(expectedRows)) {
          throw new UploadVerificationError(
            "too_many_batches",
            "CSV contains more records than the verification format can represent.",
          )
        }
      }
    }
  } catch (error) {
    if (error instanceof UploadVerificationError) throw error
    if (metrics.exceededLimit) {
      throw new UploadVerificationError(
        "source_too_large",
        "Uploaded source exceeds its declared or maximum allowed size.",
      )
    }
    if (error instanceof CsvStreamParseError) {
      if (error.code === "stream_interrupted") {
        throw new UploadVerificationError(
          "stream_interrupted",
          "The uploaded file stream was interrupted; verification can be retried.",
          true,
        )
      }
      throw new UploadVerificationError(
        error.code,
        error.message,
      )
    }
    throw new UploadVerificationError(
      "stream_interrupted",
      "The uploaded file stream was interrupted; verification can be retried.",
      true,
    )
  }

  if (!headerSeen) {
    throw new UploadVerificationError("no_header", "CSV file does not contain a header.")
  }
  if (expectedRows === 0) {
    throw new UploadVerificationError(
      "no_data_records",
      "CSV file contains a header but no data records.",
    )
  }
  if (metrics.actualSizeBytes !== options.declaredSizeBytes) {
    throw new UploadVerificationError(
      "source_size_mismatch",
      "Uploaded source size does not match the declared intent size.",
    )
  }

  const expectedBatches = Math.ceil(expectedRows / APPEND_BATCH_MAX_RECORDS)
  if (expectedBatches > UPLOAD_MAX_BATCHES) {
    throw new UploadVerificationError(
      "too_many_batches",
      "CSV requires more batches than the ETL database can represent.",
    )
  }

  return {
    actualSizeBytes: metrics.actualSizeBytes,
    sourceSha256: hash.digest("hex"),
    expectedRows,
    expectedBatches,
  }
}
