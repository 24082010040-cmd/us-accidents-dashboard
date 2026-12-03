CREATE OR REPLACE FUNCTION public.etl_create_append_job(
  p_request_key uuid,
  p_requested_by uuid,
  p_expected_rows bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_expected_batches integer;
  v_inserted integer;
BEGIN
  IF p_request_key IS NULL
     OR p_requested_by IS NULL
     OR p_expected_rows IS NULL
     OR p_expected_rows < 1
     OR p_expected_rows > 1000000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_INVALID_APPEND_JOB';
  END IF;

  v_expected_batches := ((p_expected_rows + 499) / 500)::integer;

  INSERT INTO etl_private.etl_jobs (
    request_key,
    method,
    status,
    requested_by,
    expected_rows,
    expected_batches
  )
  VALUES (
    p_request_key,
    'append',
    'created',
    p_requested_by,
    p_expected_rows,
    v_expected_batches
  )
  ON CONFLICT (request_key) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.request_key = p_request_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0002',
      MESSAGE = 'ETL_APPEND_JOB_NOT_FOUND';
  END IF;

  IF v_job.method <> 'append'
     OR v_job.requested_by <> p_requested_by
     OR v_job.expected_rows <> p_expected_rows
     OR v_job.expected_batches <> v_expected_batches THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'ETL_APPEND_REQUEST_KEY_CONFLICT';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'jobId', v_job.job_id,
    'expectedRows', v_job.expected_rows,
    'expectedBatches', v_job.expected_batches,
    'replayed', v_inserted = 0
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_stage_append_batch(
  p_job_id uuid,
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
BEGIN
  IF p_job_id IS NULL
     OR p_batch_no IS NULL
     OR p_batch_no < 1
     OR p_payload_sha256 IS NULL
     OR p_payload_sha256 !~ '^[0-9a-f]{64}$'
     OR p_warning_count IS NULL
     OR p_validation_report IS NULL
     OR pg_catalog.jsonb_typeof(p_validation_report) <> 'array'
     OR p_records IS NULL
     OR pg_catalog.jsonb_typeof(p_records) <> 'array' THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_INVALID_APPEND_BATCH';
  END IF;

  v_record_count := pg_catalog.jsonb_array_length(p_records);
  IF v_record_count < 1 OR v_record_count > 500 THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_INVALID_APPEND_BATCH_SIZE';
  END IF;

  IF p_warning_count < 0 OR p_warning_count > v_record_count THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_INVALID_APPEND_WARNING_COUNT';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_records) AS e(value)
    WHERE pg_catalog.jsonb_typeof(e.value) <> 'object'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_APPEND_RECORD_MUST_BE_OBJECT';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_records) AS e(value)
    CROSS JOIN LATERAL pg_catalog.jsonb_object_keys(e.value) AS k(key_name)
    WHERE k.key_name <> ALL (ARRAY[
      'accident_id',
      'start_time',
      'end_time',
      'year',
      'month',
      'month_name',
      'hour',
      'day_name',
      'time_category',
      'state',
      'city',
      'start_lat',
      'start_lng',
      'severity',
      'severity_category',
      'is_severe',
      'weather_condition',
      'temperature',
      'wind_speed',
      'pressure',
      'visibility',
      'precipitation',
      'duration_minutes',
      'duration_minutes_clean',
      'duration_flag',
      'duration_flag_extreme'
    ]::text[])
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_APPEND_UNSUPPORTED_COLUMN';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_to_recordset(p_records) AS r(accident_id text)
    WHERE r.accident_id IS NULL OR pg_catalog.btrim(r.accident_id) = ''
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_APPEND_ACCIDENT_ID_REQUIRED';
  END IF;

  IF EXISTS (
    SELECT r.accident_id
    FROM pg_catalog.jsonb_to_recordset(p_records) AS r(accident_id text)
    GROUP BY r.accident_id
    HAVING pg_catalog.count(*) > 1
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'ETL_APPEND_DUPLICATE_ID_IN_BATCH';
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0002',
      MESSAGE = 'ETL_APPEND_JOB_NOT_FOUND';
  END IF;

  IF v_job.method <> 'append' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_JOB_IS_NOT_APPEND';
  END IF;

  IF v_job.status NOT IN ('created', 'receiving') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_JOB_NOT_RECEIVING';
  END IF;

  IF p_batch_no > v_job.expected_batches THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_APPEND_BATCH_NUMBER_OUT_OF_RANGE';
  END IF;

  v_first_record_number := ((p_batch_no::bigint - 1) * 500) + 1;
  v_expected_count := LEAST(
    500::bigint,
    v_job.expected_rows - v_first_record_number + 1
  )::integer;

  IF v_expected_count < 1 OR v_record_count <> v_expected_count THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_APPEND_BATCH_RANGE_MISMATCH';
  END IF;

  SELECT b.*
  INTO v_batch
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id
    AND b.batch_no = p_batch_no
  FOR UPDATE;

  IF FOUND AND v_batch.status = 'staged' THEN
    IF v_batch.payload_sha256 = p_payload_sha256
       AND v_batch.record_count = v_record_count THEN
      RETURN pg_catalog.jsonb_build_object(
        'jobId', p_job_id,
        'batchNo', p_batch_no,
        'stagedRows', v_batch.staged_count,
        'replayed', true
      );
    END IF;

    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'ETL_APPEND_STAGED_BATCH_PAYLOAD_CONFLICT';
  END IF;

  IF FOUND THEN
    IF EXISTS (
      SELECT 1
      FROM etl_private.etl_staging AS s
      WHERE s.job_id = p_job_id
        AND s.batch_no = p_batch_no
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '23505',
        MESSAGE = 'ETL_APPEND_BATCH_ALREADY_HAS_STAGED_ROWS';
    END IF;

    UPDATE etl_private.etl_job_batches AS b
    SET status = 'pending',
        first_record_number = v_first_record_number,
        record_count = v_record_count,
        payload_sha256 = p_payload_sha256,
        staged_count = 0,
        invalid_count = 0,
        warning_count = 0,
        validation_report = NULL,
        attempt_count = b.attempt_count + 1,
        last_error_code = NULL,
        last_error_message = NULL,
        staged_at = NULL
    WHERE b.job_id = p_job_id
      AND b.batch_no = p_batch_no;
  ELSE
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
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_to_recordset(p_records) AS r(accident_id text)
    JOIN public.accidents AS a ON a.accident_id = r.accident_id
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'ETL_APPEND_PRODUCTION_DUPLICATE';
  END IF;

  INSERT INTO etl_private.etl_staging (
    accident_id,
    start_time,
    end_time,
    year,
    month,
    month_name,
    hour,
    day_name,
    time_category,
    state,
    city,
    start_lat,
    start_lng,
    severity,
    severity_category,
    is_severe,
    weather_condition,
    temperature,
    wind_speed,
    pressure,
    visibility,
    precipitation,
    duration_minutes,
    duration_minutes_clean,
    duration_flag,
    duration_flag_extreme,
    job_id,
    batch_no,
    record_number
  )
  SELECT
    r.accident_id,
    r.start_time,
    r.end_time,
    r.year,
    r.month,
    r.month_name,
    r.hour,
    r.day_name,
    r.time_category,
    r.state,
    r.city,
    r.start_lat,
    r.start_lng,
    r.severity,
    r.severity_category,
    r.is_severe,
    r.weather_condition,
    r.temperature,
    r.wind_speed,
    r.pressure,
    r.visibility,
    r.precipitation,
    r.duration_minutes,
    r.duration_minutes_clean,
    r.duration_flag,
    r.duration_flag_extreme,
    p_job_id,
    p_batch_no,
    v_first_record_number + e.ordinality - 1
  FROM pg_catalog.jsonb_array_elements(p_records) WITH ORDINALITY AS e(value, ordinality)
  CROSS JOIN LATERAL pg_catalog.jsonb_to_record(e.value) AS r(
    accident_id text,
    start_time timestamp without time zone,
    end_time timestamp without time zone,
    year integer,
    month integer,
    month_name text,
    hour integer,
    day_name text,
    time_category text,
    state character varying(2),
    city text,
    start_lat double precision,
    start_lng double precision,
    severity smallint,
    severity_category text,
    is_severe smallint,
    weather_condition text,
    temperature double precision,
    wind_speed double precision,
    pressure double precision,
    visibility double precision,
    precipitation double precision,
    duration_minutes double precision,
    duration_minutes_clean double precision,
    duration_flag boolean,
    duration_flag_extreme boolean
  );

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

  RETURN pg_catalog.jsonb_build_object(
    'jobId', p_job_id,
    'batchNo', p_batch_no,
    'stagedRows', v_record_count,
    'replayed', false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.etl_create_append_job(uuid, uuid, bigint)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.etl_stage_append_batch(uuid, integer, text, integer, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.etl_create_append_job(uuid, uuid, bigint)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_stage_append_batch(uuid, integer, text, integer, jsonb, jsonb)
  TO service_role;
