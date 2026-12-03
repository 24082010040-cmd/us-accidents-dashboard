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
let rpcData
let rpcError
let rpcCalls
let storageCalls
let storageResult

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
        return { data: rpcData, error: rpcError }
      },
      storage: {
        from(bucket) {
          return {
            async createSignedUploadUrl(objectPath, options) {
              storageCalls.push({ bucket, objectPath, options })
              return storageResult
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
  "signed-upload",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "signed-upload-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "signed-upload-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports
const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const objectPath = `incoming/v1/${uploadId}/source.csv`

function reset() {
  adminUser = { id: "123e4567-e89b-12d3-a456-426614174000" }
  authorizationError = null
  originAllowed = true
  events = []
  rpcData = {
    ok: true,
    upload_id: uploadId,
    method: "append",
    bucket_id: "etl-source-files",
    object_path: objectPath,
    content_type: "text/csv",
    declared_size_bytes: 4096,
    status: "authorized",
    expires_at: "2026-12-03T00:00:00.000Z",
  }
  rpcError = null
  rpcCalls = []
  storageCalls = []
  storageResult = {
    data: { token: "signed-bearer-token", path: objectPath, signedUrl: "do-not-return" },
    error: null,
  }
}

function makeRequest(id = uploadId) {
  return new Request(`https://dashboard.example/api/etl/uploads/intents/${id}/signed-upload`, {
    method: "POST",
    headers: { origin: "https://dashboard.example" },
  })
}

function context(id = uploadId) {
  return { params: Promise.resolve({ uploadId: id }) }
}

test("requires admin authorization before creating the Admin client", async () => {
  reset()
  authorizationError = new EtlAuthorizationError(401, "Authentication is required.")

  const response = await POST(makeRequest(), context())
  assert.equal(response.status, 401)
  assert.deepEqual(events, ["requireEtlAdmin"])
  assert.equal(storageCalls.length, 0)
})

test("rejects cross-origin requests before creating the Admin client", async () => {
  reset()
  originAllowed = false

  const response = await POST(makeRequest(), context())
  assert.equal(response.status, 403)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("uses the authenticated admin id and database path, never request-supplied paths", async () => {
  reset()
  const request = new Request(
    `https://dashboard.example/api/etl/uploads/intents/${uploadId}/signed-upload`,
    {
      method: "POST",
      headers: {
        origin: "https://dashboard.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        requested_by: "attacker-id",
        object_path: "attacker/path.csv",
      }),
    },
  )

  const response = await POST(request, context())
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(rpcCalls[0].name, "etl_prepare_signed_upload")
  assert.deepEqual(rpcCalls[0].args, {
    p_upload_id: uploadId,
    p_requested_by: adminUser.id,
  })
  assert.deepEqual(storageCalls, [{
    bucket: "etl-source-files",
    objectPath,
    options: { upsert: false },
  }])
  assert.equal(body.token, "signed-bearer-token")
  assert.equal(body.object_name, objectPath)
  assert.equal(body.bucket_name, "etl-source-files")
  assert.equal("signedUrl" in body, false)
  assert.equal("service_role_key" in body, false)
})

test("hides intents owned by another user and rejects expired or invalid states", async () => {
  reset()
  rpcData = { ok: false, code: "intent_not_found" }
  let response = await POST(makeRequest(), context())
  assert.equal(response.status, 404)
  assert.equal(storageCalls.length, 0)

  reset()
  rpcData = { ok: false, code: "intent_expired" }
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 410)

  reset()
  rpcData = { ok: false, code: "intent_status_invalid", status: "uploaded" }
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 409)
})

test("does not create authorization for an invalid upload id", async () => {
  reset()
  const response = await POST(makeRequest("not-a-uuid"), context("not-a-uuid"))
  assert.equal(response.status, 400)
  assert.equal(rpcCalls.length, 0)
  assert.equal(storageCalls.length, 0)
})

test("reports Storage signing failures without logging bearer tokens", async () => {
  reset()
  storageResult = {
    data: null,
    error: { statusCode: "403", message: "signed-bearer-token must not be logged" },
  }
  const originalError = console.error
  const logged = []
  console.error = (...args) => logged.push(args)

  try {
    const response = await POST(makeRequest(), context())
    assert.equal(response.status, 502)
    assert.doesNotMatch(JSON.stringify(logged), /signed-bearer-token/)
  } finally {
    console.error = originalError
  }
})

test("signed-upload RPC has restricted owner, search path, and execute ACL", () => {
  const migration = fs.readFileSync(path.join(
    path.resolve(__dirname, "..", "..", ".."),
    "supabase",
    "migrations",
    "20261202011102_prepare_etl_upload_intent_for_signed_upload.sql",
  ), "utf8")

  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.etl_prepare_signed_upload\(\s*p_upload_id uuid,\s*p_requested_by uuid\s*\)/)
  assert.match(migration, /SECURITY DEFINER/i)
  assert.match(migration, /SET search_path = pg_catalog/i)
  assert.match(migration, /OWNER TO postgres/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_prepare_signed_upload\(uuid, uuid\)\s+FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_prepare_signed_upload\(uuid, uuid\)\s+TO service_role/i)
  assert.match(migration, /v_intent\.requested_by IS DISTINCT FROM p_requested_by/i)
  assert.match(migration, /FOR UPDATE/i)
  assert.match(migration, /status NOT IN \('pending', 'authorized'\)/i)
  assert.match(migration, /expires_at <= v_now/i)
  assert.match(migration, /SET status = 'authorized'/i)
  assert.match(migration, /SET status = 'expired'/i)
})
