const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let adminUser
let authorizationFailure
let sameOrigin
let events
let rpcCalls
let mappingInput
let mappingFailure
let mappingSaveFailure
let mappingSaveStatus
let mappingReplayed
let mappingContextOverrides
let afterTasks
let workerCalls
let loggedErrors

class EtlAuthorizationError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const apiStub = {
  appendJson(value, status = 200) {
    return Response.json(value, { status, headers: { "Cache-Control": "no-store" } })
  },
  isSameOriginRequest() {
    return sameOrigin
  },
}

const authorizationStub = {
  EtlAuthorizationError,
  async requireEtlAdmin() {
    events.push("requireEtlAdmin")
    if (authorizationFailure) throw authorizationFailure
    return adminUser
  },
}

const nextServerStub = {
  after(callback) {
    events.push("after")
    afterTasks.push(callback)
  },
}

const workerStub = {
  async runUploadEtlWorker(jobId) {
    workerCalls.push(jobId)
    return {
      ok: true,
      jobId,
      jobStatus: "review_required",
      replayed: false,
      stagedRows: 1,
      stagedBatches: 1,
    }
  },
}

const adminClientStub = {
  getSupabaseAdminClient() {
    events.push("getSupabaseAdminClient")
    return {
      async rpc(name, args) {
        rpcCalls.push({ name, args })
        if (name === "etl_get_upload_job_mapping_context") {
          return {
            data: {
              ok: true,
              jobId,
              uploadId,
              method: "append",
              jobStatus: "created",
              mapping: null,
              mappingSourceSha256: null,
              bucketId: "etl-source-files",
              objectPath: `incoming/v1/${uploadId}/source.csv`,
              contentType: "text/csv",
              sourceSha256: "a".repeat(64),
              jobSourceSha256: "a".repeat(64),
              ...mappingContextOverrides,
            },
            error: null,
          }
        }
        if (name === "etl_save_upload_job_mapping" && mappingSaveFailure) {
          return { data: null, error: mappingSaveFailure, status: mappingSaveStatus }
        }
        return { data: { ok: true, replayed: mappingReplayed }, error: null }
      },
    }
  },
}

const helpersStub = {
  async readUploadJobMappingRequest(request) {
    return request.json()
  },
  async readCsvHeaders() {
    events.push("readCsvHeaders")
    return ["Crash_ID"]
  },
  validateUploadJobMapping(headers, input) {
    events.push("validateUploadJobMapping")
    if (mappingFailure) throw mappingFailure
    assert.deepEqual(headers, ["Crash_ID"])
    return input
  },
}

