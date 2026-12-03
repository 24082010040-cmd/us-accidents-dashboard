CREATE OR REPLACE FUNCTION public.get_accident_drilldown(
  p_group_by text,
  p_year integer DEFAULT NULL,
  p_state text DEFAULT NULL,
  p_severity smallint DEFAULT NULL,
  p_is_severe smallint DEFAULT NULL,
  p_weather_condition text DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset bigint DEFAULT 0
)
RETURNS TABLE (
  dimension_value text,
  accident_count bigint,
  filtered_total bigint,
  share_percent numeric,
  total_groups bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
SET row_security = on
AS $function$
DECLARE
  v_group_by text := lower(btrim(p_group_by));
BEGIN
  IF v_group_by IS NULL OR v_group_by NOT IN ('year', 'state', 'city') THEN
    RAISE EXCEPTION 'p_group_by must be one of: year, state, city'
      USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 100'
      USING ERRCODE = '22023';
  END IF;

  IF p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'p_offset must be zero or greater'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH filtered AS (
    SELECT
      CASE
        WHEN v_group_by = 'year' THEN COALESCE(a.year::text, '(Unknown year)')
        WHEN v_group_by = 'state' THEN COALESCE(a.state, '(Unknown state)')
        WHEN v_group_by = 'city' AND p_state IS NULL THEN
          concat(
            COALESCE(a.city, '(Unknown city)'),
            ', ',
            COALESCE(a.state, '(Unknown state)')
          )
        WHEN v_group_by = 'city' THEN COALESCE(a.city, '(Unknown city)')
        ELSE NULL::text
      END AS group_value
    FROM public.accidents AS a
    WHERE (p_year IS NULL OR a.year = p_year)
      AND (p_state IS NULL OR a.state = p_state)
      AND (p_severity IS NULL OR a.severity = p_severity)
      AND (p_is_severe IS NULL OR a.is_severe = p_is_severe)
      AND (p_weather_condition IS NULL OR a.weather_condition = p_weather_condition)
  ),
  aggregated AS MATERIALIZED (
    SELECT
      f.group_value,
      count(*)::bigint AS group_count
    FROM filtered AS f
    GROUP BY f.group_value
  ),
  totals AS (
    SELECT
      COALESCE(sum(a.group_count), 0)::bigint AS filtered_total,
      count(*)::bigint AS total_groups
    FROM aggregated AS a
  ),
  page AS MATERIALIZED (
    SELECT
      a.group_value,
      a.group_count
    FROM aggregated AS a
    ORDER BY a.group_count DESC, a.group_value ASC
    LIMIT p_limit
    OFFSET p_offset
  )
  SELECT
    p.group_value,
    p.group_count,
    t.filtered_total,
    round((p.group_count::numeric * 100) / t.filtered_total, 2) AS share_percent,
    t.total_groups
  FROM page AS p
  CROSS JOIN totals AS t
  ORDER BY
    p.group_count DESC,
    p.group_value ASC;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_accident_drilldown(
  text,
  integer,
  text,
  smallint,
  smallint,
  text,
  integer,
  bigint
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_accident_drilldown(
  text,
  integer,
  text,
  smallint,
  smallint,
  text,
  integer,
  bigint
) TO anon, authenticated;
