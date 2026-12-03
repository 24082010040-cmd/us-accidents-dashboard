BEGIN;

CREATE TABLE etl_private.etl_finalization_context (
  backend_pid integer NOT NULL,
  transaction_id bigint NOT NULL,
  job_id uuid NOT NULL REFERENCES etl_private.etl_jobs(job_id) ON DELETE CASCADE,
  PRIMARY KEY (backend_pid, transaction_id, job_id)
);
ALTER TABLE etl_private.etl_finalization_context OWNER TO postgres;
ALTER TABLE etl_private.etl_finalization_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE etl_private.etl_finalization_context
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION etl_private.guard_append_job_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE v_approval_context boolean; v_finalization_context boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'append' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.method IS DISTINCT FROM NEW.method AND (OLD.method = 'append' OR NEW.method = 'append') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_METHOD_IS_IMMUTABLE';
  END IF;
  IF OLD.method = 'append' AND OLD.status = 'failed' AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_FAILED_JOB_IS_TERMINAL';
  END IF;
  IF OLD.status = 'review_required' AND NEW.status = 'ready' THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_approval_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_approval_context;
    IF OLD.method = 'append' AND v_approval_context
       AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND ((NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
             AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0 AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at))
       AND OLD.staged_rows = NEW.staged_rows AND OLD.invalid_rows = NEW.invalid_rows
       AND OLD.warning_rows = NEW.warning_rows
       AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
       AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.status = 'ready' AND NEW.status = 'completed' THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_finalization_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_finalization_context;
    IF OLD.method = 'append' AND v_finalization_context
       AND OLD.review_approved_by IS NOT NULL AND OLD.review_approved_at IS NOT NULL
       AND NEW.review_approved_by IS NOT DISTINCT FROM OLD.review_approved_by
       AND NEW.review_approved_at IS NOT DISTINCT FROM OLD.review_approved_at
       AND NEW.staged_rows = OLD.staged_rows AND NEW.invalid_rows = OLD.invalid_rows
       AND NEW.warning_rows = OLD.warning_rows
       AND NEW.worker_token IS NOT DISTINCT FROM OLD.worker_token
       AND NEW.worker_lease_expires_at IS NOT DISTINCT FROM OLD.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.method = 'append' AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'created' AND NEW.status IN ('receiving', 'failed'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required'))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_STATUS_TRANSITION_FORBIDDEN';
  END IF;
  IF OLD.method = 'append' AND OLD.status = 'receiving' AND NEW.status = 'review_required'
     AND (NEW.staged_rows <> NEW.expected_rows OR NEW.invalid_rows <> 0
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches b
           WHERE b.job_id = OLD.job_id AND b.status = 'staged'
             AND b.staged_count = b.record_count AND b.invalid_count = 0) <> NEW.expected_batches
       OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches b
                  WHERE b.job_id = OLD.job_id AND b.status <> 'staged')) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_APPEND_JOB_NOT_READY_FOR_REVIEW';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_replace_job_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE v_approval_context boolean; v_finalization_context boolean;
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
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_approval_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_approval_context;
    IF v_approval_context AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND ((NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
             AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0 AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at))
       AND OLD.staged_rows = NEW.staged_rows AND OLD.invalid_rows = NEW.invalid_rows
       AND OLD.warning_rows = NEW.warning_rows
       AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
       AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.status = 'ready' AND NEW.status = 'completed' THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_finalization_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_finalization_context;
    IF v_finalization_context AND OLD.review_approved_by IS NOT NULL AND OLD.review_approved_at IS NOT NULL
       AND NEW.review_approved_by IS NOT DISTINCT FROM OLD.review_approved_by
       AND NEW.review_approved_at IS NOT DISTINCT FROM OLD.review_approved_at
       AND NEW.staged_rows = OLD.staged_rows AND NEW.invalid_rows = OLD.invalid_rows
       AND NEW.warning_rows = OLD.warning_rows
       AND NEW.worker_token IS NOT DISTINCT FROM OLD.worker_token
       AND NEW.worker_lease_expires_at IS NOT DISTINCT FROM OLD.worker_lease_expires_at THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'created' AND NEW.status IN ('receiving', 'failed', 'cancelled'))
       OR (OLD.status = 'receiving' AND NEW.status IN ('failed', 'review_required', 'cancelled'))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_STATUS_TRANSITION_FORBIDDEN';
  END IF;
  IF OLD.status = 'receiving' AND NEW.status = 'review_required'
     AND (NEW.staged_rows <> NEW.expected_rows OR NEW.invalid_rows <> 0
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches b
           WHERE b.job_id = OLD.job_id AND b.status = 'staged'
             AND b.staged_count = b.record_count AND b.invalid_count = 0) <> NEW.expected_batches
       OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches b
                  WHERE b.job_id = OLD.job_id AND b.status <> 'staged')) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_REPLACE_JOB_NOT_READY_FOR_REVIEW';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION etl_private.guard_manual_job_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE v_approval_context boolean; v_finalization_context boolean;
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
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_job_batches b
           WHERE b.job_id = OLD.job_id AND b.batch_no = 1 AND b.status = 'staged'
             AND b.record_count = 1 AND b.staged_count = 1 AND b.invalid_count = 0) <> 1
       OR (SELECT pg_catalog.count(*) FROM etl_private.etl_staging s WHERE s.job_id = OLD.job_id) <> 1 THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_MANUAL_JOB_NOT_READY_FOR_REVIEW';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'review_required' AND NEW.status = 'ready' THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_approval_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_approval_context;
    IF v_approval_context AND OLD.review_approved_by IS NULL AND NEW.review_approved_by IS NOT NULL
       AND OLD.review_approved_at IS NULL AND NEW.review_approved_at IS NOT NULL
       AND ((NEW.warning_rows = 0 AND NEW.review_warnings_acknowledged_by IS NULL
             AND NEW.review_warnings_acknowledged_at IS NULL)
         OR (NEW.warning_rows > 0 AND NEW.review_warnings_acknowledged_by = NEW.review_approved_by
             AND NEW.review_warnings_acknowledged_at = NEW.review_approved_at))
       AND OLD.expected_rows = 1 AND NEW.expected_rows = 1
       AND OLD.expected_batches = 1 AND NEW.expected_batches = 1
       AND OLD.staged_rows = 1 AND NEW.staged_rows = 1
       AND OLD.invalid_rows = 0 AND NEW.invalid_rows = 0 THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.status = 'ready' AND NEW.status = 'completed' THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_finalization_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_finalization_context;
    IF v_finalization_context AND OLD.review_approved_by IS NOT NULL AND OLD.review_approved_at IS NOT NULL
       AND NEW.review_approved_by IS NOT DISTINCT FROM OLD.review_approved_by
       AND NEW.review_approved_at IS NOT DISTINCT FROM OLD.review_approved_at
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
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
DECLARE v_expected_token uuid; v_session_token text; v_approval_context boolean; v_finalization_context boolean;
BEGIN
  IF OLD.source_sha256 IS NULL OR NOT (
    NEW.status IS DISTINCT FROM OLD.status OR NEW.staged_rows IS DISTINCT FROM OLD.staged_rows
    OR NEW.invalid_rows IS DISTINCT FROM OLD.invalid_rows OR NEW.warning_rows IS DISTINCT FROM OLD.warning_rows
    OR NEW.worker_token IS DISTINCT FROM OLD.worker_token
    OR NEW.worker_lease_expires_at IS DISTINCT FROM OLD.worker_lease_expires_at) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'review_required' AND NEW.status = 'ready'
     AND OLD.staged_rows = NEW.staged_rows AND OLD.invalid_rows = NEW.invalid_rows
     AND OLD.warning_rows = NEW.warning_rows AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
     AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_approval_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_approval_context;
    IF v_approval_context THEN RETURN NEW; END IF;
  END IF;
  IF OLD.status = 'ready' AND NEW.status = 'completed'
     AND OLD.staged_rows = NEW.staged_rows AND OLD.invalid_rows = NEW.invalid_rows
     AND OLD.warning_rows = NEW.warning_rows AND OLD.worker_token IS NOT DISTINCT FROM NEW.worker_token
     AND OLD.worker_lease_expires_at IS NOT DISTINCT FROM NEW.worker_lease_expires_at THEN
    SELECT EXISTS (SELECT 1 FROM etl_private.etl_finalization_context c
      WHERE c.backend_pid = pg_catalog.pg_backend_pid()
        AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = OLD.job_id)
      INTO v_finalization_context;
    IF v_finalization_context THEN RETURN NEW; END IF;
  END IF;
  v_session_token := pg_catalog.current_setting('etl.upload_worker_token', true);
  IF OLD.worker_token IS NOT NULL AND OLD.worker_lease_expires_at <= pg_catalog.now()
     AND NEW.worker_token IS NOT NULL AND NEW.worker_token IS DISTINCT FROM OLD.worker_token THEN
    v_expected_token := NEW.worker_token;
  ELSIF OLD.worker_token IS NULL THEN
    v_expected_token := NEW.worker_token;
  ELSE
    v_expected_token := OLD.worker_token;
  END IF;
  IF v_expected_token IS NULL OR v_session_token IS DISTINCT FROM v_expected_token::text THEN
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

