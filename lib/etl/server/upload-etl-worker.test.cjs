const assert = require("node:assert/strict")
const { test } = require("node:test")
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const Module = require("node:module")
const ts = require("typescript")

const jobId = "c4cb32bb-5281-41a7-b262-bc9f7ac0fc24"
const sourceBytes = Buffer.from("source-csv")
const sourceSha256 = crypto.createHash("sha256").update(sourceBytes).digest("hex")
let pipelinePlan

async function* transformCsvByteStream(source) {
  if (pipelinePlan.consume !== false) {
    for await (const _chunk of source) {
      void _chunk
    }
  }
  if (pipelinePlan.throw) throw pipelinePlan.throw
  for (const event of pipelinePlan.events) yield event
}

const dependencies = {
  "server-only": {},
  "@/lib/etl/server/supabase-admin": { getSupabaseAdminClient: () => ({}) },
  "@/lib/etl/server/append-validation": {
    APPEND_BATCH_MAX_RECORDS: 500,
    APPEND_REQUEST_MAX_BYTES: 2 * 1024 * 1024,
  },
  "@/lib/etl/server/stream-transform-pipeline": {
    STREAM_TRANSFORM_MAX_BATCH_BYTES: 2 * 1024 * 1024,
    transformCsvByteStream,
  },
  "@/lib/etl/server/upload-source-stream": {
    UploadSourceError: class UploadSourceError extends Error {},
    openUploadSourceStream: async () => new ReadableStream(),
  },
}

const workerPath = path.join(__dirname, "upload-etl-worker-under-test.cjs")
const workerSource = fs.readFileSync(path.join(__dirname, "upload-etl-worker.ts"), "utf8")
const workerOutput = ts.transpileModule(workerSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const workerModule = new Module(workerPath, module)
workerModule.filename = workerPath
workerModule.paths = Module._nodeModulePaths(__dirname)
const originalLoad = Module._load

try {
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(dependencies, request)) {
      return dependencies[request]
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  workerModule._compile(workerOutput, workerPath)
} finally {
  Module._load = originalLoad
}

const { executeUploadEtlWorker } = workerModule.exports

function createLease(method = "append") {
  return {
    ok: true,
    alreadyComplete: false,
    jobId,
    uploadId: "a17e7e6a-9002-46ed-9854-d572774106f8",
    method,
    bucketId: "etl-source-files",
    objectPath: "incoming/v1/a17e7e6a-9002-46ed-9854-d572774106f8/source.csv",
    contentType: "text/csv",
    sourceSha256,
    actualSizeBytes: sourceBytes.byteLength,
    expectedRows: 1,
    expectedBatches: 1,
    mapping: [{ sourceHeader: "Crash_ID", targetColumn: "accident_id" }],
    workerToken: "123e4567-e89b-42d3-a456-426614174000",
  }
}

function createRecord(id = "A-1") {
  return {
    recordNumber: 1,
    values: { accident_id: id },
    warnings: [],
    normalizations: [],
  }
}

function successEvents(record = createRecord()) {
  return [
    { type: "batch", status: "provisional", batchNumber: 1, byteSize: 64, records: [record] },
    {
      type: "summary",
      status: "succeeded",
      totalRecordsRead: 1,
      validRecordCount: 1,
      invalidRecordCount: 0,
      warningCount: 0,
      batchCount: 1,
    },
  ]
}

function createSource() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(sourceBytes)
      controller.close()
    },
  })
}

