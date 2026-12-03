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
let rpcResults
let rpcCalls
let infoCalls
let infoResult
let infoThrows
let rpcThrows
let removeCalls
let removeResult

class EtlAuthorizationError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const appendApiStub = {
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
        if (rpcThrows[name]) throw rpcThrows[name]
        return rpcResults[name]
      },
      storage: {
        from(bucket) {
          return {
            async info(objectPath) {
              infoCalls.push({ bucket, objectPath })
              if (infoThrows) throw infoThrows
              return infoResult
            },
            async remove(paths) {
              removeCalls.push({ bucket, paths })
              return removeResult
            },
          }
        },
      },
    }
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/etl/server/append-api") return appendApiStub
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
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
  "uploads",
  "intents",
  "[uploadId]",
  "integration-test",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "storage-integration-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "storage-integration-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { GET, DELETE } = routeModule.exports
const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const adminId = "123e4567-e89b-12d3-a456-426614174000"
const objectPath = `incoming/v1/${uploadId}/source.csv`
const overridePath = `incoming/v1/${uploadId}/path-override.csv`
const testFilename = "etl-storage-integration-test-123e4567-e89b-12d3-a456-426614174002.csv"
const previousNodeEnv = process.env.NODE_ENV

function reset() {
  process.env.NODE_ENV = "development"
  adminUser = { id: adminId }
  authorizationError = null
  originAllowed = true
  events = []
  rpcCalls = []
  infoCalls = []
  infoThrows = null
  rpcThrows = {}
  removeCalls = []
  infoResult = {
    data: {
      size: 64,
      contentType: "text/csv",
      lastModified: "2026-12-02T00:00:00.000Z",
    },
    error: null,
  }
  removeResult = { data: [], error: null }
  rpcResults = {
    etl_inspect_upload_integration_test: {
      data: {
        ok: true,
        upload_id: uploadId,
        bucket_id: "etl-source-files",
        object_path: objectPath,
        content_type: "text/csv",
        declared_size_bytes: 64,
        status: "authorized",
      },
      error: null,
    },
    etl_begin_upload_integration_cleanup: {
      data: {
        ok: true,
        already_cleaned: false,
        upload_id: uploadId,
        object_path: objectPath,
        path_override_test: overridePath,
        status: "cleanup_pending",
      },
      error: null,
    },
    etl_complete_upload_integration_cleanup: {
      data: { ok: true, status: "cleaned", already_cleaned: false },
      error: null,
    },
  }
}

function makeRequest(id = uploadId, method = "GET", hostname = "localhost") {
  const origin = `http://${hostname}:3000`
  return new Request(`${origin}/api/etl/uploads/intents/${id}/integration-test`, {
    method,
    headers: { origin },
  })
}

function context(id = uploadId) {
  return { params: Promise.resolve({ uploadId: id }) }
}

test.after(() => {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = previousNodeEnv
})

test("requires admin authorization before creating the Admin client", async () => {
  reset()
  authorizationError = new EtlAuthorizationError(401, "Authentication is required.")

  const response = await GET(makeRequest(), context())
  assert.equal(response.status, 401)
  assert.deepEqual(events, ["requireEtlAdmin"])
  assert.equal(infoCalls.length, 0)
})

test("rejects cross-origin and non-local requests before creating the Admin client", async () => {
  reset()
  originAllowed = false
  let response = await GET(makeRequest(), context())
  assert.equal(response.status, 403)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  response = await GET(makeRequest(uploadId, "GET", "dashboard.example"), context())
  assert.equal(response.status, 404)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("inspects only the authenticated admin's synthetic intent path with the Admin client", async () => {
  reset()
  const response = await GET(makeRequest(), context())
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(events, ["requireEtlAdmin", "getSupabaseAdminClient"])
  assert.deepEqual(rpcCalls, [{
    name: "etl_inspect_upload_integration_test",
    args: { p_upload_id: uploadId, p_requested_by: adminId },
  }])
  assert.deepEqual(infoCalls, [{
    bucket: "etl-source-files",
    objectPath,
  }])
  assert.equal(body.object_path, objectPath)
  assert.equal(body.matches_intent, true)
  assert.equal(body.metadata.size, 64)
})

test("does not inspect another admin's intent or report mismatched metadata as success", async () => {
  reset()
  rpcResults.etl_inspect_upload_integration_test.data = {
    ok: false,
    code: "integration_test_intent_not_found",
  }
  let response = await GET(makeRequest(), context())
  assert.equal(response.status, 404)
  assert.equal(infoCalls.length, 0)

  reset()
  infoResult.data.size = 65
  response = await GET(makeRequest(), context())
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.deepEqual(body.diagnostic, {
    stage: "storage_metadata_mismatch",
    http_status: 409,
    code: "metadata_mismatch",
    message: "Storage object size or content type does not match the upload intent.",
  })
})

test("returns sanitized diagnostics for an unavailable inspection RPC", async () => {
  reset()
  const secret = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature"
  rpcResults.etl_inspect_upload_integration_test.error = {
    code: "PGRST202",
    message: `Function unavailable; authorization=Bearer ${secret}; service_role_key=do-not-log`,
  }
  const logged = []
  const originalError = console.error
  console.error = (...args) => logged.push(args)

  try {
    const response = await GET(makeRequest(), context())
    const body = await response.json()
    const output = JSON.stringify({ body, logged })

    assert.equal(response.status, 502)
    assert.equal(body.diagnostic.stage, "inspection_rpc")
    assert.equal(body.diagnostic.http_status, 502)
    assert.equal(body.diagnostic.code, "PGRST202")
    assert.match(body.diagnostic.message, /Function unavailable/)
    assert.doesNotMatch(output, /do-not-log|eyJhbGci/)
    assert.equal(infoCalls.length, 0)
  } finally {
    console.error = originalError
  }
})

test("returns sanitized diagnostics for Storage metadata errors and thrown failures", async () => {
  reset()
  infoResult = {
    data: null,
    error: {
      status: 500,
      statusCode: "500",
      code: "InternalError",
      message: "Storage failed at https://storage.example/path?token=do-not-log",
    },
  }
  let response = await GET(makeRequest(), context())
  let body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.diagnostic.stage, "storage_info")
  assert.equal(body.diagnostic.upstream_status, 500)
  assert.equal(body.diagnostic.code, "InternalError")
  assert.equal(body.diagnostic.http_status, 502)
  assert.doesNotMatch(JSON.stringify(body), /do-not-log|storage\.example/)

  reset()
  infoThrows = new Error("Storage network request failed.")
  response = await GET(makeRequest(), context())
  body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.diagnostic.stage, "storage_info_transport")
  assert.equal(body.diagnostic.message, "Storage network request failed.")
})

