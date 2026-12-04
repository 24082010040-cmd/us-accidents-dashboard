BEGIN;

CREATE OR REPLACE FUNCTION public.get_business_insights_aggregates()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $function$
  WITH source AS (
    SELECT
      a.hour,
      CASE WHEN a.day_name IS NULL THEN NULL ELSE pg_catalog.btrim(a.day_name) END AS day_name,
      CASE WHEN a.weather_condition IS NULL THEN NULL ELSE pg_catalog.btrim(a.weather_condition) END AS weather_condition
    FROM public.accidents AS a
  ),
  grouped AS (
    SELECT
      GROUPING(s.hour) AS hour_grouped,
      GROUPING(s.day_name) AS day_name_grouped,
      GROUPING(s.weather_condition) AS weather_condition_grouped,
      s.hour,
      s.day_name,
      s.weather_condition,
      pg_catalog.count(*) AS accident_count,
      pg_catalog.count(*) FILTER (WHERE s.hour BETWEEN 0 AND 23) AS hour_valid_records,
      pg_catalog.count(*) FILTER (WHERE s.hour IS NULL) AS hour_null_records,
      pg_catalog.count(*) FILTER (
        WHERE s.hour IS NOT NULL AND s.hour NOT BETWEEN 0 AND 23
      ) AS hour_invalid_records,
      pg_catalog.count(*) FILTER (
        WHERE s.day_name IS NOT NULL AND s.day_name <> ''
      ) AS day_name_valid_records,
      pg_catalog.count(*) FILTER (WHERE s.day_name IS NULL) AS day_name_null_records,
      pg_catalog.count(*) FILTER (WHERE s.day_name = '') AS day_name_blank_records,
      pg_catalog.count(*) FILTER (
        WHERE s.weather_condition IS NOT NULL
      ) AS weather_non_null_records,
      pg_catalog.count(*) FILTER (
        WHERE s.weather_condition IS NULL
      ) AS weather_null_records,
      pg_catalog.count(*) FILTER (
        WHERE s.weather_condition = ''
      ) AS weather_blank_records
    FROM source AS s
    GROUP BY GROUPING SETS (
      (s.hour),
      (s.day_name),
      (s.weather_condition),
      ()
    )
  ),
  totals AS (
    SELECT *
    FROM grouped
    WHERE hour_grouped = 1
      AND day_name_grouped = 1
      AND weather_condition_grouped = 1
  )
  SELECT pg_catalog.jsonb_build_object(
    'total_records', totals.accident_count,
    'hour', pg_catalog.jsonb_build_object(
      'valid_records', totals.hour_valid_records,
      'null_records', totals.hour_null_records,
      'invalid_records', totals.hour_invalid_records,
      'groups', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'hour', g.hour,
            'accident_count', g.accident_count,
            'share_percent', pg_catalog.round(
              g.accident_count::numeric * 100 / NULLIF(totals.hour_valid_records, 0), 2
            )
          ) ORDER BY g.hour
        )
        FROM grouped AS g
        WHERE g.hour_grouped = 0 AND g.hour BETWEEN 0 AND 23
      ), '[]'::jsonb)
    ),
    'day_name', pg_catalog.jsonb_build_object(
      'valid_records', totals.day_name_valid_records,
      'null_records', totals.day_name_null_records,
      'blank_records', totals.day_name_blank_records,
      'groups', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'day_name', g.day_name,
            'accident_count', g.accident_count,
            'share_percent', pg_catalog.round(
              g.accident_count::numeric * 100 / NULLIF(totals.day_name_valid_records, 0), 2
            )
          ) ORDER BY
            CASE pg_catalog.lower(g.day_name)
              WHEN 'sunday' THEN 1 WHEN 'monday' THEN 2 WHEN 'tuesday' THEN 3
              WHEN 'wednesday' THEN 4 WHEN 'thursday' THEN 5 WHEN 'friday' THEN 6
              WHEN 'saturday' THEN 7 ELSE 8
            END,
            g.day_name
        )
        FROM grouped AS g
        WHERE g.day_name_grouped = 0 AND g.day_name IS NOT NULL AND g.day_name <> ''
      ), '[]'::jsonb)
    ),
    'weather_condition', pg_catalog.jsonb_build_object(
      'non_null_records', totals.weather_non_null_records,
      'null_records', totals.weather_null_records,
      'blank_records', totals.weather_blank_records,
      'groups', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'weather_condition', g.weather_condition,
            'accident_count', g.accident_count,
            'share_percent', pg_catalog.round(
              g.accident_count::numeric * 100 / NULLIF(totals.weather_non_null_records, 0), 2
            )
          ) ORDER BY g.accident_count DESC, g.weather_condition
        )
        FROM grouped AS g
        WHERE g.weather_condition_grouped = 0 AND g.weather_condition IS NOT NULL
      ), '[]'::jsonb)
    )
  )
  FROM totals;
$function$;

ALTER FUNCTION public.get_business_insights_aggregates() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_business_insights_aggregates()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_business_insights_aggregates()
  TO authenticated;

COMMIT;
