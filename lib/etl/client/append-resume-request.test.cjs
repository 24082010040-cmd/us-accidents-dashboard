const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const sourcePath = path.join(__dirname, "append-resume-request.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const filename = path.join(__dirname, "append-resume-request-under-test.cjs")
const requestModule = new Module(filename, module)
requestModule.filename = filename
requestModule.paths = Module._nodeModulePaths(__dirname)
requestModule._compile(output, filename)
const { requestAppendResumeJson } = requestModule.exports

test("returns the existing-job mapping response on success", async (t) => {
  t.mock.method(global, "fetch", async () => Response.json({ job_id: "job-1", mapping: [] }))
  const response = await requestAppendResumeJson("/api/etl/jobs/job-1/resume", { method: "POST" })
  assert.deepEqual(response, { job_id: "job-1", mapping: [] })
})

test("reports an HTTP error without leaving the request pending", async (t) => {
  t.mock.method(global, "fetch", async () => Response.json({ error: "Job is not created." }, { status: 409 }))
  await assert.rejects(
    requestAppendResumeJson("/api/etl/jobs/job-1/resume", { method: "POST" }),
    /Unable to resume the existing Append job: Job is not created\./,
  )
})

test("aborts a stalled resume request and reports a clear timeout", async (t) => {
  t.mock.method(global, "fetch", (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
  }))
  await assert.rejects(
    requestAppendResumeJson("/api/etl/jobs/job-1/resume", { method: "POST" }, 20),
    /Loading CSV headers timed out after 1 seconds/,
  )
})
