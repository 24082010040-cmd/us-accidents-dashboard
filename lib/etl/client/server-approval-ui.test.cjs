const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const root = path.resolve(__dirname, "..", "..", "..")
const helperPath = path.join(root, "lib", "etl", "client", "server-approval.ts")
const helperOutput = ts.transpileModule(fs.readFileSync(helperPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const helperModule = new Module(path.join(__dirname, "server-approval-under-test.cjs"), module)
helperModule.filename = path.join(__dirname, "server-approval-under-test.cjs")
helperModule.paths = Module._nodeModulePaths(__dirname)
helperModule._compile(helperOutput, helperModule.filename)
const { approveServerEtlJob } = helperModule.exports

const jobId = "123e4567-e89b-42d3-a456-426614174002"
function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test("uploads without warnings submit approval with acknowledgment false", async () => {
  let call
  const result = await approveServerEtlJob(jobId, false, async (url, init) => {
    call = { url, init }
    return response({ job_id: jobId, method: "append", status: "ready", approved_at: "2026-12-03T00:00:00Z", warnings_acknowledged: false })
  })
  assert.equal(result.status, "ready")
  assert.equal(call.url, `/api/etl/jobs/${jobId}/approve`)
  assert.deepEqual(JSON.parse(call.init.body), { acknowledge_warnings: false })
})

test("Replace and Manual approval can submit explicit warning acknowledgment", async () => {
  for (const method of ["replace", "manual"]) {
    let call
    const result = await approveServerEtlJob(jobId, true, async (_url, init) => {
      call = init
      return response({ job_id: jobId, method, status: "ready", approved_at: "2026-12-03T00:00:00Z", warnings_acknowledged: true })
    })
    assert.equal(result.warningsAcknowledged, true)
    assert.deepEqual(JSON.parse(call.body), { acknowledge_warnings: true })
  }
})

test("surfaces the server acknowledgment-required message without changing job status", async () => {
  await assert.rejects(
    approveServerEtlJob(jobId, false, async () => response({ error: "Acknowledge the job warnings before approval.", code: "warning_acknowledgment_required" }, 422)),
    /Acknowledge the job warnings before approval\./,
  )
})

test("surfaces API failures and rejects malformed success metadata", async () => {
  await assert.rejects(
    approveServerEtlJob(jobId, false, async () => response({ error: "Database unavailable." }, 502)),
    /Database unavailable\./,
  )
  await assert.rejects(
    approveServerEtlJob(jobId, false, async () => response({ job_id: jobId, status: "review_required" })),
    /unexpected job details/i,
  )
})

test("Append, Replace, and Manual UI expose server approval only from review-required results", () => {
  const uploadUi = fs.readFileSync(path.join(root, "components", "dashboard", "etl-append-upload.tsx"), "utf8")
  const manualUi = fs.readFileSync(path.join(root, "components", "dashboard", "etl-data-management.tsx"), "utf8")
  assert.ok(uploadUi.includes("approveServerEtlJob(jobId, approvalAcknowledged)"))
  assert.ok(uploadUi.includes('step === "review_required"'))
  assert.ok(uploadUi.includes('jobStatus === "review_required"'))
  assert.ok(uploadUi.includes('"Approve server job"'))
  assert.match(uploadUi, /return <EtlUploadPipeline method="append"/)
  assert.match(uploadUi, /return <EtlUploadPipeline method="replace"/)
  assert.match(uploadUi, /approvalActiveRef/)
  assert.match(uploadUi, /acknowledge_warnings|approvalAcknowledged/)
  assert.ok(uploadUi.includes("reviewCounts.warningRows === null || reviewCounts.warningRows > 0"))
  assert.ok(uploadUi.includes("reviewCounts.warningRows > 0 && !approvalAcknowledged"))
  assert.ok(manualUi.includes("approveServerEtlJob(manualResult.jobId, manualApprovalAcknowledged)"))
  assert.ok(manualUi.includes('manualResult.status !== "review_required"'))
  assert.ok(manualUi.includes("manualApprovalActive.current"))
  assert.ok(manualUi.includes("result.warningRows > 0 && !approvalAcknowledged"))
  assert.ok(manualUi.includes("onApproveReview"))
})