test("cleanup is explicit, marks pending, removes only the two exact test paths, then confirms cleaned", async () => {
  reset()
  const response = await DELETE(makeRequest(uploadId, "DELETE"), context())
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(body.status, "cleaned")
  assert.deepEqual(rpcCalls.map((call) => call.name), [
    "etl_begin_upload_integration_cleanup",
    "etl_complete_upload_integration_cleanup",
  ])
  assert.deepEqual(rpcCalls[0].args, {
    p_upload_id: uploadId,
    p_requested_by: adminId,
  })
  assert.deepEqual(removeCalls, [{
    bucket: "etl-source-files",
    paths: [objectPath, overridePath],
  }])
})

test("failed object removal leaves cleanup pending and does not mark intent cleaned", async () => {
  reset()
  removeResult = { data: null, error: { statusCode: "503" } }

  const response = await DELETE(makeRequest(uploadId, "DELETE"), context())
  assert.equal(response.status, 502)
  assert.deepEqual(rpcCalls.map((call) => call.name), [
    "etl_begin_upload_integration_cleanup",
  ])
  assert.equal(removeCalls.length, 1)
})

test("cleanup refuses paths that do not exactly match the UUID-derived test paths", async () => {
  reset()
  rpcResults.etl_begin_upload_integration_cleanup.data.object_path = "incoming/other.csv"

  const response = await DELETE(makeRequest(uploadId, "DELETE"), context())
  assert.equal(response.status, 502)
  assert.equal(removeCalls.length, 0)
  assert.equal(rpcCalls.length, 1)
})

test("integration helper RPCs are postgres-owned, restricted, and do not touch production data", () => {
  const root = path.resolve(__dirname, "..", "..", "..")
  const migration = fs.readFileSync(path.join(
    root,
    "supabase",
    "migrations",
    "20261202020420_add_local_upload_integration_helpers.sql",
  ), "utf8")

  for (const name of [
    "etl_inspect_upload_integration_test",
    "etl_begin_upload_integration_cleanup",
    "etl_complete_upload_integration_cleanup",
  ]) {
    assert.match(migration, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(`))
    assert.match(migration, new RegExp(`ALTER FUNCTION public\\.${name}\\([\\s\\S]*?OWNER TO postgres`, "i"))
    assert.match(migration, /SECURITY DEFINER/i)
    assert.match(migration, /SET search_path = pg_catalog/i)
    assert.match(migration, new RegExp(
      `REVOKE ALL ON FUNCTION public\\.${name}\\([\\s\\S]*?FROM PUBLIC, anon, authenticated, service_role`,
      "i",
    ))
    assert.match(migration, new RegExp(
      `GRANT EXECUTE ON FUNCTION public\\.${name}\\([\\s\\S]*?TO service_role`,
      "i",
    ))
  }

  assert.match(migration, /FOR UPDATE/i)
  assert.match(migration, /status = 'cleanup_pending'/i)
  assert.match(migration, /status = 'cleaned'/i)
  assert.match(migration, /expires_at > pg_catalog\.now\(\) - INTERVAL '24 hours'/i)
  assert.match(migration, /content_type IS DISTINCT FROM 'text\/csv'/i)
  assert.match(migration, /declared_size_bytes > 4096/i)
  assert.match(migration, /job_id IS NOT NULL/i)
  assert.match(migration, /etl-storage-integration-test-/)
  assert.doesNotMatch(migration, /public\.accidents/i)
  assert.match(migration, /BEGIN;/)
  assert.match(migration, /COMMIT;/)
})
