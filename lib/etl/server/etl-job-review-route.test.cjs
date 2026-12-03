const assert = require("node:assert/strict")
const { test, beforeEach } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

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
      return user
    },
  },
  "@/lib/etl/server/append-api": {
    appendJson(body, status = 200) {
      return Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
    },
    isSameOriginRequest() { return sameOrigin },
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
const routePath = path.join(root, "app", "api", "etl", "jobs", "[jobId]", "review", "route.ts")
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const routeFile = path.join(__dirname, "etl-job-review-route-under-test.cjs")
const routeModule = new Module(routeFile, module)
routeModule.filename = routeFile
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeFile)
Module._load = originalLoad
const { GET } = routeModule.exports

function reviewData({ method = "append", status = "review_required" } = {}) {
  return {
    ok: true,
    job: {
      job_id: jobId, method, status,
      created_at: "2026-12-03T00:00:00Z", updated_at: "2026-12-03T00:01:00Z",
      completed_at: null, expected_rows: method === "manual" ? 1 : 2,
      expected_batches: 1, staged_rows: method === "manual" ? 1 : 2,
      actual_staging_rows: method === "manual" ? 1 : 2,
      invalid_rows: 0, warning_rows: 0, review_approved_at: null,
      last_error_code: null, approval_eligible: status === "review_required",
      worker_token: "must-not-escape", source_sha256: "must-not-escape",
    },
    batches: [{
      batch_no: 1, first_record_number: 1, record_count: method === "manual" ? 1 : 2,
      status: "staged", staged_count: method === "manual" ? 1 : 2,
      invalid_count: 0, warning_count: 0, staged_at: "2026-12-03T00:01:00Z",
      error_code: null, validation_summary: [{ column: "state", code: "other_warning", count: 1 }],
      validation_report: [{ message: "must-not-escape" }], storage_path: "must-not-escape",
    }],
    preview: {
      rows: [{ record_number: 1, accident_id: "sample-id", start_time: null,
        state: "CA", city: "Sample City", severity: 2, severity_category: "Moderate",
        is_severe: 0, weather_condition: null, private_field: "must-not-escape" }],
      page_size: 10, has_more: false, next_after_record_number: null,
    },
    unapproved_field: "must-not-escape",
  }
}

function reset() {
  authorizationFailure = null
  sameOrigin = true
  rpcError = null
  calls = []
  rpcData = reviewData()
}
function request(query = "", headers = { origin: "https://dashboard.example" }) {
  return new Request(`https://dashboard.example/api/etl/jobs/${jobId}/review${query}`, {
    method: "GET",
    headers,
  })
}
function context(id = jobId) { return { params: Promise.resolve({ jobId: id }) } }

beforeEach(reset)

for (const method of ["append", "replace", "manual"]) {
  test(`returns a read-only ${method} job review through the dedicated RPC`, async () => {
    rpcData = reviewData({ method })
    const response = await GET(request(), context())
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.job.method, method)
    assert.equal(result.job.status, "review_required")
    assert.deepEqual(calls, [{ name: "etl_get_job_review", args: {
      p_job_id: jobId, p_page_size: 10, p_after_record_number: 0,
    } }])
  })
}

for (const status of ["created", "receiving", "validating", "review_required", "ready", "finalizing", "completed", "failed", "cancelled"]) {
  test(`returns ${status} as its actual job status without offering a mutation`, async () => {
    rpcData = reviewData({ status })
    const result = await (await GET(request(), context())).json()
    assert.equal(result.job.status, status)
    assert.equal(result.job.approval_eligible, status === "review_required")
  })
}

test("rejects invalid job IDs and missing jobs before returning a review", async () => {
  assert.equal((await GET(request(), context("not-a-uuid"))).status, 400)
  rpcData = { ok: false, code: "job_not_found" }
  assert.equal((await GET(request(), context())).status, 404)
})

test("rejects unauthenticated, non-admin, and cross-origin requests before RPC", async () => {
  authorizationFailure = new EtlAuthorizationError(401, "Authentication is required.")
  assert.equal((await GET(request(), context())).status, 401)
  authorizationFailure = new EtlAuthorizationError(403, "ETL administrator access is required.")
  assert.equal((await GET(request(), context())).status, 403)
  authorizationFailure = null
  sameOrigin = false
  assert.equal((await GET(request(), context())).status, 403)
  assert.equal(calls.length, 0)
})

test("accepts a browser same-origin GET without Origin only with matching Fetch Metadata and Referer", async () => {
  sameOrigin = false
  const allowed = request("", {
    "sec-fetch-site": "same-origin",
    referer: "https://dashboard.example/dashboard/etl-data-management",
  })
  assert.equal((await GET(allowed, context())).status, 200)
  const denied = request("", {
    "sec-fetch-site": "cross-site",
    referer: "https://attacker.example/",
  })
  assert.equal((await GET(denied, context())).status, 403)
})

test("allowlisted admins can read jobs across requesters without sending caller identity to RPC", async () => {
  const response = await GET(request(), context())
  assert.equal(response.status, 200)
  assert.deepEqual(calls[0].args, { p_job_id: jobId, p_page_size: 10, p_after_record_number: 0 })
  assert.equal("p_requested_by" in calls[0].args, false)
})

test("enforces preview size and forwards a validated pagination cursor", async () => {
  assert.equal((await GET(request("?page_size=26"), context())).status, 400)
  const response = await GET(request("?page_size=25&after_record_number=100"), context())
  assert.equal(response.status, 200)
  assert.deepEqual(calls[0].args, { p_job_id: jobId, p_page_size: 25, p_after_record_number: 100 })
})

test("returns only the explicit safe projection and sanitized validation summary", async () => {
  const response = await GET(request(), context())
  const text = await response.text()
  const result = JSON.parse(text)
  assert.equal(result.batches[0].validation_summary[0].code, "other_warning")
  assert.deepEqual(Object.keys(result.preview.rows[0]).sort(), [
    "accident_id", "city", "is_severe", "record_number", "severity", "severity_category",
    "start_time", "state", "weather_condition",
  ].sort())
  assert.doesNotMatch(text, /must-not-escape|validation_report|storage_path|worker_token|source_sha256|private_field/)
})

test("RPC errors are handled without exposing database details", async () => {
  rpcError = { code: "XX000", message: "sensitive database input" }
  const response = await GET(request(), context())
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /sensitive database input/)
})
