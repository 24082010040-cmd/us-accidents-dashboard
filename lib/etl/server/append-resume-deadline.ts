export function createAppendResumeDeadline(
  requestSignal: AbortSignal,
  timeoutMs: number,
) {
  const controller = new AbortController()
  let timedOut = false
  const abortFromRequest = () => controller.abort(requestSignal.reason)
  requestSignal.addEventListener("abort", abortFromRequest, { once: true })
  if (requestSignal.aborted) abortFromRequest()

  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException("Append resume deadline expired.", "TimeoutError"))
  }, timeoutMs)

  return {
    signal: controller.signal,
    get timedOut() { return timedOut },
    dispose() {
      clearTimeout(timeout)
      requestSignal.removeEventListener("abort", abortFromRequest)
    },
  }
}
