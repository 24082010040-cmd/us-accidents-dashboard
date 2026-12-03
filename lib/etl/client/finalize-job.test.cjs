const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const root = path.resolve(__dirname, "..", "..", "..")
const helperPath = path.join(root, "lib", "etl", "client", "finalize-job.ts")
const output = ts.transpileModule(fs.readFileSync(helperPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const helper = new Module(path.join(__dirname, "finalize-job-under-test.cjs"), module)
helper.filename = path.join(__dirname, "finalize-job-under-test.cjs")
helper.paths = Module._nodeModulePaths(__dirname)
helper._compile(output, helper.filename)
const { finalizeEtlJob } = helper.exports
const jobId = "123e4567-e89b-42d3-a456-426614174002"
function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test("finalization client posts only on explicit call and validates completed response", async () => {
  let call
  const result = await finalizeEtlJob(jobId, async (url, init) => {
    call = { url, init }
    return response({ job_id: jobId, method: "append", status: "completed", completed_at: "2026-12-03T00:00:00Z", completed_rows: 2, replayed: false })
  })
  assert.equal(call.url, `/api/etl/jobs/${jobId}/finalize`)
  assert.equal(call.init.method, "POST")
  assert.equal(call.init.credentials, "same-origin")
  assert.equal(result.status, "completed")
  assert.equal(result.completedRows, 2)
})

test("finalization client returns idempotent replay metadata and safe API errors", async () => {
  const replayed = await finalizeEtlJob(jobId, async () => response({
    job_id: jobId, method: "manual", status: "completed", completed_at: "2026-12-03T00:00:00Z", completed_rows: 1, replayed: true,
  }))
  assert.equal(replayed.replayed, true)
  await assert.rejects(finalizeEtlJob(jobId, async () => response({
    error: "An accident_id already exists in public.accidents.", code: "duplicate_accident_id",
  }, 409)), /already exists/)
  await assert.rejects(finalizeEtlJob(jobId, async () => response({ error: "Database error." }, 502)), /Database error/)
})

test("Review Existing Job UI exposes Finalize only for ready and never runs it on render", () => {
  const ui = fs.readFileSync(path.join(root, "components", "dashboard", "etl-existing-job-review.tsx"), "utf8")
  assert.ok(!ui.includes("useEffect("))
  assert.ok(ui.includes('review.job.status === "ready"'))
  assert.ok(ui.includes("finalizeEtlJob(review.job.job_id)"))
  assert.ok(ui.includes("finalizationActive.current"))
  assert.ok(ui.includes("Finalizing job…"))
  assert.ok(ui.includes("public.accidents in one transaction"))
})
