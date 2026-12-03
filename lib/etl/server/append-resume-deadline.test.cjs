const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const sourcePath = path.join(__dirname, "append-resume-deadline.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const filename = path.join(__dirname, "append-resume-deadline-under-test.cjs")
const deadlineModule = new Module(filename, module)
deadlineModule.filename = filename
deadlineModule.paths = Module._nodeModulePaths(__dirname)
deadlineModule._compile(output, filename)
const { createAppendResumeDeadline } = deadlineModule.exports

test("aborts an in-flight RPC at the server deadline", async () => {
  const request = new AbortController()
  const deadline = createAppendResumeDeadline(request.signal, 10)
  const rpcPromise = new Promise((_resolve, reject) => {
    deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason), { once: true })
  })
  await assert.rejects(rpcPromise, { name: "TimeoutError" })
  assert.equal(deadline.timedOut, true)
  deadline.dispose()
})
