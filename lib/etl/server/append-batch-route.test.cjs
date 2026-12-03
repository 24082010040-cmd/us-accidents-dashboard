const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let authorization = { ok: true, user: { id: "admin-id" } }
let sameOrigin = true
let failureRecording = { state: "confirmed" }
let failureCalls = []
let stageCalls = []
let stageResult

class AppendRequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const validationPath = path.join(__dirname, "append-validation.ts")
const validationOutput = ts.transpileModule(fs.readFileSync(validationPath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText
const validationModule = new Module(path.join(__dirname, "append-validation-under-test.cjs"), module)
validationModule.filename = path.join(__dirname, "append-validation-under-test.cjs")
validationModule.paths = Module._nodeModulePaths(__dirname)
validationModule._compile(validationOutput, validationModule.filename)

const apiStub = {
  AppendRequestError,
  appendJson(value, status = 200) {
    return Response.json(value, { status })
  },
  appendRpcErrorResponse(error, options = {}) {
    const status = error.code === "55000" ? 409 : 500
    return Response.json({
      error: "RPC failed.",
      ...(options.includeJobFailureState
        ? { failureRecorded: false, jobStatus: status >= 500 ? "unknown" : "unchanged" }
        : {}),
    }, { status })
  },
  appendRequestErrorResponse(error) {
    return Response.json({ error: error.message }, { status: 400 })
  },
  appendStageFailureResponse(value) {
    const status = value.errorCode === "append_duplicate_id" ? 409 : 422
    return Response.json({
      error: value.error,
      jobStatus: "failed",
      failureRecorded: true,
    }, { status })
  },
  appendValidationFailureResponse(recording, status, payload) {
    if (recording.state === "confirmed") {
      return Response.json({
        ...payload,
        jobStatus: "failed",
        failureRecorded: true,
      }, { status })
    }
    return Response.json({
      error: "Failure status could not be confirmed.",
      jobStatus: "unknown",
      failureRecorded: false,
    }, { status: 503 })
  },
  async authorizeAppendRequest() {
    return authorization
  },
  isSameOriginRequest() {
    return sameOrigin
  },
  async readAppendJson(request) {
    return JSON.parse(await request.text())
  },
  async recordAppendJobFailure(...args) {
    failureCalls.push(args)
    return failureRecording
  },
}

const adminStub = {
  getSupabaseAdminClient() {
    return {
      async rpc(name, args) {
        stageCalls.push({ name, args })
        return stageResult
      },
    }
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/etl/server/append-api") return apiStub
  if (request === "@/lib/etl/server/append-validation") return validationModule.exports
  if (request === "@/lib/etl/server/supabase-admin") return adminStub
  return originalLoad.call(this, request, parent, isMain)
}

const routePath = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "app",
  "api",
  "etl",
  "append",
  "jobs",
  "[jobId]",
  "batches",
  "[batchNo]",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports

function reset() {
  authorization = { ok: true, user: { id: "admin-id" } }
  sameOrigin = true
  failureRecording = { state: "confirmed" }
  failureCalls = []
  stageCalls = []
  stageResult = {
    data: {
      ok: true,
      jobId: "123e4567-e89b-12d3-a456-426614174000",
      batchNo: 1,
      stagedRows: 1,
      replayed: false,
      jobStatus: "receiving",
    },
    error: null,
  }
}

function validRecord(overrides = {}) {
  return {
    accident_id: "A-1",
    start_time: "2020-02-29 12:34:56.123456",
    end_time: null,
    year: 2020,
    month: 2,
    month_name: "February",
    hour: 12,
    day_name: "Saturday",
    time_category: "Afternoon",
    state: "CA",
    city: "Los Angeles",
    start_lat: 34.05,
    start_lng: -118.25,
    severity: 2,
    severity_category: "Moderate",
    is_severe: 0,
    weather_condition: null,
    temperature: null,
    wind_speed: null,
    pressure: null,
    visibility: null,
    precipitation: null,
    duration_minutes: null,
    duration_minutes_clean: null,
    duration_flag: null,
    duration_flag_extreme: null,
    ...overrides,
  }
}

function request(body, url = "https://dashboard.test/api/etl/append/jobs/123/batches/1") {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://dashboard.test",
    },
    body: JSON.stringify(body),
  })
}

const context = {
  params: Promise.resolve({
    jobId: "123e4567-e89b-12d3-a456-426614174000",
    batchNo: "1",
  }),
}

