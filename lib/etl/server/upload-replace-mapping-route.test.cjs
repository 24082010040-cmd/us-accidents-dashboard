const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let rpcCalls
let afterTasks
let saveData
let sameOrigin
let workerCalls

const jobId = "123e4567-e89b-42d3-a456-426614174002"
const uploadId = "123e4567-e89b-42d3-a456-426614174001"
const userId = "123e4567-e89b-42d3-a456-426614174003"
const mapping = [{ sourceHeader: "Incident ID", targetColumn: "accident_id", suggestedTarget: "accident_id" }]

class EtlAuthorizationError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const stubs = {
  "next/server": { after(callback) { afterTasks.push(callback) } },
  "@/lib/etl/server/append-api": {
    appendJson(value, status = 200) { return Response.json(value, { status }) },
    isSameOriginRequest() { return sameOrigin },
  },
  "@/lib/etl/server/authorization": {
    EtlAuthorizationError,
    async requireEtlAdmin() { return { id: userId } },
  },
  "@/lib/etl/server/supabase-admin": {
    getSupabaseAdminClient() {
      return { async rpc(name, args) {
        rpcCalls.push({ name, args })
        if (name === "etl_get_upload_job_mapping_context") {
          return { data: {
            ok: true,
            jobId,
            uploadId,
            method: "replace",
            jobStatus: "created",
            mapping: null,
            mappingSourceSha256: null,
            bucketId: "etl-source-files",
            objectPath: `incoming/v1/${uploadId}/source.csv`,
            contentType: "text/csv",
            sourceSha256: "a".repeat(64),
            jobSourceSha256: "a".repeat(64),
          }, error: null }
        }
        return { data: saveData, error: null }
      } }
    },
  },
  "@/lib/etl/server/upload-source-stream": {
    async openUploadSourceStream() { return new ReadableStream() },
  },
  "@/lib/etl/server/upload-job-mapping": {
    async readUploadJobMappingRequest(request) { return request.json() },
    async readCsvHeaders() { return ["Incident ID"] },
    validateUploadJobMapping(_headers, value) { return value },
  },
  "@/lib/etl/server/upload-etl-worker": {
    async runUploadEtlWorker(id) {
      workerCalls.push(id)
      return { ok: true, jobStatus: "review_required" }
    },
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "mapping", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeUnderTest = path.join(__dirname, "upload-replace-mapping-route-under-test.cjs")
const routeModule = new Module(routeUnderTest, module)
routeModule.filename = routeUnderTest
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeUnderTest)
Module._load = originalLoad
const { POST } = routeModule.exports

function reset() {
  rpcCalls = []
  afterTasks = []
  workerCalls = []
  saveData = { ok: true, replayed: false }
  sameOrigin = true
}

function request() {
  return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/mapping`, {
    method: "POST",
    headers: { origin: "https://dashboard.example", "content-type": "application/json" },
    body: JSON.stringify({ mapping }),
  })
}

function context() { return { params: Promise.resolve({ jobId }) } }

test("saves a validated Replace mapping, then schedules processing for review", async () => {
  reset()
  const response = await POST(request(), context())
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { job_id: jobId, mapping_saved: true, replayed: false })
  assert.deepEqual(rpcCalls.map(({ name }) => name), [
    "etl_get_upload_job_mapping_context",
    "etl_save_upload_job_mapping",
  ])
  assert.equal(rpcCalls[1].args.p_requested_by, userId)
  assert.deepEqual(rpcCalls[1].args.p_mapping, mapping)
  assert.equal(afterTasks.length, 1)
  await afterTasks[0]()
  assert.deepEqual(workerCalls, [jobId])
})

test("does not schedule Replace processing when the mapping RPC rejects the mapping", async () => {
  reset()
  saveData = { ok: false, code: "mapping_source_invalid" }
  const response = await POST(request(), context())
  assert.equal(response.status, 422)
  assert.equal(afterTasks.length, 0)
  assert.deepEqual(workerCalls, [])
})
