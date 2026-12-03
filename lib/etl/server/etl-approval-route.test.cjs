const assert = require("node:assert/strict")
const { test, beforeEach } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let authorized
let authorizationFailure
let sameOrigin
let rpcData
let rpcError
let calls
const user = { id: "123e4567-e89b-42d3-a456-426614174003" }
const jobId = "123e4567-e89b-42d3-a456-426614174002"
class EtlAuthorizationError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const stubs = {
  "@supabase/supabase-js": {},
  "@/lib/etl/server/authorization": {
    EtlAuthorizationError,
    async requireEtlAdmin() {
      if (authorizationFailure) throw authorizationFailure
      if (!authorized) throw new EtlAuthorizationError(403, "ETL administrator access is required.")
      return user
    },
  },
  "@/lib/etl/server/append-api": {
    AppendRequestError: class AppendRequestError extends Error { constructor(status, message) { super(message); this.status = status } },
    appendJson(body, status = 200) { return Response.json(body, { status }) },
    isSameOriginRequest() { return sameOrigin },
    async readAppendJson(request) { return request.json() },
  },
  "@/lib/etl/server/supabase-admin": {
    getSupabaseAdminClient() {
      return { async rpc(name, args) { calls.push({ name, args }); return { data: rpcData, error: rpcError } } }
    },
  },
}
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
  return originalLoad.call(this, request, parent, isMain)
}
const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "approve", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeFile = path.join(__dirname, "etl-approval-route-under-test.cjs")
const routeModule = new Module(routeFile, module)
routeModule.filename = routeFile
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeFile)
Module._load = originalLoad
const { POST } = routeModule.exports

function reset() {
  authorized = true
  authorizationFailure = null
  sameOrigin = true
  rpcError = null
  calls = []
  rpcData = { ok: true, jobId, method: "append", jobStatus: "ready", approvedAt: "2026-12-03T00:00:00Z", warningsAcknowledged: false }
}
function request(body = {}) {
  return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/approve`, {
    method: "POST",
    headers: { origin: "https://dashboard.example", "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}
function context(id = jobId) { return { params: Promise.resolve({ jobId: id }) } }

beforeEach(reset)

for (const method of ["append", "replace", "manual"]) {
  test(`approves a complete ${method} job and uses the verified Auth user id`, async () => {
    rpcData.method = method
    const response = await POST(request(), context())
    assert.equal(response.status, 200)
    assert.equal((await response.json()).status, "ready")
    assert.deepEqual(calls, [{
      name: "etl_approve_job",
      args: { p_job_id: jobId, p_approved_by: user.id, p_acknowledge_warnings: false },
    }])
  })
}

test("rejects non-admin and cross-origin requests without invoking approval RPC", async () => {
  authorized = false
  assert.equal((await POST(request(), context())).status, 403)
  authorized = true
  sameOrigin = false
  assert.equal((await POST(request(), context())).status, 403)
  assert.equal(calls.length, 0)
})

test("validates path and request body strictly", async () => {
  assert.equal((await POST(request(), context("bad-id"))).status, 400)
  assert.equal((await POST(request({ acknowledge_warnings: "yes" }), context())).status, 400)
  assert.equal((await POST(request({ p_approved_by: user.id }), context())).status, 400)
  assert.equal(calls.length, 0)
})

test("maps status, staging, invalid-row and manual-count failures to clear conflicts", async () => {
  for (const [code, expectedStatus] of [
    ["job_not_found", 404], ["status_conflict", 409], ["staging_incomplete", 409],
    ["invalid_rows_present", 409], ["manual_record_count_invalid", 409],
  ]) {
    rpcData = { ok: false, code }
    assert.equal((await POST(request(), context())).status, expectedStatus)
  }
})

test("requires explicit warning acknowledgment and accepts it when supplied", async () => {
  rpcData = { ok: false, code: "warning_acknowledgment_required" }
  assert.equal((await POST(request(), context())).status, 422)
  reset()
  rpcData = { ...rpcData, warningsAcknowledged: true }
  assert.equal((await POST(request({ acknowledge_warnings: true }), context())).status, 200)
  assert.equal(calls[0].args.p_acknowledge_warnings, true)
})

test("does not turn database failures into successful approvals", async () => {
  rpcError = { code: "XX000" }
  assert.equal((await POST(request(), context())).status, 502)
})
