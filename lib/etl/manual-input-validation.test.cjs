const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const validationPath = path.resolve(__dirname, "manual-input-validation.ts")

function loadTypeScript(filePath, name) {
  const output = ts.transpileModule(fs.readFileSync(filePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const compiledPath = path.join(__dirname, `${name}-under-test.cjs`)
  const loaded = new Module(compiledPath, module)
  loaded.filename = compiledPath
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(output, compiledPath)
  return loaded.exports
}

const manualValidation = loadTypeScript(validationPath, "manual-input-validation")

function validInput(overrides = {}) {
  return {
    accident_id: "manual-test-1",
    start_time: "2020-02-29T12:34:56",
    end_time: "2020-02-29T13:04:56",
    state: "CA",
    city: "Los Angeles",
    start_lat: "34.05",
    start_lng: "-118.24",
    severity: "2",
    weather_condition: "Clear",
    temperature: "70.5",
    wind_speed: "5.25",
    pressure: "1012",
    visibility: "10",
    precipitation: "0.1",
    ...overrides,
  }
}

test("accepts all 14 manual input fields and normalizes second-precision timestamps and numbers", () => {
  const result = manualValidation.validateManualInput(validInput())
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(result.input), [
    "accident_id", "start_time", "end_time", "state", "city", "start_lat", "start_lng",
    "severity", "weather_condition", "temperature", "wind_speed", "pressure", "visibility", "precipitation",
  ])
  assert.equal(result.input.start_time, "2020-02-29 12:34:56")
  assert.equal(result.input.end_time, "2020-02-29 13:04:56")
  assert.equal(result.input.start_lat, 34.05)
  assert.equal(result.input.start_lng, -118.24)
  assert.equal(result.input.severity, 2)
  assert.equal(result.input.temperature, 70.5)
  assert.equal("year" in result.input, false)
})

test("accepts microsecond timestamps and rejects an invalid calendar date", () => {
  const valid = manualValidation.validateManualInput(validInput({ start_time: "2020-02-29T12:34:56.123456" }))
  assert.equal(valid.ok, true)
  assert.equal(valid.input.start_time, "2020-02-29 12:34:56.123456")

  const invalid = manualValidation.validateManualInput(validInput({ start_time: "2021-02-29T12:34:56" }))
  assert.equal(invalid.ok, false)
  assert.ok(invalid.issues.some((issue) => issue.field === "start_time"))
})

test("normalizes every blank optional field to null", () => {
  const result = manualValidation.validateManualInput(validInput({
    start_time: "", end_time: "", state: "", city: "", start_lat: "", start_lng: "",
    severity: "", weather_condition: "", temperature: "", wind_speed: "", pressure: "",
    visibility: "", precipitation: "",
  }))
  assert.equal(result.ok, true)
  assert.equal(result.input.accident_id, "manual-test-1")
  for (const field of Object.keys(result.input).filter((field) => field !== "accident_id")) {
    assert.equal(result.input[field], null, `${field} should be NULL`)
  }
})

test("rejects blank accident_id, unsupported year input, invalid numeric values, and incomplete fields", () => {
  const blankId = manualValidation.validateManualInput(validInput({ accident_id: "   " }))
  assert.equal(blankId.ok, false)
  assert.ok(blankId.issues.some((issue) => issue.field === "accident_id"))

  const yearInput = manualValidation.validateManualInput({ ...validInput(), year: "2020" })
  assert.equal(yearInput.ok, false)
  assert.ok(yearInput.issues.some((issue) => !issue.field))

  for (const [field, value] of [["severity", "2.5"], ["start_lat", "91"], ["start_lng", "not-a-number"], ["temperature", "Infinity"]]) {
    const invalid = manualValidation.validateManualInput(validInput({ [field]: value }))
    assert.equal(invalid.ok, false)
    assert.ok(invalid.issues.some((issue) => issue.field === field))
  }

  const incomplete = validInput()
  delete incomplete.precipitation
  const missing = manualValidation.validateManualInput(incomplete)
  assert.equal(missing.ok, false)
  assert.ok(missing.issues.some((issue) => issue.field === "precipitation"))
})

test("rejects end_time earlier than start_time", () => {
  const result = manualValidation.validateManualInput(validInput({
    start_time: "2020-02-29T13:00:00",
    end_time: "2020-02-29T12:59:59",
  }))
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.field === "end_time"))
})
