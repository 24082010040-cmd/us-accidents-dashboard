"use client"

import { useEffect, useRef, useState, type ChangeEvent } from "react"
import { Check, FileSpreadsheet, LockKeyhole, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  accidentTargetSchema,
  detectAccidentColumnMappings,
  isAccidentTargetColumn,
  type AccidentColumnMapping,
} from "@/lib/accident-column-mapping"
import { parseCsvByteStream } from "@/lib/csv-stream-parser"
import {
  createTusCsvUpload,
  type SignedCsvUploadAuthorization,
  type TusUploadController,
} from "@/lib/etl/client/tus-upload"
import { requestAppendResumeJson } from "@/lib/etl/client/append-resume-request"
import { approveServerEtlJob } from "@/lib/etl/client/server-approval"

type WorkflowStep =
  | "select"
  | "reading_header"
  | "ready"
  | "uploading"
  | "uploaded"
  | "verifying"
  | "verified"
  | "creating_job"
  | "resuming_job"
  | "mapping"
  | "saving_mapping"
  | "processing"
  | "review_required"
  | "failed"

type FailedOperation = "header" | "upload" | "verify" | "create_job" | "mapping" | "monitor" | "resume"

type UploadJobMethod = "append" | "replace"

type UploadJobStatus =
  | "created"
  | "receiving"
  | "validating"
  | "review_required"
  | "failed"
  | "cancelled"
  | "ready"
  | "finalizing"
  | "completed"

const jobStatusLabels: Record<UploadJobStatus, string> = {
  created: "Created",
  receiving: "Receiving data",
  validating: "Validating",
  review_required: "Ready for review (review_required)",
  failed: "Failed",
  cancelled: "Cancelled",
  ready: "Ready",
  finalizing: "Finalizing",
  completed: "Completed",
}

function isUploadJobStatus(value: unknown): value is UploadJobStatus {
  return value === "created" ||
    value === "receiving" ||
    value === "validating" ||
    value === "review_required" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "ready" ||
    value === "finalizing" ||
    value === "completed"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

async function requestJson(
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, { ...init, cache: "no-store" })
  } catch {
    throw new Error("Unable to connect to the ETL service.")
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error("The ETL service returned an invalid response.")
  }

  if (!isRecord(payload)) {
    throw new Error("The ETL service returned an invalid response.")
  }
  if (!response.ok) {
    const code = typeof payload.code === "string" ? payload.code : ""
    const knownErrors: Record<string, string> = {
      intent_expired: "The upload intent has expired. Select the file again to start over.",
      intent_not_found: "The upload intent was not found.",
      source_file_not_found: "The file was not found in private Storage.",
      source_integrity_mismatch: "The file integrity check failed.",
      source_size_mismatch: "The file size does not match the size recorded when the upload started.",
      mapping_conflict: "A different column mapping is already saved for this job.",
      mapping_invalid: "The column mapping is invalid.",
      mapping_source_invalid: "The mapping does not match the CSV header.",
      accident_id_unmapped: "The required accident_id column has not been mapped.",
      worker_in_progress: "The server is already processing this job.",
    }
    if (knownErrors[code]) throw new Error(knownErrors[code])

    const statusMessages: Record<number, string> = {
      401: "The admin session is unavailable or has expired.",
      403: "The request was rejected. Check your admin session and page origin.",
      404: "The ETL job or upload intent was not found.",
      409: "This step cannot continue with the current status.",
      410: "The upload intent has expired. Select the file again to start over.",
      413: "The file or request exceeds the allowed size limit.",
      415: "The file type or request format is not supported.",
      422: "The CSV or mapping failed validation.",
      502: "The ETL service could not process the request. Please try again.",
      503: "The ETL service is temporarily unavailable. Please try again.",
    }
    throw new Error(statusMessages[response.status] ?? `The ETL request failed (HTTP ${response.status}).`)
  }
  return payload
}

