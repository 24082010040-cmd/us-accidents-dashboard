const assert = require("node:assert/strict")
const { test, beforeEach } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let authorized
let sameOrigin
let authorizationFailure
let rpcData
let rpcError
let rpcCalls
const jobId = "123e4567-e89b-42d3-a456-426614174002"
const user = { id: "123e4567-e89b-42d3-a456-426614174003" }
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
    appendJson(body, status = 200) { return Response.json(body, { status }) },
    isSameOriginRequest() { return sameOrigin },
  },
  "@/lib/etl/server/supabase-admin": {
    getSupabaseAdminClient() {
      return { async rpc(name, args) { rpcCalls.push({ name, args }); return { data: rpcData, error: rpcError } } }
    },
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
  return originalLoad.call(this, request, parent, isMain)
}
const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "finalize", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeFile = path.join(__dirname, "etl-finalization-route-under-test.cjs")
const routeModule = new Module(routeFile, module)
routeModule.filename = routeFile
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeFile)
Module._load = originalLoad
const { POST } = routeModule.exports

function reset() {
  authorized = true
  sameOrigin = true
  authorizationFailure = null
  rpcError = null
  rpcCalls = []
  rpcData = { ok: true, jobId, method: "append", jobStatus: "completed", completedAt: "2026-12-03T00:00:00Z", completedRows: 2, replayed: false }
}
function request(id = jobId) {
  return new Request(`https://dashboard.example/api/etl/jobs/${id}/finalize`, {
    method: "POST",
    headers: { origin: "https://dashboard.example" },
  })
}
function context(id = jobId) { return { params: Promise.resolve({ jobId: id }) } }
beforeEach(reset)

for (const method of ["append", "replace", "manual"]) {
  test(`finalizes approved ${method} jobs using server-verified admin identity`, async () => {
    rpcData.method = method
    const response = await POST(request(), context())
    assert.equal(response.status, 200)
    assert.equal((await response.json()).status, "completed")
    assert.deepEqual(rpcCalls, [{ name: "etl_finalize_job", args: {
      p_job_id: jobId,
    } }])
  })
}

test("returns an idempotent replay without starting another server-side operation", async () => {
  rpcData.replayed = true
  const response = await POST(request(), context())
  assert.equal(response.status, 200)
  assert.equal((await response.json()).replayed, true)
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].name, "etl_finalize_job")
})

test("requires admin, same-origin, and a valid Job ID before invoking RPC", async () => {
  authorizationFailure = new EtlAuthorizationError(401, "Authentication is required.")
  assert.equal((await POST(request(), context())).status, 401)
  authorizationFailure = null
  authorized = false
  assert.equal((await POST(request(), context())).status, 403)
  authorized = true
  sameOrigin = false
  assert.equal((await POST(request(), context())).status, 403)
  sameOrigin = true
  assert.equal((await POST(request("bad-id"), context("bad-id"))).status, 400)
  assert.equal(rpcCalls.length, 0)
})

test("maps state, duplicate, Replace FK, and target-key blockers to safe HTTP errors", async () => {
  for (const [code, expectedStatus, text] of [
    ["status_conflict", 409, "ready"],
    ["duplicate_accident_id", 409, "already exists"],
    ["replace_duplicate_accident_id", 409, "duplicate"],
    ["replace_foreign_keys_present", 409, "foreign keys"],
    ["target_unique_key_missing", 503, "unique accident_id"],
  ]) {
    rpcData = { ok: false, code }
    const response = await POST(request(), context())
    assert.equal(response.status, expectedStatus)
    assert.match((await response.json()).error, new RegExp(text, "i"))
  }
})

test("does not expose RPC failures or accept caller-supplied identity", async () => {
  rpcError = { code: "XX000", message: "sensitive database details" }
  const response = await POST(request(), context())
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /sensitive database details/)
  assert.equal("p_finalized_by" in rpcCalls[0].args, false)
})

test("only invokes the finalization RPC; it never dispatches a worker", async () => {
  await POST(request(), context())
  assert.deepEqual(rpcCalls.map((call) => call.name), ["etl_finalize_job"])
})
