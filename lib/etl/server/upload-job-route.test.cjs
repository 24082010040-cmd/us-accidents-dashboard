const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

let adminUser
let authorizationError
let originAllowed
let events
let rpcResult
let rpcCalls

class EtlAuthorizationError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const apiStub = {
  appendJson(value, status = 200) {
    return Response.json(value, {
      status,
      headers: { "Cache-Control": "no-store" },
    })
  },
  isSameOriginRequest() {
    return originAllowed
  },
}

const authorizationStub = {
  EtlAuthorizationError,
  async requireEtlAdmin() {
    events.push("requireEtlAdmin")
    if (authorizationError) throw authorizationError
    return adminUser
  },
}

const adminClientStub = {
  getSupabaseAdminClient() {
    events.push("getSupabaseAdminClient")
    return {
      async rpc(name, args) {
        rpcCalls.push({ name, args })
        return rpcResult
      },
    }
  },
}

const root = path.resolve(__dirname, "..", "..", "..")
const routePath = path.join(
  root,
  "app",
  "api",
  "etl",
  "uploads",
  "intents",
  "[uploadId]",
  "job",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/etl/server/append-api") return apiStub
  if (request === "@/lib/etl/server/append-validation") {
    return { APPEND_BATCH_MAX_RECORDS: 500 }
  }
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
  return originalLoad.call(this, request, parent, isMain)
}

