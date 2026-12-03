const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const sourcePath = path.join(__dirname, "append-validation.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
  },
}).outputText
const compiledPath = path.join(__dirname, "append-validation-under-test.cjs")
const compiledModule = new Module(compiledPath, module)
compiledModule.filename = compiledPath
compiledModule.paths = Module._nodeModulePaths(__dirname)
compiledModule._compile(output, compiledPath)

const {
  APPEND_BATCH_MAX_RECORDS,
  validateAppendJobRequest,
  validateAppendRecords,
} = compiledModule.exports

function validRecord(overrides = {}) {
  return {
    accident_id: "A-1",
    start_time: "2020-02-29 12:34:56.123456",
    end_time: null,
    year: 2020,
    month: 2,
    month_name: "February",
    hour: 12,
    day_name: "Saturday",
    time_category: "Afternoon",
    state: "CA",
    city: "Los Angeles",
    start_lat: 34.05,
    start_lng: -118.25,
    severity: 2,
    severity_category: "Moderate",
    is_severe: 0,
    weather_condition: null,
    temperature: null,
    wind_speed: null,
    pressure: null,
    visibility: null,
    precipitation: null,
    duration_minutes: null,
    duration_minutes_clean: null,
    duration_flag: null,
    duration_flag_extreme: null,
    ...overrides,
  }
}

test("validates the Append job bounds and UUID", () => {
  assert.equal(validateAppendJobRequest({
    requestKey: "abf40d16-11a1-4d35-ae1d-37875c99ce01",
    expectedRows: 10,
  }).ok, true)
  assert.equal(validateAppendJobRequest({
    requestKey: "not-a-uuid",
    expectedRows: 10,
  }).ok, false)
})

test("accepts nullable target fields and a valid target record", () => {
  const result = validateAppendRecords([validRecord()])
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.value.records[0].state, "CA")
    assert.equal(result.value.records[0].duration_flag, null)
  }
})

test("accepts all 26 column properties when nullable values are null", () => {
  const record = validRecord({
    end_time: null,
    month_name: null,
    weather_condition: null,
    temperature: null,
    duration_flag: null,
  })

  assert.equal(Object.keys(record).length, 26)
  assert.equal(validateAppendRecords([record]).ok, true)
})

test("rejects a record missing a column property", () => {
  const record = validRecord()
  delete record.city

  const result = validateAppendRecords([record])
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.issues[0].message, /city/)
  }
})

test("rejects a record with an additional unknown column", () => {
  assert.equal(
    validateAppendRecords([validRecord({ unexpected_column: "value" })]).ok,
    false,
  )
})

test("rejects empty IDs, bad types, state overflow, and unknown columns", () => {
  assert.equal(validateAppendRecords([validRecord({ accident_id: "  " })]).ok, false)
  assert.equal(validateAppendRecords([validRecord({ severity: "2" })]).ok, false)
  assert.equal(validateAppendRecords([validRecord({ state: "CAL" })]).ok, false)
  assert.equal(validateAppendRecords([validRecord({ arbitrary_column: "x" })]).ok, false)
})

test("rejects semantic errors and duplicate IDs within a batch", () => {
  assert.equal(validateAppendRecords([
    validRecord(),
    validRecord({ accident_id: "A-1" }),
  ]).ok, false)
  assert.equal(validateAppendRecords([
    validRecord({ end_time: "2020-02-29 11:00:00" }),
  ]).ok, false)
  assert.equal(validateAppendRecords([
    validRecord({ year: 2019 }),
  ]).ok, true)

  const mismatch = validateAppendRecords([validRecord({ year: 2019 })])
  assert.equal(mismatch.ok, true)
  if (mismatch.ok) {
    assert.equal(mismatch.value.warnings.length, 1)
    assert.equal(mismatch.value.warnings[0].code, "start_year_mismatch")
  }
})

test("enforces the per-batch record limit", () => {
  const tooManyRecords = Array.from(
    { length: APPEND_BATCH_MAX_RECORDS + 1 },
    (_, index) => validRecord({ accident_id: `A-${index}` }),
  )
  assert.equal(validateAppendRecords(tooManyRecords).ok, false)
})
