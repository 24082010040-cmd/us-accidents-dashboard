import type { ReactNode } from "react"
import { redirect } from "next/navigation"
import { createSupabaseServerClient } from "@/lib/supabase/server"

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  let hasVerifiedUser = false

  try {
    const supabase = await createSupabaseServerClient()
    const { data, error } = await supabase.auth.getUser()
    hasVerifiedUser = !error && Boolean(data.user)
  } catch {
    hasVerifiedUser = false
  }

  if (!hasVerifiedUser) redirect("/")

  return children
}
