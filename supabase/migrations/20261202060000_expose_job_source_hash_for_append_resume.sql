BEGIN;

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
    'jobSourceSha256', v_job.source_sha256,
    'mapping', v_job.column_mapping,
    'mappingSourceSha256', v_job.mapping_source_sha256
  );
END;
$function$;

ALTER FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_get_upload_job_mapping_context(uuid, uuid)
  TO service_role;

COMMIT;
