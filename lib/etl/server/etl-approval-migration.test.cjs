const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..", "..", "..")
const migrationPath = path.join(root, "supabase", "migrations", "20261203020000_add_etl_approval_workflow.sql")
const sql = fs.readFileSync(migrationPath, "utf8")
const manualMigrationPath = path.join(root, "supabase", "migrations", "20261203010000_add_manual_input_staging_rpc.sql")
const manualSql = fs.readFileSync(manualMigrationPath, "utf8")

test("approval RPC is locked down and atomically records approval and warning acknowledgment", () => {
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.etl_approve_job\(\s*p_job_id uuid,\s*p_approved_by uuid,\s*p_acknowledge_warnings boolean/i)
  assert.match(sql, /SECURITY DEFINER\s+SET search_path = pg_catalog/i)
  assert.match(sql, /FROM etl_private\.etl_jobs AS j\s+WHERE j\.job_id = p_job_id\s+FOR UPDATE/i)
  assert.match(sql, /status = 'ready'[\s\S]*?review_approved_by = p_approved_by[\s\S]*?review_approved_at = v_now/)
  assert.match(sql, /review_warnings_acknowledged_by = CASE WHEN v_job\.warning_rows > 0 THEN p_approved_by END/)
  assert.match(sql, /review_warnings_acknowledged_at = CASE WHEN v_job\.warning_rows > 0 THEN v_now END/)
  assert.match(sql, /warning_acknowledgment_required/)
  assert.match(sql, /ALTER FUNCTION public\.etl_approve_job\(uuid, uuid, boolean\) OWNER TO postgres/i)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.etl_approve_job\(uuid, uuid, boolean\)[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.etl_approve_job\(uuid, uuid, boolean\)\s+TO service_role/i)
})

test("approval context narrowly authorizes review_required to ready while worker lease fencing remains", () => {
  assert.match(sql, /CREATE TABLE etl_private\.etl_approval_context/)
  assert.match(sql, /REVOKE ALL ON TABLE etl_private\.etl_approval_context[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)
  for (const guard of ["guard_append_job_status", "guard_replace_job_status", "guard_manual_job_status", "guard_upload_worker_fence"]) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION etl_private\\.${guard}\\(`))
  }
  assert.match(sql, /OLD\.status = 'review_required' AND NEW\.status = 'ready'/g)
  assert.match(sql, /current_setting\('etl\.upload_worker_token', true\)/)
  assert.match(sql, /ETL_UPLOAD_WORKER_LEASE_REQUIRED/)
  assert.match(sql, /CREATE TRIGGER etl_jobs_manual_status_guard/)
  assert.match(sql, /OLD\.status = 'created' AND NEW\.status = 'review_required'/)
})

test("worker fence rejects status/counter writes without a lease token outside approved context", () => {
  const start = sql.indexOf("CREATE OR REPLACE FUNCTION etl_private.guard_upload_worker_fence()")
  const bodyStart = sql.indexOf("AS $function$", start)
  const end = sql.indexOf("$function$;", bodyStart)
  assert.ok(start >= 0 && bodyStart > start && end > bodyStart)
  const fence = sql.slice(bodyStart, end)
  const approvalCheck = fence.indexOf("IF OLD.status = 'review_required' AND NEW.status = 'ready'")
  const tokenCheck = fence.indexOf("v_session_token := pg_catalog.current_setting('etl.upload_worker_token', true)")
  assert.ok(approvalCheck >= 0 && tokenCheck > approvalCheck)
  assert.match(fence.slice(approvalCheck, tokenCheck), /IF v_approval_context THEN RETURN NEW/)
  assert.match(fence.slice(tokenCheck), /IF v_expected_token IS NULL[\s\S]*?v_session_token IS DISTINCT FROM v_expected_token::text[\s\S]*?ETL_UPLOAD_WORKER_LEASE_REQUIRED/)
})

test("approval checks job counts, complete staged batches, actual staging rows and warnings", () => {
  for (const expression of [
    "v_job.staged_rows <> v_job.expected_rows",
    "v_job.invalid_rows <> 0",
    "v_batch_count <> v_job.expected_batches",
    "v_batch_record_count <> v_job.expected_rows",
    "v_batch_staged_count <> v_job.expected_rows",
    "v_batch_invalid_count <> 0",
    "v_actual_staging_count <> v_job.expected_rows",
    "v_batch_warning_count <> v_job.warning_rows",
    "v_job.expected_rows <> 1",
  ]) assert.ok(sql.includes(expression), `missing ${expression}`)
  assert.match(sql, /b\.status <> 'staged'/)
  assert.match(sql, /staged\.actual_count <> b\.staged_count/)
  assert.match(sql, /staged\.actual_first_record IS DISTINCT FROM b\.first_record_number/)
  assert.match(sql, /staged\.actual_last_record IS DISTINCT FROM b\.first_record_number \+ b\.record_count - 1/)
  assert.match(sql, /ETL_MANUAL_JOB_NOT_READY_FOR_REVIEW/)
})

test("approval migration never mutates or deletes staging records and does not touch production", () => {
  assert.doesNotMatch(sql, /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:etl_private\.)?etl_staging\b/i)
  assert.doesNotMatch(sql, /(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+)?public\.accidents\b/i)
  assert.match(sql, /etl_worker_complete_upload_job|ETL_UPLOAD_WORKER_LEASE_REQUIRED/)
})

test("Manual Input RPC remains compatible with the new status guard and creates exactly one staged row", () => {
  const insertJob = manualSql.indexOf("INSERT INTO etl_private.etl_jobs")
  const insertBatch = manualSql.indexOf("INSERT INTO etl_private.etl_job_batches", insertJob)
  const insertStaging = manualSql.indexOf("INSERT INTO etl_private.etl_staging", insertBatch)
  const completeJob = manualSql.indexOf("UPDATE etl_private.etl_jobs AS j", insertStaging)
  assert.ok(insertJob >= 0 && insertBatch > insertJob && insertStaging > insertBatch && completeJob > insertStaging)
  assert.match(manualSql.slice(insertJob, insertBatch), /'manual',[\s\S]*?'created'/)
  assert.match(manualSql.slice(insertBatch, insertStaging), /'staged',[\s\S]*?1,[\s\S]*?0/)
  assert.equal((manualSql.match(/INSERT INTO etl_private\.etl_staging/g) ?? []).length, 1)
  assert.match(manualSql.slice(completeJob), /SET status = 'review_required',[\s\S]*?staged_rows = 1/)
  assert.match(manualSql.slice(completeJob), /'jobStatus', 'review_required'[\s\S]*?'stagedRows', 1/)
  assert.match(sql, /IF OLD\.status = 'created' AND NEW\.status = 'review_required'[\s\S]*?ETL_MANUAL_JOB_NOT_READY_FOR_REVIEW/)
  assert.match(sql, /IF NEW\.expected_rows <> 1 OR NEW\.expected_batches <> 1 OR NEW\.staged_rows <> 1/)
  assert.match(manualSql, /'manual_record_invalid'/)
})
