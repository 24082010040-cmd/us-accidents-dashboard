const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const serverDirectory = __dirname
const repoRoot = path.resolve(serverDirectory, "..", "..", "..")

function loadTypeScript(filePath, compiledPath, stubs = {}) {
  const output = ts.transpileModule(fs.readFileSync(filePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText
  const loaded = new Module(compiledPath, module)
  loaded.filename = compiledPath
  loaded.paths = Module._nodeModulePaths(path.dirname(filePath))
  const originalLoad = loaded.require.bind(loaded)
  loaded.require = (request) => Object.prototype.hasOwnProperty.call(stubs, request)
    ? stubs[request]
    : originalLoad(request)
  loaded._compile(output, compiledPath)
  return loaded.exports
}

const validation = loadTypeScript(
  path.join(repoRoot, "lib", "etl", "manual-input-validation.ts"),
  path.join(serverDirectory, "manual-validation-under-test.cjs"),
)
const appendValidation = loadTypeScript(
  path.join(serverDirectory, "append-validation.ts"),
  path.join(serverDirectory, "append-validation-under-test.cjs"),
)
const transform = loadTypeScript(
  path.join(serverDirectory, "manual-input-transform.ts"),
  path.join(serverDirectory, "manual-transform-under-test.cjs"),
  {
    "server-only": {},
    "@/lib/etl/server/append-validation": appendValidation,
    "@/lib/etl/manual-input-validation": validation,
  },
)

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

function validatedInput(overrides = {}) {
  const result = validation.validateManualInput(validInput(overrides))
  assert.equal(result.ok, true)
  return result.input
}

test("server derives calendar fields and raw duration while leaving unestablished classifications NULL", () => {
  const result = transform.buildManualStagingRecord(validatedInput())
  assert.equal(result.ok, true)
  const { record } = result
  assert.equal(record.year, 2020)
  assert.equal(record.month, 2)
  assert.equal(record.month_name, "February")
  assert.equal(record.hour, 12)
  assert.equal(record.day_name, "Saturday")
  assert.equal(record.duration_minutes, 30)
  for (const column of ["time_category", "severity_category", "is_severe", "duration_minutes_clean", "duration_flag", "duration_flag_extreme"]) {
    assert.equal(record[column], null, `${column} remains NULL until its business rule is defined`)
  }
  assert.equal(record.accident_id, "manual-test-1")
  assert.equal(record.state, "CA")
  assert.deepEqual(result.warnings, [])
})

test("server preserves seconds and microseconds in timestamps and duration", () => {
  const result = transform.buildManualStagingRecord(validatedInput({
    start_time: "2024-01-01T23:59:59.500000",
    end_time: "2024-01-02T00:00:00.500000",
  }))
  assert.equal(result.ok, true)
  assert.equal(result.record.start_time, "2024-01-01 23:59:59.500000")
  assert.equal(result.record.end_time, "2024-01-02 00:00:00.500000")
  assert.equal(result.record.year, 2024)
  assert.equal(result.record.month, 1)
  assert.equal(result.record.hour, 23)
  assert.equal(result.record.day_name, "Monday")
  assert.ok(Math.abs(result.record.duration_minutes - 1 / 60) < 1e-12)
})

test("blank optional values become NULL and missing timestamps leave derived values NULL", () => {
  const result = transform.buildManualStagingRecord(validatedInput({
    start_time: "", end_time: "", state: "", city: "", start_lat: "", start_lng: "",
    severity: "", weather_condition: "", temperature: "", wind_speed: "", pressure: "",
    visibility: "", precipitation: "",
  }))
  assert.equal(result.ok, true)
  for (const column of [
    "start_time", "end_time", "year", "month", "month_name", "hour", "day_name", "duration_minutes",
    "state", "city", "start_lat", "start_lng", "severity", "weather_condition", "temperature",
    "wind_speed", "pressure", "visibility", "precipitation",
  ]) assert.equal(result.record[column], null, `${column} should be NULL`)
})

test("transform rejects reversed timestamps even when called independently of the API validator", () => {
  const result = transform.buildManualStagingRecord({
    ...validatedInput(),
    start_time: "2024-01-02 00:00:00",
    end_time: "2024-01-01 00:00:00",
  })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.field === "end_time"))
})
