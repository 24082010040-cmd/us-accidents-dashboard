BEGIN;

CREATE OR REPLACE FUNCTION public.etl_create_job_from_verified_upload(
  p_upload_id uuid,
  p_requested_by uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_intent etl_private.etl_upload_intents%ROWTYPE;
  v_job etl_private.etl_jobs%ROWTYPE;
  v_append_result jsonb;
  v_job_id uuid;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_upload_id IS NULL OR p_requested_by IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'invalid_request'
    );
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_not_found'
    );
  END IF;

  IF v_intent.status = 'job_created' THEN
    SELECT j.*
    INTO v_job
    FROM etl_private.etl_jobs AS j
    WHERE j.job_id = v_intent.job_id
      AND j.requested_by = p_requested_by
      AND j.method = v_intent.method
      AND j.source_file_name = v_intent.original_file_name
      AND j.source_sha256 = v_intent.source_sha256
      AND j.expected_rows = v_intent.expected_rows
      AND j.expected_batches = v_intent.expected_batches
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', false,
        'code', 'job_link_invalid'
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'uploadId', v_intent.upload_id,
      'jobId', v_job.job_id,
      'method', v_job.method,
      'jobStatus', v_job.status,
      'expectedRows', v_job.expected_rows,
      'expectedBatches', v_job.expected_batches,
      'replayed', true
    );
  END IF;

  IF v_intent.status <> 'verified' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_status_invalid',
      'status', v_intent.status
    );
  END IF;

  IF v_intent.job_id IS NOT NULL
     OR v_intent.method NOT IN ('append', 'replace')
     OR v_intent.bucket_id <> 'etl-source-files'
     OR v_intent.object_path <>
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv'
     OR v_intent.original_file_name IS NULL
     OR pg_catalog.btrim(v_intent.original_file_name) = ''
     OR pg_catalog.length(v_intent.original_file_name) > 255
     OR pg_catalog.strpos(v_intent.original_file_name, '/') > 0
     OR pg_catalog.strpos(v_intent.original_file_name, pg_catalog.chr(92)) > 0
     OR v_intent.original_file_name ~ '[[:cntrl:]]'
     OR v_intent.declared_size_bytes NOT BETWEEN 1 AND 5368709120
     OR v_intent.actual_size_bytes IS DISTINCT FROM v_intent.declared_size_bytes
     OR v_intent.content_type IS NULL
     OR v_intent.content_type NOT IN (
       'text/csv',
       'application/csv',
       'application/vnd.ms-excel',
       'application/octet-stream',
       'text/plain'
     )
     OR v_intent.uploaded_at IS NULL
     OR v_intent.verified_at IS NULL
     OR v_intent.verified_at < v_intent.uploaded_at
     OR v_intent.source_sha256 !~ '^[0-9a-f]{64}$'
     OR v_intent.expected_rows IS NULL
     OR v_intent.expected_rows NOT BETWEEN 1 AND 1073741823500
     OR v_intent.expected_batches IS NULL
     OR v_intent.expected_batches::bigint <>
       ((v_intent.expected_rows - 1) / 500 + 1)
     OR (
       v_intent.method = 'append'
       AND v_intent.expected_rows > 1000000
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_metadata_invalid'
    );
  END IF;

  IF v_intent.method = 'append' THEN
    v_append_result := public.etl_create_append_job(
      pg_catalog.gen_random_uuid(),
      p_requested_by,
      v_intent.expected_rows
    );

    IF v_append_result ->> 'replayed' IS DISTINCT FROM 'false' THEN
      RAISE EXCEPTION USING
        ERRCODE = '23505',
        MESSAGE = 'ETL_UPLOAD_APPEND_JOB_REQUEST_KEY_CONFLICT';
    END IF;

    v_job_id := (v_append_result ->> 'jobId')::uuid;

    UPDATE etl_private.etl_jobs AS j
    SET source_file_name = v_intent.original_file_name,
        source_sha256 = v_intent.source_sha256,
        updated_at = v_now
    WHERE j.job_id = v_job_id
      AND j.requested_by = p_requested_by
      AND j.method = 'append'
      AND j.status = 'created'
      AND j.expected_rows = v_intent.expected_rows
      AND j.expected_batches = v_intent.expected_batches
    RETURNING j.* INTO v_job;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'ETL_UPLOAD_APPEND_JOB_LINK_FAILED';
    END IF;
  ELSE
    INSERT INTO etl_private.etl_jobs (
      request_key,
      method,
      status,
      requested_by,
      source_file_name,
      source_sha256,
      expected_rows,
      expected_batches,
      created_at,
      updated_at
    )
    VALUES (
      pg_catalog.gen_random_uuid(),
      'replace',
      'created',
      p_requested_by,
      v_intent.original_file_name,
      v_intent.source_sha256,
      v_intent.expected_rows,
      v_intent.expected_batches,
      v_now,
      v_now
    )
    RETURNING * INTO v_job;
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'job_created',
      job_id = v_job.job_id,
      updated_at = v_now
  WHERE i.upload_id = v_intent.upload_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'uploadId', v_intent.upload_id,
    'jobId', v_job.job_id,
    'method', v_job.method,
    'jobStatus', v_job.status,
    'expectedRows', v_job.expected_rows,
    'expectedBatches', v_job.expected_batches,
    'replayed', false
  );
END;
$function$;

ALTER FUNCTION public.etl_create_job_from_verified_upload(uuid, uuid)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_create_job_from_verified_upload(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_create_job_from_verified_upload(uuid, uuid)
  TO service_role;

COMMIT;
