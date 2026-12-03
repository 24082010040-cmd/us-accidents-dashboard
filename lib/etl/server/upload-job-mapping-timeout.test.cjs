const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const originalLoad = Module._load
const parserPath = path.join(__dirname, "..", "..", "csv-stream-parser.ts")
const parserOutput = ts.transpileModule(fs.readFileSync(parserPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const parserFilename = path.join(__dirname, "csv-stream-parser-timeout-under-test.cjs")
const parserModule = new Module(parserFilename, module)
parserModule.filename = parserFilename
parserModule.paths = Module._nodeModulePaths(__dirname)
parserModule._compile(parserOutput, parserFilename)

Module._load = function (request, parent, isMain) {
  if (request === "server-only") return {}
  if (request === "@/lib/csv-stream-parser") return parserModule.exports
  if (request === "@/lib/etl/server/stream-mapping-validation") {
    return { StreamingMappingValidationError: class StreamingMappingValidationError extends Error {} }
  }
  return originalLoad.call(this, request, parent, isMain)
}
const helperPath = path.join(__dirname, "upload-job-mapping.ts")
const helperOutput = ts.transpileModule(fs.readFileSync(helperPath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const helperFilename = path.join(__dirname, "upload-job-mapping-timeout-under-test.cjs")
const helperModule = new Module(helperFilename, module)
helperModule.filename = helperFilename
helperModule.paths = Module._nodeModulePaths(__dirname)
helperModule._compile(helperOutput, helperFilename)
Module._load = originalLoad
const { readCsvHeaders } = helperModule.exports

test("aborts a stalled CSV header read and cancels the source reader", async () => {
  let sourceCancelled = false
  const source = new ReadableStream({
    pull() {},
    cancel() { sourceCancelled = true },
  })
  const controller = new AbortController()
  const pending = readCsvHeaders(source, controller.signal)
  setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), 10)
  await assert.rejects(pending)
  assert.equal(sourceCancelled, true)
})
