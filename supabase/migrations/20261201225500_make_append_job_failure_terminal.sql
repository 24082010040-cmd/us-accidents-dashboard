ALTER FUNCTION public.etl_stage_append_batch(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) SET SCHEMA etl_private;

ALTER FUNCTION etl_private.etl_stage_append_batch(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) RENAME TO etl_stage_append_batch_unprotected;

ALTER FUNCTION etl_private.etl_stage_append_batch_unprotected(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) OWNER TO postgres;

REVOKE ALL ON FUNCTION etl_private.etl_stage_append_batch_unprotected(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION etl_private.guard_append_job_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.method = 'append' AND NEW.status <> 'created' THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'ETL_APPEND_JOB_MUST_START_CREATED';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.method IS DISTINCT FROM NEW.method
     AND (OLD.method = 'append' OR NEW.method = 'append') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_JOB_METHOD_IS_IMMUTABLE';
  END IF;

  IF OLD.method = 'append'
     AND OLD.status = 'failed'
     AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_FAILED_JOB_IS_TERMINAL';
  END IF;

  IF OLD.method = 'append'
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT (
       (OLD.status = 'created' AND NEW.status IN ('receiving', 'failed'))
       OR (OLD.status = 'receiving' AND NEW.status = 'failed')
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_STATUS_TRANSITION_FORBIDDEN';
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION etl_private.guard_append_job_status() OWNER TO postgres;

REVOKE ALL ON FUNCTION etl_private.guard_append_job_status()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS etl_jobs_append_status_guard
  ON etl_private.etl_jobs;

CREATE TRIGGER etl_jobs_append_status_guard
BEFORE INSERT OR UPDATE ON etl_private.etl_jobs
FOR EACH ROW
EXECUTE FUNCTION etl_private.guard_append_job_status();

CREATE OR REPLACE FUNCTION etl_private.guard_failed_append_job_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF OLD.method = 'append' AND OLD.status = 'failed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_FAILED_JOB_CANNOT_BE_DELETED';
  END IF;

  RETURN OLD;
END;
$function$;

ALTER FUNCTION etl_private.guard_failed_append_job_delete() OWNER TO postgres;

REVOKE ALL ON FUNCTION etl_private.guard_failed_append_job_delete()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS etl_jobs_failed_append_delete_guard
  ON etl_private.etl_jobs;

CREATE TRIGGER etl_jobs_failed_append_delete_guard
BEFORE DELETE ON etl_private.etl_jobs
FOR EACH ROW
EXECUTE FUNCTION etl_private.guard_failed_append_job_delete();

CREATE OR REPLACE FUNCTION public.etl_fail_append_job(
  p_job_id uuid,
  p_batch_no integer,
  p_error_code text,
  p_error_message text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
  v_message text;
BEGIN
  IF p_job_id IS NULL
     OR p_error_code IS NULL
     OR p_error_code !~ '^[a-z0-9_]{1,64}$'
     OR pg_catalog.length(COALESCE(p_error_message, '')) > 500 THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'failureRecorded', false,
      'code', 'invalid_failure_request'
    );
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'failureRecorded', false,
      'code', 'job_not_found'
    );
  END IF;

  IF v_job.method <> 'append' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'failureRecorded', false,
      'code', 'job_is_not_append',
      'jobStatus', v_job.status
    );
  END IF;

  IF v_job.status = 'failed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'failureRecorded', true,
      'alreadyFailed', true,
      'jobId', p_job_id,
      'jobStatus', 'failed'
    );
  END IF;

  IF v_job.status NOT IN ('created', 'receiving') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'failureRecorded', false,
      'code', 'job_not_active',
      'jobStatus', v_job.status
    );
  END IF;

  v_message := pg_catalog.left(
    COALESCE(
      NULLIF(pg_catalog.btrim(p_error_message), ''),
      'Append job failed validation.'
    ),
    500
  );

  UPDATE etl_private.etl_jobs AS j
  SET status = 'failed',
      last_error_code = p_error_code,
      last_error_message = v_message,
      updated_at = pg_catalog.now()
  WHERE j.job_id = p_job_id;

  IF p_batch_no IS NOT NULL AND p_batch_no > 0 THEN
    UPDATE etl_private.etl_job_batches AS b
    SET status = 'failed',
        invalid_count = b.record_count,
        staged_count = 0,
        warning_count = 0,
        validation_report = pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'code', p_error_code,
            'message', v_message
          )
        ),
        last_error_code = p_error_code,
        last_error_message = v_message
    WHERE b.job_id = p_job_id
      AND b.batch_no = p_batch_no
      AND b.status <> 'staged';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'failureRecorded', true,
    'alreadyFailed', false,
    'jobId', p_job_id,
    'jobStatus', 'failed',
    'batchNo', p_batch_no,
    'errorCode', p_error_code
  );
