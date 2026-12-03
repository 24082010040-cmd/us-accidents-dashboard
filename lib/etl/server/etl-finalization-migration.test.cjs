const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const migration = fs.readFileSync(path.join(root, "supabase", "migrations", "20261203040000_add_etl_finalization_rpc.sql"), "utf8")
const finalizer = migration.match(/CREATE OR REPLACE FUNCTION public\.etl_finalize_job\([\s\S]*?AS \$function\$([\s\S]*?)\$function\$;/i)?.[1]

test("finalization RPC is a postgres-owned SECURITY DEFINER restricted to service_role", () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.etl_finalize_job\(\s*p_job_id uuid\s*\)/i)
  assert.match(migration, /RETURNS jsonb\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_finalize_job\(uuid\) OWNER TO postgres/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_finalize_job\(uuid\)\s+FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_finalize_job\(uuid\) TO service_role/i)
})

test("RPC serializes requests, locks the job, and makes completed retries replay-only", () => {
  assert.match(finalizer, /pg_advisory_xact_lock\(20261203, 40000\)/)
  assert.match(finalizer, /WHERE j\.job_id = p_job_id\s+FOR UPDATE/i)
  const completedCheck = finalizer.indexOf("IF v_job.status = 'completed' THEN")
  const insertPosition = finalizer.indexOf("INSERT INTO public.accidents")
  assert.ok(completedCheck >= 0 && insertPosition > completedCheck)
  assert.match(finalizer, /'replayed', true/)
  assert.match(finalizer, /v_job\.status <> 'ready'/)
  assert.match(finalizer, /v_job\.review_approved_by IS NULL OR v_job\.review_approved_at IS NULL/)
})

test("Append and Manual use explicit 26 columns and reject conflicts instead of ignoring them", () => {
  const columns = [
    "accident_id", "start_time", "end_time", "year", "month", "month_name", "hour", "day_name",
    "time_category", "state", "city", "start_lat", "start_lng", "severity", "severity_category",
    "is_severe", "weather_condition", "temperature", "wind_speed", "pressure", "visibility",
    "precipitation", "duration_minutes", "duration_minutes_clean", "duration_flag", "duration_flag_extreme",
  ]
  const insert = finalizer.match(/INSERT INTO public\.accidents\s*\(([\s\S]*?)\)\s*SELECT/i)?.[1]
  assert.ok(insert)
  for (const column of columns) assert.match(insert, new RegExp(`\\b${column}\\b`))
  assert.equal((insert.match(/,/g) ?? []).length, 25)
  assert.match(finalizer, /JOIN public\.accidents a ON a\.accident_id = s\.accident_id/)
  assert.doesNotMatch(finalizer, /ON CONFLICT/i)
  assert.match(finalizer, /indisunique[\s\S]*indnkeyatts = 1/)
})

test("Replace is transactionally guarded against inbound FKs and uses DELETE plus INSERT, never TRUNCATE", () => {
  assert.match(finalizer, /IF v_job\.method = 'replace' THEN[\s\S]*?c\.confrelid = 'public\.accidents'::regclass/)
  assert.match(finalizer, /IF v_has_inbound_foreign_keys THEN[\s\S]*?replace_foreign_keys_present/)
  assert.match(finalizer, /BEGIN\s+IF v_job\.method = 'replace' THEN\s+DELETE FROM public\.accidents;\s+END IF;[\s\S]*?INSERT INTO public\.accidents[\s\S]*?EXCEPTION WHEN unique_violation/i)
  assert.doesNotMatch(finalizer, /\bTRUNCATE\b/i)
})

test("status becomes completed only after successful inserts and uses private context in all guards", () => {
  const insertPosition = finalizer.indexOf("INSERT INTO public.accidents")
  const completionPosition = finalizer.indexOf("SET status = 'completed'")
  assert.ok(insertPosition >= 0 && completionPosition > insertPosition)
  assert.match(finalizer, /GET DIAGNOSTICS v_inserted_rows = ROW_COUNT/)
  assert.match(finalizer, /v_inserted_rows <> v_job\.expected_rows/)
  assert.match(migration, /CREATE TABLE etl_private\.etl_finalization_context/)
  assert.equal((migration.match(/etl_finalization_context c/g) ?? []).length, 4)
  assert.match(migration, /OLD\.status = 'ready' AND NEW\.status = 'completed'/)
  assert.match(migration, /ETL_UPLOAD_WORKER_LEASE_REQUIRED/)
  assert.match(migration, /review_approved_by IS NOT NULL AND OLD\.review_approved_at IS NOT NULL/)
})

test("rollback is protected by a nested exception block and job completion shares the same transaction", () => {
  assert.match(finalizer, /BEGIN[\s\S]*DELETE FROM public\.accidents;[\s\S]*INSERT INTO public\.accidents[\s\S]*EXCEPTION WHEN unique_violation/)
  assert.match(migration, /^BEGIN;[\s\S]*COMMIT;\s*$/)
  assert.match(finalizer, /UPDATE etl_private\.etl_jobs[\s\S]*SET status = 'completed', completed_at = v_now/)
  assert.match(finalizer, /'jobStatus', 'completed'/)
})
