export type FinalizeJobResult = {
  jobId: string
  method: "append" | "replace" | "manual"
  status: "completed"
  completedAt: string
  completedRows: number
  replayed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function finalizeEtlJob(
  jobId: string,
  fetcher: typeof fetch = fetch,
): Promise<FinalizeJobResult> {
  let response: Response
  try {
    response = await fetcher(`/api/etl/jobs/${encodeURIComponent(jobId)}/finalize`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
    })
  } catch {
    throw new Error("Unable to connect to the ETL finalization service.")
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error("The ETL finalization service returned an invalid response.")
  }
  if (!isRecord(payload)) throw new Error("The ETL finalization service returned an invalid response.")
  if (!response.ok) {
    throw new Error(typeof payload.error === "string"
      ? payload.error
      : `Unable to finalize this ETL job (HTTP ${response.status}).`)
  }
  if (
    typeof payload.job_id !== "string" || payload.job_id.toLowerCase() !== jobId.toLowerCase() ||
    (payload.method !== "append" && payload.method !== "replace" && payload.method !== "manual") ||
    payload.status !== "completed" || typeof payload.completed_at !== "string" ||
    typeof payload.completed_rows !== "number" || !Number.isSafeInteger(payload.completed_rows) ||
    payload.completed_rows < 1 || typeof payload.replayed !== "boolean"
  ) throw new Error("The ETL finalization service returned unexpected job details.")

  return {
    jobId: payload.job_id,
    method: payload.method,
    status: "completed",
    completedAt: payload.completed_at,
    completedRows: payload.completed_rows,
    replayed: payload.replayed,
  }
}
