const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const root = path.resolve(__dirname, "..", "..", "..")
const helperPath = path.join(root, "lib", "etl", "client", "existing-job-review.ts")
const helperOutput = ts.transpileModule(fs.readFileSync(helperPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const helperModule = new Module(path.join(__dirname, "existing-job-review-under-test.cjs"), module)
helperModule.filename = path.join(__dirname, "existing-job-review-under-test.cjs")
helperModule.paths = Module._nodeModulePaths(__dirname)
helperModule._compile(helperOutput, helperModule.filename)
const { fetchExistingJobReview } = helperModule.exports

const jobId = "123e4567-e89b-42d3-a456-426614174002"
const review = {
  job: { job_id: jobId, method: "append", status: "review_required" },
  batches: [],
  preview: { rows: [], page_size: 10, has_more: false, next_after_record_number: null },
}

test("review client uses a no-store same-origin GET with validated pagination parameters", async () => {
  let call
  await fetchExistingJobReview(jobId, { pageSize: 25, afterRecordNumber: 500 }, async (url, init) => {
    call = { url, init }
    return { ok: true, status: 200, async json() { return review } }
  })
  assert.equal(call.url, `/api/etl/jobs/${jobId}/review?page_size=25&after_record_number=500`)
  assert.equal(call.init.method, "GET")
  assert.equal(call.init.cache, "no-store")
  assert.equal(call.init.credentials, "same-origin")
})

test("review client surfaces safe API errors", async () => {
  await assert.rejects(
    fetchExistingJobReview(jobId, {}, async () => ({
      ok: false, status: 404, async json() { return { error: "ETL job was not found." } },
    })),
    /ETL job was not found\./,
  )
})

test("review UI loads only on submit and gates approval on server status and validation", () => {
  const ui = fs.readFileSync(path.join(root, "components", "dashboard", "etl-existing-job-review.tsx"), "utf8")
  const page = fs.readFileSync(path.join(root, "components", "dashboard", "etl-data-management.tsx"), "utf8")
  assert.ok(ui.includes("onSubmit={submitReview}"))
  assert.ok(!ui.includes("useEffect("))
  assert.ok(ui.includes('review.job.status === "review_required"'))
  assert.ok(ui.includes("review.job.approval_eligible ? ("))
  assert.ok(ui.includes("review.job.warning_rows > 0 && !acknowledgeWarnings"))
  assert.ok(ui.includes("approveServerEtlJob(review.job.job_id, acknowledgeWarnings)"))
  assert.ok(ui.includes("review.preview.has_more"))
  assert.ok(ui.includes("has not been loaded into public.accidents"))
  assert.ok(ui.includes('case "completed"'))
  assert.ok(ui.includes('case "failed"'))
  assert.ok(ui.includes('case "cancelled"'))
  assert.ok(page.includes("<EtlExistingJobReview />"))
})
