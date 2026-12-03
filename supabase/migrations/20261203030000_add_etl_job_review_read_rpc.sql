BEGIN;

CREATE OR REPLACE FUNCTION public.etl_get_job_review(
  p_job_id uuid,
  p_page_size integer DEFAULT 10,
  p_after_record_number bigint DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_job_id uuid;
  v_method text;
  v_status text;
  v_created_at timestamptz;
  v_updated_at timestamptz;
  v_completed_at timestamptz;
  v_expected_rows bigint;
  v_expected_batches integer;
  v_staged_rows bigint;
  v_invalid_rows bigint;
  v_warning_rows bigint;
  v_review_approved_at timestamptz;
  v_review_approved_by uuid;
  v_worker_token uuid;
  v_worker_lease_expires_at timestamptz;
  v_last_error_code text;
  v_batch_count bigint;
  v_batch_record_count bigint;
  v_batch_staged_count bigint;
  v_batch_invalid_count bigint;
  v_batch_warning_count bigint;
  v_batches_consistent boolean;
  v_actual_staging_rows bigint;
  v_approval_eligible boolean := false;
  v_batches jsonb := '[]'::jsonb;
  v_preview_extra jsonb := '[]'::jsonb;
  v_preview jsonb := '[]'::jsonb;
  v_preview_has_more boolean := false;
  v_next_after_record_number bigint;
BEGIN
  IF p_job_id IS NULL OR p_page_size IS NULL OR p_page_size < 1 OR p_page_size > 25
     OR p_after_record_number IS NULL OR p_after_record_number < 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'review_request_invalid');
  END IF;

  -- Deliberately no FOR UPDATE: this RPC only reads review metadata and staging.
  SELECT j.job_id, j.method, j.status, j.created_at, j.updated_at, j.completed_at,
         j.expected_rows, j.expected_batches, j.staged_rows, j.invalid_rows,
         j.warning_rows, j.review_approved_at, j.review_approved_by,
         j.worker_token, j.worker_lease_expires_at, j.last_error_code
  INTO v_job_id, v_method, v_status, v_created_at, v_updated_at, v_completed_at,
       v_expected_rows, v_expected_batches, v_staged_rows, v_invalid_rows,
       v_warning_rows, v_review_approved_at, v_review_approved_by,
       v_worker_token, v_worker_lease_expires_at, v_last_error_code
  FROM etl_private.etl_jobs AS j
  WHERE j.job_id = p_job_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'job_not_found');
  END IF;

  SELECT pg_catalog.count(*),
         COALESCE(pg_catalog.sum(b.record_count), 0),
         COALESCE(pg_catalog.sum(b.staged_count), 0),
         COALESCE(pg_catalog.sum(b.invalid_count), 0),
         COALESCE(pg_catalog.sum(b.warning_count), 0),
         COALESCE(pg_catalog.bool_and(
           b.status = 'staged'
           AND b.batch_no BETWEEN 1 AND v_expected_batches
           AND b.staged_count = b.record_count
           AND b.invalid_count = 0
           AND actual.actual_count = b.staged_count
           AND actual.actual_first_record IS NOT DISTINCT FROM b.first_record_number
           AND actual.actual_last_record IS NOT DISTINCT FROM b.first_record_number + b.record_count - 1
         ), false)
  INTO v_batch_count, v_batch_record_count, v_batch_staged_count,
       v_batch_invalid_count, v_batch_warning_count, v_batches_consistent
  FROM etl_private.etl_job_batches AS b
  LEFT JOIN LATERAL (
    SELECT pg_catalog.count(*) AS actual_count,
           pg_catalog.min(s.record_number) AS actual_first_record,
           pg_catalog.max(s.record_number) AS actual_last_record
    FROM etl_private.etl_staging AS s
    WHERE s.job_id = b.job_id AND s.batch_no = b.batch_no
  ) AS actual ON true
  WHERE b.job_id = p_job_id;

  SELECT pg_catalog.count(*) INTO v_actual_staging_rows
  FROM etl_private.etl_staging AS s
  WHERE s.job_id = p_job_id;

  SELECT COALESCE(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'batch_no', batch.batch_no,
      'first_record_number', batch.first_record_number,
      'record_count', batch.record_count,
      'status', batch.status,
      'staged_count', batch.staged_count,
      'invalid_count', batch.invalid_count,
      'warning_count', batch.warning_count,
      'staged_at', batch.staged_at,
      'error_code', CASE
        WHEN batch.last_error_code ~ '^[A-Za-z0-9_-]{1,64}$' THEN batch.last_error_code
        ELSE NULL
      END,
      'validation_summary', batch.validation_summary
    ) ORDER BY batch.batch_no
  ), '[]'::jsonb)
  INTO v_batches
  FROM (
    SELECT b.batch_no, b.first_record_number, b.record_count, b.status,
           b.staged_count, b.invalid_count, b.warning_count, b.staged_at,
           b.last_error_code, COALESCE(summary.items, '[]'::jsonb) AS validation_summary
    FROM etl_private.etl_job_batches AS b
    LEFT JOIN LATERAL (
      SELECT COALESCE(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'column', grouped.column_name,
          'code', grouped.issue_code,
          'count', grouped.issue_count
        ) ORDER BY grouped.issue_count DESC, grouped.column_name, grouped.issue_code
      ), '[]'::jsonb) AS items
      FROM (
        SELECT CASE
                 WHEN issue.value ->> 'column' = ANY(ARRAY[
                   'accident_id', 'start_time', 'end_time', 'year', 'month', 'month_name',
                   'hour', 'day_name', 'time_category', 'state', 'city', 'start_lat',
                   'start_lng', 'severity', 'severity_category', 'is_severe',
                   'weather_condition', 'temperature', 'wind_speed', 'pressure',
                   'visibility', 'precipitation', 'duration_minutes',
                   'duration_minutes_clean', 'duration_flag', 'duration_flag_extreme'
                 ]::text[]) THEN issue.value ->> 'column'
                 ELSE 'other'
               END AS column_name,
               CASE
                 WHEN issue.value ->> 'code' ~ '^[A-Za-z0-9_-]{1,64}$'
                   THEN pg_catalog.lower(issue.value ->> 'code')
                 ELSE 'other'
               END AS issue_code,
               pg_catalog.count(*) AS issue_count
        FROM pg_catalog.jsonb_array_elements(
          CASE
            WHEN pg_catalog.jsonb_typeof(b.validation_report) = 'array'
              THEN b.validation_report
            ELSE '[]'::jsonb
          END
        ) AS issue(value)
        GROUP BY 1, 2
        ORDER BY pg_catalog.count(*) DESC, 1, 2
        LIMIT 20
      ) AS grouped
    ) AS summary ON true
    WHERE b.job_id = p_job_id
  ) AS batch;

  SELECT COALESCE(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'record_number', page.record_number,
      'accident_id', page.accident_id,
      'start_time', page.start_time,
      'state', page.state,
      'city', page.city,
      'severity', page.severity,
      'severity_category', page.severity_category,
      'is_severe', page.is_severe,
      'weather_condition', page.weather_condition
    ) ORDER BY page.record_number
  ), '[]'::jsonb)
  INTO v_preview_extra
  FROM (
    SELECT s.record_number, pg_catalog.left(s.accident_id, 128) AS accident_id,
           s.start_time, s.state, pg_catalog.left(s.city, 160) AS city,
           s.severity, pg_catalog.left(s.severity_category, 120) AS severity_category,
           s.is_severe, pg_catalog.left(s.weather_condition, 160) AS weather_condition
    FROM etl_private.etl_staging AS s
    WHERE s.job_id = p_job_id AND s.record_number > p_after_record_number
    ORDER BY s.record_number
    LIMIT (p_page_size + 1)
  ) AS page;

  v_preview_has_more := pg_catalog.jsonb_array_length(v_preview_extra) > p_page_size;
  SELECT COALESCE(pg_catalog.jsonb_agg(page.value ORDER BY page.ordinality), '[]'::jsonb)
  INTO v_preview
  FROM pg_catalog.jsonb_array_elements(v_preview_extra) WITH ORDINALITY AS page(value, ordinality)
  WHERE page.ordinality <= p_page_size;

  IF pg_catalog.jsonb_array_length(v_preview) > 0 THEN
    v_next_after_record_number := (v_preview -> -1 ->> 'record_number')::bigint;
  END IF;

  v_approval_eligible :=
    v_status = 'review_required'
    AND v_method IN ('append', 'replace', 'manual')
    AND v_review_approved_by IS NULL AND v_review_approved_at IS NULL
    AND ((v_worker_token IS NULL) = (v_worker_lease_expires_at IS NULL))
    AND NOT (v_worker_token IS NOT NULL AND v_worker_lease_expires_at > pg_catalog.now())
    AND v_expected_rows > 0 AND v_expected_batches > 0
    AND v_staged_rows = v_expected_rows AND v_invalid_rows = 0
    AND v_batch_count = v_expected_batches
    AND v_batch_record_count = v_expected_rows
    AND v_batch_staged_count = v_expected_rows
    AND v_batch_invalid_count = 0
    AND v_batch_warning_count = v_warning_rows
    AND v_actual_staging_rows = v_expected_rows
    AND v_batches_consistent
    AND (v_method <> 'manual' OR
         (v_expected_rows = 1 AND v_expected_batches = 1 AND v_actual_staging_rows = 1));

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'job', pg_catalog.jsonb_build_object(
      'job_id', v_job_id,
      'method', v_method,
      'status', v_status,
      'created_at', v_created_at,
      'updated_at', v_updated_at,
      'completed_at', v_completed_at,
      'expected_rows', v_expected_rows,
      'expected_batches', v_expected_batches,
      'staged_rows', v_staged_rows,
      'actual_staging_rows', v_actual_staging_rows,
      'invalid_rows', v_invalid_rows,
      'warning_rows', v_warning_rows,
      'review_approved_at', v_review_approved_at,
      'last_error_code', CASE
        WHEN v_last_error_code ~ '^[A-Za-z0-9_-]{1,64}$' THEN v_last_error_code
        ELSE NULL
      END,
      'approval_eligible', v_approval_eligible
    ),
    'batches', v_batches,
    'preview', pg_catalog.jsonb_build_object(
      'rows', v_preview,
      'page_size', p_page_size,
      'has_more', v_preview_has_more,
      'next_after_record_number', CASE
        WHEN v_preview_has_more THEN v_next_after_record_number
        ELSE NULL
      END
    )
  );
END;
$function$;

ALTER FUNCTION public.etl_get_job_review(uuid, integer, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.etl_get_job_review(uuid, integer, bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.etl_get_job_review(uuid, integer, bigint)
  TO service_role;

COMMIT;
