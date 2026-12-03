BEGIN;

ALTER TABLE etl_private.etl_jobs
  ADD COLUMN IF NOT EXISTS review_warnings_acknowledged_by uuid,
  ADD COLUMN IF NOT EXISTS review_warnings_acknowledged_at timestamptz;

ALTER TABLE etl_private.etl_jobs
  DROP CONSTRAINT IF EXISTS etl_jobs_warning_acknowledgment_pair_ck;
ALTER TABLE etl_private.etl_jobs
  ADD CONSTRAINT etl_jobs_warning_acknowledgment_pair_ck
  CHECK (
    (review_warnings_acknowledged_by IS NULL)
    = (review_warnings_acknowledged_at IS NULL)
  );

CREATE TABLE etl_private.etl_approval_context (
  backend_pid integer NOT NULL,
  transaction_id bigint NOT NULL,
  job_id uuid NOT NULL REFERENCES etl_private.etl_jobs(job_id) ON DELETE CASCADE,
  PRIMARY KEY (backend_pid, transaction_id, job_id)
);

ALTER TABLE etl_private.etl_approval_context OWNER TO postgres;
ALTER TABLE etl_private.etl_approval_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE etl_private.etl_approval_context
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION etl_private.guard_append_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
DECLARE
  v_approval_context boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'append' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method IS DISTINCT FROM NEW.method
     AND (OLD.method = 'append' OR NEW.method = 'append') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_METHOD_IS_IMMUTABLE';
  END IF;

  IF OLD.method = 'append' AND OLD.status = 'failed' AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_FAILED_JOB_IS_TERMINAL';
  END IF;

  IF OLD.status = 'review_required' AND NEW.status = 'ready' THEN
    SELECT EXISTS (
      SELECT 1 FROM etl_private.etl_approval_context AS c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current()
        AND c.job_id = OLD.job_id
    ) INTO v_approval_context;
    IF OLD.method = 'append' AND v_approval_context
       AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND (
         (NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
          AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0
             AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at)
       )
       AND OLD.staged_rows = NEW.staged_rows
       AND OLD.invalid_rows = NEW.invalid_rows
       AND OLD.warning_rows = NEW.warning_rows
       AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
       AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;

  IF OLD.method = 'append'
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('receiving', 'failed'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required'))
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_STATUS_TRANSITION_FORBIDDEN';
  END IF;

  IF OLD.method = 'append' AND OLD.status = 'receiving' AND NEW.status = 'review_required'
     AND (
       NEW.staged_rows <> NEW.expected_rows OR NEW.invalid_rows <> 0
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches AS b
           WHERE b.job_id = OLD.job_id AND b.status = 'staged'
             AND b.staged_count = b.record_count AND b.invalid_count = 0) <> NEW.expected_batches
       OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches AS b
                  WHERE b.job_id = OLD.job_id AND b.status <> 'staged')
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_NOT_READY_FOR_REVIEW';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_replace_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
DECLARE
  v_approval_context boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'replace' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method <> 'replace' AND NEW.method <> 'replace' THEN RETURN NEW; END IF;
  IF OLD.method IS DISTINCT FROM NEW.method THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_JOB_METHOD_IS_IMMUTABLE';
  END IF;
  IF OLD.status = 'failed' AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_FAILED_JOB_IS_TERMINAL';
  END IF;

  IF OLD.status = 'review_required' AND NEW.status = 'ready' THEN
    SELECT EXISTS (
      SELECT 1 FROM etl_private.etl_approval_context AS c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current()
        AND c.job_id = OLD.job_id
    ) INTO v_approval_context;
    IF v_approval_context
       AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND (
         (NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
          AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0
             AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at)
       )
       AND OLD.staged_rows = NEW.staged_rows
       AND OLD.invalid_rows = NEW.invalid_rows
       AND OLD.warning_rows = NEW.warning_rows
       AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
       AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('receiving', 'failed', 'cancelled'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required', 'cancelled'))
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_STATUS_TRANSITION_FORBIDDEN';
  END IF;

  IF OLD.status = 'receiving' AND NEW.status = 'review_required'
     AND (
       NEW.staged_rows <> NEW.expected_rows OR NEW.invalid_rows <> 0
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches AS b
           WHERE b.job_id = OLD.job_id AND b.status = 'staged'
             AND b.staged_count = b.record_count AND b.invalid_count = 0) <> NEW.expected_batches
       OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches AS b
                  WHERE b.job_id = OLD.job_id AND b.status <> 'staged')
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_JOB_NOT_READY_FOR_REVIEW';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_manual_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
DECLARE
  v_approval_context boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'manual' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_MANUAL_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method <> 'manual' AND NEW.method <> 'manual' THEN RETURN NEW; END IF;
  IF OLD.method IS DISTINCT FROM NEW.method THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_MANUAL_JOB_METHOD_IS_IMMUTABLE';
  END IF;

  IF OLD.status = 'created' AND NEW.status = 'review_required' THEN
    IF NEW.expected_rows <> 1 OR NEW.expected_batches <> 1 OR NEW.staged_rows <> 1
       OR NEW.invalid_rows <> 0
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches AS b
           WHERE b.job_id = OLD.job_id AND b.batch_no = 1 AND b.status = 'staged'
             AND b.record_count = 1 AND b.staged_count = 1 AND b.invalid_count = 0) <> 1
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_staging AS s
           WHERE s.job_id = OLD.job_id) <> 1 THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_MANUAL_JOB_NOT_READY_FOR_REVIEW';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'review_required' AND NEW.status = 'ready' THEN
    SELECT EXISTS (
      SELECT 1 FROM etl_private.etl_approval_context AS c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current()
        AND c.job_id = OLD.job_id
    ) INTO v_approval_context;
    IF v_approval_context
       AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND (
         (NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
          AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0
             AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at)
       )
       AND OLD.expected_rows = 1 AND NEW.expected_rows = 1
       AND OLD.expected_batches = 1 AND NEW.expected_batches = 1
       AND OLD.staged_rows = 1 AND NEW.staged_rows = 1
       AND OLD.invalid_rows = 0 AND NEW.invalid_rows = 0 THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_MANUAL_STATUS_TRANSITION_FORBIDDEN';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_upload_worker_fence()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
