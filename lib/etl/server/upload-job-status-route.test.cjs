const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let adminUser
let authorizationFailure
let sameOrigin
let rpcData
let rpcCalls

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
  isSameOriginRequest() { return sameOrigin },
}

const authorizationStub = {
  EtlAuthorizationError,
  async requireEtlAdmin() {
    if (authorizationFailure) throw authorizationFailure
    return adminUser
  },
}

const adminStub = {
  getSupabaseAdminClient() {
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
  if (request === "@/lib/etl/server/supabase-admin") return adminStub
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "status", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeUnderTest = path.join(__dirname, "upload-job-status-route-under-test.cjs")
const routeModule = new Module(routeUnderTest, module)
routeModule.filename = routeUnderTest
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeUnderTest)
Module._load = originalLoad

const { POST } = routeModule.exports
const jobId = "123e4567-e89b-42d3-a456-426614174002"
const userId = "123e4567-e89b-42d3-a456-426614174003"

function reset() {
  adminUser = { id: userId }
  authorizationFailure = null
  sameOrigin = true
  rpcCalls = []
  rpcData = { ok: true, jobId, method: "replace", jobStatus: "review_required" }
}

function request() {
  return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/status`, {
    method: "POST",
    headers: { origin: "https://dashboard.example" },
  })
}

function context() { return { params: Promise.resolve({ jobId }) } }

test("returns Replace review status from the authenticated job context", async () => {
  reset()
  const response = await POST(request(), context())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { job_id: jobId, method: "replace", status: "review_required" })
  assert.deepEqual(rpcCalls, [{
    name: "etl_get_upload_job_mapping_context",
    args: { p_job_id: jobId, p_requested_by: userId },
  }])
})

test("rejects Replace status RPC errors and invalid job states", async () => {
  reset()
  rpcData = { ok: false, code: "job_not_found" }
  let response = await POST(request(), context())
  assert.equal(response.status, 404)

  reset()
  rpcData = { ok: true, jobId, method: "replace", jobStatus: "unknown" }
  response = await POST(request(), context())
  assert.equal(response.status, 502)
})

test("requires admin and same-origin access", async () => {
  reset()
  authorizationFailure = new EtlAuthorizationError(401, "Authentication is required.")
  let response = await POST(request(), context())
  assert.equal(response.status, 401)

  reset()
  sameOrigin = false
  response = await POST(request(), context())
  assert.equal(response.status, 403)
})
