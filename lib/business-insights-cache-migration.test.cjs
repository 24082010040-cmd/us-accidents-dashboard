const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const migrationPath = path.resolve(
  __dirname,
  "..",
  "supabase",
  "migrations",
  "20261204020000_cache_business_insights_aggregates.sql",
)
const migration = fs.readFileSync(migrationPath, "utf8")

test("aggregate cache stays authenticated-readable and invalidates on source writes", () => {
  assert.match(migration, /CREATE TABLE public\.business_insights_aggregate_cache/i)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/i)
  assert.match(migration, /GRANT SELECT ON TABLE public\.business_insights_aggregate_cache TO authenticated/i)
  assert.match(migration, /CREATE POLICY business_insights_aggregate_cache_read[\s\S]*TO authenticated[\s\S]*USING \(singleton IS TRUE\)/i)
  assert.match(migration, /AFTER INSERT OR UPDATE OR DELETE ON public\.accidents[\s\S]*FOR EACH STATEMENT/i)
  assert.match(migration, /SET is_stale = true/i)
  assert.match(migration, /"total_records": 0[\s\S]*"weather_condition"/i)
  assert.doesNotMatch(migration, /SELECT public\.refresh_business_insights_aggregate_cache\(\)/i)
})

test("refresh is service-role-only; reader remains invoker-scoped and returns original payload plus freshness", () => {
  assert.match(migration, /FUNCTION public\.refresh_business_insights_aggregate_cache\(\)[\s\S]*SECURITY DEFINER[\s\S]*SET search_path = pg_catalog, public/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.refresh_business_insights_aggregate_cache\(\)[\s\S]*TO service_role/i)
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.get_business_insights_aggregates\(\)[\s\S]*SECURITY INVOKER[\s\S]*SET search_path = pg_catalog, public/i)
  assert.match(migration, /cache\.payload \|\| pg_catalog\.jsonb_build_object\([\s\S]*'refreshed_at'[\s\S]*'is_stale'/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.get_business_insights_aggregates\(\)[\s\S]*TO authenticated/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.get_business_insights_aggregates\(\)[\s\S]*FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.refresh_business_insights_aggregate_cache\(\)[\s\S]*FROM PUBLIC, anon, authenticated, service_role/i)
})

test("cached aggregate is computed from one grouped source scan with preserved denominators and null/blank rules", () => {
  assert.match(migration, /GROUP BY GROUPING SETS \(\(s\.hour\), \(s\.day_name\), \(s\.weather_condition\), \(\)\)/i)
  assert.equal((migration.match(/FROM public\.accidents AS a/g) ?? []).length, 1)
  for (const key of [
    "total_records", "valid_records", "null_records", "invalid_records", "blank_records",
    "non_null_records", "accident_count", "share_percent",
  ]) assert.ok(migration.includes(`'${key}'`), `missing aggregate key ${key}`)
  assert.match(migration, /NULLIF\(totals\.hour_valid_records, 0\)/i)
  assert.match(migration, /NULLIF\(totals\.day_name_valid_records, 0\)/i)
  assert.match(migration, /NULLIF\(totals\.weather_non_null_records, 0\)/i)
  assert.match(migration, /weather_condition IS NOT NULL/i)
  assert.match(migration, /weather_condition = ''/i)
})

test("Business Insights UI reports a stale aggregate cache and its last refresh time", () => {
  const componentPath = path.resolve(__dirname, "..", "components", "dashboard", "business-insights.tsx")
  const component = fs.readFileSync(componentPath, "utf8")
  assert.match(component, /dimensions\.data\.isStale/)
  assert.match(component, /dimensions\.data\.refreshedAt/)
  assert.match(component, /aggregate snapshot is stale/i)
  assert.match(component, /approved server-side maintenance process/i)
})

test("yearly coverage migration aggregates database date bounds behind an authenticated read cache", () => {
  const coverageMigrationPath = path.resolve(
    __dirname,
    "..",
    "supabase",
    "migrations",
    "20261205010000_add_business_insights_yearly_coverage_cache.sql",
  )
  const coverageMigration = fs.readFileSync(coverageMigrationPath, "utf8")
  assert.match(coverageMigration, /pg_catalog\.min\(accidents\.start_time\)/i)
  assert.match(coverageMigration, /pg_catalog\.max\(accidents\.start_time\)/i)
  assert.match(coverageMigration, /pg_catalog\.count\(\*\)/i)
  assert.match(coverageMigration, /GROUP BY accidents\.year/i)
  assert.match(coverageMigration, /ENABLE ROW LEVEL SECURITY/i)
  assert.match(coverageMigration, /GRANT SELECT ON TABLE public\.business_insights_yearly_coverage_cache TO authenticated/i)
  assert.match(coverageMigration, /AFTER INSERT OR UPDATE OR DELETE ON public\.accidents[\s\S]*FOR EACH STATEMENT/i)
  assert.match(coverageMigration, /FUNCTION public\.get_business_insights_yearly_coverage\(\)[\s\S]*SECURITY INVOKER/i)
  assert.match(coverageMigration, /GRANT EXECUTE ON FUNCTION public\.get_business_insights_yearly_coverage\(\)[\s\S]*TO authenticated/i)
  assert.match(coverageMigration, /GRANT EXECUTE ON FUNCTION public\.refresh_business_insights_cache\(\)[\s\S]*TO service_role/i)
  assert.match(coverageMigration, /REVOKE ALL ON FUNCTION public\.get_business_insights_yearly_coverage\(\)[\s\S]*FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(coverageMigration, /REVOKE ALL ON FUNCTION public\.refresh_business_insights_cache\(\)[\s\S]*FROM PUBLIC, anon, authenticated, service_role/i)
  assert.doesNotMatch(coverageMigration, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+)?public\.accidents\b/i)

  const component = fs.readFileSync(path.resolve(__dirname, "..", "components", "dashboard", "business-insights.tsx"), "utf8")
  assert.match(component, /Observed start_time range/)
  assert.match(component, /Full-Year Date Span only means observed start_time bounds/i)
  assert.match(component, /not apple-to-apple/i)
  assert.match(component, /tickFormatter=\{formatYearTick\}/)
})
