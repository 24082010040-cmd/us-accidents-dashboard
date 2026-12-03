const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const migrationPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "supabase",
  "migrations",
  "20261201225500_make_append_job_failure_terminal.sql",
)
const foundationPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "supabase",
  "migrations",
  "20261127024200_create_etl_staging_foundation.sql",
)
const stagingPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "supabase",
  "migrations",
  "20261127042500_add_etl_append_staging_rpc.sql",
)
const etlDataManagementPath = path.join(
  __dirname,
  "..",
  "..",
  "..",
  "components",
  "dashboard",
  "etl-data-management.tsx",
)
const migration = fs.readFileSync(migrationPath, "utf8")
const foundation = fs.readFileSync(foundationPath, "utf8")
const staging = fs.readFileSync(stagingPath, "utf8")
const etlDataManagement = fs.readFileSync(etlDataManagementPath, "utf8")

function functionBody(source, functionName) {
  const start = source.search(
    new RegExp(`CREATE OR REPLACE FUNCTION (?:public|etl_private)\\.${functionName}\\(`),
  )
  assert.ok(start >= 0, `expected to find ${functionName}`)
  const end = source.indexOf("$function$;", start)
  assert.ok(end > start, `expected ${functionName} to end`)
  return source.slice(start, end)
}

const failFunction = functionBody(migration, "etl_fail_append_job")
const stageFunction = functionBody(migration, "etl_stage_append_batch")
const cleanupFunction = functionBody(migration, "etl_cleanup_job")
const createFunction = functionBody(staging, "etl_create_append_job")

