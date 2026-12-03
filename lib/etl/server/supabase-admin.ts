import "server-only"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"

let adminClient: SupabaseClient | undefined

export function getSupabaseAdminClient() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim()
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()

  if (!supabaseUrl) {
    throw new Error(
      'Missing required server environment variable "SUPABASE_URL" for the ETL Supabase client.',
    )
  }

  if (!serviceRoleKey) {
    throw new Error(
      'Missing required server environment variable "SUPABASE_SERVICE_ROLE_KEY" for the ETL Supabase client.',
    )
  }

  if (!adminClient) {
    adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    })
  }

  return adminClient
}
