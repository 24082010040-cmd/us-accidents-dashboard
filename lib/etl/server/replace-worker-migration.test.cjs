const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const migrationPath = path.join(
  root,
  "supabase",
  "migrations",
  "20261202062000_fix_jsonb_key_count_in_replace_worker_rpc.sql",
)
const migration = fs.readFileSync(migrationPath, "utf8")

const replaceColumns = [
  "accident_id", "start_time", "end_time", "year", "month", "month_name",
  "hour", "day_name", "time_category", "state", "city", "start_lat",
  "start_lng", "severity", "severity_category", "is_severe",
  "weather_condition", "temperature", "wind_speed", "pressure",
  "visibility", "precipitation", "duration_minutes",
  "duration_minutes_clean", "duration_flag", "duration_flag_extreme",
]

function isValidReplaceRecordShape(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === replaceColumns.length && keys.every((key) => replaceColumns.includes(key))
}

test("Replace staging RPC counts JSONB object keys with a supported PostgreSQL function", () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.etl_worker_stage_replace_batch\(/)
  assert.match(migration, /SELECT pg_catalog\.count\(\*\)[\s\S]*?FROM pg_catalog\.jsonb_object_keys\(e\.value\) AS k\(key_name\)/)
  assert.doesNotMatch(migration, /jsonb_object_length/)
  assert.match(migration, /ALTER FUNCTION public\.etl_worker_stage_replace_batch\([\s\S]*?OWNER TO postgres/)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_worker_stage_replace_batch\([\s\S]*?TO service_role/)
})

test("Replace record shape accepts exactly the expected columns and rejects missing, extra, or wrong keys", () => {
  const valid = Object.fromEntries(replaceColumns.map((key) => [key, null]))
  assert.equal(isValidReplaceRecordShape(valid), true)

  const missing = { ...valid }
  delete missing.duration_flag_extreme
  assert.equal(isValidReplaceRecordShape(missing), false)

  assert.equal(isValidReplaceRecordShape({ ...valid, unexpected_column: null }), false)

  const wrongName = { ...valid, unknown_column: valid.accident_id }
  delete wrongName.accident_id
  assert.equal(isValidReplaceRecordShape(wrongName), false)
  assert.equal(isValidReplaceRecordShape([]), false)
})