async function runWorker({
  method = "append",
  plan = { events: successEvents() },
  claim,
  stageResponse,
  stageError,
  source = createSource(),
} = {}) {
  pipelinePlan = plan
  const calls = []
  let openedSource
  const result = await executeUploadEtlWorker(jobId, {
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (name === "etl_worker_claim_upload_job") {
        return { data: claim ?? createLease(method), error: null }
      }
      if (name === "etl_worker_renew_upload_job") {
        return { data: { ok: true }, error: null }
      }
      if (name === "etl_worker_stage_append_batch" ||
          name === "etl_worker_stage_replace_batch") {
        if (stageError) return { data: null, error: { code: "08006" } }
        return {
          data: stageResponse ?? {
            jobId,
            batchNo: 1,
            stagedRows: 1,
            replayed: false,
          },
          error: null,
        }
      }
      if (name === "etl_worker_complete_upload_job") {
        return {
          data: { ok: true, jobId, jobStatus: "review_required", replayed: false },
          error: null,
        }
      }
      if (name === "etl_worker_fail_upload_job" ||
          name === "etl_worker_release_upload_job") {
        return { data: { ok: true }, error: null }
      }
      throw new Error(`Unexpected RPC: ${name}`)
    },
    openSource: async (sourceInfo) => {
      openedSource = sourceInfo
      return source
    },
    now: () => 0,
  })
  return { result, calls, openedSource }
}

test("stages Append batches and completes the job idempotently", async () => {
  const { result, calls, openedSource } = await runWorker({
    stageResponse: { jobId, batchNo: 1, stagedRows: 1, replayed: true },
  })
  assert.equal(result.ok, true)
  assert.equal(result.jobStatus, "review_required")
  assert.equal(result.replayed, false)
  assert.ok(calls.some((call) => call.name === "etl_worker_stage_append_batch"))
  assert.ok(calls.some((call) => call.name === "etl_worker_complete_upload_job"))
  assert.deepEqual(openedSource, {
    uploadId: "a17e7e6a-9002-46ed-9854-d572774106f8",
    bucketId: "etl-source-files",
    objectPath: "incoming/v1/a17e7e6a-9002-46ed-9854-d572774106f8/source.csv",
    contentType: "text/csv",
  })

  const stageArgs = calls.find((call) => call.name === "etl_worker_stage_append_batch").args
  const expectedPayloadHash = crypto.createHash("sha256")
    .update(`etl-upload-worker-batch-v1\n${jobId}\n1\n`)
    .update(JSON.stringify([{ accident_id: "A-1" }]))
    .digest("hex")
  assert.equal(stageArgs.p_payload_sha256, expectedPayloadHash)
})

test("uses the dedicated Replace staging RPC", async () => {
  const { result, calls } = await runWorker({
    method: "replace",
    stageResponse: {
      ok: true,
      jobId,
      batchNo: 1,
      stagedRows: 1,
      replayed: false,
      jobStatus: "receiving",
    },
  })
  assert.equal(result.ok, true)
  assert.ok(calls.some((call) => call.name === "etl_worker_stage_replace_batch"))
  assert.ok(!calls.some((call) => call.name === "etl_worker_stage_append_batch"))
})

