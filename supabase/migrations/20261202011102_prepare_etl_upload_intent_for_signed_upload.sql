BEGIN;

CREATE OR REPLACE FUNCTION public.etl_prepare_signed_upload(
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

  IF v_intent.method NOT IN ('append', 'replace')
     OR v_intent.bucket_id <> 'etl-source-files'
     OR v_intent.object_path <>
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_storage_metadata_invalid'
    );
  END IF;

  IF v_intent.status = 'expired' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_expired'
    );
  END IF;

  IF v_intent.status NOT IN ('pending', 'authorized') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_status_invalid',
      'status', v_intent.status
    );
  END IF;

  IF v_intent.expires_at <= v_now THEN
    UPDATE etl_private.etl_upload_intents AS i
    SET status = 'expired',
        updated_at = v_now
    WHERE i.upload_id = p_upload_id;

    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_expired'
    );
  END IF;

  IF v_intent.status = 'pending' THEN
    UPDATE etl_private.etl_upload_intents AS i
    SET status = 'authorized',
        updated_at = v_now
    WHERE i.upload_id = p_upload_id
    RETURNING i.* INTO v_intent;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'upload_id', v_intent.upload_id,
    'method', v_intent.method,
    'bucket_id', v_intent.bucket_id,
    'object_path', v_intent.object_path,
    'content_type', v_intent.content_type,
    'declared_size_bytes', v_intent.declared_size_bytes,
    'status', v_intent.status,
    'expires_at', v_intent.expires_at
  );
END;
$function$;

ALTER FUNCTION public.etl_prepare_signed_upload(uuid, uuid)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_prepare_signed_upload(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_prepare_signed_upload(uuid, uuid)
  TO service_role;

COMMIT;
