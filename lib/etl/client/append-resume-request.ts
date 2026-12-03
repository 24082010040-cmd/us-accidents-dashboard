const APPEND_RESUME_TIMEOUT_MS = 45_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function requestAppendResumeJson(
  url: string,
  init: RequestInit,
  timeoutMs = APPEND_RESUME_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const timeoutDescription = `${Math.ceil(timeoutMs / 1000)} seconds`
  const controller = new AbortController()
  const parentSignal = init.signal
  const abortFromParent = () => controller.abort(parentSignal?.reason)
  parentSignal?.addEventListener("abort", abortFromParent, { once: true })
  if (parentSignal?.aborted) abortFromParent()

  let didTimeout = false
  const timeout = setTimeout(() => {
    didTimeout = true
    controller.abort(new DOMException("Resume request timed out.", "TimeoutError"))
  }, timeoutMs)

  try {
    let response: Response
    try {
      response = await fetch(url, { ...init, signal: controller.signal, cache: "no-store" })
    } catch {
      if (didTimeout) {
        throw new Error(`Loading CSV headers timed out after ${timeoutDescription}. Check the connection and retry Resume.`)
      }
      if (parentSignal?.aborted) throw new DOMException("Request aborted.", "AbortError")
      throw new Error("Unable to connect while loading CSV headers for the existing job.")
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      if (didTimeout) {
        throw new Error(`Loading CSV headers timed out after ${timeoutDescription}. Check the connection and retry Resume.`)
      }
      throw new Error("The resume service returned an invalid response.")
    }
    if (!isRecord(payload)) throw new Error("The resume service returned an invalid response.")
    if (!response.ok) {
      const detail = typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`
      throw new Error(`Unable to resume the existing Append job: ${detail}`)
    }
    return payload
  } finally {
    clearTimeout(timeout)
    parentSignal?.removeEventListener("abort", abortFromParent)
  }
}
