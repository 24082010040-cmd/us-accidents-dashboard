BEGIN;

ALTER TABLE etl_private.etl_jobs
  ADD COLUMN IF NOT EXISTS worker_token uuid,
  ADD COLUMN IF NOT EXISTS worker_lease_expires_at timestamptz;

ALTER TABLE etl_private.etl_jobs
  DROP CONSTRAINT IF EXISTS etl_jobs_upload_worker_lease_ck;

ALTER TABLE etl_private.etl_jobs
  ADD CONSTRAINT etl_jobs_upload_worker_lease_ck
  CHECK (
    (worker_token IS NULL) = (worker_lease_expires_at IS NULL)
  );

REVOKE INSERT, UPDATE, DELETE
  ON TABLE etl_private.etl_job_batches, etl_private.etl_staging
  FROM service_role;

CREATE OR REPLACE FUNCTION etl_private.guard_append_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'append' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'ETL_APPEND_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method IS DISTINCT FROM NEW.method
     AND (OLD.method = 'append' OR NEW.method = 'append') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_JOB_METHOD_IS_IMMUTABLE';
  END IF;

  IF OLD.method = 'append'
     AND OLD.status = 'failed'
     AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_FAILED_JOB_IS_TERMINAL';
  END IF;

  IF OLD.method = 'append'
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('receiving', 'failed'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required'))
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_STATUS_TRANSITION_FORBIDDEN';
  END IF;

  IF OLD.method = 'append'
     AND OLD.status = 'receiving'
     AND NEW.status = 'review_required'
     AND (
       NEW.staged_rows <> NEW.expected_rows
       OR NEW.invalid_rows <> 0
       OR (
         SELECT pg_catalog.count(*)
         FROM etl_private.etl_job_batches AS b
         WHERE b.job_id = OLD.job_id
           AND b.status = 'staged'
           AND b.staged_count = b.record_count
           AND b.invalid_count = 0
       ) <> NEW.expected_batches
       OR EXISTS (
         SELECT 1
         FROM etl_private.etl_job_batches AS b
         WHERE b.job_id = OLD.job_id
           AND b.status <> 'staged'
       )
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_JOB_NOT_READY_FOR_REVIEW';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_replace_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'replace' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'ETL_REPLACE_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method <> 'replace' AND NEW.method <> 'replace' THEN
    RETURN NEW;
  END IF;

  IF OLD.method IS DISTINCT FROM NEW.method THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_REPLACE_JOB_METHOD_IS_IMMUTABLE';
  END IF;

  IF OLD.status = 'failed' AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_REPLACE_FAILED_JOB_IS_TERMINAL';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('receiving', 'failed', 'cancelled'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required', 'cancelled'))
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_REPLACE_STATUS_TRANSITION_FORBIDDEN';
  END IF;

  IF OLD.status = 'receiving'
     AND NEW.status = 'review_required'
     AND (
       NEW.staged_rows <> NEW.expected_rows
       OR NEW.invalid_rows <> 0
       OR (
         SELECT pg_catalog.count(*)
         FROM etl_private.etl_job_batches AS b
         WHERE b.job_id = OLD.job_id
           AND b.status = 'staged'
           AND b.staged_count = b.record_count
           AND b.invalid_count = 0
       ) <> NEW.expected_batches
       OR EXISTS (
         SELECT 1
         FROM etl_private.etl_job_batches AS b
         WHERE b.job_id = OLD.job_id
           AND b.status <> 'staged'
       )
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_REPLACE_JOB_NOT_READY_FOR_REVIEW';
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
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_UPLOAD_WORKER_LEASE_REQUIRED';
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION etl_private.guard_append_job_status() OWNER TO postgres;
ALTER FUNCTION etl_private.guard_replace_job_status() OWNER TO postgres;
ALTER FUNCTION etl_private.guard_upload_worker_fence() OWNER TO postgres;

REVOKE ALL ON FUNCTION etl_private.guard_append_job_status()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION etl_private.guard_replace_job_status()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION etl_private.guard_upload_worker_fence()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS etl_jobs_replace_status_guard
  ON etl_private.etl_jobs;
CREATE TRIGGER etl_jobs_replace_status_guard
BEFORE INSERT OR UPDATE ON etl_private.etl_jobs
FOR EACH ROW
EXECUTE FUNCTION etl_private.guard_replace_job_status();

DROP TRIGGER IF EXISTS etl_jobs_upload_worker_fence
  ON etl_private.etl_jobs;
CREATE TRIGGER etl_jobs_upload_worker_fence
BEFORE UPDATE ON etl_private.etl_jobs
FOR EACH ROW
EXECUTE FUNCTION etl_private.guard_upload_worker_fence();

CREATE OR REPLACE FUNCTION public.etl_worker_claim_upload_job(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_intent etl_private.etl_upload_intents%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_token uuid;
BEGIN
  IF p_job_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_job_id');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;

  IF v_job.method NOT IN ('append', 'replace') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_method_invalid');
  END IF;

  IF v_job.status = 'review_required' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'alreadyComplete', true,
      'jobId', v_job.job_id,
      'expectedRows', v_job.expected_rows,
      'expectedBatches', v_job.expected_batches
    );
  END IF;

  IF v_job.status NOT IN ('created', 'receiving') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'job_status_invalid',
      'status', v_job.status
    );
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.job_id = v_job.job_id
    AND i.requested_by = v_job.requested_by;

  IF NOT FOUND
     OR v_intent.status <> 'job_created'
     OR v_intent.method IS DISTINCT FROM v_job.method
     OR v_intent.source_sha256 IS DISTINCT FROM v_job.source_sha256
     OR v_intent.expected_rows IS DISTINCT FROM v_job.expected_rows
     OR v_intent.expected_batches IS DISTINCT FROM v_job.expected_batches THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_link_invalid');
  END IF;

  IF v_intent.bucket_id IS DISTINCT FROM 'etl-source-files'
     OR v_intent.object_path IS DISTINCT FROM (
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv'
     )
     OR v_intent.content_type IS NULL
     OR v_intent.content_type NOT IN (
       'text/csv',
       'application/csv',
       'application/vnd.ms-excel',
       'application/octet-stream',
       'text/plain'
     )
     OR v_intent.source_sha256 IS NULL
     OR v_intent.source_sha256 !~ '^[0-9a-f]{64}$'
     OR v_intent.actual_size_bytes IS NULL
     OR v_intent.actual_size_bytes < 1
     OR v_intent.expected_rows IS NULL
     OR v_intent.expected_batches IS NULL
     OR v_intent.expected_rows < 1
     OR v_intent.expected_rows > 1073741823500
     OR (
       v_intent.method = 'append'
       AND v_intent.expected_rows > 1000000
     ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'source_metadata_invalid');
  END IF;

  IF v_intent.expected_batches <> ((v_intent.expected_rows + 499) / 500)::integer THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'source_metadata_invalid');
  END IF;

  IF v_job.column_mapping IS NULL
     OR v_job.mapping_source_sha256 IS DISTINCT FROM v_intent.source_sha256 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_required');
  END IF;

  IF v_job.worker_token IS NOT NULL
     AND v_job.worker_lease_expires_at > v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_in_progress');
  END IF;

  v_token := pg_catalog.gen_random_uuid();
  PERFORM pg_catalog.set_config('etl.upload_worker_token', v_token::text, true);

  UPDATE etl_private.etl_jobs AS j
  SET status = 'receiving',
      worker_token = v_token,
      worker_lease_expires_at = v_now + INTERVAL '15 minutes',
      updated_at = v_now
  WHERE j.job_id = p_job_id
  RETURNING j.* INTO v_job;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'alreadyComplete', false,
    'jobId', v_job.job_id,
    'uploadId', v_intent.upload_id,
    'method', v_intent.method,
    'bucketId', v_intent.bucket_id,
    'objectPath', v_intent.object_path,
    'contentType', v_intent.content_type,
    'sourceSha256', v_intent.source_sha256,
    'actualSizeBytes', v_intent.actual_size_bytes,
    'expectedRows', v_intent.expected_rows,
    'expectedBatches', v_intent.expected_batches,
    'mapping', v_job.column_mapping,
    'workerToken', v_token,
    'leaseExpiresAt', v_job.worker_lease_expires_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_renew_upload_job(
  p_job_id uuid,
  p_worker_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.status <> 'receiving'
     OR v_job.worker_token IS DISTINCT FROM p_worker_token
     OR v_job.worker_lease_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  PERFORM pg_catalog.set_config(
    'etl.upload_worker_token',
    p_worker_token::text,
    true
  );

  UPDATE etl_private.etl_jobs AS j
  SET worker_lease_expires_at = v_now + INTERVAL '15 minutes',
      updated_at = v_now
  WHERE j.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'worker_lease_expires_at', v_now + INTERVAL '15 minutes'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_release_upload_job(
  p_job_id uuid,
  p_worker_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.status <> 'receiving'
     OR v_job.worker_token IS DISTINCT FROM p_worker_token THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);
  UPDATE etl_private.etl_jobs AS j
  SET worker_token = NULL,
      worker_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE j.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'jobStatus', 'receiving');
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_fail_upload_job(
  p_job_id uuid,
  p_worker_token uuid,
  p_error_code text,
  p_error_message text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_message text;
BEGIN
  IF p_job_id IS NULL
     OR p_worker_token IS NULL
     OR p_error_code IS NULL
     OR p_error_code !~ '^[a-z0-9_]{1,64}$'
     OR pg_catalog.length(COALESCE(p_error_message, '')) > 500 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND OR v_job.worker_token IS DISTINCT FROM p_worker_token THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  IF v_job.status = 'failed' THEN
    PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);
    UPDATE etl_private.etl_jobs AS j
    SET worker_token = NULL,
        worker_lease_expires_at = NULL,
        updated_at = pg_catalog.now()
    WHERE j.job_id = p_job_id;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'alreadyFailed', true);
  END IF;

  IF v_job.status <> 'receiving'
     OR v_job.worker_lease_expires_at <= pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  v_message := pg_catalog.left(
    COALESCE(NULLIF(pg_catalog.btrim(p_error_message), ''), 'Upload worker failed.'),
    500
  );
  PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);

  UPDATE etl_private.etl_jobs AS j
  SET status = 'failed',
      last_error_code = p_error_code,
      last_error_message = v_message,
      worker_token = NULL,
      worker_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE j.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'alreadyFailed', false,
    'jobStatus', 'failed',
    'errorCode', p_error_code
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_stage_append_batch(
  p_job_id uuid,
  p_worker_token uuid,
  p_batch_no integer,
  p_payload_sha256 text,
  p_warning_count integer,
  p_validation_report jsonb,
  p_records jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_result jsonb;
BEGIN
  IF p_job_id IS NULL OR p_worker_token IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.method <> 'append'
     OR v_job.status <> 'receiving'
     OR v_job.worker_token IS DISTINCT FROM p_worker_token
     OR v_job.worker_lease_expires_at <= pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);
  v_result := public.etl_stage_append_batch(
    p_job_id,
    p_batch_no,
    p_payload_sha256,
    p_warning_count,
    p_validation_report,
    p_records
  );

  IF v_result IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'jobStatus', 'receiving'
    );
  END IF;
  IF pg_catalog.jsonb_typeof(v_result) = 'object'
     AND v_result ? 'ok' THEN
    RETURN v_result;
  END IF;
  RETURN v_result || pg_catalog.jsonb_build_object(
    'ok', true,
    'jobStatus', 'receiving'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_stage_replace_batch(
  p_job_id uuid,
  p_worker_token uuid,
  p_batch_no integer,
  p_payload_sha256 text,
  p_warning_count integer,
  p_validation_report jsonb,
  p_records jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_batch etl_private.etl_job_batches%ROWTYPE;
  v_record_count integer;
  v_expected_count integer;
  v_first_record_number bigint;
  v_staged_count integer;
BEGIN
  IF p_job_id IS NULL
     OR p_worker_token IS NULL
     OR p_batch_no IS NULL
     OR p_batch_no < 1
     OR p_payload_sha256 IS NULL
     OR p_payload_sha256 !~ '^[0-9a-f]{64}$'
     OR p_warning_count IS NULL
     OR p_validation_report IS NULL
     OR pg_catalog.jsonb_typeof(p_validation_report) <> 'array'
     OR p_records IS NULL
     OR pg_catalog.jsonb_typeof(p_records) <> 'array' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_batch_invalid');
  END IF;

  v_record_count := pg_catalog.jsonb_array_length(p_records);
  IF v_record_count < 1 OR v_record_count > 500
     OR p_warning_count < 0 OR p_warning_count > v_record_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_batch_invalid');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_records) AS e(value)
    WHERE CASE
      WHEN pg_catalog.jsonb_typeof(e.value) = 'object'
        THEN pg_catalog.jsonb_object_length(e.value) <> 26
      ELSE true
    END
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_records) AS e(value)
    CROSS JOIN LATERAL pg_catalog.jsonb_object_keys(
      CASE
        WHEN pg_catalog.jsonb_typeof(e.value) = 'object' THEN e.value
        ELSE '{}'::jsonb
      END
    ) AS k(key_name)
    WHERE k.key_name <> ALL (ARRAY[
      'accident_id', 'start_time', 'end_time', 'year', 'month', 'month_name',
      'hour', 'day_name', 'time_category', 'state', 'city', 'start_lat',
      'start_lng', 'severity', 'severity_category', 'is_severe',
      'weather_condition', 'temperature', 'wind_speed', 'pressure',
      'visibility', 'precipitation', 'duration_minutes',
      'duration_minutes_clean', 'duration_flag', 'duration_flag_extreme'
    ]::text[])
  ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_record_shape_invalid');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_records) AS e(value)
    WHERE pg_catalog.jsonb_typeof(e.value -> 'accident_id') <> 'string'
       OR pg_catalog.jsonb_typeof(e.value -> 'start_time') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'end_time') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'year') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'month') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'month_name') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'hour') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'day_name') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'time_category') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'state') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'city') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'start_lat') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'start_lng') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'severity') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'severity_category') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'is_severe') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'weather_condition') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'temperature') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'wind_speed') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'pressure') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'visibility') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'precipitation') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'duration_minutes') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'duration_minutes_clean') NOT IN ('number', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'duration_flag') NOT IN ('boolean', 'null')
       OR pg_catalog.jsonb_typeof(e.value -> 'duration_flag_extreme') NOT IN ('boolean', 'null')
  ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_record_shape_invalid');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_to_recordset(p_records) AS r(accident_id text)
    WHERE r.accident_id IS NULL OR pg_catalog.btrim(r.accident_id) = ''
  ) OR EXISTS (
    SELECT r.accident_id
    FROM pg_catalog.jsonb_to_recordset(p_records) AS r(accident_id text)
    GROUP BY r.accident_id
    HAVING pg_catalog.count(*) > 1
  ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_duplicate_accident_id');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.method <> 'replace'
     OR v_job.status <> 'receiving'
     OR v_job.worker_token IS DISTINCT FROM p_worker_token
     OR v_job.worker_lease_expires_at <= pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  IF p_batch_no > v_job.expected_batches THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_batch_out_of_range');
  END IF;

  v_first_record_number := ((p_batch_no::bigint - 1) * 500) + 1;
  v_expected_count := LEAST(
    500::bigint,
    v_job.expected_rows - v_first_record_number + 1
  )::integer;
  IF v_record_count <> v_expected_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_batch_count_mismatch');
  END IF;

  SELECT b.*
  INTO v_batch
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id
    AND b.batch_no = p_batch_no
  FOR UPDATE;

  IF FOUND THEN
    IF v_batch.status = 'staged'
       AND v_batch.payload_sha256 = p_payload_sha256
       AND v_batch.record_count = v_record_count
       AND v_batch.warning_count = p_warning_count THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'jobId', p_job_id,
        'batchNo', p_batch_no,
        'stagedRows', v_batch.staged_count,
        'replayed', true,
        'jobStatus', v_job.status
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_staged_batch_conflict');
  END IF;

  PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);

  BEGIN
    INSERT INTO etl_private.etl_job_batches (
      job_id,
      batch_no,
      first_record_number,
      record_count,
      payload_sha256,
      status,
      attempt_count
    )
    VALUES (
      p_job_id,
      p_batch_no,
      v_first_record_number,
      v_record_count,
      p_payload_sha256,
      'pending',
      1
    );

    INSERT INTO etl_private.etl_staging
    SELECT (
      pg_catalog.jsonb_populate_record(
        NULL::etl_private.etl_staging,
        e.value || pg_catalog.jsonb_build_object(
          'job_id', p_job_id,
          'batch_no', p_batch_no,
          'record_number', v_first_record_number + e.ordinality - 1
        )
      )
    ).*
    FROM pg_catalog.jsonb_array_elements(p_records) WITH ORDINALITY AS e(value, ordinality);

    UPDATE etl_private.etl_job_batches AS b
    SET status = 'staged',
        staged_count = v_record_count,
        invalid_count = 0,
        warning_count = p_warning_count,
        validation_report = p_validation_report,
        staged_at = pg_catalog.now()
    WHERE b.job_id = p_job_id
      AND b.batch_no = p_batch_no;

    UPDATE etl_private.etl_jobs AS j
    SET status = 'receiving',
        staged_rows = j.staged_rows + v_record_count,
        warning_rows = j.warning_rows + p_warning_count,
        updated_at = pg_catalog.now()
    WHERE j.job_id = p_job_id;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', false,
        'code', 'replace_duplicate_accident_id'
      );
    WHEN OTHERS THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', false,
        'code', 'replace_batch_stage_failed'
      );
  END;

  SELECT b.staged_count
  INTO v_staged_count
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id
    AND b.batch_no = p_batch_no;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'jobId', p_job_id,
    'batchNo', p_batch_no,
    'stagedRows', v_staged_count,
    'replayed', false,
    'jobStatus', 'receiving'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_worker_complete_upload_job(
  p_job_id uuid,
  p_worker_token uuid,
  p_total_records bigint,
  p_valid_records bigint,
  p_invalid_records bigint,
  p_batch_count integer,
  p_warning_rows bigint,
  p_preflight_summary jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_intent etl_private.etl_upload_intents%ROWTYPE;
  v_staged_batches bigint;
  v_staged_rows bigint;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_job_id IS NULL
     OR p_worker_token IS NULL
     OR p_total_records IS NULL
     OR p_valid_records IS NULL
     OR p_invalid_records IS NULL
     OR p_batch_count IS NULL
     OR p_warning_rows IS NULL
     OR p_preflight_summary IS NULL
     OR pg_catalog.jsonb_typeof(p_preflight_summary) <> 'object'
     OR pg_catalog.octet_length(p_preflight_summary::text) > 65536 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_completion_invalid');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_job.status <> 'receiving'
     OR v_job.worker_token IS DISTINCT FROM p_worker_token
     OR v_job.worker_lease_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_lost');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.job_id = v_job.job_id
    AND i.requested_by = v_job.requested_by;

  IF NOT FOUND
     OR v_intent.status <> 'job_created'
     OR v_intent.source_sha256 IS DISTINCT FROM v_job.source_sha256
     OR v_intent.expected_rows IS DISTINCT FROM v_job.expected_rows
     OR v_intent.expected_batches IS DISTINCT FROM v_job.expected_batches THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_link_invalid');
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (
      WHERE b.status = 'staged'
        AND b.staged_count = b.record_count
        AND b.invalid_count = 0
    ),
    COALESCE(pg_catalog.sum(b.staged_count), 0)
  INTO v_staged_batches, v_staged_rows
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id;

  IF p_total_records <> v_job.expected_rows
     OR p_valid_records <> v_job.expected_rows
     OR p_invalid_records <> 0
     OR p_batch_count <> v_job.expected_batches
     OR p_warning_rows <> v_job.warning_rows
     OR v_job.staged_rows <> v_job.expected_rows
     OR v_job.invalid_rows <> 0
     OR v_staged_batches <> v_job.expected_batches
     OR v_staged_rows <> v_job.expected_rows
     OR EXISTS (
       SELECT 1
       FROM etl_private.etl_job_batches AS b
       WHERE b.job_id = p_job_id
         AND b.status <> 'staged'
     ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_counts_mismatch');
  END IF;

  PERFORM pg_catalog.set_config('etl.upload_worker_token', p_worker_token::text, true);
  UPDATE etl_private.etl_jobs AS j
  SET status = 'review_required',
      preflight_summary = p_preflight_summary,
      worker_token = NULL,
      worker_lease_expires_at = NULL,
      updated_at = v_now
  WHERE j.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'jobId', p_job_id,
    'jobStatus', 'review_required',
    'replayed', false
  );
END;
$function$;

ALTER FUNCTION public.etl_worker_claim_upload_job(uuid) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_renew_upload_job(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_release_upload_job(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_fail_upload_job(uuid, uuid, text, text) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_stage_append_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_stage_replace_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) OWNER TO postgres;
ALTER FUNCTION public.etl_worker_complete_upload_job(
  uuid, uuid, bigint, bigint, bigint, integer, bigint, jsonb
) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_worker_claim_upload_job(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_renew_upload_job(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_release_upload_job(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_fail_upload_job(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_stage_append_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_stage_replace_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_worker_complete_upload_job(
  uuid, uuid, bigint, bigint, bigint, integer, bigint, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_worker_claim_upload_job(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_renew_upload_job(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_release_upload_job(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_fail_upload_job(uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_stage_append_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_stage_replace_batch(
  uuid, uuid, integer, text, integer, jsonb, jsonb
) TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_complete_upload_job(
  uuid, uuid, bigint, bigint, bigint, integer, bigint, jsonb
) TO service_role;

COMMIT;
