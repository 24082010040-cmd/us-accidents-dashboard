BEGIN;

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
        THEN (
          SELECT pg_catalog.count(*)
          FROM pg_catalog.jsonb_object_keys(e.value) AS k(key_name)
        ) <> 26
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

ALTER FUNCTION public.etl_worker_stage_replace_batch(uuid, uuid, integer, text, integer, jsonb, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_worker_stage_replace_batch(uuid, uuid, integer, text, integer, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_worker_stage_replace_batch(uuid, uuid, integer, text, integer, jsonb, jsonb)
  TO service_role;

COMMIT;