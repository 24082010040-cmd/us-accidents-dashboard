import "server-only"

import { createHash } from "node:crypto"
import type { AccidentColumnMapping } from "@/lib/accident-column-mapping"
import { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"
import {
  APPEND_BATCH_MAX_RECORDS,
  APPEND_REQUEST_MAX_BYTES,
} from "@/lib/etl/server/append-validation"
import {
  STREAM_TRANSFORM_MAX_BATCH_BYTES,
  transformCsvByteStream,
  type StreamingBatchRecord,
  type StreamingTransformSummary,
} from "@/lib/etl/server/stream-transform-pipeline"
import { openUploadSourceStream, UploadSourceError } from "@/lib/etl/server/upload-source-stream"

const workerLeaseRenewIntervalMs = 5 * 60 * 1000

type WorkerMethod = "append" | "replace"
type RpcResult = { data: unknown; error: { code?: string } | null }

type WorkerLease = {
  ok: true
  alreadyComplete: false
  jobId: string
  uploadId: string
  method: WorkerMethod
  bucketId: "etl-source-files"
  objectPath: string
  contentType: string
  sourceSha256: string
  actualSizeBytes: number
  expectedRows: number
  expectedBatches: number
  mapping: AccidentColumnMapping[]
  workerToken: string
}

export type UploadWorkerResult =
  | {
      ok: true
      jobId: string
      jobStatus: "review_required"
      replayed: boolean
      stagedRows: number
      stagedBatches: number
    }
  | {
      ok: false
      code: string
      jobStatus: "unchanged" | "failed" | "unknown" | "retryable"
    }

export type UploadWorkerDependencies = {
  rpc: (name: string, args: Record<string, unknown>) => Promise<RpcResult>
  openSource: (source: {
    uploadId: string
    bucketId: string
    objectPath: string
    contentType: string
  }) => Promise<ReadableStream<Uint8Array>>
  now?: () => number
  leaseRenewIntervalMs?: number
}

class WorkerFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code)
    this.name = "WorkerFailure"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isLease(value: unknown, jobId: string): value is WorkerLease {
  if (!isRecord(value)) return false
  return value.ok === true &&
    value.alreadyComplete === false &&
    value.jobId === jobId &&
    typeof value.uploadId === "string" &&
    (value.method === "append" || value.method === "replace") &&
    value.bucketId === "etl-source-files" &&
    value.objectPath === `incoming/v1/${value.uploadId}/source.csv` &&
    typeof value.contentType === "string" &&
    typeof value.sourceSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.sourceSha256) &&
    typeof value.actualSizeBytes === "number" &&
    Number.isSafeInteger(value.actualSizeBytes) &&
    value.actualSizeBytes > 0 &&
    typeof value.expectedRows === "number" &&
    Number.isSafeInteger(value.expectedRows) &&
    value.expectedRows > 0 &&
    typeof value.expectedBatches === "number" &&
    Number.isSafeInteger(value.expectedBatches) &&
    value.expectedBatches === Math.ceil(value.expectedRows / APPEND_BATCH_MAX_RECORDS) &&
    Array.isArray(value.mapping) &&
    typeof value.workerToken === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.workerToken)
}

function workerError(code: string) {
  return code.replace(/[^a-z0-9_]/gi, "_").slice(0, 64).toLowerCase() || "worker_failed"
}

function rpcCode(value: unknown) {
  return isRecord(value) && typeof value.code === "string" ? value.code : null
}

function getStageRecords(records: StreamingBatchRecord[]) {
  const warnings = records.flatMap((record) =>
    record.warnings.map((warning) => ({
      recordNumber: record.recordNumber,
      column: warning.column,
      code: warning.code,
      message: warning.message,
    })),
  )
  const warningRows = new Set(
    records.filter((record) => record.warnings.length > 0).map((record) => record.recordNumber),
  ).size
  const values = records.map((record) => record.values)
  const payloadJson = JSON.stringify(values)
  if (Buffer.byteLength(payloadJson, "utf8") > APPEND_REQUEST_MAX_BYTES) {
    throw new WorkerFailure("batch_size_limit_exceeded", false)
  }
  const rpcPayloadJson = JSON.stringify({
    p_warning_count: warningRows,
    p_validation_report: warnings,
    p_records: values,
  })
  if (Buffer.byteLength(rpcPayloadJson, "utf8") > APPEND_REQUEST_MAX_BYTES) {
    throw new WorkerFailure("batch_size_limit_exceeded", false)
  }
  return { values, warnings, warningRows, payloadJson }
}

