const assert = require("node:assert/strict")
const { test, beforeEach } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let authorized = true
let sameOrigin = true
let rpcError = false
let rpcCalls = []
const user = { id: "00000000-0000-4000-8000-000000000001" }
const transformedRecord = {
  accident_id: "manual-test-1",
  start_time: null,
  end_time: null,
  year: null,
  month: null,
  month_name: null,
  hour: null,
  day_name: null,
  time_category: null,
  state: "CA",
  city: null,
  start_lat: null,
  start_lng: null,
  severity: null,
  severity_category: null,
  is_severe: null,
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
}
const validValidation = {
  ok: true,
  input: { accident_id: "manual-test-1", state: "CA" },
}

class EtlAuthorizationError extends Error {
  constructor(status = 403, message = "Forbidden") {
    super(message)
    this.status = status
  }
}

const stubs = {
  "@supabase/supabase-js": {},
  "@/lib/etl/server/supabase-admin": {
    getSupabaseAdminClient() {
      return { async rpc(name, args) {
        rpcCalls.push({ name, args })
        if (rpcError) return { data: null, error: { code: "XX000" } }
        return { data: { ok: true, jobId: "00000000-0000-4000-8000-000000000002", method: "manual", jobStatus: "review_required", stagedRows: 1, warningRows: 1 }, error: null }
      } }
    },
  },
  "@/lib/etl/server/authorization": {
    EtlAuthorizationError,
    async requireEtlAdmin() {
      if (!authorized) throw new EtlAuthorizationError()
      return user
    },
  },
  "@/lib/etl/server/append-api": {
    AppendRequestError: class AppendRequestError extends Error { constructor(message, status) { super(message); this.status = status } },
    appendJson(body, status = 200) { return Response.json(body, { status }) },
    isSameOriginRequest() { return sameOrigin },
    async readAppendJson(request) { return request.json() },
  },
  "@/lib/etl/manual-input-validation": {
    validateManualInput(value) {
      if (value && value.accident_id === "") return { ok: false, issues: [{ field: "accident_id", message: "Accident ID is required." }] }
      if (value && value.severity === "bad") return { ok: false, issues: [{ field: "severity", message: "Enter a whole number." }] }
      if (!value || !Object.prototype.hasOwnProperty.call(value, "state")) return { ok: false, issues: [{ field: "state", message: "This field is required in the request." }] }
      return validValidation
    },
  },
  "@/lib/etl/server/manual-input-transform": {
    buildManualStagingRecord(input) {
      return input ? { ok: true, record: transformedRecord, warnings: [] } : { ok: false, issues: [] }
    },
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "manual", "jobs", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeModule = new Module(path.join(__dirname, "manual-input-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "manual-input-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
const { POST } = routeModule.exports

function request(body = {}) {
  return new Request("http://localhost/api/etl/manual/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  authorized = true
  sameOrigin = true
  rpcError = false
  rpcCalls = []
})

test("valid submit sends the server-built 26-column record to atomic RPC and returns review_required", async () => {
  const response = await POST(request({ accident_id: "manual-test-1", state: "CA" }))
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), {
    job_id: "00000000-0000-4000-8000-000000000002",
    method: "manual",
    status: "review_required",
    staged_rows: 1,
    warning_rows: 1,
    invalid_rows: 0,
  })
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].name, "etl_create_manual_input_job")
  assert.equal(rpcCalls[0].args.p_requested_by, user.id)
  assert.deepEqual(rpcCalls[0].args.p_record, transformedRecord)
  assert.equal(rpcCalls[0].args.p_record.year, null)
  assert.equal(rpcCalls[0].args.p_record.state, "CA")
  assert.deepEqual(rpcCalls[0].args.p_validation_report, [])
  assert.equal("job_id" in rpcCalls[0].args, false)
  assert.equal("worker_token" in rpcCalls[0].args, false)
})

test("blank accident_id, invalid type, and missing field are rejected before RPC", async () => {
  for (const body of [
    { accident_id: "", state: "CA" },
    { accident_id: "A", state: "CA", severity: "bad" },
    { accident_id: "A" },
  ]) {
    const response = await POST(request(body))
    assert.equal(response.status, 422)
  }
  assert.equal(rpcCalls.length, 0)
})

test("unauthorized and cross-origin requests do not invoke the RPC", async () => {
  authorized = false
  assert.equal((await POST(request({}))).status, 403)
  authorized = true
  sameOrigin = false
  assert.equal((await POST(request({}))).status, 403)
  assert.equal(rpcCalls.length, 0)
})

test("RPC failure returns an error and does not claim a saved job", async () => {
  rpcError = true
  const response = await POST(request({ accident_id: "manual-test-1", state: "CA" }))
  assert.equal(response.status, 502)
  assert.equal((await response.json()).job_id, undefined)
  assert.equal(rpcCalls.length, 1)
})
