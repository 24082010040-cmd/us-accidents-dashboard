# Authentication and ETL Authorization Security Review

## Summary

Dashboard pages verify a Supabase Auth user in the shared server layout. ETL routes continue to apply the server-side administrator allowlist before using the service-role client. Local source and mocked tests do not verify deployment configuration, browser behavior, or database policies.

## Checks

| Area | Source status | Evidence |
|------|---------------|----------|
| Dashboard authentication | Implemented | `app/dashboard/layout.tsx` calls `auth.getUser()` for nested dashboard routes and redirects missing or unverifiable users to `/`. |
| Login | Implemented | `components/dashboard/login-form.tsx` uses `signInWithPassword`; no demo credentials or public-dashboard link remain. |
| Logout | Implemented | `components/dashboard/dashboard-shell.tsx` calls Supabase `signOut` for the local session and performs a full navigation to `/`. |
| ETL authorization | Implemented | ETL route handlers use `requireEtlAdmin()` separately from dashboard authentication. A dashboard session does not grant admin rights. |
| Proxy | Session refresh only | `proxy.ts` refreshes Supabase claims for dashboard and ETL API requests. Server layouts and route handlers perform the authorization checks. |
| Service-role key | Server-only source use | `lib/etl/server/supabase-admin.ts` imports `server-only` and reads the key from a server environment variable. |
| Runtime and database policies | Unverified | Local inspection cannot verify deployed environment values, Auth behavior, or RLS/grants for public dashboard data. |

## Release checks

Before release, verify session expiration and logout in a browser, test unauthenticated and non-admin requests against the deployed app, confirm all Supabase URL variables target the same project, and review the deployed RLS/grants for dashboard data. Local tests use mocks and do not contact Supabase.