function createBatchHash(jobId: string, batchNo: number, payloadJson: string) {
  return createHash("sha256")
    .update(`etl-upload-worker-batch-v1\n${jobId.toLowerCase()}\n${batchNo}\n`)
    .update(payloadJson)
    .digest("hex")
}

function isSummary(value: unknown): value is StreamingTransformSummary {
  return isRecord(value) &&
    value.type === "summary" &&
    (value.status === "succeeded" || value.status === "failed") &&
    typeof value.totalRecordsRead === "number" &&
    typeof value.validRecordCount === "number" &&
    typeof value.invalidRecordCount === "number" &&
    typeof value.warningCount === "number" &&
    typeof value.batchCount === "number"
}

async function tryRelease(
  dependencies: UploadWorkerDependencies,
  jobId: string,
  workerToken: string,
) {
  try {
    const result = await dependencies.rpc("etl_worker_release_upload_job", {
      p_job_id: jobId,
      p_worker_token: workerToken,
    })
    return !result.error && isRecord(result.data) && result.data.ok === true
  } catch {
    return false
  }
}

async function tryFail(
  dependencies: UploadWorkerDependencies,
  jobId: string,
  workerToken: string,
  code: string,
) {
  try {
    const result = await dependencies.rpc("etl_worker_fail_upload_job", {
      p_job_id: jobId,
      p_worker_token: workerToken,
      p_error_code: workerError(code),
      p_error_message: "Streaming upload processing failed; staged batches remain provisional.",
    })
    return !result.error && isRecord(result.data) && result.data.ok === true
  } catch {
    return false
  }
}