const routeModule = new Module(path.join(__dirname, "upload-job-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "upload-job-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports
const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const adminId = "123e4567-e89b-12d3-a456-426614174000"
const jobId = "123e4567-e89b-12d3-a456-426614174002"
const originalSupabaseUrl = process.env.SUPABASE_URL

function success(replayed = false, method = "append") {
  return {
    data: {
      ok: true,
      uploadId,
      jobId,
      method,
      jobStatus: "created",
      expectedRows: 501,
      expectedBatches: 2,
      replayed,
    },
    error: null,
  }
}

function request(id = uploadId, body) {
  const origin = "https://dashboard.example"
  return new Request(`${origin}/api/etl/uploads/intents/${id}/job`, {
    method: "POST",
    headers: {
      origin,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

function context(id = uploadId) {
  return { params: Promise.resolve({ uploadId: id }) }
}

function reset() {
  adminUser = { id: adminId }
  authorizationError = null
  originAllowed = true
  events = []
  rpcResult = success()
  rpcCalls = []
}

test.after(() => {
  if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL
  else process.env.SUPABASE_URL = originalSupabaseUrl
})

test("requires an authenticated ETL admin and same-origin before using the Admin client", async () => {
  reset()
  authorizationError = new EtlAuthorizationError(401, "Authentication is required.")

  let response = await POST(request(), context())
  assert.equal(response.status, 401)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  originAllowed = false
  response = await POST(request(), context())
  assert.equal(response.status, 403)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  response = await POST(request("invalid-id"), context("invalid-id"))
  assert.equal(response.status, 400)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("creates a job from server-authenticated identity and database intent metadata", async () => {
  reset()
  adminUser = { id: adminId }
  const response = await POST(request(uploadId, {
    requested_by: "attacker",
    expected_rows: 999999,
    method: "replace",
    source_sha256: "0".repeat(64),
  }), context())
  const body = await response.json()

  assert.equal(response.status, 201)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(body, {
    upload_id: uploadId,
    job_id: jobId,
    method: "append",
    status: "created",
    expected_rows: 501,
    expected_batches: 2,
    replayed: false,
  })
  assert.deepEqual(events, ["requireEtlAdmin", "getSupabaseAdminClient"])
  assert.deepEqual(rpcCalls, [{
    name: "etl_create_job_from_verified_upload",
    args: {
      p_upload_id: uploadId,
      p_requested_by: adminId,
    },
  }])
})

test("supports Replace and returns the existing linked job idempotently", async () => {
  reset()
  rpcResult = success(false, "replace")
  let response = await POST(request(), context())
  let body = await response.json()
  assert.equal(response.status, 201)
  assert.equal(body.method, "replace")

  reset()
  rpcResult = success(true, "append")
  response = await POST(request(), context())
  body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.replayed, true)
  assert.equal(body.job_id, jobId)
})

test("rejects unowned, unverified, failed, and invalid-metadata intents", async () => {
  reset()
  rpcResult = { data: { ok: false, code: "intent_not_found" }, error: null }
  let response = await POST(request(), context())
  assert.equal(response.status, 404)

  reset()
  rpcResult = {
    data: { ok: false, code: "intent_status_invalid", status: "pending" },
    error: null,
  }
  response = await POST(request(), context())
  assert.equal(response.status, 409)

  reset()
  rpcResult = {
    data: { ok: false, code: "intent_status_invalid", status: "failed" },
    error: null,
  }
  response = await POST(request(), context())
  assert.equal(response.status, 409)

  reset()
  rpcResult = { data: { ok: false, code: "intent_metadata_invalid" }, error: null }
  response = await POST(request(), context())
  assert.equal(response.status, 422)
})

test("does not turn RPC failures or malformed results into successful job creation", async () => {
  reset()
  rpcResult = { data: null, error: { code: "PGRST202" } }
  let response = await POST(request(), context())
  assert.equal(response.status, 503)

  reset()
  rpcResult = { data: { ok: true }, error: null }
  response = await POST(request(), context())
  assert.equal(response.status, 502)
})

test("migration secures the upload-job RPC and reuses the Append creation RPC", () => {
  const migration = fs.readFileSync(path.join(
    root,
    "supabase",
    "migrations",
    "20261202050600_create_etl_jobs_from_verified_uploads.sql",
  ), "utf8")
  const functionBody = migration.slice(
    migration.indexOf("CREATE OR REPLACE FUNCTION public.etl_create_job_from_verified_upload("),
    migration.indexOf("ALTER FUNCTION public.etl_create_job_from_verified_upload("),
  )

  assert.match(functionBody, /SECURITY DEFINER/i)
  assert.match(functionBody, /SET search_path = pg_catalog/i)
  assert.match(functionBody, /FOR UPDATE/i)
  assert.match(functionBody, /v_intent\.requested_by IS DISTINCT FROM p_requested_by/i)
  assert.match(functionBody, /v_intent\.status = 'job_created'/i)
  assert.match(functionBody, /v_intent\.status <> 'verified'/i)
  assert.match(functionBody, /public\.etl_create_append_job\(/i)
  assert.match(functionBody, /'replace',\s*'created'/i)
  assert.match(functionBody, /v_intent\.content_type IS NULL/i)
  assert.match(functionBody, /v_intent\.content_type NOT IN/i)
  assert.match(functionBody, /expected_rows NOT BETWEEN 1 AND 1073741823500/i)
  assert.match(functionBody, /SET status = 'job_created'[\s\S]*?job_id = v_job\.job_id/i)
  assert.match(functionBody, /v_intent\.source_sha256 !~ '\^\[0-9a-f\]\{64\}\$'/i)
  assert.match(functionBody, /v_intent\.expected_batches::bigint <>/i)
  assert.doesNotMatch(migration, /public\.accidents/i)

  assert.match(
    migration,
    /ALTER FUNCTION public\.etl_create_job_from_verified_upload\(uuid, uuid\)\s+OWNER TO postgres/i,
  )
  assert.match(
    migration,
    /REVOKE ALL ON FUNCTION public\.etl_create_job_from_verified_upload\(uuid, uuid\)\s+FROM PUBLIC, anon, authenticated, service_role/i,
  )
  assert.match(
    migration,
    /GRANT EXECUTE ON FUNCTION public\.etl_create_job_from_verified_upload\(uuid, uuid\)\s+TO service_role/i,
  )
})
