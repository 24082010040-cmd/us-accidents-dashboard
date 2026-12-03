const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const uploadInstances = []

class FakeTusUpload {
  constructor(file, options) {
    this.file = file
    this.options = options
    this.calls = []
    uploadInstances.push(this)
  }

  start() {
    this.calls.push(["start"])
  }

  async abort(shouldTerminate) {
    this.calls.push(["abort", shouldTerminate])
  }
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "tus-js-client") return { Upload: FakeTusUpload }
  return originalLoad.call(this, request, parent, isMain)
}

const sourcePath = path.join(__dirname, "tus-upload.ts")
const source = fs.readFileSync(sourcePath, "utf8")
const output = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const compiledPath = path.join(__dirname, "tus-upload-under-test.cjs")
const compiledModule = new Module(compiledPath, module)
compiledModule.filename = compiledPath
compiledModule.paths = Module._nodeModulePaths(__dirname)
compiledModule._compile(output, compiledPath)
Module._load = originalLoad

const {
  ETL_SOURCE_BUCKET,
  TUS_CHUNK_SIZE,
  TUS_RETRY_DELAYS,
  createTusCsvUpload,
  getSupabaseTusEndpoint,
} = compiledModule.exports

const authorization = {
  upload_id: "123e4567-e89b-12d3-a456-426614174001",
  token: "signed-bearer-token",
  bucket_name: "etl-source-files",
  object_name: "incoming/v1/123e4567-e89b-12d3-a456-426614174001/source.csv",
  content_type: "text/csv",
  declared_size_bytes: 5,
  expires_at: "2026-12-03T00:00:00.000Z",
}

function makeFile() {
  return new Blob(["12345"], { type: "text/csv" })
}

function configurePublicEnvironment() {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://project-ref.supabase.co"
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "publishable-key-for-test"
}

test("uses the direct Supabase Storage hostname", () => {
  assert.equal(
    getSupabaseTusEndpoint("https://project-ref.supabase.co"),
    "https://project-ref.storage.supabase.co/storage/v1/upload/resumable/sign",
  )
  assert.throws(() => getSupabaseTusEndpoint("http://project-ref.supabase.co"))
  assert.throws(() => getSupabaseTusEndpoint("https://custom.example.com"))
})

test("configures signed TUS upload without upsert or persistent token storage", () => {
  configurePublicEnvironment()
  uploadInstances.length = 0
  createTusCsvUpload(makeFile(), authorization)

  const options = uploadInstances[0].options
  assert.equal(options.endpoint, getSupabaseTusEndpoint(process.env.NEXT_PUBLIC_SUPABASE_URL))
  assert.equal(options.headers["x-signature"], authorization.token)
  assert.equal(options.headers.apikey, "publishable-key-for-test")
  assert.equal(options.headers["x-upsert"], "false")
  assert.equal("authorization" in options.headers, false)
  assert.equal(options.chunkSize, 6 * 1024 * 1024)
  assert.deepEqual(options.retryDelays, [0, 3_000, 5_000, 10_000, 20_000])
  assert.equal(options.metadata.bucketName, ETL_SOURCE_BUCKET)
  assert.equal(options.metadata.objectName, authorization.object_name)
  assert.equal(options.metadata.contentType, authorization.content_type)
  assert.equal(options.storeFingerprintForResuming, false)
  assert.equal(options.removeFingerprintOnSuccess, true)
})

test("rejects mismatched file size and any path outside the signed intent", () => {
  configurePublicEnvironment()
  assert.throws(() => createTusCsvUpload(new Blob(["longer"]), authorization))
  assert.throws(() => createTusCsvUpload(makeFile(), {
    ...authorization,
    object_name: "another-intent/source.csv",
  }))
})

test("reports progress, pauses, resumes, and cancels the TUS upload", async () => {
  configurePublicEnvironment()
  uploadInstances.length = 0
  const progress = []
  const states = []
  const controller = createTusCsvUpload(makeFile(), authorization, {
    onProgress: (sent, total) => progress.push([sent, total]),
    onStateChange: (state) => states.push(state),
  })
  const upload = uploadInstances[0]

  controller.start()
  upload.options.onProgress(2, 5)
  await controller.pause()
  controller.resume()
  await controller.cancel()

  assert.deepEqual(progress, [[2, 5]])
  assert.deepEqual(states, ["uploading", "paused", "uploading", "cancelled"])
  assert.deepEqual(upload.calls, [
    ["start"],
    ["abort", false],
    ["start"],
    ["abort", true],
  ])
})

test("handles completion and sanitized upload errors without logging secrets", () => {
  configurePublicEnvironment()
  uploadInstances.length = 0
  let completed = 0
  let reportedError
  const states = []
  const originalLog = console.log
  const originalError = console.error
  const logged = []
  console.log = (...args) => logged.push(args)
  console.error = (...args) => logged.push(args)

  try {
    const controller = createTusCsvUpload(makeFile(), authorization, {
      onComplete: () => completed++,
      onError: (error) => { reportedError = error },
      onStateChange: (state) => states.push(state),
    })
    const upload = uploadInstances[0]

    controller.start()
    upload.options.onSuccess()
    assert.equal(completed, 1)
    assert.equal(states.at(-1), "completed")

    upload.options.onError(new Error("signed-bearer-token must not leak"))
    assert.equal(states.at(-1), "completed")
    assert.equal(reportedError, undefined)

    const interruptedController = createTusCsvUpload(makeFile(), authorization, {
      onError: (error) => { reportedError = error },
      onStateChange: (state) => states.push(state),
    })
    const interruptedUpload = uploadInstances[1]
    interruptedController.start()
    const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature"
    interruptedUpload.options.onError({
      originalResponse: {
        getStatus: () => 403,
        getBody: () => JSON.stringify({
          error: "Unauthorized",
          code: "InvalidJWT",
          message: `token=do-not-log ${secretJwt}`,
          apiKey: "sb_publishable_do-not-log",
        }),
      },
    })
    assert.equal(states.at(-1), "error")
    assert.match(reportedError.message, /HTTP 403/)
    assert.match(reportedError.message, /Unauthorized/)
    assert.match(reportedError.message, /InvalidJWT/)
    assert.doesNotMatch(reportedError.message, /signed-bearer-token/)
    assert.doesNotMatch(reportedError.message, /do-not-log/)
    assert.doesNotMatch(reportedError.message, /eyJ/)
    interruptedController.resume()
    assert.equal(states.at(-1), "uploading")
    assert.deepEqual(interruptedUpload.calls, [["start"], ["start"]])

    const shouldRetry = interruptedUpload.options.onShouldRetry
    assert.equal(shouldRetry({ originalResponse: { getStatus: () => 409 } }), false)
    assert.equal(shouldRetry({ originalResponse: { getStatus: () => 403 } }), false)
    assert.equal(shouldRetry({ originalResponse: { getStatus: () => 429 } }), true)
    assert.equal(shouldRetry({ originalResponse: null }), true)
    assert.deepEqual(TUS_RETRY_DELAYS, [0, 3_000, 5_000, 10_000, 20_000])
    assert.equal(TUS_CHUNK_SIZE, 6 * 1024 * 1024)
  } finally {
    console.log = originalLog
    console.error = originalError
  }

  assert.deepEqual(logged, [])
})
