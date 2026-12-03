const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const validationPath = path.join(__dirname, "upload-intent-validation.ts")
const validationOutput = ts.transpileModule(fs.readFileSync(validationPath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText
const validationModule = new Module(
  path.join(__dirname, "upload-intent-validation-under-test.cjs"),
  module,
)
validationModule.filename = path.join(__dirname, "upload-intent-validation-under-test.cjs")
validationModule.paths = Module._nodeModulePaths(__dirname)
validationModule._compile(validationOutput, validationModule.filename)

const {
  UPLOAD_INTENT_MAX_BODY_BYTES,
  UPLOAD_INTENT_MAX_FILE_BYTES,
  UploadIntentRequestError,
  readUploadIntentJson,
  validateUploadIntentRequest,
} = validationModule.exports

const validInput = (overrides = {}) => ({
  requestKey: "abf40d16-11a1-4d35-ae1d-37875c99ce01",
  method: "append",
  originalFileName: "accidents.csv",
  declaredSizeBytes: 1234,
  contentType: "text/csv",
  ...overrides,
})

test("validates Append and Replace upload methods", () => {
  assert.equal(validateUploadIntentRequest(validInput({ method: "append" })).ok, true)
  assert.equal(validateUploadIntentRequest(validInput({ method: "replace" })).ok, true)
  assert.equal(validateUploadIntentRequest(validInput({ method: "manual" })).ok, false)
})

test("validates positive file size and the 5 GiB maximum", () => {
  assert.equal(validateUploadIntentRequest(validInput({
    declaredSizeBytes: 1,
  })).ok, true)
  assert.equal(validateUploadIntentRequest(validInput({
    declaredSizeBytes: UPLOAD_INTENT_MAX_FILE_BYTES,
  })).ok, true)
  for (const declaredSizeBytes of [0, -1, 1.5, UPLOAD_INTENT_MAX_FILE_BYTES + 1]) {
    assert.equal(validateUploadIntentRequest(validInput({ declaredSizeBytes })).ok, false)
  }
})

test("rejects empty or unsafe filenames and unsupported content types", () => {
  for (const originalFileName of ["", "  ", "../accidents.csv", "bad\u0000.csv"]) {
    assert.equal(validateUploadIntentRequest(validInput({ originalFileName })).ok, false)
  }
  assert.equal(validateUploadIntentRequest(validInput({
    contentType: "application/pdf",
  })).ok, false)
  assert.equal(validateUploadIntentRequest(validInput({
    originalFileName: " accidents.csv ",
    contentType: "TEXT/CSV; charset=utf-8",
  })).ok, true)
})

test("rejects request-supplied requested_by and other unexpected fields", () => {
  assert.equal(validateUploadIntentRequest(validInput({
    requested_by: "attacker-controlled",
  })).ok, false)
})

test("reads only bounded JSON bodies and requires JSON content type", async () => {
  const tooLarge = new Request("https://dashboard.example/api/etl/uploads/intents", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(UPLOAD_INTENT_MAX_BODY_BYTES + 1),
    },
    body: "{}",
  })
  await assert.rejects(
    readUploadIntentJson(tooLarge),
    (error) => error instanceof UploadIntentRequestError && error.status === 413,
  )

  const wrongContentType = new Request("https://dashboard.example/api/etl/uploads/intents", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "{}",
  })
  await assert.rejects(
    readUploadIntentJson(wrongContentType),
    (error) => error instanceof UploadIntentRequestError && error.status === 415,
  )
})