async function parseFileHeaders(file: File): Promise<string[]> {
  const parser = parseCsvByteStream(file.stream())[Symbol.asyncIterator]()
  try {
    const first = await parser.next()
    if (first.done || first.value.type !== "header") {
      throw new Error("The CSV does not contain a readable header.")
    }
    return first.value.headers
  } finally {
    await parser.return?.(undefined)
  }
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function isSignedCsvUploadAuthorization(
  value: Record<string, unknown>,
  uploadId: string,
  fileSize: number,
): value is Record<string, unknown> & SignedCsvUploadAuthorization {
  const allowedContentTypes = new Set([
    "text/csv",
    "application/csv",
    "application/vnd.ms-excel",
    "application/octet-stream",
    "text/plain",
  ])
  return value.upload_id === uploadId &&
    typeof value.token === "string" &&
    value.token.length > 0 &&
    value.bucket_name === "etl-source-files" &&
    value.object_name === `incoming/v1/${uploadId}/source.csv` &&
    typeof value.content_type === "string" &&
    allowedContentTypes.has(value.content_type) &&
    value.declared_size_bytes === fileSize &&
    typeof value.expires_at === "string" &&
    Number.isFinite(Date.parse(value.expires_at))
}

function waitForNextPoll(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, 4_000)
    const onAbort = () => {
      clearTimeout(timeout)
      reject(new DOMException("Aborted", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function EtlUploadPipeline({
  onStageChange,
  method,
}: {
  onStageChange: (stageIndex: number) => void
  method: UploadJobMethod
}) {
  const methodTitle = method === "replace" ? "Replace" : "Append"
  const [file, setFile] = useState<File | null>(null)
  const [headers, setHeaders] = useState<string[]>([])
  const [mappings, setMappings] = useState<AccidentColumnMapping[]>([])
  const [step, setStep] = useState<WorkflowStep>("select")
  const [failedOperation, setFailedOperation] = useState<FailedOperation | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState<{ uploaded: number; total: number } | null>(null)
  const [uploadId, setUploadId] = useState<string | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [jobStatus, setJobStatus] = useState<UploadJobStatus | null>(null)
  const [reviewCounts, setReviewCounts] = useState<{ warningRows: number | null; invalidRows: number | null }>({
    warningRows: null,
    invalidRows: null,
  })
  const [approvalAcknowledged, setApprovalAcknowledged] = useState(false)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [approvalError, setApprovalError] = useState<string | null>(null)
  const [resumeJobId, setResumeJobId] = useState("")
  const [isBusy, setIsBusy] = useState(false)
  const requestKeyRef = useRef<string | null>(null)
  const selectionIdRef = useRef(0)
  const requestControllerRef = useRef<AbortController | null>(null)
  const tusControllerRef = useRef<TusUploadController | null>(null)
  const activeOperationRef = useRef(false)
  const approvalActiveRef = useRef(false)

  useEffect(() => () => {
    requestControllerRef.current?.abort()
    void tusControllerRef.current?.cancel().catch(() => {})
  }, [])

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.currentTarget.files?.[0] ?? null
    event.currentTarget.value = ""
    if (!selected) return

    requestControllerRef.current?.abort()
    void tusControllerRef.current?.cancel().catch(() => {})
    tusControllerRef.current = null
    const selectionId = ++selectionIdRef.current
    setFile(selected)
    setHeaders([])
    setMappings([])
    setUploadId(null)
    setJobId(null)
    setJobStatus(null)
    setReviewCounts({ warningRows: null, invalidRows: null })
    setApprovalAcknowledged(false)
    setApprovalError(null)
    setError(null)
    setFailedOperation(null)
    setUploadProgress(null)
    setStep("reading_header")
    onStageChange(0)
    try {
      const sourceHeaders = await parseFileHeaders(selected)
      if (selectionId !== selectionIdRef.current) return
      setHeaders(sourceHeaders)
      setMappings(detectAccidentColumnMappings(sourceHeaders))
      requestKeyRef.current = crypto.randomUUID()
      setStep("ready")
    } catch {
      if (selectionId !== selectionIdRef.current) return
      setFailedOperation("header")
      setError("The CSV header could not be read. Check the file format and encoding.")
      setStep("failed")
    }
  }

  function fail(operation: FailedOperation, failure: unknown) {
    setFailedOperation(operation)
    setError(
      operation === "upload"
        ? "The TUS upload failed. Check your connection and try again."
        : failure instanceof Error
          ? failure.message
          : "The ETL process failed.",
    )
    setStep("failed")
    setIsBusy(false)
  }

  function beginRequest() {
    if (activeOperationRef.current) return null
    activeOperationRef.current = true
    const controller = new AbortController()
    requestControllerRef.current = controller
    setError(null)
    setFailedOperation(null)
    setIsBusy(true)
    return controller
  }

  function finishRequest(controller: AbortController) {
    if (requestControllerRef.current !== controller) return
    requestControllerRef.current = null
    activeOperationRef.current = false
    setIsBusy(false)
  }

  async function uploadCsv() {
    if (!file) return
    if (tusControllerRef.current) {
      await tusControllerRef.current.cancel().catch(() => {})
      tusControllerRef.current = null
    }
    const controller = beginRequest()
    if (!controller) return
    setStep("uploading")
    setUploadProgress({ uploaded: 0, total: file.size })
    try {
      const supportedContentTypes = new Set([
        "text/csv",
        "application/csv",
        "application/vnd.ms-excel",
        "application/octet-stream",
        "text/plain",
      ])
      const contentType = supportedContentTypes.has(file.type.toLowerCase())
        ? file.type.toLowerCase()
        : "text/csv"
      const intent = await requestJson("/api/etl/uploads/intents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestKey: requestKeyRef.current ?? crypto.randomUUID(),
          method,
          originalFileName: file.name,
          declaredSizeBytes: file.size,
          contentType,
        }),
        signal: controller.signal,
      })
      if (!isUuid(intent.upload_id)) {
        throw new Error("The ETL service returned an invalid upload intent.")
      }

      const authorizationPayload = await requestJson(
        `/api/etl/uploads/intents/${intent.upload_id}/signed-upload`,
        { method: "POST", signal: controller.signal },
      )
      if (!isSignedCsvUploadAuthorization(authorizationPayload, intent.upload_id, file.size)) {
        throw new Error("The signed upload authorization does not match the selected file and upload intent.")
      }
      const authorization: SignedCsvUploadAuthorization = authorizationPayload

      await new Promise<void>((resolve, reject) => {
        try {
          const upload = createTusCsvUpload(file, authorization, {
            onProgress: (uploaded, total) => setUploadProgress({ uploaded, total }),
            onComplete: () => {
              tusControllerRef.current = null
              resolve()
            },
            onError: reject,
          })
          tusControllerRef.current = upload
          upload.start()
        } catch (failure) {
          reject(failure)
        }
      })
      setUploadId(intent.upload_id)
      setUploadProgress({ uploaded: file.size, total: file.size })
      setStep("uploaded")
    } catch (failure) {
      if (controller.signal.aborted) return
      fail("upload", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function verifyUpload() {
    if (!uploadId) return
    const controller = beginRequest()
    if (!controller) return
    setStep("verifying")
    onStageChange(1)
    try {
      const result = await requestJson(`/api/etl/uploads/intents/${uploadId}/verify`, {
        method: "POST",
        signal: controller.signal,
      })
      if (
        result.upload_id !== uploadId ||
        result.status !== "verified" ||
        typeof result.expected_rows !== "number" ||
        typeof result.expected_batches !== "number"
      ) {
        throw new Error("Upload verification could not be confirmed.")
      }
      setStep("verified")
    } catch (failure) {
      if (controller.signal.aborted) return
      fail("verify", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function createJob() {
    if (!uploadId) return
    const controller = beginRequest()
    if (!controller) return
    setStep("creating_job")
    try {
      const result = await requestJson(`/api/etl/uploads/intents/${uploadId}/job`, {
        method: "POST",
        signal: controller.signal,
      })
      if (!isUuid(result.job_id) || result.method !== method) {
        throw new Error(`${methodTitle} job creation could not be confirmed.`)
      }
      setJobId(result.job_id)
      if (!isUploadJobStatus(result.status)) {
        throw new Error(`The returned ${methodTitle} job status is invalid.`)
      }
      setJobStatus(result.status)
      setStep("mapping")
      onStageChange(2)
    } catch (failure) {
      if (controller.signal.aborted) return
      fail("create_job", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function monitorJob(currentJobId: string, signal: AbortSignal) {
    while (!signal.aborted) {
      const statusPath = method === "append"
        ? `/api/etl/append/jobs/${currentJobId}/status`
        : `/api/etl/jobs/${currentJobId}/status`
      const result = await requestJson(statusPath, {
        method: "POST",
        signal,
      })
      if (
        result.job_id !== currentJobId ||
        result.method !== method ||
        !isUploadJobStatus(result.status)
      ) {
        throw new Error(`The ${methodTitle} job status response is invalid.`)
      }
      const status = result.status
      setJobStatus(status)
      if (status === "review_required") {
        setReviewCounts({
          warningRows: optionalCount(result.warning_rows),
          invalidRows: optionalCount(result.invalid_rows),
        })
        setStep("review_required")
        setIsBusy(false)
        onStageChange(3)
        return
      }
      if (status === "failed" || status === "cancelled") {
        throw new Error(`The server process stopped with status ${status}. Batches already stored remain provisional.`)
      }
      if (status !== "created" && status !== "receiving" && status !== "validating") {
        throw new Error(`Status ${status} cannot be monitored as a ${methodTitle} process.`)
      }
      await waitForNextPoll(signal)
    }
  }

  async function approveCurrentJob() {
    if (!jobId || jobStatus !== "review_required" || approvalActiveRef.current) return
    approvalActiveRef.current = true
    setApprovalBusy(true)
    setApprovalError(null)
    try {
      const result = await approveServerEtlJob(jobId, approvalAcknowledged)
      if (result.status !== "ready" || result.jobId.toLowerCase() !== jobId.toLowerCase()) {
        throw new Error("The approval response did not match this ETL job.")
      }
      setJobStatus("ready")
    } catch (failure) {
      setApprovalError(failure instanceof Error ? failure.message : "Unable to approve this ETL job.")
    } finally {
      approvalActiveRef.current = false
      setApprovalBusy(false)
    }
  }

  async function saveMapping() {
    if (!jobId) return
    const controller = beginRequest()
    if (!controller) return
    setStep("saving_mapping")
    try {
      await requestJson(`/api/etl/jobs/${jobId}/mapping`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mapping: mappings }),
        signal: controller.signal,
      })
    } catch (failure) {
      if (!controller.signal.aborted) fail("mapping", failure)
      finishRequest(controller)
      return
    }

    setStep("processing")
    onStageChange(2)
    try {
      await monitorJob(jobId, controller.signal)
    } catch (failure) {
      if (controller.signal.aborted) return
      fail("monitor", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function resumeExistingJob() {
    const requestedJobId = resumeJobId.trim()
    if (!isUuid(requestedJobId)) {
      setError("Enter a valid Append job ID.")
      setFailedOperation("resume")
      setStep("failed")
      return
    }
    const controller = beginRequest()
    if (!controller) return
    setStep("resuming_job")
    setError(null)
    try {
      const result = await requestAppendResumeJson(`/api/etl/jobs/${requestedJobId}/resume`, {
        method: "POST",
        signal: controller.signal,
      })
      if (
        method !== "append" ||
        result.job_id !== requestedJobId.toLowerCase() ||
        !Array.isArray(result.mapping) ||
        !result.mapping.every((entry) =>
          isRecord(entry) &&
          typeof entry.sourceHeader === "string" &&
          (entry.targetColumn === null || typeof entry.targetColumn === "string") &&
          (entry.suggestedTarget === null || typeof entry.suggestedTarget === "string"),
        )
      ) {
        throw new Error("The ETL service returned an invalid resume response.")
      }
      const restoredMappings = result.mapping as AccidentColumnMapping[]
      setJobId(requestedJobId.toLowerCase())
      setJobStatus("created")
      setMappings(restoredMappings)
      setHeaders(restoredMappings.map((entry) => entry.sourceHeader))
      setFailedOperation(null)
      setStep("mapping")
      onStageChange(2)
    } catch (failure) {
      if (!controller.signal.aborted) fail("resume", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function checkJobStatus() {
    if (!jobId) return
    const controller = beginRequest()
    if (!controller) return
    setStep("processing")
    onStageChange(2)
    try {
      await monitorJob(jobId, controller.signal)
    } catch (failure) {
      if (controller.signal.aborted) return
      fail("monitor", failure)
    } finally {
      finishRequest(controller)
    }
  }

  async function redispatchWorker() {
    if (!jobId || jobStatus === "failed" || jobStatus === "cancelled") return
    requestControllerRef.current?.abort()
    requestControllerRef.current = null
    activeOperationRef.current = false
    setIsBusy(false)
    await saveMapping()
  }

  async function retryFailedOperation() {
    const operation = failedOperation
    if (operation === "resume") {
      setStep("select")
      await resumeExistingJob()
    } else if (operation === "upload") {
      requestKeyRef.current = crypto.randomUUID()
      await uploadCsv()
    } else if (operation === "verify") {
      await verifyUpload()
    } else if (operation === "create_job") {
      await createJob()
    } else if (operation === "mapping") {
      await saveMapping()
    } else if (operation === "monitor") {
      await checkJobStatus()
    }
  }

  function changeMapping(index: number, targetValue: string) {
    const targetColumn = targetValue === ""
      ? null
      : isAccidentTargetColumn(targetValue)
        ? targetValue
        : null
    if (
      targetColumn &&
      mappings.some((mapping, mappingIndex) =>
        mappingIndex !== index && mapping.targetColumn === targetColumn,
      )
    ) {
      return
    }
    setMappings((current) => current.map((mapping, mappingIndex) =>
      mappingIndex === index ? { ...mapping, targetColumn } : mapping,
    ))
  }

  function reset() {
    selectionIdRef.current += 1
    requestControllerRef.current?.abort()
    activeOperationRef.current = false
    void tusControllerRef.current?.cancel().catch(() => {})
    tusControllerRef.current = null
    requestKeyRef.current = null
    setFile(null)
    setHeaders([])
    setMappings([])
    setUploadId(null)
    setJobId(null)
    setJobStatus(null)
    setReviewCounts({ warningRows: null, invalidRows: null })
    setApprovalAcknowledged(false)
    setApprovalError(null)
    setUploadProgress(null)
    setError(null)
    setFailedOperation(null)
    setIsBusy(false)
    setStep("select")
    onStageChange(0)
  }

  const mappedTargets = new Set(
    mappings.flatMap((mapping) => mapping.targetColumn ? [mapping.targetColumn] : []),
  )
  const hasDuplicateTargets = mappings.some((mapping, index) =>
    mapping.targetColumn !== null &&
    mappings.some((other, otherIndex) =>
      otherIndex !== index && other.targetColumn === mapping.targetColumn,
    ),
  )
  const hasRequiredMapping = mappedTargets.has("accident_id") && !hasDuplicateTargets
  const uploadPercent = uploadProgress && uploadProgress.total > 0
    ? Math.min(100, Math.round((uploadProgress.uploaded / uploadProgress.total) * 100))
    : 0

  return (
    <section className="space-y-4 rounded-xl border border-border bg-muted/20 p-4 sm:p-5">
      <div>
        <p className="text-[9px] font-semibold uppercase tracking-[0.15em] text-muted-foreground">
          {methodTitle} Upload
        </p>
        <h3 className="mt-1 break-words text-[13px] font-semibold text-foreground">
          Upload a CSV for server-side processing
        </h3>
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          The file is uploaded to private Storage, verified, mapped, and processed into staging.
          Nothing is finalized to the production table at this stage.
        </p>
      </div>

      <div className="flex min-w-0 flex-col items-stretch gap-2 sm:flex-row sm:items-center">
        {!uploadId && !jobId && (
          <>
            <input
              id={`etl-${method}-file`}
              type="file"
              accept=".csv,text/csv"
              disabled={isBusy}
              onChange={(event) => void handleFileChange(event)}
              className="peer sr-only"
              aria-label={`Choose a ${methodTitle} CSV file`}
            />
            <label
              htmlFor={`etl-${method}-file`}
              className="inline-flex min-h-9 max-w-full min-w-0 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-not-allowed peer-disabled:opacity-50 sm:w-fit"
            >
              <FileSpreadsheet aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <span className="min-w-0 break-words">
                {file ? "Choose another CSV" : "Choose CSV"}
              </span>
            </label>
          </>
        )}
        {file && !isBusy && !uploadId && !jobId && (
          <Button type="button" variant="outline" size="sm" onClick={reset}>
            Clear selection
          </Button>
        )}
      </div>

      {method === "append" && !uploadId && !jobId && step === "select" && (
        <form
          className="space-y-2 rounded-lg border border-border bg-card p-3"
          onSubmit={(event) => { event.preventDefault(); void resumeExistingJob() }}
        >
          <label htmlFor="etl-append-resume-job-id" className="block text-[10px] font-medium text-foreground">
            Resume existing Append job
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="etl-append-resume-job-id"
              value={resumeJobId}
              onChange={(event) => setResumeJobId(event.currentTarget.value)}
              placeholder="Enter existing Job ID"
              autoComplete="off"
              className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-[10px] text-foreground"
              disabled={isBusy}
            />
            <Button type="submit" disabled={isBusy || !resumeJobId.trim()}>
              Resume job
            </Button>
          </div>
          <p className="text-[9px] leading-relaxed text-muted-foreground">
            Loads mapping headers from the verified private upload. This does not create an upload or job.
          </p>
        </form>
      )}

      {file && (
        <p className="break-all text-[10px] text-muted-foreground">
          {file.name} · {formatFileSize(file.size)}
        </p>
      )}

      {step === "reading_header" && (
        <p role="status" className="text-[10px] text-muted-foreground">
          Reading the CSV header as a stream…
        </p>
      )}
      {step === "ready" && (
        <div className="space-y-3">
          <p role="status" className="text-[10px] text-muted-foreground">
            Header found ({headers.length} columns). The file contents have not been processed in the browser.
          </p>
          <Button type="button" onClick={() => void uploadCsv()} disabled={isBusy}>
            <Upload aria-hidden="true" />
            Upload and verify CSV
          </Button>
        </div>
      )}

      {step === "uploading" && (
        <div className="space-y-2">
          <p role="status" className="text-[10px] text-muted-foreground">
            Uploading to private Storage… {uploadPercent}%
          </p>
          <div
            role="progressbar"
            aria-label="CSV upload progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={uploadPercent}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${uploadPercent}%` }} />
          </div>
        </div>
      )}
      {step === "uploaded" && (
        <div className="space-y-2">
          <p role="status" className="text-[10px] text-emerald-700 dark:text-emerald-300">
            <Check aria-hidden="true" className="mr-1 inline size-3.5" />
            Upload complete.
          </p>
          <Button type="button" onClick={() => void verifyUpload()}>Verify CSV</Button>
        </div>
      )}
      {step === "verifying" && (
        <p role="status" className="text-[10px] text-muted-foreground">
          The server is verifying the CSV size, encoding, header, and contents…
        </p>
      )}
      {step === "verified" && (
        <div className="space-y-2">
          <p role="status" className="text-[10px] text-emerald-700 dark:text-emerald-300">
            <Check aria-hidden="true" className="mr-1 inline size-3.5" />
            CSV verified on the server.
          </p>
          <Button type="button" onClick={() => void createJob()} disabled={isBusy}>Create {methodTitle} Job</Button>
        </div>
      )}
      {step === "creating_job" && (
        <p role="status" className="text-[10px] text-muted-foreground">
          Creating the {methodTitle} job from verified metadata…
        </p>
      )}
      {step === "resuming_job" && (
        <p role="status" className="text-[10px] text-muted-foreground">
          Loading CSV headers for existing job…
        </p>
      )}

      {step === "mapping" && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-3">
          <div>
            <h4 className="text-[11px] font-semibold text-foreground">Column Mapping</h4>
            <p className="mt-1 text-[10px] text-muted-foreground">
              Suggestions are not applied automatically. The accident_id column is required.
            </p>
          </div>
          <div className="space-y-2">
            {mappings.map((mapping, index) => {
              const occupied = new Set(
                mappings.flatMap((entry, entryIndex) =>
                  entryIndex !== index && entry.targetColumn ? [entry.targetColumn] : [],
                ),
              )
              return (
                <div
                  key={`${mapping.sourceHeader}-${index}`}
                  className="grid gap-2 rounded-md border border-border/70 p-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
                >
                  <div className="min-w-0">
                    <p className="text-[9px] text-muted-foreground">Source column</p>
                    <p className="break-all text-[10px] font-medium text-foreground">{mapping.sourceHeader}</p>
                    {mapping.suggestedTarget && !mapping.targetColumn && (
                      <p className="mt-1 text-[9px] text-muted-foreground">
                        Suggested target: {mapping.suggestedTarget}
                      </p>
                    )}
                  </div>
                  <label className="min-w-0 text-[9px] text-muted-foreground">
                    Target column
                    <select
                      aria-label={`Target for ${mapping.sourceHeader}`}
                      value={mapping.targetColumn ?? ""}
                      onChange={(event) => changeMapping(index, event.currentTarget.value)}
                      className="mt-1 h-9 w-full rounded-lg border border-border bg-background px-2 text-[10px] text-foreground"
                    >
                      <option value="">Do not map</option>
                      {accidentTargetSchema.map((target) => (
                        <option
                          key={target.name}
                          value={target.name}
                          disabled={occupied.has(target.name)}
                        >
                          {target.name}{target.required ? " (required)" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )
            })}
          </div>
          {hasDuplicateTargets && (
            <p role="alert" className="text-[10px] text-destructive">
              Each target column can only be used once.
            </p>
          )}
          {!mappedTargets.has("accident_id") && (
            <p role="alert" className="text-[10px] text-amber-800 dark:text-amber-300">
              Map a source column to accident_id to continue.
            </p>
          )}
          <Button
            type="button"
            onClick={() => void saveMapping()}
            disabled={!hasRequiredMapping || isBusy}
            className="h-auto min-h-9 w-full whitespace-normal px-3 py-2 text-center leading-snug sm:w-auto"
          >
            Save Mapping and Start Processing
          </Button>
        </div>
      )}

      {step === "saving_mapping" && (
        <p role="status" className="text-[10px] text-muted-foreground">
          Saving the validated mapping and starting processing…
        </p>
      )}
      {step === "processing" && (
        <div className="space-y-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-[10px] text-foreground">
          <p role="status">
            The server is streaming the CSV into staging. Job status:{" "}
            {jobStatus ? jobStatusLabels[jobStatus] : "Waiting"}.
            This page checks the status periodically.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!jobId || jobStatus === "failed" || jobStatus === "cancelled"}
            onClick={() => void redispatchWorker()}
          >
            Retry server processing
          </Button>
        </div>
      )}
      {step === "review_required" && (
        <div role="status" className="min-w-0 rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-3 py-3 text-[10px] text-foreground">
          <p className="font-semibold text-emerald-700 dark:text-emerald-300">
            {methodTitle} job ready for review
          </p>
          <p className="mt-1 break-words">
            Status: {jobStatus ?? "review_required"} · Job ID: <code className="break-all">{jobId}</code>
          </p>
          {reviewCounts.warningRows !== null && (
            <p className="mt-1">Warning rows: {reviewCounts.warningRows.toLocaleString("en-US")}</p>
          )}
          {reviewCounts.invalidRows !== null && (
            <p>Invalid rows: {reviewCounts.invalidRows.toLocaleString("en-US")}</p>
          )}
          <p className="mt-1 text-muted-foreground">
            {jobStatus === "ready"
              ? "Server approval is recorded. The job is ready for a later step; production data has not been changed."
              : "Batches remain provisional. Production data has not been finalized or changed."}
          </p>
          {jobStatus === "review_required" && (
            <div className="mt-3 space-y-2 border-t border-emerald-500/15 pt-3">
              <p className="font-semibold">Server approval</p>
              {reviewCounts.warningRows === null || reviewCounts.warningRows > 0 ? (
                <label className="flex items-start gap-2 text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={approvalAcknowledged}
                    disabled={approvalBusy}
                    onChange={(event) => setApprovalAcknowledged(event.currentTarget.checked)}
                    className="mt-0.5 size-3.5 shrink-0 accent-primary"
                  />
                  <span>
                    I reviewed and acknowledge the warnings for this server job.
                    {reviewCounts.warningRows === null && " The status response does not include warning totals; the server will enforce acknowledgment if needed."}
                  </span>
                </label>
              ) : null}
              {approvalError && <p role="alert" className="text-destructive">{approvalError}</p>}
              <Button
                type="button"
                size="sm"
                disabled={approvalBusy || (reviewCounts.warningRows !== null && reviewCounts.warningRows > 0 && !approvalAcknowledged)}
                onClick={() => void approveCurrentJob()}
              >
                {approvalBusy ? "Approving server job…" : "Approve server job"}
              </Button>
              <p className="text-muted-foreground">
                Approval sets the job to ready. It does not load data into public.accidents.
              </p>
            </div>
          )}
        </div>
      )}

      {step === "failed" && (
        <div role="alert" className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-3 text-[10px] text-destructive">
          <p>{error}</p>
          {failedOperation && failedOperation !== "header" && (
            <Button type="button" variant="outline" size="sm" onClick={() => void retryFailedOperation()}>
              {failedOperation === "monitor" ? "Check status again" : "Retry this step"}
            </Button>
          )}
          {failedOperation === "monitor" && jobId && jobStatus !== "failed" && jobStatus !== "cancelled" && (
            <Button type="button" variant="outline" size="sm" onClick={() => void redispatchWorker()}>
              Retry server processing
            </Button>
          )}
        </div>
      )}

      {jobId && step !== "review_required" && (
        <p className="break-all text-[9px] text-muted-foreground">Job ID: {jobId}</p>
      )}
      <p className="flex items-start gap-1.5 text-[9px] leading-relaxed text-muted-foreground">
        <LockKeyhole aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
        The browser does not send the worker token, Storage path, hash, or trusted metadata.
      </p>
    </section>
  )
}

export function EtlAppendUpload({
  onStageChange,
}: {
  onStageChange: (stageIndex: number) => void
}) {
  return <EtlUploadPipeline method="append" onStageChange={onStageChange} />
}

export function EtlReplaceUpload({
  onStageChange,
}: {
  onStageChange: (stageIndex: number) => void
}) {
  return <EtlUploadPipeline method="replace" onStageChange={onStageChange} />
}
