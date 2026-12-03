BEGIN;

CREATE OR REPLACE FUNCTION public.etl_inspect_upload_integration_test(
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

  IF NOT FOUND
     OR v_intent.requested_by IS DISTINCT FROM p_requested_by
     OR v_intent.original_file_name !~
       '^etl-storage-integration-test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.csv$'
     OR v_intent.method IS DISTINCT FROM 'append'
     OR v_intent.content_type IS DISTINCT FROM 'text/csv'
     OR v_intent.declared_size_bytes > 4096
     OR v_intent.job_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_intent_not_found'
    );
  END IF;

  IF v_intent.status <> 'authorized'
     OR v_intent.bucket_id <> 'etl-source-files'
     OR v_intent.object_path <>
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_intent_invalid',
      'status', v_intent.status
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'upload_id', v_intent.upload_id,
    'bucket_id', v_intent.bucket_id,
    'object_path', v_intent.object_path,
    'content_type', v_intent.content_type,
    'declared_size_bytes', v_intent.declared_size_bytes,
    'status', v_intent.status
  );
END;
$function$;

ALTER FUNCTION public.etl_inspect_upload_integration_test(uuid, uuid)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_inspect_upload_integration_test(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_inspect_upload_integration_test(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.etl_begin_upload_integration_cleanup(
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

  IF NOT FOUND
     OR v_intent.requested_by IS DISTINCT FROM p_requested_by
     OR v_intent.original_file_name !~
       '^etl-storage-integration-test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.csv$'
     OR v_intent.method IS DISTINCT FROM 'append'
     OR v_intent.content_type IS DISTINCT FROM 'text/csv'
     OR v_intent.declared_size_bytes > 4096
     OR v_intent.job_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_intent_not_found'
    );
  END IF;

  IF v_intent.status = 'cleaned' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'already_cleaned', true,
      'status', 'cleaned'
    );
  END IF;

  IF v_intent.status = 'authorized'
     AND v_intent.expires_at > pg_catalog.now() - INTERVAL '24 hours' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_upload_authorization_may_be_valid'
    );
  END IF;

  IF v_intent.status NOT IN ('authorized', 'cleanup_pending')
     OR v_intent.bucket_id <> 'etl-source-files'
     OR v_intent.object_path <>
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_intent_invalid',
      'status', v_intent.status
    );
  END IF;

  IF v_intent.status = 'authorized' THEN
    UPDATE etl_private.etl_upload_intents AS i
    SET status = 'cleanup_pending',
        updated_at = pg_catalog.now()
    WHERE i.upload_id = p_upload_id
    RETURNING i.* INTO v_intent;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'already_cleaned', false,
    'upload_id', v_intent.upload_id,
    'object_path', v_intent.object_path,
    'path_override_test', pg_catalog.format(
      'incoming/v1/%s/path-override.csv',
      v_intent.upload_id
    ),
    'status', v_intent.status
  );
END;
$function$;

ALTER FUNCTION public.etl_begin_upload_integration_cleanup(uuid, uuid)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_begin_upload_integration_cleanup(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_begin_upload_integration_cleanup(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.etl_complete_upload_integration_cleanup(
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

  IF NOT FOUND
     OR v_intent.requested_by IS DISTINCT FROM p_requested_by
     OR v_intent.original_file_name !~
       '^etl-storage-integration-test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.csv$'
     OR v_intent.method IS DISTINCT FROM 'append'
     OR v_intent.content_type IS DISTINCT FROM 'text/csv'
     OR v_intent.declared_size_bytes > 4096
     OR v_intent.job_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_intent_not_found'
    );
  END IF;

  IF v_intent.status = 'cleaned' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'status', 'cleaned',
      'already_cleaned', true
    );
  END IF;

  IF v_intent.status <> 'cleanup_pending' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'integration_test_cleanup_not_started',
      'status', v_intent.status
    );
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'cleaned',
      updated_at = pg_catalog.now()
  WHERE i.upload_id = p_upload_id
  RETURNING i.* INTO v_intent;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'status', v_intent.status,
    'already_cleaned', false
  );
END;
$function$;

ALTER FUNCTION public.etl_complete_upload_integration_cleanup(uuid, uuid)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_complete_upload_integration_cleanup(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_complete_upload_integration_cleanup(uuid, uuid)
  TO service_role;

COMMIT;