let adminUser
let authorizationError
let originAllowed
let events
let adminClientCalls
let rpcCalls
let rpcResult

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
    adminClientCalls += 1
    return {
      async rpc(name, args) {
        rpcCalls.push({ name, args })
        return rpcResult
      },
    }
  },
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/etl/server/append-api") return appendApiStub
  if (request === "@/lib/etl/server/authorization") return authorizationStub
  if (request === "@/lib/etl/server/supabase-admin") return adminClientStub
  if (request === "@/lib/etl/server/upload-intent-validation") {
    return validationModule.exports
  }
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
  "route.ts",
)
const routeOutput = ts.transpileModule(fs.readFileSync(routePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const routeModule = new Module(path.join(__dirname, "upload-intent-route-under-test.cjs"), module)
routeModule.filename = path.join(__dirname, "upload-intent-route-under-test.cjs")
routeModule.paths = Module._nodeModulePaths(__dirname)
routeModule._compile(routeOutput, routeModule.filename)
Module._load = originalLoad

const { POST } = routeModule.exports

function reset() {
  adminUser = { id: "123e4567-e89b-12d3-a456-426614174000" }
  authorizationError = null
  originAllowed = true
  events = []
  adminClientCalls = 0
  rpcCalls = []
  rpcResult = {
    data: {
      ok: true,
      upload_id: "123e4567-e89b-12d3-a456-426614174001",
      object_path: "incoming/v1/123e4567-e89b-12d3-a456-426614174001/source.csv",
      status: "pending",
      expires_at: "2026-12-03T00:00:00.000Z",
      replayed: false,
    },
    error: null,
  }
}

function makeRequest(body = validInput()) {
  return new Request("https://dashboard.example/api/etl/uploads/intents", {
    method: "POST",
    headers: {
      origin: "https://dashboard.example",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

test("admin authorization is required before creating the admin client", async () => {
  reset()
  authorizationError = new EtlAuthorizationError(403, "ETL administrator access is required.")

  const response = await POST(makeRequest())
  assert.equal(response.status, 403)
  assert.equal(adminClientCalls, 0)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("same-origin validation happens before the admin client is created", async () => {
  reset()
  originAllowed = false

  const response = await POST(makeRequest())
  assert.equal(response.status, 403)
  assert.equal(adminClientCalls, 0)
  assert.deepEqual(events, ["requireEtlAdmin"])
})

test("creates an intent using the authenticated admin identity and no-store response", async () => {
  reset()
  const response = await POST(makeRequest())
  const body = await response.json()

  assert.equal(response.status, 201)
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(events, ["requireEtlAdmin", "getSupabaseAdminClient"])
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].name, "etl_create_upload_intent")
  assert.equal(rpcCalls[0].args.p_requested_by, adminUser.id)
  assert.equal(rpcCalls[0].args.p_method, "append")
  assert.equal(body.upload_id, rpcResult.data.upload_id)
  assert.equal(body.object_path, rpcResult.data.object_path)
  assert.equal(body.status, "pending")
  assert.equal("service_role_key" in body, false)
})

test("returns an idempotent replay with HTTP 200", async () => {
  reset()
  rpcResult.data.replayed = true

  const response = await POST(makeRequest())
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.replayed, true)
})

test("returns conflict when a request key is reused with different metadata", async () => {
  reset()
  rpcResult.data = { ok: false, code: "request_key_conflict" }

  const response = await POST(makeRequest())
  const body = await response.json()
  assert.equal(response.status, 409)
  assert.equal(body.code, "request_key_conflict")
})

test("does not create an intent for invalid input or body-supplied identity", async () => {
  reset()
  const invalidMethod = await POST(makeRequest(validInput({ method: "manual" })))
  assert.equal(invalidMethod.status, 422)

  const suppliedIdentity = await POST(makeRequest(validInput({
    requested_by: "123e4567-e89b-12d3-a456-426614174999",
  })))
  assert.equal(suppliedIdentity.status, 422)
  assert.equal(adminClientCalls, 0)
})

test("migration secures the RPC and keeps intent table access RPC-only", () => {
  const root = path.resolve(__dirname, "..", "..", "..")
  const rpcMigration = fs.readFileSync(path.join(
    root,
    "supabase",
    "migrations",
    "20261202010141_create_etl_upload_intent_rpc.sql",
  ), "utf8")
  const tableMigration = fs.readFileSync(path.join(
    root,
    "supabase",
    "migrations",
    "20261202004321_create_etl_upload_intents.sql",
  ), "utf8")

  assert.match(rpcMigration, /CREATE OR REPLACE FUNCTION public\.etl_create_upload_intent\(/)
  assert.match(rpcMigration, /SECURITY DEFINER/i)
  assert.match(rpcMigration, /SET search_path = pg_catalog/i)
  assert.match(rpcMigration, /ALTER FUNCTION public\.etl_create_upload_intent[\s\S]*?OWNER TO postgres/i)
  assert.match(rpcMigration, /REVOKE ALL ON FUNCTION public\.etl_create_upload_intent[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(rpcMigration, /GRANT EXECUTE ON FUNCTION public\.etl_create_upload_intent[\s\S]*?TO service_role/i)
  assert.match(rpcMigration, /ON CONFLICT ON CONSTRAINT etl_upload_intents_request_key_uq\s+DO NOTHING/i)
  assert.match(rpcMigration, /SELECT i\.\*[\s\S]*?FOR UPDATE/i)
  assert.match(rpcMigration, /v_intent\.method IS DISTINCT FROM p_method/i)
  assert.match(rpcMigration, /v_intent\.original_file_name IS DISTINCT FROM v_original_file_name/i)
  assert.match(rpcMigration, /v_intent\.declared_size_bytes IS DISTINCT FROM p_declared_size_bytes/i)
  assert.match(rpcMigration, /v_intent\.content_type IS DISTINCT FROM v_content_type/i)
  assert.match(rpcMigration, /pg_catalog\.gen_random_uuid\(\)/i)
  assert.match(rpcMigration, /incoming\/v1\/%s\/source\.csv/i)
  assert.match(rpcMigration, /p_declared_size_bytes > 5368709120/i)
  assert.match(rpcMigration, /pg_catalog\.length\(v_original_file_name\) > 255/i)
  assert.match(rpcMigration, /v_content_type NOT IN/i)
  assert.doesNotMatch(rpcMigration, /INSERT INTO etl_private\.etl_jobs/i)
  assert.doesNotMatch(rpcMigration, /UPDATE etl_private\.etl_jobs/i)
  assert.match(tableMigration, /REVOKE ALL ON TABLE etl_private\.etl_upload_intents[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)
  assert.doesNotMatch(tableMigration, /GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)[\s\S]*?etl_upload_intents/i)
})
