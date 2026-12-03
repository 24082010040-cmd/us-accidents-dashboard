BEGIN;

ALTER TABLE etl_private.etl_upload_intents
  ADD COLUMN IF NOT EXISTS verification_token uuid,
  ADD COLUMN IF NOT EXISTS verification_lease_expires_at timestamptz;

ALTER TABLE etl_private.etl_upload_intents
  DROP CONSTRAINT IF EXISTS etl_upload_intents_uploaded_metadata_ck;

ALTER TABLE etl_private.etl_upload_intents
  ADD CONSTRAINT etl_upload_intents_uploaded_metadata_ck
  CHECK (
    status NOT IN ('uploaded', 'verified', 'job_created')
    OR (
      uploaded_at IS NOT NULL
      AND actual_size_bytes IS NOT NULL
      AND actual_size_bytes = declared_size_bytes
    )
  );

ALTER TABLE etl_private.etl_upload_intents
  DROP CONSTRAINT IF EXISTS etl_upload_intents_verification_lease_ck;

ALTER TABLE etl_private.etl_upload_intents
  ADD CONSTRAINT etl_upload_intents_verification_lease_ck
  CHECK (
    (
      status = 'verifying'
      AND verification_token IS NOT NULL
      AND verification_lease_expires_at IS NOT NULL
    )
    OR (
      status <> 'verifying'
      AND verification_token IS NULL
      AND verification_lease_expires_at IS NULL
    )
  );

CREATE OR REPLACE FUNCTION public.etl_begin_upload_verification(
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
  v_token uuid;
BEGIN
  IF p_upload_id IS NULL OR p_requested_by IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_not_found');
  END IF;

  IF v_intent.status = 'verified' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'already_verified', true,
      'upload_id', v_intent.upload_id,
      'status', v_intent.status,
      'source_sha256', v_intent.source_sha256,
      'actual_size_bytes', v_intent.actual_size_bytes,
      'expected_rows', v_intent.expected_rows,
      'expected_batches', v_intent.expected_batches,
      'verified_at', v_intent.verified_at
    );
  END IF;

  IF v_intent.status = 'verifying'
     AND v_intent.verification_lease_expires_at > v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'verification_in_progress'
    );
  END IF;

  IF v_intent.status NOT IN ('authorized', 'uploaded', 'verifying') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_status_invalid',
      'status', v_intent.status
    );
  END IF;

  IF v_intent.expires_at <= v_now THEN
    UPDATE etl_private.etl_upload_intents AS i
    SET status = 'expired',
        verification_token = NULL,
        verification_lease_expires_at = NULL,
        updated_at = v_now
    WHERE i.upload_id = p_upload_id;

    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_expired');
  END IF;

  IF v_intent.method NOT IN ('append', 'replace')
     OR v_intent.bucket_id <> 'etl-source-files'
     OR v_intent.object_path <>
       'incoming/v1/' || v_intent.upload_id::text || '/source.csv'
     OR v_intent.declared_size_bytes NOT BETWEEN 1 AND 5368709120
     OR v_intent.content_type NOT IN (
       'text/csv',
       'application/csv',
       'application/vnd.ms-excel',
       'application/octet-stream',
       'text/plain'
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'code', 'intent_metadata_invalid'
    );
  END IF;

  v_token := pg_catalog.gen_random_uuid();
  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'verifying',
      verification_token = v_token,
      verification_lease_expires_at = v_now + INTERVAL '15 minutes',
      last_error_code = NULL,
      updated_at = v_now
  WHERE i.upload_id = p_upload_id
  RETURNING i.* INTO v_intent;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'already_verified', false,
    'upload_id', v_intent.upload_id,
    'method', v_intent.method,
    'bucket_id', v_intent.bucket_id,
    'object_path', v_intent.object_path,
    'content_type', v_intent.content_type,
    'declared_size_bytes', v_intent.declared_size_bytes,
    'status', v_intent.status,
    'verification_token', v_intent.verification_token,
    'verification_lease_expires_at', v_intent.verification_lease_expires_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_complete_upload_verification(
  p_upload_id uuid,
  p_requested_by uuid,
  p_verification_token uuid,
  p_uploaded_at timestamptz,
  p_actual_size_bytes bigint,
  p_content_type text,
  p_source_sha256 text,
  p_expected_rows bigint,
  p_expected_batches integer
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
  IF p_upload_id IS NULL
     OR p_requested_by IS NULL
     OR p_verification_token IS NULL
     OR p_uploaded_at IS NULL
     OR p_actual_size_bytes IS NULL
     OR p_content_type IS NULL
     OR p_source_sha256 IS NULL
     OR p_expected_rows IS NULL
     OR p_expected_batches IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_not_found');
  END IF;

  IF v_intent.status = 'verified' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'already_verified', true,
      'upload_id', v_intent.upload_id,
      'status', v_intent.status,
      'source_sha256', v_intent.source_sha256,
      'actual_size_bytes', v_intent.actual_size_bytes,
      'expected_rows', v_intent.expected_rows,
      'expected_batches', v_intent.expected_batches,
      'verified_at', v_intent.verified_at
    );
  END IF;

  IF v_intent.status <> 'verifying'
     OR v_intent.verification_token IS DISTINCT FROM p_verification_token
     OR v_intent.verification_lease_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'verification_lease_lost');
  END IF;

  IF p_actual_size_bytes <> v_intent.declared_size_bytes
     OR p_actual_size_bytes NOT BETWEEN 1 AND 5368709120
     OR p_uploaded_at < v_intent.created_at
     OR p_uploaded_at > v_now
     OR p_content_type IS DISTINCT FROM v_intent.content_type
     OR p_source_sha256 !~ '^[0-9a-f]{64}$'
     OR p_expected_rows < 1
     OR p_expected_rows > 1073741823500
     OR p_expected_batches::bigint <>
       CASE
         WHEN p_expected_rows > 0 THEN ((p_expected_rows - 1) / 500 + 1)
         ELSE 0
       END
     OR p_expected_batches < 1
     OR (
       v_intent.method = 'append'
       AND p_expected_rows > 1000000
     ) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'verified_metadata_invalid');
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'verified',
      uploaded_at = p_uploaded_at,
      actual_size_bytes = p_actual_size_bytes,
      content_type = p_content_type,
      source_sha256 = p_source_sha256,
      expected_rows = p_expected_rows,
      expected_batches = p_expected_batches,
      verified_at = v_now,
      verification_token = NULL,
      verification_lease_expires_at = NULL,
      last_error_code = NULL,
      updated_at = v_now
  WHERE i.upload_id = p_upload_id
  RETURNING i.* INTO v_intent;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'already_verified', false,
    'upload_id', v_intent.upload_id,
    'status', v_intent.status,
    'source_sha256', v_intent.source_sha256,
    'actual_size_bytes', v_intent.actual_size_bytes,
    'expected_rows', v_intent.expected_rows,
    'expected_batches', v_intent.expected_batches,
    'verified_at', v_intent.verified_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_renew_upload_verification(
  p_upload_id uuid,
  p_requested_by uuid,
  p_verification_token uuid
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
  IF p_upload_id IS NULL OR p_requested_by IS NULL OR p_verification_token IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_not_found');
  END IF;

  IF v_intent.status <> 'verifying'
     OR v_intent.verification_token IS DISTINCT FROM p_verification_token
     OR v_intent.verification_lease_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'verification_lease_lost');
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET verification_lease_expires_at = v_now + INTERVAL '15 minutes',
      updated_at = v_now
  WHERE i.upload_id = p_upload_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'verification_lease_expires_at', v_now + INTERVAL '15 minutes'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_release_upload_verification(
  p_upload_id uuid,
  p_requested_by uuid,
  p_verification_token uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_intent etl_private.etl_upload_intents%ROWTYPE;
BEGIN
  IF p_upload_id IS NULL OR p_requested_by IS NULL OR p_verification_token IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_not_found');
  END IF;

  IF v_intent.status = 'verified' THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'already_verified', true);
  END IF;

  IF v_intent.status <> 'verifying'
     OR v_intent.verification_token IS DISTINCT FROM p_verification_token THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'verification_lease_lost');
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'authorized',
      uploaded_at = NULL,
      actual_size_bytes = NULL,
      source_sha256 = NULL,
      expected_rows = NULL,
      expected_batches = NULL,
      verified_at = NULL,
      verification_token = NULL,
      verification_lease_expires_at = NULL,
      updated_at = pg_catalog.now()
  WHERE i.upload_id = p_upload_id;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'status', 'authorized');