test("records an HTTP record-validation failure and never calls staging", async () => {
  reset()
  const response = await POST(
    request({ records: [validRecord({ state: "CAL" })] }),
    context,
  )

  assert.equal(response.status, 422)
  assert.equal(failureCalls.length, 1)
  assert.equal(failureCalls[0][2], "append_record_validation")
  assert.equal(stageCalls.length, 0)
  const body = await response.json()
  assert.equal(body.failureRecorded, true)
  assert.equal(body.jobStatus, "failed")
})

test("does not claim a failed job when validation failure persistence is unknown", async () => {
  reset()
  failureRecording = { state: "unknown" }
  const response = await POST(
    request({ records: [validRecord({ accident_id: " " })] }),
    context,
  )

  assert.equal(response.status, 503)
  assert.equal((await response.json()).jobStatus, "unknown")
  assert.equal(stageCalls.length, 0)
})

test("does not record failure before authorization or same-origin checks", async () => {
  reset()
  authorization = {
    ok: false,
    response: Response.json({ error: "Denied." }, { status: 403 }),
  }
  const denied = await POST(request({ records: [] }), context)
  assert.equal(denied.status, 403)
  assert.equal(failureCalls.length, 0)

  reset()
  sameOrigin = false
  const crossOrigin = await POST(request({ records: [] }), context)
  assert.equal(crossOrigin.status, 403)
  assert.equal(failureCalls.length, 0)
})

test("does not record failure for an invalid job ID", async () => {
  reset()
  const invalidContext = {
    params: Promise.resolve({ jobId: "not-a-uuid", batchNo: "1" }),
  }
  const response = await POST(request({ records: [] }), invalidContext)

  assert.equal(response.status, 400)
  assert.equal(failureCalls.length, 0)
})

test("records an invalid batch number against a valid Append job without staging", async () => {
  reset()
  const invalidBatchContext = {
    params: Promise.resolve({
      jobId: "123e4567-e89b-12d3-a456-426614174000",
      batchNo: "0",
    }),
  }
  const response = await POST(request({ records: [] }), invalidBatchContext)

  assert.equal(response.status, 400)
  assert.equal(failureCalls.length, 1)
  assert.equal(failureCalls[0][1], null)
  assert.equal(failureCalls[0][2], "append_batch_number_invalid")
  assert.equal(stageCalls.length, 0)
})

test("records invalid request shape and leaves valid staging on the existing RPC", async () => {
  reset()
  const invalid = await POST(request({ records: [], unexpected: true }), context)
  assert.equal(invalid.status, 422)
  assert.equal(failureCalls[0][2], "append_payload_invalid")
  assert.equal(stageCalls.length, 0)

  reset()
  const success = await POST(request({ records: [validRecord()] }), context)
  assert.equal(success.status, 201)
  assert.equal(stageCalls.length, 1)
  assert.equal(stageCalls[0].name, "etl_stage_append_batch")
  assert.equal(failureCalls.length, 0)
})

test("reports a structured staging failure as confirmed failed state", async () => {
  reset()
  stageResult = {
    data: {
      ok: false,
      failureRecorded: true,
      jobStatus: "failed",
      errorCode: "append_duplicate_id",
      error: "Duplicate ID.",
    },
    error: null,
  }
  const response = await POST(request({ records: [validRecord()] }), context)

  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.failureRecorded, true)
  assert.equal(body.jobStatus, "failed")
  assert.equal(failureCalls.length, 0)
})

test("reports an unconfirmed RPC outcome as unknown", async () => {
  reset()
  stageResult = { data: null, error: { code: "08006" } }
  const response = await POST(request({ records: [validRecord()] }), context)

  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.failureRecorded, false)
  assert.equal(body.jobStatus, "unknown")
})

test("does not accept a failed-job staging response unless it is an identical replay", async () => {
  reset()
  stageResult = {
    data: {
      ok: true,
      jobId: "123e4567-e89b-12d3-a456-426614174000",
      batchNo: 1,
      stagedRows: 1,
      replayed: false,
      jobStatus: "failed",
    },
    error: null,
  }
  const response = await POST(request({ records: [validRecord()] }), context)

  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.failureRecorded, false)
  assert.equal(body.jobStatus, "unknown")
})

test("returns an identical replay on a failed job as a no-op with failed status", async () => {
  reset()
  stageResult = {
    data: {
      ok: true,
      jobId: "123e4567-e89b-12d3-a456-426614174000",
      batchNo: 1,
      stagedRows: 1,
      replayed: true,
      jobStatus: "failed",
    },
    error: null,
  }
  const response = await POST(request({ records: [validRecord()] }), context)

  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.replayed, true)
  assert.equal(body.jobStatus, "failed")
})