test("keeps the previous staging implementation private and revokes direct execution", () => {
  assert.match(migration, /SET SCHEMA etl_private/i)
  assert.match(migration, /RENAME TO etl_stage_append_batch_unprotected/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION etl_private\.etl_stage_append_batch_unprotected[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_stage_append_batch[\s\S]*?TO service_role/i)
})

test("sets the helper and SECURITY DEFINER RPC owners to postgres", () => {
  assert.match(migration, /ALTER FUNCTION etl_private\.etl_stage_append_batch_unprotected\([\s\S]*?\) OWNER TO postgres/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_stage_append_batch\([\s\S]*?\) OWNER TO postgres/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_fail_append_job\(uuid, integer, text, text\)\s+OWNER TO postgres/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_create_append_job\(uuid, uuid, bigint\)\s+OWNER TO postgres/i)
  assert.match(migration, /ALTER FUNCTION public\.etl_cleanup_job\(uuid\) OWNER TO postgres/i)
})

test("revokes direct service-role job updates while retaining authorized RPC status writes", () => {
  assert.match(
    migration,
    /REVOKE UPDATE ON TABLE etl_private\.etl_jobs\s+FROM service_role/i,
  )
  assert.match(
    migration,
    /REVOKE INSERT ON TABLE etl_private\.etl_jobs\s+FROM service_role/i,
  )
  assert.doesNotMatch(
    migration,
    /REVOKE INSERT ON TABLE etl_private\.etl_job_batches/i,
  )
  assert.doesNotMatch(
    migration,
    /REVOKE INSERT ON TABLE etl_private\.etl_staging/i,
  )

  for (const [body, name, ownerAlter] of [
    [createFunction, "etl_create_append_job", /ALTER FUNCTION public\.etl_create_append_job\(uuid, uuid, bigint\)\s+OWNER TO postgres/i],
    [stageFunction, "etl_stage_append_batch", /ALTER FUNCTION public\.etl_stage_append_batch\([\s\S]*?\) OWNER TO postgres/i],
    [failFunction, "etl_fail_append_job", /ALTER FUNCTION public\.etl_fail_append_job\(uuid, integer, text, text\)\s+OWNER TO postgres/i],
  ]) {
    assert.match(body, /SECURITY DEFINER/i, `${name} remains SECURITY DEFINER`)
    assert.match(body, /SET search_path = pg_catalog/i, `${name} has a fixed search_path`)
    assert.match(migration, ownerAlter, `${name} is owned by postgres`)
  }

  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_create_append_job\(uuid, uuid, bigint\)\s+FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_create_append_job\(uuid, uuid, bigint\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_stage_append_batch\([\s\S]*?\)\s+FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_stage_append_batch\([\s\S]*?\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_fail_append_job\(uuid, integer, text, text\)\s+FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_fail_append_job\(uuid, integer, text, text\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_cleanup_job\(uuid\)\s+FROM PUBLIC, anon, authenticated/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_cleanup_job\(uuid\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION etl_private\.etl_stage_append_batch_unprotected[\s\S]*?FROM PUBLIC, anon, authenticated, service_role/i)

  assert.match(createFunction, /VALUES\s*\([\s\S]*?'append',\s*'created'/i)
  assert.match(createFunction, /INSERT INTO etl_private\.etl_jobs/i)
  assert.match(staging, /SET status = 'receiving'/i)
  assert.match(failFunction, /SET status = 'failed'/i)
})

test("locks the job before the batch and staging operation", () => {
  const jobLock = stageFunction.indexOf("FROM etl_private.etl_jobs AS j")
  const jobForUpdate = stageFunction.indexOf("FOR UPDATE;", jobLock)
  const batchLock = stageFunction.indexOf("FROM etl_private.etl_job_batches AS b")
  const batchForUpdate = stageFunction.indexOf("FOR UPDATE;", batchLock)
  const protectedCall = stageFunction.indexOf("etl_stage_append_batch_unprotected(")

  assert.ok(jobLock >= 0)
  assert.ok(jobForUpdate > jobLock)
  assert.ok(batchLock > jobForUpdate)
  assert.ok(batchForUpdate > batchLock)
  assert.ok(protectedCall > jobForUpdate)
})

test("failure recording also locks job before mutating job and batch status", () => {
  const jobLock = failFunction.indexOf("FROM etl_private.etl_jobs AS j")
  const jobForUpdate = failFunction.indexOf("FOR UPDATE;", jobLock)
  const jobUpdate = failFunction.indexOf("UPDATE etl_private.etl_jobs AS j")
  const batchUpdate = failFunction.indexOf("UPDATE etl_private.etl_job_batches AS b")

  assert.ok(jobLock >= 0)
  assert.ok(jobForUpdate > jobLock)
  assert.ok(jobUpdate > jobForUpdate)
  assert.ok(batchUpdate > jobUpdate)
  assert.match(failFunction, /IF v_job\.status NOT IN \('created', 'receiving'\) THEN/i)
})

test("rolls back the protected staging call, persists failure, and returns without rethrowing", () => {
  const protectedCall = stageFunction.indexOf("etl_stage_append_batch_unprotected(")
  const catchPosition = stageFunction.indexOf("WHEN OTHERS THEN", protectedCall)
  const failedUpdate = stageFunction.indexOf("SET status = 'failed'", catchPosition)
  const failureReturn = stageFunction.indexOf("'failureRecorded', true", failedUpdate)
  const handlerEnd = stageFunction.indexOf("END;", failureReturn)
  const subtransactionStart = stageFunction.lastIndexOf("BEGIN", protectedCall)

  assert.ok(protectedCall >= 0)
  assert.ok(catchPosition > protectedCall)
  assert.ok(failedUpdate > catchPosition)
  assert.ok(failureReturn > failedUpdate)
  assert.ok(handlerEnd > failureReturn)
  assert.match(
    stageFunction.slice(subtransactionStart, protectedCall + 100),
    /BEGIN\s+SELECT\s+etl_private\.etl_stage_append_batch_unprotected/i,
  )
  assert.doesNotMatch(stageFunction.slice(failedUpdate, handlerEnd), /RAISE EXCEPTION/i)
})

test("a failed job accepts only identical staged replays as no-ops", () => {
  const failedStateCheck = stageFunction.indexOf("IF v_job.status = 'failed' THEN")
  const replayCheck = stageFunction.indexOf("v_batch.payload_sha256 = p_payload_sha256", failedStateCheck)
  const replayReturn = stageFunction.indexOf("'replayed', true", replayCheck)
  const rejectedReturn = stageFunction.indexOf("'append_job_failed'", replayReturn)

  assert.ok(failedStateCheck >= 0)
  assert.ok(replayCheck > failedStateCheck)
  assert.ok(replayReturn > replayCheck)
  assert.ok(rejectedReturn > replayReturn)
  assert.match(stageFunction.slice(replayCheck, replayReturn), /v_batch\.record_count = v_record_count/i)
  assert.match(stageFunction.slice(rejectedReturn), /'jobStatus', 'failed'/i)
  assert.match(stageFunction, /WHERE existing\.status <> 'staged'/i)
})

test("staging relies on the cross-batch unique key and converts duplicates into terminal failure", () => {
  const originalStage = functionBody(staging, "etl_stage_append_batch")
  const originalJobLock = originalStage.indexOf("FROM etl_private.etl_jobs AS j")
  const originalJobForUpdate = originalStage.indexOf("FOR UPDATE;", originalJobLock)
  const originalBatchLock = originalStage.indexOf("FROM etl_private.etl_job_batches AS b")
  const originalBatchForUpdate = originalStage.indexOf("FOR UPDATE;", originalBatchLock)
  const stagingInsert = originalStage.indexOf("INSERT INTO etl_private.etl_staging")
  const duplicateMapping = stageFunction.indexOf("WHEN v_sqlstate = '23505'")

  assert.match(foundation, /UNIQUE \(job_id, accident_id\)/i)
  assert.ok(originalJobForUpdate > originalJobLock)
  assert.ok(originalBatchForUpdate > originalJobForUpdate)
  assert.ok(stagingInsert > originalBatchForUpdate)
  assert.ok(duplicateMapping >= 0)
  assert.match(stageFunction.slice(duplicateMapping), /THEN 'append_duplicate_id'/i)
  assert.match(stageFunction, /WHEN v_sqlstate = '23505'[\s\S]*?SET status = 'failed'/i)
})

test("the Append guard does not change Replace or Input Manual transition behavior", () => {
  const guard = functionBody(migration, "guard_append_job_status")

  assert.match(guard, /NEW\.method = 'append'/i)
  assert.match(guard, /OLD\.method = 'append' OR NEW\.method = 'append'/i)
  assert.match(guard, /IF OLD\.method = 'append'/i)
  assert.match(guard, /IF OLD\.method = 'append'\s+AND NEW\.status IS DISTINCT FROM OLD\.status/i)
})

test("Manual Input uses its persistence handler while local CSV transformation keeps Load inactive", () => {
  assert.match(etlDataManagement, /type EtlMethod = "replace" \| "append" \| "manual"/i)
  assert.match(etlDataManagement, /onSubmit=\{onSubmit\}/i)
  assert.match(etlDataManagement, /fetch\("\/api\/etl\/manual\/jobs"/i)
  assert.match(etlDataManagement, /Load remains inactive\./i)
})

test("revokes direct service-role deletes and allows cleanup only for completed or cancelled jobs", () => {
  const deleteGuard = functionBody(migration, "guard_failed_append_job_delete")
  const statusConstraint = foundation.match(/CHECK \(status IN \(([\s\S]*?)\)\)/i)
  const cleanupStatusGate = cleanupFunction.match(
    /IF v_job\.status NOT IN \(([^)]*)\) THEN/i,
  )
  const jobLock = cleanupFunction.indexOf("FOR UPDATE;")
  const batchLock = cleanupFunction.indexOf("FOR UPDATE;", jobLock + 1)
  const stagingLock = cleanupFunction.indexOf("FOR UPDATE;", batchLock + 1)
  const deleteJob = cleanupFunction.indexOf("DELETE FROM etl_private.etl_jobs")
  const failedAppendGate = cleanupFunction.indexOf(
    "IF v_job.method = 'append' AND v_job.status = 'failed' THEN",
  )
  const statusGate = cleanupFunction.indexOf("IF v_job.status NOT IN")

  assert.match(migration, /REVOKE DELETE ON TABLE\s+etl_private\.etl_jobs,\s*etl_private\.etl_job_batches,\s*etl_private\.etl_staging\s+FROM service_role/i)
  assert.match(deleteGuard, /OLD\.method = 'append' AND OLD\.status = 'failed'/i)
  assert.match(migration, /BEFORE DELETE ON etl_private\.etl_jobs/i)
  assert.ok(statusConstraint)
  assert.ok(cleanupStatusGate)
  assert.ok(failedAppendGate >= 0)
  assert.ok(statusGate > failedAppendGate)
  assert.ok(statusGate < batchLock)

  const definedStatuses = Array.from(
    statusConstraint[1].matchAll(/'([^']+)'/g),
    (match) => match[1],
  )
  const expectedActiveStatuses = [
    "created",
    "receiving",
    "validating",
    "review_required",
    "ready",
    "finalizing",
  ]
  for (const status of expectedActiveStatuses) {
    assert.ok(definedStatuses.includes(status), `expected database status ${status}`)
  }

  const permittedStatuses = Array.from(
    cleanupStatusGate[1].matchAll(/'([^']+)'/g),
    (match) => match[1],
  )
  assert.deepEqual(permittedStatuses, ["completed", "cancelled"])

  for (const method of ["replace", "append", "manual"]) {
    for (const status of definedStatuses) {
      const cleanupAllowed = permittedStatuses.includes(status) &&
        !(method === "append" && status === "failed")
      assert.equal(
        cleanupAllowed,
        status === "completed" || status === "cancelled",
        `${method} job with status ${status}`,
      )
    }
  }

  assert.ok(jobLock >= 0)
  assert.ok(batchLock > jobLock)
  assert.ok(stagingLock > batchLock)
  assert.ok(deleteJob > stagingLock)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.etl_cleanup_job\(uuid\)\s+TO service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.etl_cleanup_job\(uuid\)\s+FROM PUBLIC, anon, authenticated/i)
})

test("explicitly retains failed Append jobs before applying the general cleanup status allowlist", () => {
  const failedAppendGate = cleanupFunction.indexOf(
    "IF v_job.method = 'append' AND v_job.status = 'failed' THEN",
  )
  const statusGate = cleanupFunction.indexOf("IF v_job.status NOT IN")
  const childLocks = cleanupFunction.indexOf("PERFORM b.batch_no")
  const failureBranch = cleanupFunction.slice(failedAppendGate, statusGate)

  assert.ok(failedAppendGate >= 0)
  assert.ok(statusGate > failedAppendGate)
  assert.ok(childLocks > statusGate)
  assert.match(failureBranch, /'append_failed_job_retained'/i)
  assert.match(failureBranch, /'deleted', false/i)
})

test("rejects active jobs for Replace, Append, and Input Manual", () => {
  const cleanupStatusGate = cleanupFunction.match(
    /IF v_job\.status NOT IN \(([^)]*)\) THEN/i,
  )
  assert.ok(cleanupStatusGate)

  const allowedStatuses = Array.from(
    cleanupStatusGate[1].matchAll(/'([^']+)'/g),
    (match) => match[1],
  )
  const activeStatuses = [
    "created",
    "receiving",
    "validating",
    "review_required",
    "ready",
    "finalizing",
  ]

  for (const method of ["replace", "append", "manual"]) {
    for (const status of activeStatuses) {
      assert.equal(
        allowedStatuses.includes(status),
        false,
        `${method} job with active status ${status} must be denied`,
      )
    }
  }
})

test("makes Append failure terminal and disallows promotion before a finalization feature exists", () => {
  assert.match(failFunction, /IF v_job\.status = 'failed' THEN[\s\S]*?'alreadyFailed', true/i)
  assert.match(migration, /OLD\.status = 'failed'[\s\S]*?NEW\.status <> 'failed'[\s\S]*?ETL_APPEND_FAILED_JOB_IS_TERMINAL/i)
  assert.match(migration, /OLD\.status = 'created' AND NEW\.status IN \('receiving', 'failed'\)/i)
  assert.match(migration, /OLD\.status = 'receiving' AND NEW\.status = 'failed'/i)
  assert.match(failFunction, /status = 'failed'[\s\S]*?last_error_code = p_error_code/i)
})

test("retains the cross-batch unique constraint and does not add production-table DML", () => {
  assert.match(foundation, /UNIQUE \(job_id, accident_id\)/i)
  assert.doesNotMatch(migration, /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\.accidents\b/i)
})