CREATE OR REPLACE FUNCTION public.etl_finalize_job(
  p_job_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_target_has_unique_accident_id boolean;
  v_has_inbound_foreign_keys boolean;
  v_batch_count bigint;
  v_batch_record_count bigint;
  v_batch_staged_count bigint;
  v_batch_invalid_count bigint;
  v_batch_warning_count bigint;
  v_actual_staging_count bigint;
  v_distinct_staging_ids bigint;
  v_batches_consistent boolean;
  v_inserted_rows bigint;
BEGIN
  IF p_job_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'finalization_request_invalid');
  END IF;

  -- Serialize all ETL loads, including different job IDs, for this target table.
  PERFORM pg_catalog.pg_advisory_xact_lock(20261203, 40000);
  SELECT j.* INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;
  IF v_job.status = 'completed' THEN
    IF v_job.review_approved_by IS NULL OR v_job.review_approved_at IS NULL OR v_job.completed_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'completed_job_metadata_invalid');
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'ok', true, 'jobId', v_job.job_id, 'method', v_job.method,
      'jobStatus', 'completed', 'completedAt', v_job.completed_at,
      'completedRows', v_job.staged_rows, 'replayed', true
    );
  END IF;
  IF v_job.status <> 'ready' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'status_conflict');
  END IF;
  IF v_job.method NOT IN ('append', 'replace', 'manual') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'method_invalid');
  END IF;
  IF v_job.review_approved_by IS NULL OR v_job.review_approved_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'approval_missing');
  END IF;
  IF (v_job.worker_token IS NULL) <> (v_job.worker_lease_expires_at IS NULL)
     OR (v_job.worker_token IS NOT NULL AND v_job.worker_lease_expires_at > v_now) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'worker_lease_active');
  END IF;
  IF v_job.invalid_rows <> 0 OR v_job.expected_rows < 1 OR v_job.expected_batches < 1
     OR v_job.staged_rows <> v_job.expected_rows THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'staging_incomplete');
  END IF;
  IF v_job.warning_rows > 0 AND
     (v_job.review_warnings_acknowledged_by IS DISTINCT FROM v_job.review_approved_by
      OR v_job.review_warnings_acknowledged_at IS DISTINCT FROM v_job.review_approved_at) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'warning_acknowledgment_missing');
  END IF;

  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(b.record_count), 0),
         COALESCE(pg_catalog.sum(b.staged_count), 0), COALESCE(pg_catalog.sum(b.invalid_count), 0),
         COALESCE(pg_catalog.sum(b.warning_count), 0),
         COALESCE(pg_catalog.bool_and(b.status = 'staged'
           AND b.batch_no BETWEEN 1 AND v_job.expected_batches
           AND b.staged_count = b.record_count AND b.invalid_count = 0
           AND actual.actual_count = b.staged_count
           AND actual.actual_first_record IS NOT DISTINCT FROM b.first_record_number
           AND actual.actual_last_record IS NOT DISTINCT FROM b.first_record_number + b.record_count - 1), false)
  INTO v_batch_count, v_batch_record_count, v_batch_staged_count,
       v_batch_invalid_count, v_batch_warning_count, v_batches_consistent
  FROM etl_private.etl_job_batches AS b
  LEFT JOIN LATERAL (
    SELECT pg_catalog.count(*) AS actual_count,
           pg_catalog.min(s.record_number) AS actual_first_record,
           pg_catalog.max(s.record_number) AS actual_last_record
    FROM etl_private.etl_staging AS s
    WHERE s.job_id = b.job_id AND s.batch_no = b.batch_no
  ) AS actual ON true
  WHERE b.job_id = p_job_id;

  SELECT pg_catalog.count(*), pg_catalog.count(DISTINCT s.accident_id)
  INTO v_actual_staging_count, v_distinct_staging_ids
  FROM etl_private.etl_staging AS s WHERE s.job_id = p_job_id;
  IF v_batch_count <> v_job.expected_batches OR v_batch_record_count <> v_job.expected_rows
     OR v_batch_staged_count <> v_job.expected_rows OR v_batch_invalid_count <> 0
     OR v_batch_warning_count <> v_job.warning_rows OR NOT v_batches_consistent
     OR v_actual_staging_count <> v_job.expected_rows
     OR v_distinct_staging_ids <> v_actual_staging_count
     OR EXISTS (SELECT 1 FROM etl_private.etl_job_batches b
                WHERE b.job_id = p_job_id AND b.status <> 'staged') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'staging_incomplete');
  END IF;
  IF v_job.method = 'manual' AND
     (v_job.expected_rows <> 1 OR v_job.expected_batches <> 1 OR v_actual_staging_count <> 1) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_count_invalid');
  END IF;

  -- Hold a relation lock before catalog checks so target indexes/FKs cannot change underneath us.
  IF v_job.method = 'replace' THEN
    LOCK TABLE public.accidents IN SHARE ROW EXCLUSIVE MODE;
  ELSE
    LOCK TABLE public.accidents IN ROW EXCLUSIVE MODE;
  END IF;

  -- Do not rely on a pre-check alone: a valid target unique key closes concurrent insert races.
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid
      AND a.attname = 'accident_id' AND a.attnum = i.indkey[0]
    WHERE i.indrelid = 'public.accidents'::regclass
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts = 1
  ) INTO v_target_has_unique_accident_id;
  IF NOT v_target_has_unique_accident_id THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'target_unique_key_missing');
  END IF;

  IF v_job.method = 'replace' THEN
    -- Conservatively block Replace whenever any table references the target.
    SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid = 'public.accidents'::regclass)
    INTO v_has_inbound_foreign_keys;
    IF v_has_inbound_foreign_keys THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_foreign_keys_present');
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM etl_private.etl_staging s
      JOIN public.accidents a ON a.accident_id = s.accident_id
      WHERE s.job_id = p_job_id) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'duplicate_accident_id');
    END IF;
  END IF;

  -- An exception block is a subtransaction: Replace DELETE and partial INSERT both roll back.
  BEGIN
    IF v_job.method = 'replace' THEN
      DELETE FROM public.accidents;
    END IF;

    INSERT INTO public.accidents (
      accident_id, start_time, end_time, year, month, month_name,
      hour, day_name, time_category, state, city, start_lat, start_lng,
      severity, severity_category, is_severe, weather_condition, temperature,
      wind_speed, pressure, visibility, precipitation, duration_minutes,
      duration_minutes_clean, duration_flag, duration_flag_extreme
    )
    SELECT s.accident_id, s.start_time, s.end_time, s.year, s.month, s.month_name,
           s.hour, s.day_name, s.time_category, s.state, s.city, s.start_lat, s.start_lng,
           s.severity, s.severity_category, s.is_severe, s.weather_condition, s.temperature,
           s.wind_speed, s.pressure, s.visibility, s.precipitation, s.duration_minutes,
           s.duration_minutes_clean, s.duration_flag, s.duration_flag_extreme
    FROM etl_private.etl_staging AS s
    WHERE s.job_id = p_job_id
    ORDER BY s.record_number;
    GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
    IF v_inserted_rows <> v_job.expected_rows THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ETL_FINALIZATION_ROW_COUNT_MISMATCH';
    END IF;
  EXCEPTION WHEN unique_violation THEN
    IF v_job.method = 'replace' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'replace_duplicate_accident_id');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'duplicate_accident_id');
  END;

  INSERT INTO etl_private.etl_finalization_context (backend_pid, transaction_id, job_id)
  VALUES (pg_catalog.pg_backend_pid(), pg_catalog.txid_current(), p_job_id);

  UPDATE etl_private.etl_jobs AS j
  SET status = 'completed', completed_at = v_now, updated_at = v_now
  WHERE j.job_id = p_job_id AND j.status = 'ready'
    AND j.review_approved_by IS NOT NULL AND j.review_approved_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ETL_FINALIZATION_STATUS_UPDATE_FAILED';
  END IF;

  DELETE FROM etl_private.etl_finalization_context AS c
  WHERE c.backend_pid = pg_catalog.pg_backend_pid()
    AND c.transaction_id = pg_catalog.txid_current() AND c.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true, 'jobId', p_job_id, 'method', v_job.method,
    'jobStatus', 'completed', 'completedAt', v_now,
    'completedRows', v_inserted_rows, 'replayed', false
  );
END;
$function$;

ALTER FUNCTION public.etl_finalize_job(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_finalize_job(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_finalize_job(uuid) TO service_role;

COMMIT;
