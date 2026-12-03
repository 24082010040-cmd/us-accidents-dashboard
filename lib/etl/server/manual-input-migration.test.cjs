const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const migrationPath = path.join(root, "supabase", "migrations", "20261203010000_add_manual_input_staging_rpc.sql")
const sql = fs.readFileSync(migrationPath, "utf8")

test("Manual Input RPC creates one manual job and one staged row in review_required", () => {
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.etl_create_manual_input_job\(/)
  assert.match(sql, /p_requested_by uuid,\s*p_record jsonb,\s*p_payload_sha256 text,\s*p_validation_report jsonb/)
  assert.match(sql, /SECURITY DEFINER\s+SET search_path = pg_catalog/i)
  assert.match(sql, /INSERT INTO etl_private\.etl_jobs[\s\S]*?'manual'[\s\S]*?\n\s+1,\s+1,\s+0,\s+0,/)
  assert.equal((sql.match(/INSERT INTO etl_private\.etl_staging/g) ?? []).length, 1)
  assert.match(sql, /'job_id', v_job_id,\s*'batch_no', 1,\s*'record_number', 1/)
  assert.match(sql, /SET status = 'review_required',[\s\S]*?staged_rows = 1/)
  assert.match(sql, /'jobStatus', 'review_required',[\s\S]*?'stagedRows', 1/)
  assert.match(sql, /ALTER FUNCTION public\.etl_create_manual_input_job\([\s\S]*?OWNER TO postgres/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.etl_create_manual_input_job\([\s\S]*?FROM PUBLIC, anon, authenticated, service_role/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.etl_create_manual_input_job\([\s\S]*?TO service_role/)
})

test("Manual Input migration validates the complete staging record and leaves production data untouched", () => {
  assert.match(sql, /FROM pg_catalog\.jsonb_object_keys\(p_record\)/)
  for (const column of [
    "accident_id", "start_time", "end_time", "year", "month", "month_name", "hour", "day_name",
    "time_category", "state", "city", "start_lat", "start_lng", "severity", "severity_category",
    "is_severe", "weather_condition", "temperature", "wind_speed", "pressure", "visibility",
    "precipitation", "duration_minutes", "duration_minutes_clean", "duration_flag", "duration_flag_extreme",
  ]) assert.match(sql, new RegExp(`'${column}'`))
  assert.doesNotMatch(sql, /(?:INSERT|UPDATE|DELETE)\s+(?:INTO\s+)?public\.accidents/i)
  assert.match(sql, /BEGIN;[\s\S]*?COMMIT;/)
  const stageInsert = sql.indexOf("INSERT INTO etl_private.etl_staging")
  const completionUpdate = sql.indexOf("UPDATE etl_private.etl_jobs", stageInsert)
  assert.ok(stageInsert >= 0 && completionUpdate > stageInsert)
  assert.doesNotMatch(sql.slice(stageInsert), /EXCEPTION\s+WHEN/i)
})

test("post-insert database errors are allowed to escape for RPC transaction rollback", () => {
  const stageInsert = sql.indexOf("INSERT INTO etl_private.etl_staging")
  const completionUpdate = sql.indexOf("UPDATE etl_private.etl_jobs", stageInsert)
  const functionEnd = sql.indexOf("END;\n$function$", completionUpdate)
  assert.ok(stageInsert >= 0 && completionUpdate > stageInsert && functionEnd > completionUpdate)
  assert.doesNotMatch(sql.slice(stageInsert, functionEnd), /EXCEPTION\s+WHEN/i)
  assert.match(sql.slice(completionUpdate, functionEnd), /RAISE EXCEPTION USING/)
})
