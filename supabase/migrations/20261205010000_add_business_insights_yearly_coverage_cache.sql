BEGIN;

CREATE TABLE public.business_insights_yearly_coverage_cache (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton IS TRUE),
  years jsonb NOT NULL DEFAULT '[]'::jsonb,
  refreshed_at timestamptz,
  is_stale boolean NOT NULL DEFAULT true
);

ALTER TABLE public.business_insights_yearly_coverage_cache OWNER TO postgres;
ALTER TABLE public.business_insights_yearly_coverage_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.business_insights_yearly_coverage_cache
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.business_insights_yearly_coverage_cache TO authenticated;
CREATE POLICY business_insights_yearly_coverage_cache_read
  ON public.business_insights_yearly_coverage_cache
  FOR SELECT TO authenticated
  USING (singleton IS TRUE);

INSERT INTO public.business_insights_yearly_coverage_cache (singleton, years, is_stale)
VALUES (true, '[]'::jsonb, true);

CREATE OR REPLACE FUNCTION public.mark_business_insights_yearly_coverage_stale()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  UPDATE public.business_insights_yearly_coverage_cache
  SET is_stale = true
  WHERE singleton IS TRUE;
  RETURN NULL;
END;
$function$;

ALTER FUNCTION public.mark_business_insights_yearly_coverage_stale() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.mark_business_insights_yearly_coverage_stale()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER business_insights_yearly_coverage_invalidate
AFTER INSERT OR UPDATE OR DELETE ON public.accidents
FOR EACH STATEMENT
EXECUTE FUNCTION public.mark_business_insights_yearly_coverage_stale();

CREATE OR REPLACE FUNCTION public.refresh_business_insights_yearly_coverage_cache()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_years jsonb;
  v_refreshed_at timestamptz;
BEGIN
  PERFORM 1
  FROM public.business_insights_yearly_coverage_cache
  WHERE singleton IS TRUE
  FOR UPDATE;

  SELECT COALESCE(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'year', grouped.year,
      'record_count', grouped.record_count,
      'min_start_time', grouped.min_start_time,
      'max_start_time', grouped.max_start_time
    ) ORDER BY grouped.year NULLS LAST
  ), '[]'::jsonb)
  INTO v_years
  FROM (
    SELECT
      accidents.year,
      pg_catalog.count(*) AS record_count,
      pg_catalog.min(accidents.start_time) AS min_start_time,
      pg_catalog.max(accidents.start_time) AS max_start_time
    FROM public.accidents AS accidents
    GROUP BY accidents.year
  ) AS grouped;

  v_refreshed_at := pg_catalog.clock_timestamp();
  UPDATE public.business_insights_yearly_coverage_cache
  SET years = v_years,
      refreshed_at = v_refreshed_at,
      is_stale = false
  WHERE singleton IS TRUE;

  RETURN pg_catalog.jsonb_build_object('refreshed_at', v_refreshed_at, 'is_stale', false);
END;
$function$;

ALTER FUNCTION public.refresh_business_insights_yearly_coverage_cache() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.refresh_business_insights_yearly_coverage_cache()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.refresh_business_insights_yearly_coverage_cache()
  TO service_role;

CREATE OR REPLACE FUNCTION public.get_business_insights_yearly_coverage()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $function$
  SELECT pg_catalog.jsonb_build_object(
    'years', cache.years,
    'refreshed_at', cache.refreshed_at,
    'is_stale', cache.is_stale
  )
  FROM public.business_insights_yearly_coverage_cache AS cache
  WHERE cache.singleton IS TRUE;
$function$;

ALTER FUNCTION public.get_business_insights_yearly_coverage() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_business_insights_yearly_coverage()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_business_insights_yearly_coverage()
  TO authenticated;

CREATE OR REPLACE FUNCTION public.refresh_business_insights_cache()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_aggregate jsonb;
  v_yearly jsonb;
BEGIN
  v_aggregate := public.refresh_business_insights_aggregate_cache();
  v_yearly := public.refresh_business_insights_yearly_coverage_cache();
  RETURN pg_catalog.jsonb_build_object(
    'aggregates', v_aggregate,
    'yearly_coverage', v_yearly
  );
END;
$function$;

ALTER FUNCTION public.refresh_business_insights_cache() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.refresh_business_insights_cache()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.refresh_business_insights_cache()
  TO service_role;

COMMIT;
