const assert = require("node:assert/strict")
const test = require("node:test")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

let runner
test.before(async () => {
  runner = await import(pathToFileURL(path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "scripts",
    "etl-storage-integration.mjs",
  )).href)
})

test("builds the signed TUS endpoint and summarizes response bodies without credentials", () => {
  assert.equal(
    runner.getTusEndpoint("https://project-ref.supabase.co"),
    "https://project-ref.storage.supabase.co/storage/v1/upload/resumable/sign",
  )

  const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature"
  const diagnostic = runner.getTusFailureDiagnostic({
    originalResponse: {
      getStatus: () => 403,
      getHeader: (name) => name === "content-type" ? "application/json; charset=utf-8" : undefined,
      getBody: () => JSON.stringify({
        error: "Unauthorized",
        code: "InvalidJWT",
        message: `token=do-not-log ${secretJwt}`,
        apiKey: "sb_publishable_do-not-log",
        service_role_key: "service-role-do-not-log",
        cookie: "session-cookie-do-not-log",
        signedUrl: "https://storage.example/upload?token=url-token-do-not-log",
      }),
    },
  })
  const formatted = runner.formatTusFailure({
    status: diagnostic.status,
    diagnostic,
  })

  assert.equal(diagnostic.status, 403)
  assert.equal(diagnostic.contentType, "application/json; charset=utf-8")
  assert.match(formatted, /HTTP 403/)
  assert.match(formatted, /InvalidJWT/)
  assert.match(formatted, /Unauthorized/)
  assert.match(formatted, /message=/)
  assert.doesNotMatch(formatted, /do-not-log/)
  assert.doesNotMatch(formatted, /eyJ/)
  assert.ok(diagnostic.bodySnippet.length <= 400)
  assert.doesNotMatch(diagnostic.bodySnippet, /service-role-do-not-log/)
  assert.doesNotMatch(diagnostic.bodySnippet, /session-cookie-do-not-log/)
  assert.doesNotMatch(diagnostic.bodySnippet, /sb_publishable_do-not-log/)
  assert.doesNotMatch(diagnostic.bodySnippet, /url-token-do-not-log/)
})

test("captures safe diagnostics for plain-text and empty responses", () => {
  const plainText = runner.getTusFailureDiagnostic({
    originalResponse: {
      getStatus: () => 400,
      getHeader: () => "text/plain; charset=utf-8",
      getBody: () => "Invalid signature for path; Authorization: Bearer eyJabc.def.ghi",
    },
  })
  assert.equal(plainText.status, 400)
  assert.equal(plainText.contentType, "text/plain; charset=utf-8")
  assert.equal(plainText.code, null)
  assert.match(plainText.bodySnippet, /Invalid signature for path/)
  assert.doesNotMatch(plainText.bodySnippet, /eyJabc/)
  assert.doesNotMatch(plainText.bodySnippet, /Bearer eyJ/)
  assert.ok(plainText.bodySnippet.length <= 400)

  const empty = runner.getTusFailureDiagnostic({
    originalResponse: {
      getStatus: () => 400,
      getHeader: () => "text/plain",
      getBody: () => "",
    },
  })
  assert.equal(empty.status, 400)
  assert.equal(empty.contentType, "text/plain")
  assert.equal(empty.bodySnippet, "")
  assert.equal(empty.message, null)
})

test("formats local API diagnostics without exposing credential values", () => {
  const secret = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature"
  const message = runner.formatLocalApiFailure(502, {
    diagnostic: {
      stage: "inspection_rpc",
      upstream_status: 503,
      code: "PGRST202",
      message: `RPC failed; authorization=Bearer ${secret}; service_role_key=do-not-log`,
    },
    error: "This untrusted field must not be printed.",
  })

  assert.match(message, /HTTP 502/)
  assert.match(message, /stage=inspection_rpc/)
  assert.match(message, /upstream_status=503/)
  assert.match(message, /code=PGRST202/)
  assert.match(message, /RPC failed/)
  assert.doesNotMatch(message, /do-not-log|eyJhbGci|untrusted field/)
  assert.equal(
    runner.formatLocalApiFailure(502, { error: "opaque error" }),
    "Local ETL endpoint returned HTTP 502.",
  )
})

test("accepts a path-specific HTTP 400 rejection but rejects an unexplained bad request", () => {
  const pathRejection = {
    status: 400,
    diagnostic: {
      code: "InvalidRequest",
      error: "Bad Request",
      message: "The signed upload path does not match the token.",
    },
  }
  const unrelatedBadRequest = {
    status: 400,
    diagnostic: {
      code: "InvalidRequest",
      error: "Bad Request",
      message: "Missing required parameter.",
    },
  }
  const missingSignature = {
    status: 400,
    diagnostic: {
      code: "InvalidRequest",
      error: "Bad Request",
      message: "The x-signature header is required.",
    },
  }
  const genericAccessDenied = {
    status: 403,
    diagnostic: {
      code: "AccessDenied",
      error: "Forbidden",
      message: "Access denied.",
    },
  }

  assert.equal(runner.isPathOverrideRejection(pathRejection), true)
  assert.equal(runner.isPathOverrideRejection(unrelatedBadRequest), false)
  assert.equal(runner.isPathOverrideRejection(missingSignature), false)
  assert.equal(runner.isPathOverrideRejection(genericAccessDenied), false)
  assert.equal(runner.isPathOverrideRejection({
    status: 500,
    diagnostic: pathRejection.diagnostic,
  }), false)
})
