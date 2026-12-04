const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const sourcePath = path.resolve(__dirname, "business-insights-aggregates.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText
const compiledPath = path.resolve(__dirname, "business-insights-aggregates-under-test.cjs")
const loaded = new Module(compiledPath, module)
loaded.filename = compiledPath
loaded.paths = Module._nodeModulePaths(__dirname)
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "swr") return { default: () => ({}) }
  if (request === "@/lib/supabase/client") return { supabase: { rpc: async () => ({ data: null, error: null }) } }
  return originalLoad.call(this, request, parent, isMain)
}
loaded._compile(output, compiledPath)
Module._load = originalLoad

const { parseBusinessInsightsAggregates, parseBusinessInsightsYearCoverage } = loaded.exports

function fixture() {
  return {
    total_records: 4,
    refreshed_at: "2026-12-04T12:00:00Z",
    is_stale: false,
    hour: {
      valid_records: 2,
      null_records: 1,
      invalid_records: 1,
      groups: [{ hour: 9, accident_count: 2, share_percent: 100 }],
    },
    day_name: {
      valid_records: 2,
      null_records: 1,
      blank_records: 1,
      groups: [{ day_name: "Monday", accident_count: 2, share_percent: 100 }],
    },
    weather_condition: {
      non_null_records: 3,
      null_records: 1,
      blank_records: 1,
      groups: [
        { weather_condition: "Clear", accident_count: 2, share_percent: 66.67 },
        { weather_condition: "", accident_count: 1, share_percent: 33.33 },
      ],
    },
  }
}

test("parses DB aggregates and keeps each metric denominator and coverage counts", () => {
  const parsed = parseBusinessInsightsAggregates(fixture())
  assert.equal(parsed.totalRecords, 4)
  assert.equal(parsed.refreshedAt, "2026-12-04T12:00:00Z")
  assert.equal(parsed.isStale, false)
  assert.equal(parsed.hour.validRecords, 2)
  assert.equal(parsed.hour.nullRecords, 1)
  assert.equal(parsed.hour.invalidRecords, 1)
  assert.equal(parsed.dayName.blankRecords, 1)
  assert.equal(parsed.weatherCondition.nonNullRecords, 3)
  assert.equal(parsed.weatherCondition.groups[1]?.dimension, "")
  assert.equal(parsed.weatherCondition.groups[0]?.sharePercent, 66.67)
  assert.equal(parsed.weatherCondition.groups[1]?.sharePercent, 33.33)
  assert.equal(parsed.weatherCondition.groups.reduce((sum, group) => sum + group.accidentCount, 0), 3)
  assert.equal(parsed.weatherCondition.nonNullRecords, 3, "blank values remain in the RPC share denominator")
})

test("rejects inconsistent counts, unsupported hours, and malformed groups", () => {
  const countMismatch = fixture()
  countMismatch.hour.valid_records = 3
  assert.throws(() => parseBusinessInsightsAggregates(countMismatch), /do not reconcile/)

  const invalidHour = fixture()
  invalidHour.hour.groups[0].hour = 24
  assert.throws(() => parseBusinessInsightsAggregates(invalidHour), /between 0 and 23/)

  const malformedGroup = fixture()
  malformedGroup.weather_condition.groups = [{ weather_condition: "Clear", accident_count: -1, share_percent: 101 }]
  assert.throws(() => parseBusinessInsightsAggregates(malformedGroup))
})

test("requires valid cache freshness metadata and preserves stale state", () => {
  const stale = fixture()
  stale.is_stale = true
  assert.equal(parseBusinessInsightsAggregates(stale).isStale, true)

  const invalidTimestamp = fixture()
  invalidTimestamp.refreshed_at = "unknown"
  assert.throws(() => parseBusinessInsightsAggregates(invalidTimestamp), /valid timestamp/)

  const missingFreshness = fixture()
  delete missingFreshness.is_stale
  assert.throws(() => parseBusinessInsightsAggregates(missingFreshness), /is_stale must be a boolean/)
})

test("parses yearly start_time bounds and count without reading accident rows", () => {
  const parsed = parseBusinessInsightsYearCoverage({
    refreshed_at: "2026-12-05T01:00:00Z",
    is_stale: false,
    years: [
      { year: 2022, record_count: "2", min_start_time: "2022-01-01T00:00:00", max_start_time: "2022-12-31T23:59:59" },
      { year: null, record_count: 1, min_start_time: null, max_start_time: null },
    ],
  })
  assert.equal(parsed.years[0]?.recordCount, 2)
  assert.equal(parsed.years[0]?.minStartTime, "2022-01-01T00:00:00")
  assert.equal(parsed.years[1]?.year, null)
  assert.equal(parsed.years[1]?.minStartTime, null)
})

test("rejects invalid timestamps, counts, and duplicate years in coverage cache", () => {
  const base = { refreshed_at: null, is_stale: false, years: [] }
  assert.throws(() => parseBusinessInsightsYearCoverage({
    ...base,
    years: [{ year: 2023, record_count: 1, min_start_time: "2023-02-30T00:00:00", max_start_time: null }],
  }), /valid timestamp/)
  assert.throws(() => parseBusinessInsightsYearCoverage({
    ...base,
    years: [{ year: 2023, record_count: -1, min_start_time: null, max_start_time: null }],
  }), /non-negative safe integer/)
  assert.throws(() => parseBusinessInsightsYearCoverage({
    ...base,
    years: [
      { year: 2023, record_count: 1, min_start_time: null, max_start_time: null },
      { year: 2023, record_count: 1, min_start_time: null, max_start_time: null },
    ],
  }), /duplicate years/)
})
