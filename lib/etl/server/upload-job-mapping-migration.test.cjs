const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const path = require("node:path")

const migrationPath = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "supabase",
  "migrations",
  "20261202061000_fix_jsonb_key_count_in_etl_mapping_rpc.sql",
)
const migration = fs.readFileSync(migrationPath, "utf8")
const requiredKeys = ["sourceHeader", "targetColumn", "suggestedTarget"]

test("corrective mapping RPC migration counts jsonb_object_keys and requires all three fields", () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.etl_save_upload_job_mapping\(\s*p_job_id uuid,\s*p_requested_by uuid,\s*p_source_headers jsonb,\s*p_mapping jsonb\s*\)/)
  assert.match(migration, /LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog/)
  assert.match(migration, /FROM pg_catalog\.jsonb_object_keys\(v_entry\) AS k\(key_name\)/)
  assert.match(migration, /\) <> 3\s+OR NOT \(v_entry \?& ARRAY\['sourceHeader', 'targetColumn', 'suggestedTarget'\]\)/)
  assert.doesNotMatch(migration, /jsonb_object_length\s*\(/)

  const acceptsExactRequiredKeys = (keys) =>
    keys.length === 3 && requiredKeys.every((key) => keys.includes(key))

  assert.equal(acceptsExactRequiredKeys(requiredKeys), true)
  assert.equal(acceptsExactRequiredKeys(["sourceHeader", "targetColumn"]), false)
  assert.equal(acceptsExactRequiredKeys([...requiredKeys, "unexpected"]), false)
})