END;
$function$;

ALTER FUNCTION public.etl_fail_append_job(uuid, integer, text, text)
  OWNER TO postgres;

ALTER FUNCTION public.etl_create_append_job(uuid, uuid, bigint)
  OWNER TO postgres;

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
  v_result jsonb;
  v_sqlstate text;
  v_sql_message text;
  v_error_code text;
  v_error_message text;
BEGIN
  IF p_job_id IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'ETL_INVALID_APPEND_BATCH';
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

  IF v_job.status = 'failed' THEN
    IF p_batch_no IS NOT NULL
       AND p_batch_no > 0
       AND pg_catalog.jsonb_typeof(p_records) = 'array' THEN
      v_record_count := pg_catalog.jsonb_array_length(p_records);

      SELECT b.*
      INTO v_batch
      FROM etl_private.etl_job_batches AS b
      WHERE b.job_id = p_job_id
        AND b.batch_no = p_batch_no
      FOR UPDATE;

      IF FOUND
         AND v_batch.status = 'staged'
         AND v_batch.payload_sha256 = p_payload_sha256
         AND v_batch.record_count = v_record_count THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', true,
          'jobId', p_job_id,
          'batchNo', p_batch_no,
          'stagedRows', v_batch.staged_count,
          'replayed', true,
          'jobStatus', 'failed'
        );
      END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'failureRecorded', true,
      'jobId', p_job_id,
      'batchNo', p_batch_no,
      'jobStatus', 'failed',
      'errorCode', 'append_job_failed',
      'error', 'The Append job has failed and cannot accept a different batch payload.',
      'httpStatus', 409
    );
  END IF;

  IF v_job.status NOT IN ('created', 'receiving') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ETL_APPEND_JOB_NOT_RECEIVING';
  END IF;

  BEGIN
    SELECT etl_private.etl_stage_append_batch_unprotected(
      p_job_id,
      p_batch_no,
      p_payload_sha256,
      p_warning_count,
      p_validation_report,
      p_records
    )
    INTO v_result;
  EXCEPTION
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS
        v_sqlstate = RETURNED_SQLSTATE,
        v_sql_message = MESSAGE_TEXT;

      v_error_code := CASE
        WHEN v_sqlstate = '23505'
          AND v_sql_message LIKE '%ETL_APPEND_STAGED_BATCH_PAYLOAD_CONFLICT%'
          THEN 'staged_batch_payload_conflict'
        WHEN v_sqlstate = '23505'
          THEN 'append_duplicate_id'
        WHEN v_sqlstate IN (
          '22023', '22P02', '22007', '22008', '22003',
          '22001', '23502', '23514'
        )
          THEN 'append_batch_invalid'
        ELSE 'append_stage_failure'
      END;

      v_error_message := CASE v_error_code
        WHEN 'staged_batch_payload_conflict'
          THEN 'A staged batch cannot be replaced with a different payload.'
        WHEN 'append_duplicate_id'
          THEN 'An accident_id conflicts with this staged job or with production data.'
        WHEN 'append_batch_invalid'
          THEN 'The Append payload does not satisfy the staging contract.'
        ELSE 'Append staging failed; the job was marked failed.'
      END;

      UPDATE etl_private.etl_jobs AS j
      SET status = 'failed',
          last_error_code = v_error_code,
          last_error_message = v_error_message,
          updated_at = pg_catalog.now()
      WHERE j.job_id = p_job_id;

      IF p_batch_no IS NOT NULL
         AND p_batch_no > 0
         AND p_batch_no <= v_job.expected_batches
         AND pg_catalog.jsonb_typeof(p_records) = 'array' THEN
        v_record_count := pg_catalog.jsonb_array_length(p_records);
        v_first_record_number := ((p_batch_no::bigint - 1) * 500) + 1;
        v_expected_count := LEAST(
          500::bigint,
          v_job.expected_rows - v_first_record_number + 1
        )::integer;

        IF v_expected_count > 0 AND v_record_count = v_expected_count THEN
          INSERT INTO etl_private.etl_job_batches AS existing (
            job_id,
            batch_no,
            first_record_number,
            record_count,
            payload_sha256,
            status,
            invalid_count,
            validation_report,
            attempt_count,
            last_error_code,
            last_error_message
          )
          VALUES (
            p_job_id,
            p_batch_no,
            v_first_record_number,
            v_record_count,
            p_payload_sha256,
            'failed',
            v_record_count,
            pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object(
                'code', v_error_code,
                'message', v_error_message
              )
            ),
            1,
            v_error_code,
            v_error_message
          )
          ON CONFLICT (job_id, batch_no) DO UPDATE
          SET status = 'failed',
              first_record_number = EXCLUDED.first_record_number,
              record_count = EXCLUDED.record_count,
              payload_sha256 = EXCLUDED.payload_sha256,
              staged_count = 0,
              invalid_count = EXCLUDED.invalid_count,
              warning_count = 0,
              validation_report = EXCLUDED.validation_report,
              attempt_count = existing.attempt_count + 1,
              last_error_code = EXCLUDED.last_error_code,
              last_error_message = EXCLUDED.last_error_message,
              staged_at = NULL
          WHERE existing.status <> 'staged';
        END IF;
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'ok', false,
        'failureRecorded', true,
        'jobId', p_job_id,
        'batchNo', p_batch_no,
        'jobStatus', 'failed',
        'errorCode', v_error_code,
        'error', v_error_message,
        'httpStatus', CASE
          WHEN v_error_code IN ('append_duplicate_id', 'staged_batch_payload_conflict')
            THEN 409
          WHEN v_error_code = 'append_batch_invalid'
            THEN 422
          ELSE 500
        END
      );
  END;

  RETURN v_result || pg_catalog.jsonb_build_object(
    'ok', true,
    'jobStatus', 'receiving'
  );
