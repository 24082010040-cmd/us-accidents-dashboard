const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const uploadUi = fs.readFileSync(path.join(root, "components", "dashboard", "etl-append-upload.tsx"), "utf8")
const dataManagement = fs.readFileSync(path.join(root, "components", "dashboard", "etl-data-management.tsx"), "utf8")

test("Replace UI uses the shared server upload, verification, mapping, worker, and status flow", () => {
  assert.match(uploadUi, /export function EtlReplaceUpload\([\s\S]*?method="replace"/)
  assert.match(uploadUi, /method,\s*originalFileName: file\.name/)
  assert.match(uploadUi, /`\/api\/etl\/uploads\/intents\/\$\{uploadId\}\/verify`/)
  assert.match(uploadUi, /`\/api\/etl\/uploads\/intents\/\$\{uploadId\}\/job`/)
  assert.match(uploadUi, /`\/api\/etl\/jobs\/\$\{jobId\}\/mapping`/)
  assert.match(uploadUi, /`\/api\/etl\/jobs\/\$\{currentJobId\}\/status`/)
  assert.match(uploadUi, /methodTitle\} job ready for review/)
  assert.match(uploadUi, /method === "append"[\s\S]*?`\/api\/etl\/append\/jobs/)
})

test("Replace remains separate from Append resume and Manual Input remains available", () => {
  assert.match(uploadUi, /method === "append" && !uploadId && !jobId && step === "select"/)
  assert.match(dataManagement, /<EtlReplaceUpload onStageChange=\{setReplaceStageIndex\} \/>/)
  assert.match(dataManagement, /id: "manual",\s*title: "Manual Input"/)
  assert.match(dataManagement, /<ManualEntryPanel[\s\S]*?onSubmit=\{submitManualInput\}/)
})