DECLARE
  v_expected_token uuid;
  v_session_token text;
  v_approval_context boolean;
BEGIN
  IF OLD.source_sha256 IS NULL
     OR NOT (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.staged_rows IS DISTINCT FROM OLD.staged_rows
       OR NEW.invalid_rows IS DISTINCT FROM OLD.invalid_rows
       OR NEW.warning_rows IS DISTINCT FROM OLD.warning_rows
       OR NEW.worker_token IS DISTINCT FROM OLD.worker_token
       OR NEW.worker_lease_expires_at IS DISTINCT FROM OLD.worker_lease_expires_at
     ) THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'review_required' AND NEW.status = 'ready'
     AND OLD.staged_rows = NEW.staged_rows
     AND OLD.invalid_rows = NEW.invalid_rows
     AND OLD.warning_rows = NEW.warning_rows
     AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
     AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
    SELECT EXISTS (
      SELECT 1 FROM etl_private.etl_approval_context AS c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current()
        AND c.job_id = OLD.job_id
    ) INTO v_approval_context;
    IF v_approval_context THEN RETURN NEW; END IF;
  END IF;

  v_session_token := pg_catalog.current_setting('etl.upload_worker_token', true);
  IF OLD.worker_token IS NOT NULL
     AND OLD.worker_lease_expires_at <= pg_catalog.now()
     AND NEW.worker_token IS NOT NULL
     AND NEW.worker_token IS DISTINCT FROM OLD.worker_token THEN
    v_expected_token := NEW.worker_token;
  ELSIF OLD.worker_token IS NULL THEN
    v_expected_token := NEW.worker_token;
  ELSE
    v_expected_token := OLD.worker_token;
  END IF;

  IF v_expected_token IS NULL
     OR v_session_token IS DISTINCT FROM v_expected_token::text THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_UPLOAD_WORKER_LEASE_REQUIRED';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION etl_private.guard_append_job_status() OWNER TO postgres;
ALTER FUNCTION etl_private.guard_replace_job_status() OWNER TO postgres;
ALTER FUNCTION etl_private.guard_manual_job_status() OWNER TO postgres;
ALTER FUNCTION etl_private.guard_upload_worker_fence() OWNER TO postgres;
REVOKE ALL ON FUNCTION etl_private.guard_append_job_status() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION etl_private.guard_replace_job_status() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION etl_private.guard_manual_job_status() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION etl_private.guard_upload_worker_fence() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS etl_jobs_manual_status_guard ON etl_private.etl_jobs;
CREATE TRIGGER etl_jobs_manual_status_guard
BEFORE INSERT OR UPDATE ON etl_private.etl_jobs
FOR EACH ROW EXECUTE FUNCTION etl_private.guard_manual_job_status();

