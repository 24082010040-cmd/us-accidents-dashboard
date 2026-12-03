import "server-only"

import type {
  AccidentColumnMapping,
} from "@/lib/accident-column-mapping"
import {
  CSV_STREAM_DEFAULT_MAX_RECORD_BYTES,
  CSV_STREAM_MAX_RECORD_BYTES,
  parseCsvByteStream,
  CsvStreamParseError,
  type CsvByteStream,
  type CsvStreamParserOptions,
} from "@/lib/csv-stream-parser"
import {
  createAccidentRowTransformer,
  type AccidentRowValues,
  type TransformIssue,
  type TransformNormalization,
} from "@/lib/accident-row-transform"
import {
  APPEND_REQUEST_MAX_BYTES,
  APPEND_BATCH_MAX_RECORDS,
  validateAppendRecords,
  type AppendValidationIssue,
} from "@/lib/etl/server/append-validation"
import {
  StreamingMappingValidationError,
  validateStreamingColumnMappings,
} from "@/lib/etl/server/stream-mapping-validation"

export type StreamingPipelineFailure = {
  code: string
  message: string
  recordNumber?: number
  partialRecord?: boolean
}

export type StreamingPipelineErrorSample = {
  recordNumber?: number
  column?: string
  code: string
  message: string
}

export type StreamingPipelineWarningSample = {
  recordNumber: number
  column: string
  code: string
  message: string
}

export type StreamingBatchRecord = {
  recordNumber: number
  values: AccidentRowValues
  warnings: TransformIssue[]
  normalizations: TransformNormalization[]
}

export type StreamingTransformBatch = {
  type: "batch"
  status: "provisional"
  batchNumber: number
  byteSize: number
  records: StreamingBatchRecord[]
}

export type StreamingTransformSummary = {
  type: "summary"
  status: "succeeded" | "failed"
  /** Record bernomor yang diproses atau ditolak parser; record parsial akibat transport tidak termasuk. */
  totalRecordsRead: number
  /** Nomor record yang belum selesai saat stream terputus; tidak masuk ke totalRecordsRead. */
  partialRecordNumber: number | null
  validRecordCount: number
  invalidRecordCount: number
  warningCount: number
  batchCount: number
  errorSamples: StreamingPipelineErrorSample[]
  warningSamples: StreamingPipelineWarningSample[]
  failure: StreamingPipelineFailure | null
}

export type StreamingTransformEvent = StreamingTransformBatch | StreamingTransformSummary

export type StreamingTransformOptions = {
  method?: "append" | "replace"
  maxErrorSamples?: number
  maxWarningSamples?: number
  maxBatchBytes?: number
  parserOptions?: CsvStreamParserOptions
}

export const STREAM_TRANSFORM_DEFAULT_MAX_BATCH_BYTES = 1024 * 1024
export const STREAM_TRANSFORM_MAX_BATCH_BYTES = APPEND_REQUEST_MAX_BYTES

const defaultMaxErrorSamples = 10
const defaultMaxWarningSamples = 10
const maxSampleLimit = 1000

type PendingBatchRecord = {
  record: StreamingBatchRecord
  byteSize: number
}

