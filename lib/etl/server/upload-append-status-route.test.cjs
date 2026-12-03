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
let rpcData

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

const adminClientStub = {
  getSupabaseAdminClient() {
    events.push("getSupabaseAdminClient")
    return {
      async rpc(name, args) {
        rpcCalls.push({ name, args })
        return { data: rpcData, error: null }
      },
    }
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/etl/server/append-api") return apiStub
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(
  root,
  "app",
  "api",
  "etl",
  "append",
  "jobs",
  "[jobId]",
  "status",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routePathUnderTest = path.join(__dirname, "upload-append-status-route-under-test.cjs")
const routeModule = new Module(routePathUnderTest, module)
routeModule.filename = routePathUnderTest
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routePathUnderTest)
Module._load = originalLoad

const { POST } = routeModule.exports
const jobId = "123e4567-e89b-12d3-a456-426614174002"
const userId = "123e4567-e89b-12d3-a456-426614174003"

function reset() {
  adminUser = { id: userId }
  authorizationFailure = null
  sameOrigin = true
  events = []
  rpcCalls = []
  rpcData = {
    ok: true,
    jobId,
    method: "append",
    jobStatus: "review_required",
  }
}

function request() {
  return new Request(`https://dashboard.example/api/etl/append/jobs/${jobId}/status`, {
    method: "POST",
    headers: { origin: "https://dashboard.example" },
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
})

test("returns only status from the authenticated user's Append job context", async () => {
  reset()
  const response = await POST(request(), context())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    job_id: jobId,
    method: "append",
    status: "review_required",
  })
  assert.deepEqual(rpcCalls, [{
    name: "etl_get_upload_job_mapping_context",
    args: { p_job_id: jobId, p_requested_by: userId },
  }])
})

test("rejects malformed or non-Append RPC results", async () => {
  reset()
  let response = await POST(request(), context("invalid"))
  assert.equal(response.status, 400)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  rpcData = { ok: true, jobId, method: "replace", jobStatus: "review_required" }
  response = await POST(request(), context())
  assert.equal(response.status, 502)
})
