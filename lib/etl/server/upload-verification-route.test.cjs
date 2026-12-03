const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const { createHash } = require("node:crypto")
const ts = require("typescript")

let adminUser
let authorizationError
let originAllowed
let events
let beginResult
let completeResult
let failureResult
let rpcCalls
let signedUrlCalls
let objectInfoCalls
let objectInfoResult
let storageCreatedAt
let sourceBytes
let fetchCalls
let fetchFailure
let fetchResponse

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
        if (name === "etl_begin_upload_verification") return beginResult
        if (name === "etl_complete_upload_verification") return completeResult
        return failureResult
      },
      storage: {
        from(bucket) {
          return {
            async info(objectPath) {
              objectInfoCalls.push({ bucket, objectPath })
              return objectInfoResult
            },
            async createSignedUrl(objectPath, expiresIn) {
              signedUrlCalls.push({ bucket, objectPath, expiresIn })
              return {
                data: {
                  signedUrl: `https://project.supabase.co/storage/v1/object/sign/etl-source-files/${objectPath}?token=do-not-log`,
                },
                error: null,
              }
            },
          }
        },
      },
    }
  },
}

const root = path.resolve(__dirname, "..", "..", "..")
const parserModulePath = path.join(root, "lib", "csv-stream-parser.ts")
const parserOutput = ts.transpileModule(fs.readFileSync(parserModulePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const parserModule = new Module(path.join(__dirname, "upload-verification-route-parser.cjs"), module)
parserModule.filename = path.join(__dirname, "upload-verification-route-parser.cjs")
parserModule.paths = Module._nodeModulePaths(__dirname)
parserModule._compile(parserOutput, parserModule.filename)

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "server-only") return {}
  if (request === "@/lib/csv-stream-parser") return parserModule.exports
  if (request === "@/lib/etl/server/append-validation") {
    return { APPEND_BATCH_MAX_RECORDS: 500 }
  }
  if (request === "@/lib/etl/server/upload-verification") {
    return uploadVerificationModule.exports
  }
  if (request === "@/lib/etl/server/append-api") return appendApiStub
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
  return originalLoad.call(this, request, parent, isMain)
}

