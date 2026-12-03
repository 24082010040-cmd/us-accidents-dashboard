BEGIN;

CREATE OR REPLACE FUNCTION public.etl_create_upload_intent(
  p_request_key uuid,
  p_requested_by uuid,
  p_method text,
  p_original_file_name text,
  p_declared_size_bytes bigint,
  p_content_type text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_original_file_name text;
  v_content_type text;
  v_upload_id uuid;
  v_object_path text;
  v_intent etl_private.etl_upload_intents%ROWTYPE;
BEGIN
  v_original_file_name := pg_catalog.btrim(p_original_file_name);
  v_content_type := pg_catalog.lower(
    pg_catalog.btrim(
      pg_catalog.split_part(pg_catalog.btrim(p_content_type), ';', 1)
    )
  );

  IF p_request_key IS NULL
     OR p_requested_by IS NULL
     OR p_method IS NULL
     OR p_method NOT IN ('append', 'replace')
     OR v_original_file_name IS NULL
     OR v_original_file_name = ''
     OR pg_catalog.length(v_original_file_name) > 255
     OR pg_catalog.strpos(v_original_file_name, '/') > 0
     OR pg_catalog.strpos(v_original_file_name, pg_catalog.chr(92)) > 0
     OR v_original_file_name ~ '[[:cntrl:]]'
     OR p_declared_size_bytes IS NULL
     OR p_declared_size_bytes < 1
     OR p_declared_size_bytes > 5368709120
     OR p_content_type IS NULL
     OR v_content_type IS NULL
     OR v_content_type NOT IN (
       'text/csv',
       'application/csv',
       'application/vnd.ms-excel',
       'application/octet-stream',
       'text/plain'
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'invalid_upload_intent'
    );
  END IF;

  v_upload_id := pg_catalog.gen_random_uuid();
  v_object_path := pg_catalog.format(
    'incoming/v1/%s/source.csv',
    v_upload_id
  );

  INSERT INTO etl_private.etl_upload_intents (
    upload_id,
    request_key,
    requested_by,
    method,
    original_file_name,
    declared_size_bytes,
    content_type,
    object_path
  )
  VALUES (
    v_upload_id,
    p_request_key,
    p_requested_by,
    p_method,
    v_original_file_name,
    p_declared_size_bytes,
    v_content_type,
    v_object_path
  )
  ON CONFLICT ON CONSTRAINT etl_upload_intents_request_key_uq
    DO NOTHING
  RETURNING *
  INTO v_intent;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'upload_id', v_intent.upload_id,
      'object_path', v_intent.object_path,
      'status', v_intent.status,
      'expires_at', v_intent.expires_at,
      'replayed', false
    );
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.requested_by = p_requested_by
    AND i.request_key = p_request_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0002',
      MESSAGE = 'ETL_UPLOAD_INTENT_CONFLICT_ROW_NOT_FOUND';
  END IF;

  IF v_intent.method IS DISTINCT FROM p_method
     OR v_intent.original_file_name IS DISTINCT FROM v_original_file_name
     OR v_intent.declared_size_bytes IS DISTINCT FROM p_declared_size_bytes
     OR v_intent.content_type IS DISTINCT FROM v_content_type THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'request_key_conflict'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'upload_id', v_intent.upload_id,
    'object_path', v_intent.object_path,
    'status', v_intent.status,
    'expires_at', v_intent.expires_at,
    'replayed', true
  );
END;
$function$;

ALTER FUNCTION public.etl_create_upload_intent(
  uuid,
  uuid,
  text,
  text,
  bigint,
  text
) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_create_upload_intent(
  uuid,
  uuid,
  text,
  text,
  bigint,
  text
) FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_create_upload_intent(
  uuid,
  uuid,
  text,
  text,
  bigint,
  text
) TO service_role;

COMMIT;
