BEGIN;

CREATE OR REPLACE FUNCTION public.etl_create_manual_input_job(
  p_requested_by uuid,
  p_record jsonb,
  p_payload_sha256 text,
  p_validation_report jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_record etl_private.etl_staging%ROWTYPE;
  v_stage_record etl_private.etl_staging%ROWTYPE;
  v_warning_rows integer;
BEGIN
  IF p_requested_by IS NULL
     OR p_record IS NULL
     OR pg_catalog.jsonb_typeof(p_record) <> 'object'
     OR p_payload_sha256 IS NULL
     OR p_payload_sha256 !~ '^[0-9a-f]{64}$'
     OR p_validation_report IS NULL
     OR pg_catalog.jsonb_typeof(p_validation_report) <> 'array'
     OR pg_catalog.jsonb_array_length(p_validation_report) > 16 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_invalid');
  END IF;

  IF (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.jsonb_object_keys(p_record) AS k(key_name)
  ) <> 26
     OR NOT (p_record ?& ARRAY[
       'accident_id', 'start_time', 'end_time', 'year', 'month', 'month_name',
       'hour', 'day_name', 'time_category', 'state', 'city', 'start_lat',
       'start_lng', 'severity', 'severity_category', 'is_severe',
       'weather_condition', 'temperature', 'wind_speed', 'pressure',
       'visibility', 'precipitation', 'duration_minutes',
       'duration_minutes_clean', 'duration_flag', 'duration_flag_extreme'
     ]) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_invalid');
  END IF;

  IF pg_catalog.jsonb_typeof(p_record -> 'accident_id') <> 'string'
     OR pg_catalog.btrim(p_record ->> 'accident_id') = ''
     OR pg_catalog.jsonb_typeof(p_record -> 'start_time') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'end_time') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'year') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'month') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'month_name') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'hour') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'day_name') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'time_category') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'state') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'city') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'start_lat') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'start_lng') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'severity') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'severity_category') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'is_severe') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'weather_condition') NOT IN ('string', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'temperature') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'wind_speed') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'pressure') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'visibility') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'precipitation') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'duration_minutes') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'duration_minutes_clean') NOT IN ('number', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'duration_flag') NOT IN ('boolean', 'null')
     OR pg_catalog.jsonb_typeof(p_record -> 'duration_flag_extreme') NOT IN ('boolean', 'null')
     OR (
       pg_catalog.jsonb_typeof(p_record -> 'start_time') = 'string'
       AND p_record ->> 'start_time' !~ '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$'
     )
     OR (
       pg_catalog.jsonb_typeof(p_record -> 'end_time') = 'string'
       AND p_record ->> 'end_time' !~ '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$'
     )
     OR (
       pg_catalog.jsonb_typeof(p_record -> 'state') = 'string'
       AND pg_catalog.char_length(p_record ->> 'state') > 2
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.jsonb_array_elements(p_validation_report) AS w(value)
       WHERE pg_catalog.jsonb_typeof(w.value) <> 'object'
          OR (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(w.value)) <> 3
          OR NOT (w.value ?& ARRAY['column', 'code', 'message'])
          OR pg_catalog.jsonb_typeof(w.value -> 'column') <> 'string'
          OR pg_catalog.jsonb_typeof(w.value -> 'code') <> 'string'
          OR pg_catalog.jsonb_typeof(w.value -> 'message') <> 'string'
          OR w.value ->> 'column' NOT IN ('year', 'month', 'hour')
          OR w.value ->> 'code' NOT IN (
            'start_year_mismatch', 'start_month_mismatch', 'start_hour_mismatch'
          )
     ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_invalid');
  END IF;

  BEGIN
    v_record := pg_catalog.jsonb_populate_record(NULL::etl_private.etl_staging, p_record);
  EXCEPTION
    WHEN OTHERS THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_invalid');
  END;

  IF v_record.accident_id IS NULL
     OR pg_catalog.btrim(v_record.accident_id) = ''
     OR (v_record.month IS NOT NULL AND v_record.month NOT BETWEEN 1 AND 12)
     OR (v_record.hour IS NOT NULL AND v_record.hour NOT BETWEEN 0 AND 23)
     OR (v_record.severity IS NOT NULL AND v_record.severity NOT BETWEEN 1 AND 4)
     OR (v_record.is_severe IS NOT NULL AND v_record.is_severe NOT IN (0, 1))
     OR (v_record.start_lat IS NOT NULL AND v_record.start_lat NOT BETWEEN -90 AND 90)
     OR (v_record.start_lng IS NOT NULL AND v_record.start_lng NOT BETWEEN -180 AND 180)
     OR (v_record.start_time IS NOT NULL AND v_record.end_time < v_record.start_time) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'manual_record_invalid');
  END IF;

  v_warning_rows := CASE
    WHEN pg_catalog.jsonb_array_length(p_validation_report) > 0 THEN 1
    ELSE 0
  END;

  INSERT INTO etl_private.etl_jobs (
    request_key,
    method,
    status,
    requested_by,
    expected_rows,
    expected_batches,
    staged_rows,
    warning_rows,
    created_at,
    updated_at
  )
  VALUES (
    pg_catalog.gen_random_uuid(),
    'manual',
    'created',
    p_requested_by,
    1,
    1,
    0,
    0,
    v_now,
    v_now
  )
  RETURNING job_id INTO v_job_id;

  INSERT INTO etl_private.etl_job_batches (
    job_id,
    batch_no,
    first_record_number,
    record_count,
    payload_sha256,
    status,
    staged_count,
    invalid_count,
    warning_count,
    validation_report,
    attempt_count,
    staged_at
  )
  VALUES (
    v_job_id,
    1,
    1,
    1,
    p_payload_sha256,
    'staged',
    1,
    0,
    v_warning_rows,
    p_validation_report,
    1,
    v_now
  );

  v_stage_record := pg_catalog.jsonb_populate_record(
    NULL::etl_private.etl_staging,
    p_record || pg_catalog.jsonb_build_object(
      'job_id', v_job_id,
      'batch_no', 1,
      'record_number', 1
    )
  );

  INSERT INTO etl_private.etl_staging
  SELECT (v_stage_record).*;

  UPDATE etl_private.etl_jobs AS j
  SET status = 'review_required',
      staged_rows = 1,
      warning_rows = v_warning_rows,
      updated_at = v_now
  WHERE j.job_id = v_job_id
    AND j.method = 'manual'
    AND j.status = 'created'
    AND j.expected_rows = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_MANUAL_JOB_COMPLETION_FAILED';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'jobId', v_job_id,
    'method', 'manual',
    'jobStatus', 'review_required',
    'stagedRows', 1,
    'warningRows', v_warning_rows
  );
END;
$function$;

ALTER FUNCTION public.etl_create_manual_input_job(uuid, jsonb, text, jsonb)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_create_manual_input_job(uuid, jsonb, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_create_manual_input_job(uuid, jsonb, text, jsonb)
  TO service_role;

COMMIT;
