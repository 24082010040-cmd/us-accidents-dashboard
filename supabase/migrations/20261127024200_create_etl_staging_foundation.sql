DO $migration_preflight$
DECLARE
  accidents_relation regclass := to_regclass('public.accidents');
  schema_mismatches text;
BEGIN
  IF accidents_relation IS NULL OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS c
    WHERE c.oid = accidents_relation
      AND c.relkind IN ('r', 'p')
  ) THEN
    RAISE EXCEPTION 'Expected public.accidents to exist as a table';
  END IF;

  WITH expected(column_name, data_type, is_nullable) AS (
    VALUES
      ('accident_id', 'text', false),
      ('start_time', 'timestamp without time zone', true),
      ('end_time', 'timestamp without time zone', true),
      ('year', 'integer', true),
      ('month', 'integer', true),
      ('month_name', 'text', true),
      ('hour', 'integer', true),
      ('day_name', 'text', true),
      ('time_category', 'text', true),
      ('state', 'character varying(2)', true),
      ('city', 'text', true),
      ('start_lat', 'double precision', true),
      ('start_lng', 'double precision', true),
      ('severity', 'smallint', true),
      ('severity_category', 'text', true),
      ('is_severe', 'smallint', true),
      ('weather_condition', 'text', true),
      ('temperature', 'double precision', true),
      ('wind_speed', 'double precision', true),
      ('pressure', 'double precision', true),
      ('visibility', 'double precision', true),
      ('precipitation', 'double precision', true),
      ('duration_minutes', 'double precision', true),
      ('duration_minutes_clean', 'double precision', true),
      ('duration_flag', 'boolean', true),
      ('duration_flag_extreme', 'boolean', true)
  ),
  actual AS (
    SELECT
      a.attname::text AS column_name,
      pg_catalog.format_type(t.oid, a.atttypmod) AS data_type,
      NOT a.attnotnull AS is_nullable
    FROM pg_catalog.pg_attribute AS a
    JOIN pg_catalog.pg_type AS t ON t.oid = a.atttypid
    WHERE a.attrelid = accidents_relation
      AND a.attnum > 0
      AND NOT a.attisdropped
  )
  SELECT string_agg(
    format(
      '%s (expected %s %s, actual %s %s)',
      COALESCE(e.column_name, a.column_name),
      COALESCE(e.data_type, '<not in contract>'),
      CASE
        WHEN e.column_name IS NULL THEN '<not in contract>'
        WHEN e.is_nullable THEN 'NULL'
        ELSE 'NOT NULL'
      END,
      COALESCE(a.data_type, '<missing>'),
      CASE
        WHEN a.column_name IS NULL THEN '<missing>'
        WHEN a.is_nullable THEN 'NULL'
        ELSE 'NOT NULL'
      END
    ),
    '; ' ORDER BY COALESCE(e.column_name, a.column_name)
  )
  INTO schema_mismatches
  FROM expected AS e
  FULL OUTER JOIN actual AS a USING (column_name)
  WHERE e.column_name IS NULL
     OR a.column_name IS NULL
     OR e.data_type IS DISTINCT FROM a.data_type
     OR e.is_nullable IS DISTINCT FROM a.is_nullable;

  IF schema_mismatches IS NOT NULL THEN
    RAISE EXCEPTION 'public.accidents schema mismatch: %', schema_mismatches;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS a
    WHERE a.attrelid = accidents_relation
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND (a.attgenerated <> '' OR a.attidentity <> '')
  ) THEN
    RAISE EXCEPTION
      'Generated or identity columns require an explicit staging design';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION
      'Expected Supabase roles service_role, anon, and authenticated';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = 'service_role'
      AND rolbypassrls
  ) THEN
    RAISE EXCEPTION
      'Expected service_role to bypass RLS for privileged ETL access';
  END IF;
END;
$migration_preflight$;

CREATE SCHEMA etl_private;

