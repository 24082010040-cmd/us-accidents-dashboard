const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const migrationPath = path.resolve(
  __dirname,
  "..",
  "supabase",
  "migrations",
  "20261204010000_add_business_insights_aggregate_rpc.sql",
)
const migration = fs.readFileSync(migrationPath, "utf8")

test("Business Insights RPC is read-only, invoker-scoped, and authenticated-only", () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.get_business_insights_aggregates\(\)/i)
  assert.match(migration, /RETURNS jsonb/i)
  assert.match(migration, /SECURITY INVOKER/i)
  assert.match(migration, /SET search_path = pg_catalog, public/i)
  assert.match(migration, /GROUP BY GROUPING SETS/i)
  assert.match(migration, /FROM public\.accidents/i)
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.get_business_insights_aggregates\(\)[\s\S]*FROM PUBLIC, anon, authenticated, service_role/i)
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.get_business_insights_aggregates\(\)[\s\S]*TO authenticated/i)
  assert.doesNotMatch(migration, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE)\s+(?:INTO\s+)?(?:public\.)?accidents\b/i)
})

test("aggregate response contains totals, dimension coverage, groups, and explicit shares", () => {
  for (const token of [
    "total_records", "hour_valid_records", "hour_null_records", "hour_invalid_records",
    "day_name_valid_records", "day_name_null_records", "day_name_blank_records",
    "weather_non_null_records", "weather_null_records", "weather_blank_records",
    "accident_count", "share_percent",
  ]) assert.ok(migration.includes(token), `missing ${token}`)
})
