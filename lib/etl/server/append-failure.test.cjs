const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let rpcResult
let rpcError
let shouldThrow
let rpcCalls = []

const stubs = {
  "server-only": {},
  "@/lib/etl/server/authorization": {
    EtlAuthorizationError: class EtlAuthorizationError extends Error {},
    requireEtlAdmin: async () => ({ id: "admin-id" }),
  },
  "@/lib/etl/server/supabase-admin": {
    getSupabaseAdminClient() {
      return {
        async rpc(name, args) {
          rpcCalls.push({ name, args })
          if (shouldThrow) throw new Error("transport unavailable")
          return { data: rpcResult, error: rpcError }
        },
      }
    },
  },
  "@/lib/etl/server/append-validation": {
    APPEND_REQUEST_MAX_BYTES: 2 * 1024 * 1024,
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
  return originalLoad.call(this, request, parent, isMain)
}

const sourcePath = path.join(__dirname, "append-api.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const compiledPath = path.join(__dirname, "append-api-under-test.cjs")
const compiledModule = new Module(compiledPath, module)
compiledModule.filename = compiledPath
compiledModule.paths = Module._nodeModulePaths(__dirname)
compiledModule._compile(output, compiledPath)
Module._load = originalLoad

const {
  appendRpcErrorResponse,
  appendValidationFailureResponse,
  recordAppendJobFailure,
} = compiledModule.exports

function resetRpc(result, error = null, throws = false) {
  rpcResult = result
  rpcError = error
  shouldThrow = throws
  rpcCalls = []
}

test("confirms a persisted failed status and calls only the failure RPC", async () => {
  resetRpc({
    ok: true,
    failureRecorded: true,
    alreadyFailed: false,
    jobId: "job-id",
    jobStatus: "failed",
  })

  const result = await recordAppendJobFailure(
    "job-id",
    2,
    "append_record_validation",
    "Append records failed validation.",
  )

  assert.deepEqual(result, { state: "confirmed" })
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].name, "etl_fail_append_job")
  assert.equal(rpcCalls[0].args.p_batch_no, 2)
})

test("treats a repeated failure RPC for an already-failed job as confirmed and idempotent", async () => {
  resetRpc({
    ok: true,
    failureRecorded: true,
    alreadyFailed: true,
    jobId: "job-id",
    jobStatus: "failed",
  })

  const result = await recordAppendJobFailure(
    "job-id",
    2,
    "append_record_validation",
    "Append records failed validation.",
  )

  assert.deepEqual(result, { state: "confirmed" })
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].name, "etl_fail_append_job")
})

test("distinguishes a job that was not eligible for failure recording", async () => {
  resetRpc({
    ok: false,
    failureRecorded: false,
    code: "job_not_active",
    jobStatus: "completed",
  })

  assert.deepEqual(await recordAppendJobFailure("job-id", 1, "append_payload_invalid", "Invalid."), {
    state: "not_recorded",
    code: "job_not_active",
    jobStatus: "completed",
  })
})

test("treats RPC errors and transport exceptions as unknown, not confirmed failures", async () => {
  resetRpc(null, { code: "08006" })
  assert.deepEqual(
    await recordAppendJobFailure("job-id", 1, "append_payload_invalid", "Invalid."),
    { state: "unknown" },
  )

  resetRpc(null, null, true)
  assert.deepEqual(
    await recordAppendJobFailure("job-id", 1, "append_payload_invalid", "Invalid."),
    { state: "unknown" },
  )
})

test("returns the original validation status only after failure persistence is confirmed", async () => {
  const confirmed = appendValidationFailureResponse(
    { state: "confirmed" },
    422,
    { error: "Invalid record." },
  )
  assert.equal(confirmed.status, 422)
  const confirmedBody = await confirmed.json()
  assert.equal(confirmedBody.failureRecorded, true)
  assert.equal(confirmedBody.jobStatus, "failed")
})

test("does not claim failure persistence when the RPC result is unknown or rejected", async () => {
  resetRpc(null, { code: "08006" })
  const unknown = await recordAppendJobFailure("job-id", 1, "append_payload_invalid", "Invalid.")
  const unknownResponse = appendValidationFailureResponse(unknown, 422, { error: "Invalid record." })
  assert.equal(unknownResponse.status, 503)

  resetRpc({
    ok: false,
    failureRecorded: false,
    code: "job_not_found",
  })
  const rejected = await recordAppendJobFailure("job-id", 1, "append_payload_invalid", "Invalid.")
  const rejectedResponse = appendValidationFailureResponse(rejected, 422, { error: "Invalid record." })
  assert.equal(rejectedResponse.status, 404)
})

test("marks an RPC error response as unchanged or unknown based on certainty", async () => {
  const known = appendRpcErrorResponse(
    { code: "55000" },
    { includeJobFailureState: true },
  )
  const knownBody = await known.json()
  assert.equal(knownBody.jobStatus, "unchanged")
  assert.equal(knownBody.failureRecorded, false)

  const unknown = appendRpcErrorResponse(
    { code: "08006" },
    { includeJobFailureState: true },
  )
  const unknownBody = await unknown.json()
  assert.equal(unknownBody.jobStatus, "unknown")
  assert.equal(unknownBody.failureRecorded, false)
})