const streamStub = {
  async openUploadSourceStream(_admin, source) {
    events.push("openUploadSourceStream")
    assert.equal(source.bucketId, "etl-source-files")
    assert.equal(source.objectPath, `incoming/v1/${uploadId}/source.csv`)
    return new ReadableStream()
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "next/server") return nextServerStub
  if (request === "@/lib/etl/server/append-api") return apiStub
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
  if (request === "@/lib/etl/server/upload-source-stream") return streamStub
  if (request === "@/lib/etl/server/upload-job-mapping") return helpersStub
  if (request === "@/lib/etl/server/upload-etl-worker") return workerStub
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(
  root,
  "app",
  "api",
  "etl",
  "jobs",
  "[jobId]",
  "mapping",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "upload-job-mapping-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "upload-job-mapping-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports
const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const jobId = "123e4567-e89b-12d3-a456-426614174002"
const userId = "123e4567-e89b-12d3-a456-426614174003"

function reset() {
  adminUser = { id: userId }
  authorizationFailure = null
  sameOrigin = true
  events = []
  rpcCalls = []
  afterTasks = []
  workerCalls = []
  loggedErrors = []
  mappingInput = [{
    sourceHeader: "Crash_ID",
    targetColumn: "accident_id",
    suggestedTarget: "accident_id",
  }]
  mappingFailure = null
  mappingSaveFailure = null
  mappingSaveStatus = null
  mappingReplayed = false
  mappingContextOverrides = {}
}

function request(body = { mapping: mappingInput }) {
  return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/mapping`, {
    method: "POST",
    headers: {
      origin: "https://dashboard.example",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

function context(id = jobId) {
  return { params: Promise.resolve({ jobId: id }) }
}

test("requires admin and same-origin before constructing the Admin client", async () => {
  reset()
  authorizationFailure = new EtlAuthorizationError(401, "Authentication is required.")
  let response = await POST(request(), context())
  assert.equal(response.status, 401)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  sameOrigin = false
  response = await POST(request(), context())
  assert.equal(response.status, 403)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  response = await POST(request(), context("invalid-job-id"))
  assert.equal(response.status, 400)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("reads trusted source headers and saves only the validated mapping for the admin", async () => {
  reset()
  const response = await POST(request(), context())
  const body = await response.json()

  assert.equal(response.status, 201)
  assert.deepEqual(body, {
    job_id: jobId,
    mapping_saved: true,
    replayed: false,
  })
  assert.deepEqual(
    rpcCalls.map(({ name }) => name),
    ["etl_get_upload_job_mapping_context", "etl_save_upload_job_mapping"],
  )
  assert.equal(rpcCalls[0].args.p_requested_by, userId)
  assert.deepEqual(rpcCalls[1].args.p_source_headers, ["Crash_ID"])
  assert.deepEqual(rpcCalls[1].args.p_mapping, mappingInput)
  assert.ok(events.indexOf("requireEtlAdmin") < events.indexOf("getSupabaseAdminClient"))
  assert.ok(events.includes("readCsvHeaders"))
  assert.equal(afterTasks.length, 1)

  await afterTasks[0]()
  assert.deepEqual(workerCalls, [jobId])
})

test("rejects a mapping that does not match the stored source header", async () => {
  reset()
  mappingFailure = Object.assign(new Error("mapping mismatch"), { code: "mapping_source_invalid" })
  const response = await POST(request(), context())
  const body = await response.json()

  assert.equal(response.status, 422)
  assert.equal(body.code, "mapping_source_invalid")
  assert.equal(rpcCalls.some(({ name }) => name === "etl_save_upload_job_mapping"), false)
  assert.equal(afterTasks.length, 0)
})

test("rejects a mapped, non-created, or source-hash-mismatched Append job before saving", async () => {
  for (const override of [
    { mapping: [{ sourceHeader: "Crash_ID" }] },
    { jobStatus: "receiving" },
    { jobSourceSha256: "b".repeat(64) },
  ]) {
    reset()
    mappingContextOverrides = override
    const response = await POST(request(), context())
    assert.equal(response.status, 409)
    assert.equal(rpcCalls.some(({ name }) => name === "etl_save_upload_job_mapping"), false)
    assert.equal(afterTasks.length, 0)
  }
})

test("does not dispatch the worker for an already-persisted mapping replay", async () => {
  reset()
  mappingReplayed = true
  const response = await POST(request(), context())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { job_id: jobId, mapping_saved: true, replayed: true })
  assert.equal(afterTasks.length, 0)
  assert.deepEqual(workerCalls, [])
})

test("does not dispatch the worker when mapping persistence fails", async () => {
  reset()
  mappingSaveFailure = {
    code: "08006",
    message: "Invalid input syntax for type text: 'CSV_PRIVATE_VALUE' Bearer secret-token-value eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature",
    details: "Key (Crash_ID)=(CSV_PRIVATE_VALUE) already exists for user@example.com.",
    hint: "Check sb_secret_private-key, service_role_key=service-role-private, cookie=session-cookie-private, and \"private CSV value\".",
  }
  mappingSaveStatus = 503
  const originalConsoleError = console.error
  console.error = (...args) => loggedErrors.push(args)
  let response
  try {
    response = await POST(request(), context())
  } finally {
    console.error = originalConsoleError
  }
  const body = await response.json()

  assert.equal(response.status, 502)
  assert.deepEqual(body, { error: "Unable to save the validated column mapping." })
  assert.equal(afterTasks.length, 0)
  assert.deepEqual(workerCalls, [])
  assert.equal(loggedErrors.length, 1)
  assert.equal(loggedErrors[0].length, 1)
  assert.match(loggedErrors[0][0], /^ETL job-mapping persistence RPC failed\. /)
  const diagnostic = JSON.parse(loggedErrors[0][0].slice("ETL job-mapping persistence RPC failed. ".length))
  assert.deepEqual(diagnostic, { code: "08006", status: 503 })
  const serializedDiagnostic = loggedErrors[0][0]
  for (const sensitiveValue of [
    "Crash_ID",
    "CSV_PRIVATE_VALUE",
    "secret-token-value",
    "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature",
    "sb_secret_private-key",
    "service-role-private",
    "session-cookie-private",
    "user@example.com",
    "private CSV value",
  ]) {
    assert.equal(serializedDiagnostic.includes(sensitiveValue), false, `Log contains sensitive fixture: ${sensitiveValue}`)
  }
})

test("normalizes an invalid RPC code and non-integer HTTP status", async () => {
  reset()
  mappingSaveFailure = {
    code: "PGRST202 with secret-token-value",
    message: "CSV_PRIVATE_VALUE https://storage.example/signed?token=private",
    details: "user@example.com",
    hint: "Bearer credential-value",
  }
  mappingSaveStatus = 503.5
  const originalConsoleError = console.error
  console.error = (...args) => loggedErrors.push(args)
  try {
    const response = await POST(request(), context())
    assert.equal(response.status, 502)
  } finally {
    console.error = originalConsoleError
  }
  assert.equal(loggedErrors.length, 1)
  const prefix = "ETL job-mapping persistence RPC failed. "
  assert.deepEqual(JSON.parse(loggedErrors[0][0].slice(prefix.length)), { code: "unknown", status: null })
  assert.equal(loggedErrors[0][0].includes("secret-token-value"), false)
  assert.equal(loggedErrors[0][0].includes("storage.example"), false)
})