export async function executeUploadEtlWorker(
  inputJobId: string,
  dependencies: UploadWorkerDependencies,
): Promise<UploadWorkerResult> {
  const jobId = inputJobId.toLowerCase()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
    return { ok: false, code: "invalid_job_id", jobStatus: "unchanged" }
  }

  let claimed: RpcResult
  try {
    claimed = await dependencies.rpc("etl_worker_claim_upload_job", {
      p_job_id: jobId,
    })
  } catch {
    return { ok: false, code: "worker_claim_unknown", jobStatus: "unknown" }
  }
  if (claimed.error) {
    return { ok: false, code: "worker_claim_unknown", jobStatus: "unknown" }
  }

  if (isRecord(claimed.data) && claimed.data.ok === false) {
    const code = rpcCode(claimed.data) ?? "worker_claim_rejected"
    return {
      ok: false,
      code,
      jobStatus: code === "worker_in_progress" ? "retryable" : "unchanged",
    }
  }

  if (
    isRecord(claimed.data) &&
    claimed.data.ok === true &&
    claimed.data.alreadyComplete === true &&
    claimed.data.jobId === jobId
  ) {
    return {
      ok: true,
      jobId,
      jobStatus: "review_required",
      replayed: true,
      stagedRows: typeof claimed.data.expectedRows === "number" ? claimed.data.expectedRows : 0,
      stagedBatches: typeof claimed.data.expectedBatches === "number" ? claimed.data.expectedBatches : 0,
    }
  }

  if (!isLease(claimed.data, jobId)) {
    return { ok: false, code: "worker_claim_invalid", jobStatus: "unknown" }
  }
  const lease = claimed.data
  const now = dependencies.now ?? Date.now
  const renewInterval = dependencies.leaseRenewIntervalMs ?? workerLeaseRenewIntervalMs
  let lastRenewedAt = now()
  const renewalFailureState: { failure: WorkerFailure | null } = { failure: null }
  const streamFailureState: { failure: WorkerFailure | null } = { failure: null }
  let bytesRead = 0
  let sourceDigest: string | null = null
  let streamCompleted = false
  const sourceHash = createHash("sha256")

  const renewLease = async (force = false) => {
    if (!force && now() - lastRenewedAt < renewInterval) return
    let result: RpcResult
    try {
      result = await dependencies.rpc("etl_worker_renew_upload_job", {
        p_job_id: jobId,
        p_worker_token: lease.workerToken,
      })
    } catch {
      renewalFailureState.failure = new WorkerFailure("worker_lease_renewal_unknown", true)
      throw renewalFailureState.failure
    }
    if (
      result.error ||
      !isRecord(result.data) ||
      result.data.ok !== true
    ) {
      renewalFailureState.failure = new WorkerFailure(
        rpcCode(result.data) === "worker_lease_lost"
          ? "worker_lease_lost"
          : "worker_lease_renewal_unknown",
        true,
      )
      throw renewalFailureState.failure
    }
    lastRenewedAt = now()
  }

  let source: ReadableStream<Uint8Array>
  try {
    source = await dependencies.openSource({
      uploadId: lease.uploadId,
      bucketId: lease.bucketId,
      objectPath: lease.objectPath,
      contentType: lease.contentType,
    })
  } catch (error) {
    const failure = error instanceof UploadSourceError
      ? new WorkerFailure(
        error.code,
        error.code === "source_file_not_found" ? false : error.retryable,
      )
      : new WorkerFailure("source_stream_unavailable", true)
    const stateRecorded = failure.retryable
      ? await tryRelease(dependencies, jobId, lease.workerToken)
      : await tryFail(dependencies, jobId, lease.workerToken, failure.code)
    return {
      ok: false,
      code: failure.code,
      jobStatus: stateRecorded ? (failure.retryable ? "retryable" : "failed") : "unknown",
    }
  }

  async function* measuredSource() {
    const reader = source.getReader()
    let sourceEnded = false
    try {
      while (true) {
        const { done, value: chunk } = await reader.read()
        if (done) {
          sourceEnded = true
          break
        }
        if (!(chunk instanceof Uint8Array)) {
          throw new WorkerFailure("source_chunk_invalid", false)
        }
        await renewLease()
        bytesRead += chunk.byteLength
        if (bytesRead > lease.actualSizeBytes) {
          throw new WorkerFailure("source_size_mismatch", false)
        }
        sourceHash.update(chunk)
        yield chunk
      }
      streamCompleted = true
      sourceDigest = sourceHash.digest("hex")
    } catch (error) {
      streamFailureState.failure = error instanceof WorkerFailure
        ? error
        : new WorkerFailure("source_stream_interrupted", true)
      throw error
    } finally {
      if (!sourceEnded) {
        await reader.cancel().catch(() => {})
      }
      reader.releaseLock()
    }
  }

  let stagedBatchCount = 0
  let warningRows = 0
  let pendingRecords: StreamingBatchRecord[] = []
  let pendingRecordBytes = 2
  let summary: StreamingTransformSummary | null = null

  const stage = async (records: StreamingBatchRecord[]) => {
    const batchNo = stagedBatchCount + 1
    if (batchNo > lease.expectedBatches) {
      throw new WorkerFailure("verified_batch_count_mismatch", false)
    }
    const prepared = getStageRecords(records)
    const payloadSha256 = createBatchHash(jobId, batchNo, prepared.payloadJson)
    await renewLease()

    const rpcArgs = {
      p_job_id: jobId,
      p_worker_token: lease.workerToken,
      p_batch_no: batchNo,
      p_payload_sha256: payloadSha256,
      p_warning_count: prepared.warningRows,
      p_validation_report: prepared.warnings,
      p_records: prepared.values,
    }
    if (Buffer.byteLength(JSON.stringify(rpcArgs), "utf8") > APPEND_REQUEST_MAX_BYTES) {
      throw new WorkerFailure("batch_size_limit_exceeded", false)
    }

    let result: RpcResult
    try {
      result = await dependencies.rpc(
        lease.method === "append"
          ? "etl_worker_stage_append_batch"
          : "etl_worker_stage_replace_batch",
        rpcArgs,
      )
    } catch {
      throw new WorkerFailure("batch_stage_unknown", true)
    }

    if (result.error) {
      throw new WorkerFailure("batch_stage_unknown", true)
    }
    let stageResult = result.data
    if (
      lease.method === "append" &&
      isRecord(stageResult) &&
      stageResult.ok !== false &&
      stageResult.jobId === jobId &&
      stageResult.batchNo === batchNo &&
      typeof stageResult.replayed === "boolean"
    ) {
      stageResult = { ...stageResult, ok: true, jobStatus: "receiving" }
    }
    if (
      !isRecord(stageResult) ||
      stageResult.ok !== true ||
      stageResult.jobId !== jobId ||
      stageResult.batchNo !== batchNo ||
      typeof stageResult.replayed !== "boolean"
    ) {
      const code = rpcCode(stageResult) ?? "batch_stage_rejected"
      const rejected = isRecord(stageResult) && stageResult.ok === false
      throw new WorkerFailure(
        code,
        !rejected && (!isRecord(stageResult) || stageResult.jobStatus !== "failed"),
      )
    }
    stagedBatchCount += 1
    warningRows += prepared.warningRows
  }

  try {
    for await (const event of transformCsvByteStream(
      measuredSource(),
      lease.mapping,
      { method: lease.method, maxBatchBytes: STREAM_TRANSFORM_MAX_BATCH_BYTES },
    )) {
      if (event.type === "summary") {
        summary = event
        continue
      }

      for (const record of event.records) {
        const recordBytes = Buffer.byteLength(JSON.stringify(record), "utf8")
        const nextRecordBytes =
          pendingRecordBytes + (pendingRecords.length > 0 ? 1 : 0) + recordBytes
        if (nextRecordBytes > APPEND_REQUEST_MAX_BYTES) {
          throw new WorkerFailure("batch_size_limit_exceeded", false)
        }
        pendingRecords.push(record)
        pendingRecordBytes = nextRecordBytes

        if (pendingRecords.length === APPEND_BATCH_MAX_RECORDS) {
          await stage(pendingRecords)
          pendingRecords = []
          pendingRecordBytes = 2
        }
      }
    }

    if (renewalFailureState.failure) throw renewalFailureState.failure
    if (streamFailureState.failure) throw streamFailureState.failure
    if (!summary) throw new WorkerFailure("pipeline_summary_missing", false)
    if (summary.status !== "succeeded") {
      throw new WorkerFailure(summary.failure?.code ?? "csv_transform_failed", false)
    }
    if (!streamCompleted || sourceDigest === null) {
      throw new WorkerFailure("source_stream_incomplete", true)
    }
    if (
      bytesRead !== lease.actualSizeBytes ||
      sourceDigest !== lease.sourceSha256
    ) {
      throw new WorkerFailure("source_integrity_mismatch", false)
    }
    if (
      summary.totalRecordsRead !== lease.expectedRows ||
      summary.validRecordCount !== lease.expectedRows ||
      summary.invalidRecordCount !== 0
    ) {
      throw new WorkerFailure("verified_record_count_mismatch", false)
    }
    if (pendingRecords.length > 0) {
      await stage(pendingRecords)
      pendingRecords = []
      pendingRecordBytes = 2
    }
    if (stagedBatchCount !== lease.expectedBatches) {
      throw new WorkerFailure("verified_batch_count_mismatch", false)
    }
    await renewLease(true)

    let completed: RpcResult
    try {
      completed = await dependencies.rpc("etl_worker_complete_upload_job", {
        p_job_id: jobId,
        p_worker_token: lease.workerToken,
        p_total_records: summary.totalRecordsRead,
        p_valid_records: summary.validRecordCount,
        p_invalid_records: summary.invalidRecordCount,
        p_batch_count: stagedBatchCount,
        p_warning_rows: warningRows,
        p_preflight_summary: {
          sourceSha256: sourceDigest,
          actualSizeBytes: bytesRead,
          totalRecordsRead: summary.totalRecordsRead,
          stagedRows: summary.validRecordCount,
          stagedBatches: stagedBatchCount,
          warningRows,
        },
      })
    } catch {
      await tryRelease(dependencies, jobId, lease.workerToken)
      return { ok: false, code: "worker_completion_unknown", jobStatus: "unknown" }
    }

    if (completed.error) {
      await tryRelease(dependencies, jobId, lease.workerToken)
      return { ok: false, code: "worker_completion_unknown", jobStatus: "unknown" }
    }
    if (
      !isRecord(completed.data) ||
      completed.data.ok !== true ||
      completed.data.jobStatus !== "review_required"
    ) {
      const code = rpcCode(completed.data) ?? "worker_completion_rejected"
      if (code === "worker_lease_lost") {
        return { ok: false, code, jobStatus: "unknown" }
      }
      const failed = await tryFail(dependencies, jobId, lease.workerToken, code)
      return { ok: false, code, jobStatus: failed ? "failed" : "unknown" }
    }

    return {
      ok: true,
      jobId,
      jobStatus: "review_required",
      replayed: completed.data.replayed === true,
      stagedRows: summary.validRecordCount,
      stagedBatches: stagedBatchCount,
    }
  } catch (error) {
    const observedStreamFailure = streamFailureState.failure
    const failure = error instanceof WorkerFailure
      ? error
      : observedStreamFailure ?? new WorkerFailure("worker_processing_failed", false)
    if (renewalFailureState.failure?.code === "worker_lease_lost") {
      return { ok: false, code: "worker_lease_lost", jobStatus: "unknown" }
    }
    if (failure.retryable) {
      const released = await tryRelease(dependencies, jobId, lease.workerToken)
      return {
        ok: false,
        code: failure.code,
        jobStatus: released ? "retryable" : "unknown",
      }
    }
    const failed = await tryFail(dependencies, jobId, lease.workerToken, failure.code)
    return {
      ok: false,
      code: failure.code,
      jobStatus: failed ? "failed" : "unknown",
    }
  }
}

export async function runUploadEtlWorker(jobId: string) {
  const admin = getSupabaseAdminClient()
  return executeUploadEtlWorker(jobId, {
    rpc: async (name, args) => admin.rpc(name, args),
    openSource: (source) => openUploadSourceStream(admin, source),
  })
}
