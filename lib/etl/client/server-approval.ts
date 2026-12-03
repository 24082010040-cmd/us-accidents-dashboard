export type ServerApprovalResult = {
  jobId: string
  method: "append" | "replace" | "manual"
  status: "ready"
  approvedAt: string
  warningsAcknowledged: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function approveServerEtlJob(
  jobId: string,
  acknowledgeWarnings: boolean,
  fetcher: typeof fetch = fetch,
): Promise<ServerApprovalResult> {
  const response = await fetcher(`/api/etl/jobs/${encodeURIComponent(jobId)}/approve`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ acknowledge_warnings: acknowledgeWarnings }),
  })

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error("The approval service returned an invalid response.")
  }
  if (!isRecord(payload)) {
    throw new Error("The approval service returned an invalid response.")
  }
  if (!response.ok) {
    throw new Error(typeof payload.error === "string"
      ? payload.error
      : `The job could not be approved (HTTP ${response.status}).`)
  }

  if (
    typeof payload.job_id !== "string" ||
    payload.job_id.toLowerCase() !== jobId.toLowerCase() ||
    (payload.method !== "append" && payload.method !== "replace" && payload.method !== "manual") ||
    payload.status !== "ready" ||
    typeof payload.approved_at !== "string" ||
    typeof payload.warnings_acknowledged !== "boolean"
  ) {
    throw new Error("The approval service returned unexpected job details.")
  }

  return {
    jobId: payload.job_id,
    method: payload.method,
    status: "ready",
    approvedAt: payload.approved_at,
    warningsAcknowledged: payload.warnings_acknowledged,
  }
}