const uploadVerificationPath = path.join(root, "lib", "etl", "server", "upload-verification.ts")
const uploadVerificationOutput = ts.transpileModule(
  fs.readFileSync(uploadVerificationPath, "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  },
).outputText
const uploadVerificationModule = new Module(
  path.join(__dirname, "upload-verification-route-helper.cjs"),
  module,
)
uploadVerificationModule.filename = path.join(__dirname, "upload-verification-route-helper.cjs")
uploadVerificationModule.paths = Module._nodeModulePaths(__dirname)
uploadVerificationModule._compile(uploadVerificationOutput, uploadVerificationModule.filename)

const routePath = path.join(
  root,
  "app",
  "api",
  "etl",
  "uploads",
  "intents",
  "[uploadId]",
  "verify",
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "upload-verification-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "upload-verification-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports
const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const adminId = "123e4567-e89b-12d3-a456-426614174000"
const objectPath = `incoming/v1/${uploadId}/source.csv`
const verificationToken = "123e4567-e89b-12d3-a456-426614174002"
const originalFetch = globalThis.fetch
const originalSupabaseUrl = process.env.SUPABASE_URL
const originalError = console.error

function validLease() {
  return {
    data: {
      ok: true,
      already_verified: false,
      upload_id: uploadId,
      method: "append",
      bucket_id: "etl-source-files",
      object_path: objectPath,
      content_type: "text/csv",
      declared_size_bytes: sourceBytes.length,
      status: "verifying",
      verification_token: verificationToken,
      verification_lease_expires_at: "2026-12-02T05:00:00.000Z",
    },
    error: null,
  }
}

function makeRequest(id = uploadId, body) {
  const origin = "https://dashboard.example"
  return new Request(`${origin}/api/etl/uploads/intents/${id}/verify`, {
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
  process.env.SUPABASE_URL = "https://project.supabase.co"
  adminUser = { id: adminId }
  authorizationError = null
  originAllowed = true
  events = []
  sourceBytes = Buffer.from("accident_id,city\nA-1,Paris\n", "utf8")
  beginResult = validLease()
  completeResult = {
    data: {
      ok: true,
      already_verified: false,
      upload_id: uploadId,
      status: "verified",
      source_sha256: createHash("sha256").update(sourceBytes).digest("hex"),
      actual_size_bytes: sourceBytes.length,
      expected_rows: 1,
      expected_batches: 1,
      verified_at: "2026-12-02T04:30:00.000Z",
    },
    error: null,
  }
  failureResult = { data: { ok: true, status: "authorized" }, error: null }
  rpcCalls = []
  signedUrlCalls = []
  objectInfoCalls = []
  storageCreatedAt = new Date(Date.now() - 60_000).toISOString()
  objectInfoResult = {
    data: { createdAt: storageCreatedAt },
    error: null,
  }
  fetchCalls = []
  fetchFailure = null
  fetchResponse = null
  globalThis.fetch = async (input, init) => {
    fetchCalls.push({ url: String(input), init })
    if (fetchFailure) throw fetchFailure
    if (fetchResponse) return fetchResponse
    return new Response(sourceBytes, {
      headers: { "content-type": "text/csv; charset=utf-8" },
    })
  }
}

test.after(() => {
  globalThis.fetch = originalFetch
  console.error = originalError
  if (originalSupabaseUrl === undefined) delete process.env.SUPABASE_URL
  else process.env.SUPABASE_URL = originalSupabaseUrl
})

test("requires admin and same-origin before using the Admin client", async () => {
  reset()
  authorizationError = new EtlAuthorizationError(401, "Authentication is required.")

  let response = await POST(makeRequest(), context())
  assert.equal(response.status, 401)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  originAllowed = false
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 403)
  assert.deepEqual(events, ["requireEtlAdmin"])

  reset()
  response = await POST(makeRequest("invalid-id"), context("invalid-id"))
  assert.equal(response.status, 400)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("streams only the intent-bound object and stores server-computed verification metadata", async () => {
  reset()
  const response = await POST(makeRequest(uploadId, {
    object_path: "attacker/object.csv",
    source_sha256: "0".repeat(64),
    expected_rows: 999,
  }), context())
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.equal(body.status, "verified")
  assert.equal(body.actual_size_bytes, sourceBytes.length)
  assert.equal(body.source_sha256, createHash("sha256").update(sourceBytes).digest("hex"))
  assert.equal(body.expected_rows, 1)
  assert.equal(body.expected_batches, 1)
  assert.equal("verification_token" in body, false)
  assert.deepEqual(events, ["requireEtlAdmin", "getSupabaseAdminClient"])
  assert.deepEqual(rpcCalls.map(({ name }) => name), [
    "etl_begin_upload_verification",
    "etl_complete_upload_verification",
  ])
  assert.deepEqual(rpcCalls[0].args, {
    p_upload_id: uploadId,
    p_requested_by: adminId,
  })
  assert.deepEqual(signedUrlCalls, [{
    bucket: "etl-source-files",
    objectPath,
    expiresIn: 300,
  }])
  assert.deepEqual(objectInfoCalls, [{
    bucket: "etl-source-files",
    objectPath,
  }])
  assert.equal(rpcCalls[1].args.p_uploaded_at, storageCreatedAt)
  assert.match(fetchCalls[0].url, /\/incoming\/v1\/[0-9a-f-]+\/source\.csv\?token=/)
  assert.equal(fetchCalls[0].init.redirect, "error")
  assert.doesNotMatch(JSON.stringify(body), /do-not-log|supabase\.co/)
})

test("does not stream unowned, expired, invalid-status, or already-running intents", async () => {
  reset()
  beginResult.data = { ok: false, code: "intent_not_found" }
  let response = await POST(makeRequest(), context())
  assert.equal(response.status, 404)
  assert.equal(signedUrlCalls.length, 0)

  reset()
  beginResult.data = { ok: false, code: "intent_expired" }
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 410)

  reset()
  beginResult.data = { ok: false, code: "intent_status_invalid", status: "failed" }
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 409)

  reset()
  beginResult.data = { ok: false, code: "verification_in_progress" }
  response = await POST(makeRequest(), context())
  assert.equal(response.status, 409)
  assert.equal(signedUrlCalls.length, 0)
})

test("returns a previously verified result idempotently without another Storage read", async () => {
  reset()
  beginResult.data = {
    ok: true,
    already_verified: true,
    upload_id: uploadId,
    status: "verified",
    source_sha256: "a".repeat(64),
    actual_size_bytes: 64,
    expected_rows: 3,
    expected_batches: 1,
    verified_at: "2026-12-02T04:00:00.000Z",
  }

  const response = await POST(makeRequest(), context())
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.already_verified, true)
  assert.equal(body.source_sha256, "a".repeat(64))
  assert.equal(signedUrlCalls.length, 0)
  assert.equal(fetchCalls.length, 0)
  assert.deepEqual(rpcCalls.map(({ name }) => name), ["etl_begin_upload_verification"])
})

test("supports Replace uploads through the same server-side verification path", async () => {
  reset()
  beginResult.data.method = "replace"
  const response = await POST(makeRequest(), context())
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(body.status, "verified")
  assert.equal(rpcCalls.at(-1).name, "etl_complete_upload_verification")
})

test("marks malformed CSV failed and releases a lease after an interrupted fetch", async () => {
  reset()
  sourceBytes = Buffer.from("accident_id,city\nA-1\n", "utf8")
  beginResult = validLease()
  beginResult.data.declared_size_bytes = sourceBytes.length
  let response = await POST(makeRequest(), context())
  let body = await response.json()
  assert.equal(response.status, 422)
  assert.equal(body.code, "column_count_mismatch")
  assert.equal(body.status, "failed")
  assert.equal(rpcCalls.at(-1).name, "etl_fail_upload_verification")

  reset()
  fetchFailure = new Error("transport failure with secret token")
  const logged = []
  const originalError = console.error
  console.error = (...args) => logged.push(args)
  try {
    response = await POST(makeRequest(), context())
  } finally {
    console.error = originalError
  }
  body = await response.json()
  assert.equal(response.status, 502)
  assert.equal(body.status, "retryable")
  assert.equal(rpcCalls.at(-1).name, "etl_release_upload_verification")
  assert.doesNotMatch(JSON.stringify(body), /secret token|supabase\.co/)
  assert.doesNotMatch(JSON.stringify(logged), /do-not-log|secret token|supabase\.co/)
})

test("releases a missing object for retry and marks metadata mismatches as failed", async () => {
  reset()
  fetchResponse = new Response("not found", { status: 404 })
  let response = await POST(makeRequest(), context())
  let body = await response.json()
  assert.equal(response.status, 404)
  assert.equal(body.code, "source_file_not_found")
  assert.equal(body.status, "retryable")
  assert.equal(rpcCalls.at(-1).name, "etl_release_upload_verification")

  reset()
  fetchResponse = new Response(sourceBytes, {
    headers: { "content-type": "text/plain" },
  })
  response = await POST(makeRequest(), context())
  body = await response.json()
  assert.equal(response.status, 422)
  assert.equal(body.code, "source_content_type_mismatch")
  assert.equal(rpcCalls.at(-1).name, "etl_fail_upload_verification")

  reset()
  beginResult = validLease()
  beginResult.data.declared_size_bytes += 1
  response = await POST(makeRequest(), context())
  body = await response.json()
  assert.equal(response.status, 422)
  assert.equal(body.code, "source_size_mismatch")
  assert.equal(rpcCalls.at(-1).name, "etl_fail_upload_verification")
})

test("uses Storage object creation time for uploaded_at and retries when metadata is unavailable", async () => {
  reset()
  objectInfoResult = {
    data: null,
    error: { statusCode: "503" },
  }

  const response = await POST(makeRequest(), context())
  const body = await response.json()

  assert.equal(response.status, 502)
  assert.equal(body.code, "storage_object_metadata_unavailable")
  assert.equal(body.status, "retryable")
  assert.equal(fetchCalls.length, 0)
  assert.equal(rpcCalls.at(-1).name, "etl_release_upload_verification")
})

test("verification RPC migration uses a postgres-owned service-role-only boundary", () => {
  const migration = fs.readFileSync(path.join(
    root,
    "supabase",
    "migrations",
    "20261202043000_add_upload_verification_rpcs.sql",
  ), "utf8")

  for (const [name, signature] of [
    ["etl_begin_upload_verification", "uuid, uuid"],
    ["etl_complete_upload_verification", "uuid, uuid, uuid, timestamptz, bigint, text, text, bigint, integer"],
    ["etl_renew_upload_verification", "uuid, uuid, uuid"],
    ["etl_release_upload_verification", "uuid, uuid, uuid"],
    ["etl_fail_upload_verification", "uuid, uuid, uuid, text"],
  ]) {
    assert.match(migration, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(`))
    assert.match(migration, new RegExp(
      `ALTER FUNCTION public\\.${name}\\([\\s\\S]*?OWNER TO postgres`,
      "i",
    ))
    assert.match(migration, /SECURITY DEFINER/i)
    assert.match(migration, /SET search_path = pg_catalog/i)
    assert.match(migration, new RegExp(
      `REVOKE ALL ON FUNCTION public\\.${name}\\(\\s*${signature.replaceAll(", ", ",\\s*")}\\s*\\)[\\s\\S]*?FROM PUBLIC, anon, authenticated, service_role`,
      "i",
    ))
    assert.match(migration, new RegExp(
      `GRANT EXECUTE ON FUNCTION public\\.${name}\\([\\s\\S]*?TO service_role`,
      "i",
    ))
  }

  assert.match(migration, /FOR UPDATE/i)
  assert.match(migration, /verification_lease_expires_at/)
  const failRpc = migration.slice(
    migration.indexOf("CREATE OR REPLACE FUNCTION public.etl_fail_upload_verification("),
    migration.indexOf("ALTER FUNCTION public.etl_begin_upload_verification("),
  )
  assert.match(failRpc, /verification_lease_expires_at IS NULL/i)
  assert.match(failRpc, /verification_lease_expires_at <= v_now/i)
  const completeRpc = migration.slice(
    migration.indexOf("CREATE OR REPLACE FUNCTION public.etl_complete_upload_verification("),
    migration.indexOf("CREATE OR REPLACE FUNCTION public.etl_renew_upload_verification("),
  )
  assert.match(completeRpc, /uploaded_at = p_uploaded_at/i)
  assert.match(completeRpc, /p_expected_rows > 1073741823500/i)
  assert.match(migration, /status = 'verified'/i)
  assert.doesNotMatch(migration, /public\.accidents/i)
  assert.doesNotMatch(migration, /GRANT\s+(?:INSERT|UPDATE|DELETE|SELECT)\s+ON\s+TABLE\s+etl_private\.etl_upload_intents/i)
  assert.match(migration, /BEGIN;/)
  assert.match(migration, /COMMIT;/)
})

test("uses a signed Storage stream instead of loading the object with download()", () => {
  const routeSource = fs.readFileSync(routePath, "utf8")
  assert.match(routeSource, /\.info\(lease\.object_path\)/)
  assert.match(routeSource, /p_uploaded_at:\s*uploadedAt/)
  assert.match(routeSource, /createSignedUrl\(lease\.object_path, 300\)/)
  assert.match(routeSource, /fetch\(signed\.data\.signedUrl/)
  assert.doesNotMatch(routeSource, /\.download\s*\(/)
})
