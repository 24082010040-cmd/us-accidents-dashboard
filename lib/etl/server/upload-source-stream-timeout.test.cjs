const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "server-only") return {}
  return originalLoad.call(this, request, parent, isMain)
}
const sourcePath = path.join(__dirname, "upload-source-stream.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const filename = path.join(__dirname, "upload-source-stream-timeout-under-test.cjs")
const sourceModule = new Module(filename, module)
sourceModule.filename = filename
sourceModule.paths = Module._nodeModulePaths(__dirname)
sourceModule._compile(output, filename)
Module._load = originalLoad
const { openUploadSourceStream } = sourceModule.exports

const uploadId = "123e4567-e89b-12d3-a456-426614174001"
const source = {
  uploadId,
  bucketId: "etl-source-files",
  objectPath: `incoming/v1/${uploadId}/source.csv`,
  contentType: "text/csv",
}

function abortingFetch() {
  return (_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
  })
}

test("aborts a stalled signed URL request", async () => {
  const controller = new AbortController()
  const file = {
    fetch: abortingFetch(),
    createSignedUrl(path, expiresIn) {
      assert.equal(path, source.objectPath)
      assert.equal(expiresIn, 300)
      return this.fetch("https://supabase.example/storage/v1/object/sign", { method: "POST" })
    },
  }
  const admin = { storage: { from: () => file } }
  const pending = openUploadSourceStream(admin, source, { signal: controller.signal })
  setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), 10)
  await assert.rejects(pending, (error) => error.code === "storage_signed_download_failed")
})

test("aborts a stalled private Storage download", async (t) => {
  const previousUrl = process.env.SUPABASE_URL
  process.env.SUPABASE_URL = "https://supabase.example/"
  t.after(() => {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL
    else process.env.SUPABASE_URL = previousUrl
  })
  t.mock.method(global, "fetch", abortingFetch())
  const file = {
    fetch: async () => { throw new Error("Unexpected signed URL request") },
    async createSignedUrl() {
      return {
        data: {
          signedUrl: `https://supabase.example/storage/v1/object/sign/${source.bucketId}/${source.objectPath}?token=test-token`,
        },
        error: null,
      }
    },
  }
  const controller = new AbortController()
  const pending = openUploadSourceStream({ storage: { from: () => file } }, source, { signal: controller.signal })
  setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), 10)
  await assert.rejects(pending, (error) => error.code === "source_stream_unavailable")
})
