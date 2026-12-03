const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const migrationPath = path.join(root, "supabase", "migrations", "20261203030000_add_etl_job_review_read_rpc.sql")
const migration = fs.readFileSync(migrationPath, "utf8")
const functionBody = migration.match(/AS \$function\$([\s\S]*?)\$function\$;/i)?.[1]

test("review RPC has a service-role-only SECURITY DEFINER boundary", () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.etl_get_job_review\(\s*p_job_id uuid,\s*p_page_size integer DEFAULT 10,\s*p_after_record_number bigint DEFAULT 0\s*\)/i)
  assert.match(migration, /RETURNS jsonb\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_get_job_review\(uuid, integer, bigint\) OWNER TO postgres/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_get_job_review\(uuid, integer, bigint\)\s+FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_get_job_review\(uuid, integer, bigint\)\s+TO service_role/i)
})

test("review RPC is read-only and never locks rows", () => {
  assert.ok(functionBody)
  const executableSql = functionBody.replace(/--[^\r\n]*/g, "")
  assert.doesNotMatch(executableSql, /\b(FOR\s+UPDATE|INSERT\s+INTO|UPDATE\s+etl_private|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE)\b/i)
  assert.match(executableSql, /FROM etl_private\.etl_jobs AS j\s+WHERE j\.job_id = p_job_id/i)
  assert.match(executableSql, /FROM etl_private\.etl_job_batches AS b/i)
  assert.match(executableSql, /FROM etl_private\.etl_staging AS s/i)
})

test("preview is bounded, paginated, and projects explicit staging columns", () => {
  assert.match(migration, /p_page_size < 1 OR p_page_size > 25/)
  assert.match(functionBody, /WHERE s\.job_id = p_job_id AND s\.record_number > p_after_record_number[\s\S]*?ORDER BY s\.record_number\s+LIMIT \(p_page_size \+ 1\)/i)
  for (const field of ["accident_id", "start_time", "state", "city", "severity", "severity_category", "is_severe", "weather_condition", "record_number"]) {
    assert.match(functionBody, new RegExp(`'${field}'`))
  }
  assert.doesNotMatch(functionBody, /jsonb_build_object\(\s*'staging'\s*,\s*to_jsonb/i)
})

test("validation summary drops raw messages and job response excludes internal secrets", () => {
  assert.doesNotMatch(functionBody, /->>\s*'message'/i)
  assert.match(functionBody, /'validation_summary', batch\.validation_summary/)
  assert.match(functionBody, /'approval_eligible', v_approval_eligible/)
  assert.doesNotMatch(functionBody, /'worker_token'|'worker_lease_expires_at'|'source_sha256'|'object_path'|'bucket_id'/i)
})
