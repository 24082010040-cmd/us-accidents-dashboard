BEGIN;

CREATE TABLE public.business_insights_aggregate_cache (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton IS TRUE),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  refreshed_at timestamptz,
  is_stale boolean NOT NULL DEFAULT true
);

ALTER TABLE public.business_insights_aggregate_cache OWNER TO postgres;
ALTER TABLE public.business_insights_aggregate_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.business_insights_aggregate_cache
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.business_insights_aggregate_cache TO authenticated;
CREATE POLICY business_insights_aggregate_cache_read
  ON public.business_insights_aggregate_cache
  FOR SELECT TO authenticated
  USING (singleton IS TRUE);

INSERT INTO public.business_insights_aggregate_cache (singleton, payload, is_stale)
VALUES (
  true,
  '{
    "total_records": 0,
    "hour": {"valid_records": 0, "null_records": 0, "invalid_records": 0, "groups": []},
    "day_name": {"valid_records": 0, "null_records": 0, "blank_records": 0, "groups": []},
    "weather_condition": {"non_null_records": 0, "null_records": 0, "blank_records": 0, "groups": []}
  }'::jsonb,
  true
);

CREATE OR REPLACE FUNCTION public.mark_business_insights_aggregates_stale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  UPDATE public.business_insights_aggregate_cache
  SET is_stale = true
  WHERE singleton IS TRUE;
  RETURN NULL;
END;
$function$;

ALTER FUNCTION public.mark_business_insights_aggregates_stale() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.mark_business_insights_aggregates_stale()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER business_insights_aggregate_cache_invalidate
AFTER INSERT OR UPDATE OR DELETE ON public.accidents
FOR EACH STATEMENT
EXECUTE FUNCTION public.mark_business_insights_aggregates_stale();

CREATE OR REPLACE FUNCTION public.refresh_business_insights_aggregate_cache()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_payload jsonb;
  v_refreshed_at timestamptz;
BEGIN
  PERFORM 1
  FROM public.business_insights_aggregate_cache
  WHERE singleton IS TRUE
  FOR UPDATE;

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
      pg_catalog.count(*) AS accident_count
    FROM source AS s
    GROUP BY GROUPING SETS ((s.hour), (s.day_name), (s.weather_condition), ())
  ),
  totals AS (
    SELECT
      COALESCE(pg_catalog.max(g.accident_count) FILTER (
        WHERE g.hour_grouped = 1 AND g.day_name_grouped = 1 AND g.weather_condition_grouped = 1
      ), 0) AS total_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.hour_grouped = 0 AND g.hour BETWEEN 0 AND 23
      ), 0) AS hour_valid_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.hour_grouped = 0 AND g.hour IS NULL
      ), 0) AS hour_null_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.hour_grouped = 0 AND g.hour IS NOT NULL AND g.hour NOT BETWEEN 0 AND 23
      ), 0) AS hour_invalid_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.day_name_grouped = 0 AND g.day_name IS NOT NULL AND g.day_name <> ''
      ), 0) AS day_name_valid_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.day_name_grouped = 0 AND g.day_name IS NULL
      ), 0) AS day_name_null_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.day_name_grouped = 0 AND g.day_name = ''
      ), 0) AS day_name_blank_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.weather_condition_grouped = 0 AND g.weather_condition IS NOT NULL
      ), 0) AS weather_non_null_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.weather_condition_grouped = 0 AND g.weather_condition IS NULL
      ), 0) AS weather_null_records,
      COALESCE(pg_catalog.sum(g.accident_count) FILTER (
        WHERE g.weather_condition_grouped = 0 AND g.weather_condition = ''
      ), 0) AS weather_blank_records
    FROM grouped AS g
  )
  SELECT pg_catalog.jsonb_build_object(
    'total_records', totals.total_records,
    'hour', pg_catalog.jsonb_build_object(
      'valid_records', totals.hour_valid_records,
      'null_records', totals.hour_null_records,
      'invalid_records', totals.hour_invalid_records,
      'groups', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'hour', g.hour,
          'accident_count', g.accident_count,
          'share_percent', pg_catalog.round(
            g.accident_count::numeric * 100 / NULLIF(totals.hour_valid_records, 0), 2
          )
        ) ORDER BY g.hour)
        FROM grouped AS g
        WHERE g.hour_grouped = 0 AND g.hour BETWEEN 0 AND 23
      ), '[]'::jsonb)
    ),
    'day_name', pg_catalog.jsonb_build_object(
      'valid_records', totals.day_name_valid_records,
      'null_records', totals.day_name_null_records,
      'blank_records', totals.day_name_blank_records,
      'groups', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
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
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'weather_condition', g.weather_condition,
          'accident_count', g.accident_count,
          'share_percent', pg_catalog.round(
            g.accident_count::numeric * 100 / NULLIF(totals.weather_non_null_records, 0), 2
          )
        ) ORDER BY g.accident_count DESC, g.weather_condition)
        FROM grouped AS g
        WHERE g.weather_condition_grouped = 0 AND g.weather_condition IS NOT NULL
      ), '[]'::jsonb)
    )
  )
  INTO v_payload
  FROM totals;

  v_refreshed_at := pg_catalog.clock_timestamp();
  UPDATE public.business_insights_aggregate_cache
  SET payload = v_payload,
      refreshed_at = v_refreshed_at,
      is_stale = false
  WHERE singleton IS TRUE;

  RETURN pg_catalog.jsonb_build_object(
    'refreshed_at', v_refreshed_at,
    'is_stale', false
  );
END;
$function$;

ALTER FUNCTION public.refresh_business_insights_aggregate_cache() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.refresh_business_insights_aggregate_cache()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.refresh_business_insights_aggregate_cache()
  TO service_role;

CREATE OR REPLACE FUNCTION public.get_business_insights_aggregates()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $function$
  SELECT cache.payload || pg_catalog.jsonb_build_object(
    'refreshed_at', cache.refreshed_at,
    'is_stale', cache.is_stale
  )
  FROM public.business_insights_aggregate_cache AS cache
  WHERE cache.singleton IS TRUE;
$function$;

ALTER FUNCTION public.get_business_insights_aggregates() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_business_insights_aggregates()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_business_insights_aggregates()
  TO authenticated;

COMMIT;