END;
$function$;

CREATE OR REPLACE FUNCTION public.etl_fail_upload_verification(
  p_upload_id uuid,
  p_requested_by uuid,
  p_verification_token uuid,
  p_error_code text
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
  IF p_upload_id IS NULL
     OR p_requested_by IS NULL
     OR p_verification_token IS NULL
     OR p_error_code IS NULL
     OR p_error_code !~ '^[a-z0-9_]{1,64}$' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'invalid_request');
  END IF;

  SELECT i.*
  INTO v_intent
  FROM etl_private.etl_upload_intents AS i
  WHERE i.upload_id = p_upload_id
  FOR UPDATE;

  IF NOT FOUND OR v_intent.requested_by IS DISTINCT FROM p_requested_by THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'intent_not_found');
  END IF;

  IF v_intent.status = 'verified' THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'already_verified', true);
  END IF;

  IF v_intent.status <> 'verifying'
     OR v_intent.verification_token IS DISTINCT FROM p_verification_token
     OR v_intent.verification_lease_expires_at IS NULL
     OR v_intent.verification_lease_expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'verification_lease_lost');
  END IF;

  UPDATE etl_private.etl_upload_intents AS i
  SET status = 'failed',
      verification_token = NULL,
      verification_lease_expires_at = NULL,
      last_error_code = p_error_code,
      updated_at = pg_catalog.now()
  WHERE i.upload_id = p_upload_id;

  RETURN pg_catalog.jsonb_build_object('ok', true, 'status', 'failed');
END;
$function$;

ALTER FUNCTION public.etl_begin_upload_verification(uuid, uuid)
  OWNER TO postgres;
ALTER FUNCTION public.etl_complete_upload_verification(
  uuid, uuid, uuid, timestamptz, bigint, text, text, bigint, integer
) OWNER TO postgres;
ALTER FUNCTION public.etl_renew_upload_verification(uuid, uuid, uuid)
  OWNER TO postgres;
ALTER FUNCTION public.etl_release_upload_verification(uuid, uuid, uuid)
  OWNER TO postgres;
ALTER FUNCTION public.etl_fail_upload_verification(uuid, uuid, uuid, text)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_begin_upload_verification(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_complete_upload_verification(
  uuid, uuid, uuid, timestamptz, bigint, text, text, bigint, integer
) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_renew_upload_verification(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_release_upload_verification(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.etl_fail_upload_verification(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.etl_begin_upload_verification(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_complete_upload_verification(
  uuid, uuid, uuid, timestamptz, bigint, text, text, bigint, integer
) TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_renew_upload_verification(uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_release_upload_verification(uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_fail_upload_verification(uuid, uuid, uuid, text)
  TO service_role;

COMMIT;
