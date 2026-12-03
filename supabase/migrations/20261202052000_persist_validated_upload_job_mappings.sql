BEGIN;

ALTER TABLE etl_private.etl_jobs
  ADD COLUMN IF NOT EXISTS column_mapping jsonb,
  ADD COLUMN IF NOT EXISTS mapping_source_sha256 text;

ALTER TABLE etl_private.etl_jobs
  DROP CONSTRAINT IF EXISTS etl_jobs_upload_mapping_ck;

ALTER TABLE etl_private.etl_jobs
  ADD CONSTRAINT etl_jobs_upload_mapping_ck
  CHECK (
    (column_mapping IS NULL AND mapping_source_sha256 IS NULL)
    OR (
      column_mapping IS NOT NULL
      AND
      pg_catalog.jsonb_typeof(column_mapping) = 'array'
      AND mapping_source_sha256 IS NOT NULL
      AND mapping_source_sha256 ~ '^[0-9a-f]{64}$'
    )
  );

CREATE OR REPLACE FUNCTION public.etl_get_upload_job_mapping_context(
  p_job_id uuid,
  p_requested_by uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_intent etl_private.etl_upload_intents%ROWTYPE;
BEGIN
  IF p_job_id IS NULL OR p_requested_by IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
    AND j.requested_by = p_requested_by
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.job_id = v_job.job_id
    AND i.requested_by = p_requested_by
  LIMIT 1;

  IF NOT FOUND OR v_intent.status <> 'job_created'
     OR v_intent.method IS DISTINCT FROM v_job.method THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_link_invalid');
  END IF;

  IF v_job.method NOT IN ('append', 'replace') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_method_invalid');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'jobId', v_job.job_id,
    'uploadId', v_intent.upload_id,
    'method', v_intent.method,
    'jobStatus', v_job.status,
    'bucketId', v_intent.bucket_id,
    'objectPath', v_intent.object_path,
    'contentType', v_intent.content_type,
    'sourceSha256', v_intent.source_sha256,
    'mapping', v_job.column_mapping,
    'mappingSourceSha256', v_job.mapping_source_sha256
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_save_upload_job_mapping(
  p_job_id uuid,
  p_requested_by uuid,
  p_source_headers jsonb,
  p_mapping jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_intent etl_private.etl_upload_intents%ROWTYPE;
  v_entry jsonb;
  v_source text;
  v_target text;
  v_suggested text;
  v_sources text[] := ARRAY[]::text[];
  v_targets text[] := ARRAY[]::text[];
  v_target_columns text[] := ARRAY[
    'accident_id', 'start_time', 'end_time', 'year', 'month', 'month_name',
    'hour', 'day_name', 'time_category', 'state', 'city', 'start_lat',
    'start_lng', 'severity', 'severity_category', 'is_severe',
    'weather_condition', 'temperature', 'wind_speed', 'pressure',
    'visibility', 'precipitation', 'duration_minutes',
    'duration_minutes_clean', 'duration_flag', 'duration_flag_extreme'
  ];
  v_matches integer;
BEGIN
  IF p_job_id IS NULL
     OR p_requested_by IS NULL
     OR p_source_headers IS NULL
     OR p_mapping IS NULL
     OR pg_catalog.jsonb_typeof(p_source_headers) <> 'array'
     OR pg_catalog.jsonb_typeof(p_mapping) <> 'array'
     OR pg_catalog.jsonb_array_length(p_source_headers) < 1
     OR pg_catalog.jsonb_array_length(p_source_headers) > 256
     OR pg_catalog.jsonb_array_length(p_mapping) <>
       pg_catalog.jsonb_array_length(p_source_headers) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_invalid');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_source_headers) AS h(value)
    WHERE pg_catalog.jsonb_typeof(h.value) <> 'string'
       OR pg_catalog.btrim(h.value #>> '{}') = ''
  ) OR EXISTS (
    SELECT h.value
    FROM pg_catalog.jsonb_array_elements_text(p_source_headers) AS h(value)
    GROUP BY h.value
    HAVING pg_catalog.count(*) > 1
  ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_headers_invalid');
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
    AND j.requested_by = p_requested_by
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.job_id = v_job.job_id
    AND i.requested_by = p_requested_by
  LIMIT 1;

  IF NOT FOUND OR v_intent.status <> 'job_created'
     OR v_intent.method IS DISTINCT FROM v_job.method
     OR v_intent.source_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_link_invalid');
  END IF;

  IF v_job.column_mapping IS NOT NULL THEN
    IF v_job.column_mapping = p_mapping
       AND v_job.mapping_source_sha256 = v_intent.source_sha256 THEN
      RETURN pg_catalog.jsonb_build_object('ok', true, 'replayed', true);
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_conflict');
  END IF;

  IF v_job.status <> 'created' OR v_job.method NOT IN ('append', 'replace') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'job_status_invalid',
      'status', v_job.status
    );
  END IF;

  FOR v_entry IN
    SELECT e.value
    FROM pg_catalog.jsonb_array_elements(p_mapping) AS e(value)
  LOOP
    IF pg_catalog.jsonb_typeof(v_entry) <> 'object'
       OR pg_catalog.jsonb_object_length(v_entry) <> 3
       OR NOT (v_entry ?& ARRAY['sourceHeader', 'targetColumn', 'suggestedTarget']) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_invalid');
    END IF;

    IF pg_catalog.jsonb_typeof(v_entry -> 'sourceHeader') <> 'string'
       OR pg_catalog.jsonb_typeof(v_entry -> 'targetColumn') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(v_entry -> 'suggestedTarget') NOT IN ('string', 'null') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_invalid');
    END IF;

    v_source := v_entry ->> 'sourceHeader';
    v_target := CASE
      WHEN pg_catalog.jsonb_typeof(v_entry -> 'targetColumn') = 'string'
        THEN v_entry ->> 'targetColumn'
      ELSE NULL
    END;
    v_suggested := CASE
      WHEN pg_catalog.jsonb_typeof(v_entry -> 'suggestedTarget') = 'string'
        THEN v_entry ->> 'suggestedTarget'
      ELSE NULL
    END;

    SELECT pg_catalog.count(*)
    INTO v_matches
    FROM pg_catalog.jsonb_array_elements_text(p_source_headers) AS h(value)
    WHERE h.value = v_source;

    IF v_matches <> 1 OR v_source = ANY(v_sources) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_source_invalid');
    END IF;
    v_sources := pg_catalog.array_append(v_sources, v_source);

    IF v_target IS NOT NULL THEN
      IF NOT (v_target = ANY(v_target_columns)) OR v_target = ANY(v_targets) THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_target_invalid');
      END IF;
      v_targets := pg_catalog.array_append(v_targets, v_target);
    END IF;

    IF v_suggested IS NOT NULL AND NOT (v_suggested = ANY(v_target_columns)) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'mapping_suggestion_invalid');
    END IF;
  END LOOP;

  IF NOT ('accident_id' = ANY(v_targets)) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'accident_id_mapping_required');
  END IF;

  UPDATE etl_private.etl_jobs AS j
  SET column_mapping = p_mapping,
      mapping_source_sha256 = v_intent.source_sha256,
      updated_at = pg_catalog.now()
  WHERE j.job_id = v_job.job_id;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'replayed', false);
END;
$function$;

ALTER FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  OWNER TO postgres;
ALTER FUNCTION public.etl_save_upload_job_mapping(uuid, uuid, jsonb, jsonb)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_save_upload_job_mapping(uuid, uuid, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_save_upload_job_mapping(uuid, uuid, jsonb, jsonb)
  TO service_role;

COMMIT;