test("releases the lease after an interrupted source stream", async () => {
  const brokenSource = new ReadableStream({
    start(controller) {
      controller.error(new Error("network interruption"))
    },
  })
  const { result, calls } = await runWorker({
    plan: { events: [], consume: true },
    source: brokenSource,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "source_stream_interrupted")
  assert.equal(result.jobStatus, "retryable")
  assert.ok(calls.some((call) => call.name === "etl_worker_release_upload_job"))
})

test("fails the job when the transform reports an invalid mapping", async () => {
  const { result, calls } = await runWorker({
    plan: {
      consume: false,
      events: [{
        type: "summary",
        status: "failed",
        totalRecordsRead: 0,
        validRecordCount: 0,
        invalidRecordCount: 0,
        warningCount: 0,
        batchCount: 0,
        failure: { code: "mapping_setup_error" },
      }],
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "mapping_setup_error")
  assert.equal(result.jobStatus, "failed")
  assert.ok(calls.some((call) => call.name === "etl_worker_fail_upload_job"))
})

test("fails the job when Replace staging rejects duplicate accident IDs", async () => {
  const { result, calls } = await runWorker({
    method: "replace",
    stageResponse: { ok: false, code: "replace_duplicate_accident_id" },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "replace_duplicate_accident_id")
  assert.equal(result.jobStatus, "failed")
  assert.ok(calls.some((call) => call.name === "etl_worker_fail_upload_job"))
})

test("fails the job if the parsed record count differs from verified metadata", async () => {
  const { result, calls } = await runWorker({
    plan: {
      events: [{
        type: "summary",
        status: "succeeded",
        totalRecordsRead: 2,
        validRecordCount: 2,
        invalidRecordCount: 0,
        warningCount: 0,
        batchCount: 1,
      }],
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "verified_record_count_mismatch")
  assert.equal(result.jobStatus, "failed")
  assert.ok(calls.some((call) => call.name === "etl_worker_fail_upload_job"))
})

test("enforces the staging byte limit before growing the pending batch", async () => {
  const { result, calls } = await runWorker({
    plan: { events: successEvents(createRecord("X".repeat(2 * 1024 * 1024))) },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "batch_size_limit_exceeded")
  assert.equal(result.jobStatus, "failed")
  assert.ok(calls.some((call) => call.name === "etl_worker_fail_upload_job"))
})

test("releases the lease after an indeterminate batch RPC failure", async () => {
  const { result, calls } = await runWorker({ stageError: true })
  assert.equal(result.ok, false)
  assert.equal(result.code, "batch_stage_unknown")
  assert.equal(result.jobStatus, "retryable")
  assert.ok(calls.some((call) => call.name === "etl_worker_release_upload_job"))
})

test("does not start a second worker while another lease is active", async () => {
  const { result, calls } = await runWorker({
    claim: { ok: false, code: "worker_in_progress" },
  })
  assert.equal(result.ok, false)
  assert.equal(result.jobStatus, "retryable")
  assert.equal(calls.length, 1)
})

test("returns completed jobs as idempotent replays", async () => {
  const { result, calls } = await runWorker({
    claim: {
      ok: true,
      alreadyComplete: true,
      jobId,
      expectedRows: 12,
      expectedBatches: 1,
    },
  })
  assert.deepEqual(result, {
    ok: true,
    jobId,
    jobStatus: "review_required",
    replayed: true,
    stagedRows: 12,
    stagedBatches: 1,
  })
  assert.equal(calls.length, 1)
})

test("renews the database lease only after validating and setting the worker token", () => {
  const migrationPath = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "supabase",
    "migrations",
    "20261202053000_add_streaming_upload_worker_rpcs.sql",
  )
  const migration = fs.readFileSync(migrationPath, "utf8")
  const functionStart = migration.indexOf(
    "CREATE OR REPLACE FUNCTION public.etl_worker_renew_upload_job(",
  )
  const bodyStart = migration.indexOf("AS $function$", functionStart)
  const functionEnd = migration.indexOf("$function$;", bodyStart)
  assert.ok(functionStart >= 0)
  assert.ok(bodyStart > functionStart)
  assert.ok(functionEnd > bodyStart)

  const body = migration.slice(bodyStart, functionEnd)
  const validationStart = body.indexOf("IF NOT FOUND")
  const validationEnd = body.indexOf("END IF;", validationStart)
  const tokenSet = body.indexOf("PERFORM pg_catalog.set_config(")
  const leaseUpdate = body.indexOf("UPDATE etl_private.etl_jobs AS j")

  assert.ok(body.includes("v_job.worker_token IS DISTINCT FROM p_worker_token"))
  assert.ok(body.includes("v_job.worker_lease_expires_at <= v_now"))
  assert.ok(validationStart >= 0)
  assert.ok(validationEnd > validationStart)
  assert.ok(tokenSet > validationEnd)
  assert.ok(leaseUpdate > tokenSet)
})

test("keeps worker transitions fenced and requires private approval context for post-review promotion", () => {
  const migrationPath = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "supabase",
    "migrations",
    "20261202053000_add_streaming_upload_worker_rpcs.sql",
  )
  const previousAclPath = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "supabase",
    "migrations",
    "20261201225500_make_append_job_failure_terminal.sql",
  )
  const migration = fs.readFileSync(migrationPath, "utf8")
  const approvalMigrationPath = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "supabase",
    "migrations",
    "20261203020000_add_etl_approval_workflow.sql",
  )
  const approvalMigration = fs.readFileSync(approvalMigrationPath, "utf8")
  const previousAcl = fs.readFileSync(previousAclPath, "utf8")
  const fenceStart = migration.indexOf(
    "CREATE OR REPLACE FUNCTION etl_private.guard_upload_worker_fence()",
  )
  const fenceBodyStart = migration.indexOf("AS $function$", fenceStart)
  const fenceEnd = migration.indexOf("$function$;", fenceBodyStart)
  const appendStart = migration.indexOf(
    "CREATE OR REPLACE FUNCTION etl_private.guard_append_job_status()",
  )
  const appendBodyStart = migration.indexOf("AS $function$", appendStart)
  const appendEnd = migration.indexOf("$function$;", appendBodyStart)
  const replaceStart = migration.indexOf(
    "CREATE OR REPLACE FUNCTION etl_private.guard_replace_job_status()",
  )
  const replaceBodyStart = migration.indexOf("AS $function$", replaceStart)
  const replaceEnd = migration.indexOf("$function$;", replaceBodyStart)
  assert.ok(fenceStart >= 0)
  assert.ok(fenceBodyStart > fenceStart)
  assert.ok(fenceEnd > fenceBodyStart)
  assert.ok(appendStart >= 0)
  assert.ok(appendEnd > appendBodyStart)
  assert.ok(replaceStart >= 0)
  assert.ok(replaceEnd > replaceBodyStart)

  const fence = migration.slice(fenceBodyStart, fenceEnd)
  const appendGuard = migration.slice(appendBodyStart, appendEnd)
  const replaceGuard = migration.slice(replaceBodyStart, replaceEnd)
  const appendAllowlist = appendGuard.match(
    /IF OLD\.method = 'append'\s+AND NEW\.status IS DISTINCT FROM OLD\.status\s+AND NOT \(([\s\S]*?)\) THEN/,
  )
  const replaceAllowlist = replaceGuard.match(
    /IF NEW\.status IS DISTINCT FROM OLD\.status\s+AND NOT \(([\s\S]*?)\) THEN/,
  )

  assert.ok(appendAllowlist)
  assert.ok(replaceAllowlist)
  assert.doesNotMatch(fence, /current_user\s*=\s*'postgres'/i)
  for (const transition of [
    /OLD\.status = 'review_required'.*NEW\.status IN \([^)]*'ready'/,
    /OLD\.status = 'ready'.*NEW\.status IN \([^)]*'finalizing'/,
    /OLD\.status = 'finalizing'.*NEW\.status IN \([^)]*'completed'/,
  ]) {
    assert.doesNotMatch(appendAllowlist[1], transition)
    assert.doesNotMatch(replaceAllowlist[1], transition)
  }
  assert.ok(fence.includes("v_session_token IS DISTINCT FROM v_expected_token::text"))
  assert.match(approvalMigration, /CREATE OR REPLACE FUNCTION public\.etl_approve_job\(/)
  assert.match(approvalMigration, /etl_private\.etl_approval_context/)
  assert.match(approvalMigration, /IF OLD\.status = 'review_required' AND NEW\.status = 'ready'/)
  assert.match(approvalMigration, /ETL_UPLOAD_WORKER_LEASE_REQUIRED/)
  assert.match(
    previousAcl,
    /REVOKE UPDATE ON TABLE etl_private\.etl_jobs\s+FROM service_role/i,
  )
  assert.doesNotMatch(migration, /GRANT UPDATE ON TABLE etl_private\.etl_jobs/i)
})