CREATE TABLE etl_private.etl_jobs (
  job_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_key uuid NOT NULL UNIQUE,
  method text NOT NULL
    CHECK (method IN ('replace', 'append', 'manual')),
  status text NOT NULL
    CHECK (status IN (
      'created',
      'receiving',
      'validating',
      'review_required',
      'ready',
      'finalizing',
      'completed',
      'failed',
      'cancelled'
    )),
  requested_by uuid NOT NULL,
  source_file_name text,
  source_sha256 text,
  expected_rows bigint NOT NULL CHECK (expected_rows > 0),
  expected_batches integer NOT NULL CHECK (expected_batches > 0),
  staged_rows bigint NOT NULL DEFAULT 0 CHECK (staged_rows >= 0),
  invalid_rows bigint NOT NULL DEFAULT 0 CHECK (invalid_rows >= 0),
  warning_rows bigint NOT NULL DEFAULT 0 CHECK (warning_rows >= 0),
  preflight_summary jsonb,
  review_approved_by uuid,
  review_approved_at timestamptz,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK (staged_rows + invalid_rows <= expected_rows),
  CHECK (warning_rows <= staged_rows),
  CHECK ((review_approved_by IS NULL) = (review_approved_at IS NULL)),
  CHECK (method <> 'manual' OR expected_rows = 1)
);

CREATE TABLE etl_private.etl_job_batches (
  job_id uuid NOT NULL
    REFERENCES etl_private.etl_jobs(job_id) ON DELETE CASCADE,
  batch_no integer NOT NULL CHECK (batch_no > 0),
  first_record_number bigint NOT NULL CHECK (first_record_number > 0),
  record_count integer NOT NULL CHECK (record_count > 0),
  payload_sha256 text,
  status text NOT NULL
    CHECK (status IN ('pending', 'staged', 'failed')),
  staged_count integer NOT NULL DEFAULT 0 CHECK (staged_count >= 0),
  invalid_count integer NOT NULL DEFAULT 0 CHECK (invalid_count >= 0),
  warning_count integer NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
  validation_report jsonb,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  staged_at timestamptz,
  PRIMARY KEY (job_id, batch_no),
  CHECK (staged_count + invalid_count <= record_count),
  CHECK (warning_count <= staged_count),
  CHECK (
    status <> 'staged'
    OR (
      payload_sha256 IS NOT NULL
      AND staged_count + invalid_count = record_count
    )
  )
);

CREATE TABLE etl_private.etl_staging (
  -- LIKE copies the live column names, types, nullability, and CHECK constraints.
  -- Indexes are intentionally excluded so no production PK/unique index is copied.
  LIKE public.accidents INCLUDING CONSTRAINTS,
  job_id uuid NOT NULL,
  batch_no integer NOT NULL,
  record_number bigint NOT NULL CHECK (record_number > 0),
  CONSTRAINT etl_staging_job_record_pk
    PRIMARY KEY (job_id, record_number),
  CONSTRAINT etl_staging_job_accident_id_uq
    UNIQUE (job_id, accident_id),
  CONSTRAINT etl_staging_accident_id_nn
    CHECK (accident_id IS NOT NULL),
  CONSTRAINT etl_staging_job_batch_fk
    FOREIGN KEY (job_id, batch_no)
    REFERENCES etl_private.etl_job_batches(job_id, batch_no)
    ON DELETE CASCADE
);

CREATE INDEX etl_jobs_status_updated_idx
  ON etl_private.etl_jobs (status, updated_at);

CREATE INDEX etl_job_batches_job_status_idx
  ON etl_private.etl_job_batches (job_id, status);

CREATE INDEX etl_staging_job_batch_idx
  ON etl_private.etl_staging (job_id, batch_no);

ALTER TABLE etl_private.etl_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl_private.etl_job_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl_private.etl_staging ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON SCHEMA etl_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA etl_private TO service_role;

REVOKE ALL ON ALL TABLES IN SCHEMA etl_private
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON ALL TABLES IN SCHEMA etl_private TO service_role;
