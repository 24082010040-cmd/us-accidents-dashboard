const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let sameOrigin
let authorizationFailure
let contextValue
let rpcCalls
let events
let rpcSignal

const deadlineSource = path.join(__dirname, "append-resume-deadline.ts")
const deadlineOutput = ts.transpileModule(fs.readFileSync(deadlineSource, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const deadlineFilename = path.join(__dirname, "append-resume-deadline-route-under-test.cjs")
const deadlineModule = new Module(deadlineFilename, module)
deadlineModule.filename = deadlineFilename
deadlineModule.paths = Module._nodeModulePaths(__dirname)
deadlineModule._compile(deadlineOutput, deadlineFilename)

class EtlAuthorizationError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const apiStub = {
  appendJson(value, status = 200) { return Response.json(value, { status }) },
  isSameOriginRequest() { return sameOrigin },
}
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/accident-column-mapping") {
    return { detectAccidentColumnMappings: (headers) => headers.map((sourceHeader) => ({
      sourceHeader, targetColumn: null, suggestedTarget: null,
    })) }
  }
  if (request === "@/lib/etl/server/append-api") return apiStub
  if (request === "@/lib/etl/server/authorization") return {
    EtlAuthorizationError,
    async requireEtlAdmin() {
      events.push("auth")
      if (authorizationFailure) throw authorizationFailure
      return { id: "123e4567-e89b-12d3-a456-426614174003" }
    },
  }
  if (request === "@/lib/etl/server/supabase-admin") return {
    getSupabaseAdminClient() {
      events.push("admin")
      return { rpc(name, args) {
        rpcCalls.push({ name, args })
        return {
          abortSignal(signal) {
            rpcSignal = signal
            return Promise.resolve({ data: contextValue, error: null })
          },
        }
      } }
    },
  }
  if (request === "@/lib/etl/server/upload-job-mapping") return {
    async readCsvHeaders(source) { events.push("headers"); assert.ok(source); return ["Crash_ID"] },
  }
  if (request === "@/lib/etl/server/upload-source-stream") return {
    async openUploadSourceStream(_admin, source) {
      events.push("source")
      assert.equal(source.bucketId, "etl-source-files")
      assert.equal(source.objectPath, `incoming/v1/${uploadId}/source.csv`)
      return new ReadableStream()
    },
  }
  if (request === "@/lib/etl/server/append-resume-deadline") return deadlineModule.exports
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "resume", "route.ts")
const output = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const filename = path.join(__dirname, "upload-append-resume-route-under-test.cjs")
const routeModule = new Module(filename, module)
routeModule.filename = filename
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(output, filename)
Module._load = originalLoad

const { POST } = routeModule.exports
const jobId = "123e4567-e89b-12d3-a456-426614174002"
const uploadId = "123e4567-e89b-12d3-a456-426614174001"

function reset() {
  sameOrigin = true
  authorizationFailure = null
  rpcCalls = []
  events = []
  rpcSignal = null
  contextValue = {
    ok: true, jobId, method: "append", jobStatus: "created", uploadId,
    bucketId: "etl-source-files", objectPath: `incoming/v1/${uploadId}/source.csv`,
    contentType: "text/csv", sourceSha256: "a".repeat(64), jobSourceSha256: "a".repeat(64),
    mapping: null, mappingSourceSha256: null,
  }
}
function request() { return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/resume`, { method: "POST", headers: { origin: "https://dashboard.example" } }) }
function params(id = jobId) { return { params: Promise.resolve({ jobId: id }) } }

test("requires admin, same-origin, and a valid job ID before database access", async () => {
  reset()
  authorizationFailure = new EtlAuthorizationError(401, "Authentication required")
  assert.equal((await POST(request(), params())).status, 401)
  reset()
  sameOrigin = false
  assert.equal((await POST(request(), params())).status, 403)
  reset()
  assert.equal((await POST(request(), params("bad"))).status, 400)
  assert.deepEqual(rpcCalls, [])
})

test("loads headers only for an unmapped created Append job with matching source hashes", async () => {
  reset()
  const response = await POST(request(), params())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    job_id: jobId,
    mapping: [{ sourceHeader: "Crash_ID", targetColumn: null, suggestedTarget: null }],
  })
  assert.deepEqual(events, ["auth", "admin", "source", "headers"])
  assert.equal(rpcCalls[0].name, "etl_get_upload_job_mapping_context")
  assert.ok(rpcSignal instanceof AbortSignal)
})

test("rejects a different method, status, existing mapping, or source hash mismatch before Storage read", async () => {
  for (const override of [
    { method: "replace" }, { jobStatus: "receiving" },
    { mapping: [{ sourceHeader: "Crash_ID" }] }, { jobSourceSha256: "b".repeat(64) },
  ]) {
    reset()
    contextValue = { ...contextValue, ...override }
    assert.equal((await POST(request(), params())).status, 409)
    assert.equal(events.includes("source"), false)
  }
})
