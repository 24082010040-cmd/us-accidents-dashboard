BEGIN;

DO $preflight$
BEGIN
  IF pg_catalog.to_regclass('etl_private.etl_jobs') IS NULL THEN
    RAISE EXCEPTION 'Expected etl_private.etl_jobs to exist before upload intents';
  END IF;

  IF pg_catalog.to_regclass('storage.buckets') IS NULL
     OR pg_catalog.to_regclass('storage.objects') IS NULL THEN
    RAISE EXCEPTION 'Supabase Storage schema is not installed';
  END IF;
END;
$preflight$;

CREATE TABLE etl_private.etl_upload_intents (
  upload_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  request_key uuid NOT NULL,
  requested_by uuid NOT NULL,
  method text NOT NULL
    CHECK (method IN ('append', 'replace')),
  original_file_name text NOT NULL
    CHECK (pg_catalog.btrim(original_file_name) <> ''),
  declared_size_bytes bigint NOT NULL
    CHECK (declared_size_bytes BETWEEN 1 AND 5368709120),
  actual_size_bytes bigint
    CHECK (actual_size_bytes BETWEEN 1 AND 5368709120),
  content_type text,
  bucket_id text NOT NULL DEFAULT 'etl-source-files'
    CHECK (bucket_id = 'etl-source-files'),
  object_path text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending',
      'authorized',
      'uploaded',
      'verifying',
      'verified',
      'job_created',
      'failed',
      'cancelled',
      'expired',
      'cleanup_pending',
      'cleaned'
    )),
  expires_at timestamptz NOT NULL DEFAULT (
    pg_catalog.now() + INTERVAL '24 hours'
  ),
  uploaded_at timestamptz,
  verified_at timestamptz,
  source_sha256 text
    CHECK (
      source_sha256 IS NULL
      OR source_sha256 ~ '^[0-9a-f]{64}$'
    ),
  expected_rows bigint
    CHECK (expected_rows IS NULL OR expected_rows > 0),
  expected_batches integer
    CHECK (expected_batches IS NULL OR expected_batches > 0),
  job_id uuid UNIQUE
    REFERENCES etl_private.etl_jobs(job_id) ON DELETE RESTRICT,
  last_error_code text
    CHECK (
      last_error_code IS NULL
      OR last_error_code ~ '^[a-z0-9_]{1,64}$'
    ),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT etl_upload_intents_request_key_uq
    UNIQUE (requested_by, request_key),
  CONSTRAINT etl_upload_intents_object_path_matches_id_ck
    CHECK (
      object_path = 'incoming/v1/' || upload_id::text || '/source.csv'
    ),
  CONSTRAINT etl_upload_intents_uploaded_metadata_ck
    CHECK (
      status NOT IN ('uploaded', 'verifying', 'verified', 'job_created')
      OR (
        uploaded_at IS NOT NULL
        AND actual_size_bytes IS NOT NULL
        AND actual_size_bytes = declared_size_bytes
      )
    ),
  CONSTRAINT etl_upload_intents_expected_counts_pair_ck
    CHECK (
      (expected_rows IS NULL) = (expected_batches IS NULL)
    ),
  CONSTRAINT etl_upload_intents_verified_metadata_ck
    CHECK (
      status NOT IN ('verified', 'job_created')
      OR (
        verified_at IS NOT NULL
        AND verified_at >= uploaded_at
        AND source_sha256 IS NOT NULL
        AND expected_rows IS NOT NULL
        AND expected_batches IS NOT NULL
      )
    ),
  CONSTRAINT etl_upload_intents_job_link_status_ck
    CHECK (
      (status <> 'job_created' OR job_id IS NOT NULL)
      AND (status <> 'verified' OR job_id IS NULL)
      AND (
        job_id IS NULL
        OR status IN ('job_created', 'cleanup_pending', 'cleaned')
      )
    )
);

ALTER TABLE etl_private.etl_upload_intents
  OWNER TO postgres;

CREATE INDEX etl_upload_intents_status_expires_idx
  ON etl_private.etl_upload_intents (status, expires_at);

ALTER TABLE etl_private.etl_upload_intents
  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE etl_private.etl_upload_intents
  FROM PUBLIC, anon, authenticated, service_role;

-- A 5 GiB per-object ceiling supports multi-gigabyte TUS uploads while bounding
-- storage use. The Supabase project-level limit may impose a lower effective cap.
DO $bucket_name_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM storage.buckets AS b
    WHERE b.name = 'etl-source-files'
      AND b.id <> 'etl-source-files'
  ) THEN
    RAISE EXCEPTION
      'A different Storage bucket already uses the etl-source-files name';
  END IF;
END;
$bucket_name_preflight$;

INSERT INTO storage.buckets (
  id,
  name,
  public,
  file_size_limit
)
VALUES (
  'etl-source-files',
  'etl-source-files',
  false,
  5368709120
)
ON CONFLICT (id) DO NOTHING;

DO $bucket_check$
DECLARE
  v_name text;
  v_public boolean;
  v_file_size_limit bigint;
BEGIN
  SELECT b.name, b.public, b.file_size_limit
  INTO v_name, v_public, v_file_size_limit
  FROM storage.buckets AS b
  WHERE b.id = 'etl-source-files';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Could not create or find the etl-source-files bucket';
  END IF;

  IF v_name IS DISTINCT FROM 'etl-source-files'
     OR v_public IS DISTINCT FROM false
     OR v_file_size_limit IS DISTINCT FROM 5368709120 THEN
    RAISE EXCEPTION
      'Existing etl-source-files bucket has incompatible name, visibility, or size limit';
  END IF;
END;
$bucket_check$;

COMMIT;