END;
$function$;

ALTER FUNCTION public.etl_stage_append_batch(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) OWNER TO postgres;

CREATE OR REPLACE FUNCTION public.etl_cleanup_job(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job etl_private.etl_jobs%ROWTYPE;
BEGIN
  IF p_job_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'deleted', false,
      'code', 'invalid_job_id'
    );
  END IF;

  SELECT j.*
  INTO v_job
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'deleted', false,
      'code', 'job_not_found'
    );
  END IF;

  IF v_job.method = 'append' AND v_job.status = 'failed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'deleted', false,
      'code', 'append_failed_job_retained',
      'jobId', p_job_id,
      'jobStatus', v_job.status
    );
  END IF;

  IF v_job.status NOT IN ('completed', 'cancelled') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'deleted', false,
      'code', 'job_status_not_cleanupable',
      'jobId', p_job_id,
      'jobStatus', v_job.status
    );
  END IF;

  PERFORM b.batch_no
  FROM etl_private.etl_job_batches AS b
  WHERE b.job_id = p_job_id
  ORDER BY b.batch_no
  FOR UPDATE;

  PERFORM s.record_number
  FROM etl_private.etl_staging AS s
  WHERE s.job_id = p_job_id
  ORDER BY s.batch_no, s.record_number
  FOR UPDATE;

  DELETE FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'deleted', true,
    'jobId', p_job_id,
    'method', v_job.method
  );
END;
$function$;

ALTER FUNCTION public.etl_cleanup_job(uuid) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.etl_fail_append_job(uuid, integer, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.etl_stage_append_batch(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.etl_cleanup_job(uuid)
  FROM PUBLIC, anon, authenticated;

REVOKE UPDATE ON TABLE etl_private.etl_jobs
  FROM service_role;

REVOKE INSERT ON TABLE etl_private.etl_jobs
  FROM service_role;

REVOKE DELETE ON TABLE
  etl_private.etl_jobs,
  etl_private.etl_job_batches,
  etl_private.etl_staging
  FROM service_role;

REVOKE ALL ON FUNCTION public.etl_create_append_job(uuid, uuid, bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.etl_create_append_job(uuid, uuid, bigint)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_fail_append_job(uuid, integer, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_stage_append_batch(
  uuid,
  integer,
  text,
  integer,
  jsonb,
  jsonb
) TO service_role;
GRANT EXECUTE ON FUNCTION public.etl_cleanup_job(uuid)
  TO service_role;
