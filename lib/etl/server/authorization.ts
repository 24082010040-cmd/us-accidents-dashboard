import "server-only"

import type { User } from "@supabase/supabase-js"
import { createSupabaseServerClient } from "@/lib/supabase/server"

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class EtlAuthorizationError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message)
    this.name = "EtlAuthorizationError"
  }
}

export async function requireEtlAdmin(): Promise<User> {
  const supabase = await createSupabaseServerClient()
  const { data, error } = await supabase.auth.getUser()

  if (error) {
    if (error.name === "AuthSessionMissingError" || error.status === 401) {
      throw new EtlAuthorizationError(401, "Authentication is required.")
    }

    throw error
  }

  if (!data.user) {
    throw new EtlAuthorizationError(401, "Authentication is required.")
  }

  const configuredIds = process.env.ETL_ADMIN_USER_IDS
  if (!configuredIds?.trim()) {
    throw new Error('Missing required server environment variable "ETL_ADMIN_USER_IDS".')
  }

  const adminIds = configuredIds
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean)

  if (adminIds.length === 0 || adminIds.some((id) => !uuidPattern.test(id))) {
    throw new Error('"ETL_ADMIN_USER_IDS" must contain comma-separated Supabase Auth user UUIDs.')
  }

  if (!adminIds.includes(data.user.id.toLowerCase())) {
    throw new EtlAuthorizationError(403, "ETL administrator access is required.")
  }

  return data.user
}