CREATE OR REPLACE FUNCTION public.etl_approve_job(
  p_job_id uuid,
  p_approved_by uuid,
  p_acknowledge_warnings boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_batch_count bigint;
  v_batch_record_count bigint;
  v_batch_staged_count bigint;
  v_batch_invalid_count bigint;
  v_batch_warning_count bigint;
  v_actual_staging_count bigint;
BEGIN
  IF p_job_id IS NULL OR p_approved_by IS NULL OR p_acknowledge_warnings IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'approval_request_invalid');
  END IF;

  SELECT j.* INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;
  IF v_job.method NOT IN ('append', 'replace', 'manual') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'method_invalid');
  END IF;
  IF v_job.status <> 'review_required' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'status_conflict');
  END IF;
  IF v_job.review_approved_by IS NOT NULL OR v_job.review_approved_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'approval_already_recorded');
  END IF;
  IF (v_job.worker_token IS NULL) <> (v_job.worker_lease_expires_at IS NULL)
     OR (v_job.worker_token IS NOT NULL AND v_job.worker_lease_expires_at > v_now) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_active');
  END IF;
  IF v_job.invalid_rows <> 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_rows_present');
  END IF;
  IF v_job.expected_rows < 1 OR v_job.expected_batches < 1
     OR v_job.staged_rows <> v_job.expected_rows THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'staging_incomplete');
  END IF;

  SELECT
    pg_catalog.count(*),
    COALESCE(pg_catalog.sum(b.record_count), 0),
    COALESCE(pg_catalog.sum(b.staged_count), 0),
    COALESCE(pg_catalog.sum(b.invalid_count), 0),
    COALESCE(pg_catalog.sum(b.warning_count), 0)
  INTO v_batch_count, v_batch_record_count, v_batch_staged_count,
       v_batch_invalid_count, v_batch_warning_count
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id AND b.status = 'staged';

  IF v_batch_count <> v_job.expected_batches
     OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches AS b
                WHERE b.job_id = p_job_id AND b.status <> 'staged')
     OR v_batch_record_count <> v_job.expected_rows
     OR v_batch_staged_count <> v_job.expected_rows
     OR v_batch_invalid_count <> 0
     OR EXISTS (
       SELECT 1
       FROM etl_private.etl_job_batches AS b
       LEFT JOIN LATERAL (
         SELECT pg_catalog.count(*) AS actual_count,
                pg_catalog.min(s.record_number) AS actual_first_record,
                pg_catalog.max(s.record_number) AS actual_last_record
         FROM etl_private.etl_staging AS s
         WHERE s.job_id = b.job_id AND s.batch_no = b.batch_no
       ) AS staged ON true
       WHERE b.job_id = p_job_id
         AND (
           b.batch_no < 1 OR b.batch_no > v_job.expected_batches
           OR b.staged_count <> b.record_count
           OR b.invalid_count <> 0
           OR staged.actual_count <> b.staged_count
           OR staged.actual_first_record IS DISTINCT FROM b.first_record_number
           OR staged.actual_last_record IS DISTINCT FROM b.first_record_number + b.record_count - 1
         )
     ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'staging_incomplete');
  END IF;

  SELECT pg_catalog.count(*) INTO v_actual_staging_count
  FROM etl_private.etl_staging AS s
  WHERE s.job_id = p_job_id;

  IF v_actual_staging_count <> v_job.expected_rows THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'staging_incomplete');
  END IF;
  IF v_batch_warning_count <> v_job.warning_rows THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'warning_count_mismatch');
  END IF;
  IF v_job.method = 'manual'
     AND (v_job.expected_rows <> 1 OR v_job.expected_batches <> 1 OR v_actual_staging_count <> 1) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_count_invalid');
  END IF;
  IF v_job.warning_rows > 0 AND NOT p_acknowledge_warnings THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'warning_acknowledgment_required');
  END IF;

  INSERT INTO etl_private.etl_approval_context (backend_pid, transaction_id, job_id)
  VALUES (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), p_job_id);

  UPDATE etl_private.etl_jobs AS j
  SET status = 'ready',
      review_approved_by = p_approved_by,
      review_approved_at = v_now,
      review_warnings_acknowledged_by = CASE WHEN v_job.warning_rows > 0 THEN p_approved_by END,
      review_warnings_acknowledged_at = CASE WHEN v_job.warning_rows > 0 THEN v_now END,
      updated_at = v_now
  WHERE j.job_id = p_job_id AND j.status = 'review_required'
    AND j.review_approved_by IS NULL AND j.review_approved_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPROVAL_UPDATE_FAILED';
  END IF;

  DELETE FROM etl_private.etl_approval_context AS c
  WHERE c.backend_pid = pg_catalog.pg_backend_pid()
    AND c.transaction_id = pg_catalog.txid_current()
    AND c.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'jobId', p_job_id,
    'method', v_job.method,
    'jobStatus', 'ready',
    'approvedAt', v_now,
    'warningsAcknowledged', v_job.warning_rows > 0
  );
END;
$function$;

ALTER FUNCTION public.etl_approve_job(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_approve_job(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_approve_job(uuid, uuid, boolean)
  TO service_role;

COMMIT;