function assertBoundedInteger(name: string, value: number, maximum: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${name} must be an integer between 1 and ${maximum}.`)
  }
}

function assertSampleLimit(name: string, value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maxSampleLimit) {
    throw new RangeError(`${name} must be an integer between 0 and ${maxSampleLimit}.`)
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unexpected streaming pipeline failure."
}

function failureFromError(error: unknown): StreamingPipelineFailure {
  if (error instanceof CsvStreamParseError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.recordNumber !== undefined ? { recordNumber: error.recordNumber } : {}),
      ...(error.partialRecord !== undefined ? { partialRecord: error.partialRecord } : {}),
    }
  }
  if (error instanceof StreamingMappingValidationError) {
    return {
      code: error.code,
      message: error.message,
    }
  }
  if (error instanceof RangeError) {
    return {
      code: "invalid_configuration",
      message: error.message,
    }
  }
  return {
    code: "stream_error",
    message: errorMessage(error),
  }
}

function addErrorSample(
  samples: StreamingPipelineErrorSample[],
  sample: StreamingPipelineErrorSample,
  limit: number,
) {
  if (samples.length < limit) samples.push(sample)
}

function addIssueErrorSamples(
  samples: StreamingPipelineErrorSample[],
  issues: TransformIssue[],
  limit: number,
) {
  for (const issue of issues) {
    addErrorSample(samples, {
      recordNumber: issue.recordNumber,
      column: issue.column,
      code: issue.code,
      message: issue.message,
    }, limit)
  }
}

function addAppendErrorSamples(
  samples: StreamingPipelineErrorSample[],
  issues: AppendValidationIssue[],
  recordNumber: number,
  limit: number,
) {
  for (const issue of issues) {
    addErrorSample(samples, {
      recordNumber,
      ...(issue.column ? { column: issue.column } : {}),
      code: "append_validation",
      message: issue.message,
    }, limit)
  }
}

function addWarningSamples(
  samples: StreamingPipelineWarningSample[],
  issues: TransformIssue[],
  limit: number,
) {
  for (const issue of issues) {
    if (samples.length >= limit) return
    samples.push({
      recordNumber: issue.recordNumber,
      column: issue.column,
      code: issue.code,
      message: issue.message,
    })
  }
}

function serializedByteSize(value: unknown) {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new TypeError("Transformed batch records must be JSON serializable.")
  }
  return Buffer.byteLength(serialized, "utf8")
}

/**
 * Semua batch yang dihasilkan berstatus `provisional`. Hanya ringkasan terminal
 * berstatus `succeeded` yang menyatakan seluruh input lolos validasi. Ringkasan
 * `failed`, exception, atau iterator yang selesai tanpa ringkasan berarti semua
 * batch tetap tidak boleh dipakai untuk review/finalisasi. Pemanggil wajib
 * menghabiskan iterator dan menunggu ringkasan terminal sebelum menyiapkan job.
 */
export async function* transformCsvByteStream(
  source: CsvByteStream,
  mappingInput: unknown,
  options: StreamingTransformOptions = {},
): AsyncGenerator<StreamingTransformEvent> {
  const maxErrorSamples = options.maxErrorSamples ?? defaultMaxErrorSamples
  const maxWarningSamples = options.maxWarningSamples ?? defaultMaxWarningSamples
  const maxBatchBytes = options.maxBatchBytes ?? STREAM_TRANSFORM_DEFAULT_MAX_BATCH_BYTES
  const isAppend = (options.method ?? "append") === "append"

  let totalRecordsRead = 0
  let partialRecordNumber: number | null = null
  let validRecordCount = 0
  let invalidRecordCount = 0
  let warningCount = 0
  let batchCount = 0
  let failure: StreamingPipelineFailure | null = null
  let headersValidated = false
  let rowTransformer:
    | ReturnType<typeof createAccidentRowTransformer>
    | null = null
  let pendingRecords: PendingBatchRecord[] = []
  let pendingByteSize = 2
  const errorSamples: StreamingPipelineErrorSample[] = []
  const warningSamples: StreamingPipelineWarningSample[] = []

  const drainPendingBatch = (): StreamingTransformBatch | null => {
    if (pendingRecords.length === 0) return null

    const validation = isAppend
      ? validateAppendRecords(pendingRecords.map(({ record }) => record.values))
      : { ok: true as const, value: [] }
    const rejectedIndexes = new Set<number>()
    const seenAccidentIds = new Set<string>()
    if (isAppend) {
      pendingRecords.forEach(({ record }, index) => {
        const accidentId = record.values.accident_id
        if (typeof accidentId !== "string") return
        if (seenAccidentIds.has(accidentId)) {
          rejectedIndexes.add(index)
          addErrorSample(errorSamples, {
            recordNumber: record.recordNumber,
            column: "accident_id",
            code: "append_validation",
            message: "Duplicate accident_id within this batch.",
          }, maxErrorSamples)
        } else {
          seenAccidentIds.add(accidentId)
        }
      })
    }
    if (!validation.ok) {
      let rejectAll = false
      for (const issue of validation.issues) {
        const index = issue.recordIndex
        if (
          typeof index === "number" &&
          Number.isSafeInteger(index) &&
          index >= 0 &&
          index < pendingRecords.length
        ) {
          rejectedIndexes.add(index)
          if (
            issue.column !== "accident_id" ||
            !issue.message.startsWith("Duplicate accident_id within this batch")
          ) {
            addAppendErrorSamples(
              errorSamples,
              [issue],
              pendingRecords[index]?.record.recordNumber ?? 0,
              maxErrorSamples,
            )
          }
        } else {
          rejectAll = true
          addErrorSample(errorSamples, {
            code: "append_batch_validation",
            message: issue.message,
          }, maxErrorSamples)
        }
      }

      if (rejectAll) {
        pendingRecords.forEach(({ record }, index) => {
          rejectedIndexes.add(index)
          addErrorSample(errorSamples, {
            recordNumber: record.recordNumber,
            code: "append_batch_validation",
            message: "The Append validator rejected this batch without identifying a record.",
          }, maxErrorSamples)
        })
      }

      invalidRecordCount += rejectedIndexes.size
      validRecordCount -= rejectedIndexes.size
    }

    const acceptedRecords = pendingRecords.filter((_, index) => {
      return validation.ok || !rejectedIndexes.has(index)
    })

    const acceptedByteSize = acceptedRecords.reduce(
      (size, { byteSize }) => size + byteSize,
      2 + Math.max(0, acceptedRecords.length - 1),
    )

    pendingRecords = []
    pendingByteSize = 2
    if (acceptedRecords.length === 0) return null

    return {
      type: "batch",
      status: "provisional",
      batchNumber: batchCount + 1,
      byteSize: acceptedByteSize,
      records: acceptedRecords.map(({ record }) => record),
    }
  }

  try {
    assertSampleLimit("maxErrorSamples", maxErrorSamples)
    assertSampleLimit("maxWarningSamples", maxWarningSamples)
    assertBoundedInteger("maxBatchBytes", maxBatchBytes, STREAM_TRANSFORM_MAX_BATCH_BYTES)

    const maxRecordBytes =
      options.parserOptions?.maxRecordBytes ?? CSV_STREAM_DEFAULT_MAX_RECORD_BYTES
    assertBoundedInteger("maxRecordBytes", maxRecordBytes, CSV_STREAM_MAX_RECORD_BYTES)

    for await (const event of parseCsvByteStream(source, options.parserOptions)) {
      if (event.type === "header") {
        const mappings: AccidentColumnMapping[] = validateStreamingColumnMappings(
          event.headers,
          mappingInput,
        )
        try {
          rowTransformer = createAccidentRowTransformer(event.headers, mappings)
        } catch (error) {
          failure = {
            code: "mapping_setup_error",
            message: errorMessage(error),
          }
          addErrorSample(errorSamples, {
            code: failure.code,
            message: failure.message,
          }, maxErrorSamples)
          break
        }
        headersValidated = true
        continue
      }

      totalRecordsRead = event.recordNumber
      if (!rowTransformer) {
        failure = {
          code: "mapping_setup_error",
          message: "The mapping was not initialized after parsing the CSV header.",
          recordNumber: event.recordNumber,
        }
        invalidRecordCount += 1
        addErrorSample(errorSamples, failure, maxErrorSamples)
        break
      }

      let rowResult
      try {
        rowResult = rowTransformer(event.fields, event.recordNumber)
      } catch (error) {
        invalidRecordCount += 1
        failure = {
          code: "transform_error",
          message: errorMessage(error),
          recordNumber: event.recordNumber,
        }
        addErrorSample(errorSamples, failure, maxErrorSamples)
        break
      }

      warningCount += rowResult.warnings.length
      addWarningSamples(warningSamples, rowResult.warnings, maxWarningSamples)

      if (rowResult.errors.length > 0) {
        invalidRecordCount += 1
        addIssueErrorSamples(errorSamples, rowResult.errors, maxErrorSamples)
        continue
      }

      if (isAppend) {
        const rowValidation = validateAppendRecords([rowResult.values])
        if (!rowValidation.ok) {
          invalidRecordCount += 1
          addAppendErrorSamples(errorSamples, rowValidation.issues, event.recordNumber, maxErrorSamples)
          continue
        }
      }

      const batchRecord: StreamingBatchRecord = {
        recordNumber: event.recordNumber,
        values: rowResult.values,
        warnings: rowResult.warnings,
        normalizations: rowResult.normalizations,
      }
      const recordByteSize = serializedByteSize(batchRecord)
      const singleRecordBatchBytes = recordByteSize + 2
      if (singleRecordBatchBytes > maxBatchBytes) {
        invalidRecordCount += 1
        addErrorSample(errorSamples, {
          recordNumber: event.recordNumber,
          code: "record_exceeds_batch_bytes",
          message: `Transformed record requires ${singleRecordBatchBytes} bytes, exceeding the ${maxBatchBytes}-byte batch limit.`,
        }, maxErrorSamples)
        continue
      }

      const nextBatchByteSize =
        pendingByteSize + (pendingRecords.length > 0 ? 1 : 0) + recordByteSize
      if (
        pendingRecords.length > 0 &&
        (pendingRecords.length >= APPEND_BATCH_MAX_RECORDS || nextBatchByteSize > maxBatchBytes)
      ) {
        const batch = drainPendingBatch()
        if (batch) {
          batchCount += 1
          yield { ...batch, batchNumber: batchCount }
        }
      }

      pendingRecords.push({ record: batchRecord, byteSize: recordByteSize })
      pendingByteSize += (pendingRecords.length > 1 ? 1 : 0) + recordByteSize
      validRecordCount += 1

      if (pendingRecords.length === APPEND_BATCH_MAX_RECORDS) {
        const batch = drainPendingBatch()
        if (batch) {
          batchCount += 1
          yield { ...batch, batchNumber: batchCount }
        }
      }
    }
  } catch (error) {
    failure = failureFromError(error)
    if (
      error instanceof CsvStreamParseError &&
      error.code === "stream_interrupted"
    ) {
      if (error.partialRecord && error.recordNumber !== undefined && error.recordNumber > 0) {
        partialRecordNumber = error.recordNumber
      }
    } else if (error instanceof CsvStreamParseError) {
      const failedRecordNumber = error.recordNumber ??
        (headersValidated ? totalRecordsRead + 1 : undefined)
      if (failedRecordNumber !== undefined && failedRecordNumber > totalRecordsRead) {
        totalRecordsRead = failedRecordNumber
        invalidRecordCount += 1
      }
    } else if (failure.recordNumber === undefined && headersValidated) {
      failure.recordNumber = totalRecordsRead + 1
    }
    addErrorSample(errorSamples, failure, maxErrorSamples)
  }

  const finalBatch = drainPendingBatch()

  if (!failure && totalRecordsRead === 0 && invalidRecordCount === 0) {
    failure = {
      code: "no_data_records",
      message: "CSV contains a header but no data records; an Append job requires at least one record.",
    }
    addErrorSample(errorSamples, failure, maxErrorSamples)
  }

  if (!failure && invalidRecordCount > 0) {
    failure = {
      code: "invalid_records",
      message: `${invalidRecordCount} record(s) failed validation; the job cannot be reviewed or finalized.`,
    }
    addErrorSample(errorSamples, failure, maxErrorSamples)
  }

  if (!failure && finalBatch && invalidRecordCount === 0) {
    batchCount += 1
    yield { ...finalBatch, batchNumber: batchCount }
  }

  yield {
    type: "summary",
    status: failure ? "failed" : "succeeded",
    totalRecordsRead,
    partialRecordNumber,
    validRecordCount,
    invalidRecordCount,
    warningCount,
    batchCount,
    errorSamples,
    warningSamples,
    failure,
  }
}
