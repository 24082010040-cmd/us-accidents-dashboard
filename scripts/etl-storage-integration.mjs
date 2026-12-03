import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Upload } from "tus-js-client"

const bucketName = "etl-source-files"
const chunkSize = 6 * 1024 * 1024
const retryDelays = [0, 3_000, 5_000, 10_000, 20_000]
const testCsv = "record_id,description\nsynthetic-only,local-storage-integration\n"

function requiredEnv(name) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Required environment variable ${name} is missing.`)
  return value
}

function getLocalBaseUrl() {
  const rawUrl = process.env.ETL_INTEGRATION_BASE_URL?.trim() || "http://localhost:3000"
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error("ETL_INTEGRATION_BASE_URL must be a valid localhost URL.")
  }

  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Integration requests are restricted to a localhost application URL.")
  }

  return url
}

export function getTusEndpoint(supabaseUrl) {
  let parsedUrl
  try {
    parsedUrl = new URL(supabaseUrl)
  } catch {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL is invalid.")
  }

  const projectMatch = /^([a-z0-9-]+)\.supabase\.co$/i.exec(parsedUrl.hostname)
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    !projectMatch?.[1]
  ) {
    throw new Error("A hosted Supabase project URL is required for TUS.")
  }

  return `https://${projectMatch[1]}.storage.supabase.co/storage/v1/upload/resumable/sign`
}

function sanitizeTusDiagnosticText(value) {
  if (typeof value !== "string") return null

  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+\b/g, "[token redacted]")
    .replace(/\bsb[_-]?(?:publishable|secret)[_-][A-Za-z0-9_-]+\b/gi, "[key redacted]")
    .replace(/\bsbp_[A-Za-z0-9_-]+\b/gi, "[key redacted]")
    .replace(/\b[A-Za-z0-9_-]{80,}\b/g, "[opaque value redacted]")
    .replace(/\b(cookie|authorization|token|signature|api[\s_-]?key|service[\s_-]?role[\s_-]?key)\b\s*[:=]\s*[^,\s;]+/gi, "$1=[redacted]")
    .replace(/(["']?\b(?:cookie|authorization|token|signature|api[\s_-]?key|service[\s_-]?role[\s_-]?key)\b["']?\s*:\s*["'])[^"']+(["'])/gi, "$1[redacted]$2")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 240)
}

function redactTusDiagnosticValue(value, key = "") {
  if (/token|signature|authorization|cookie|(?:api|publishable|service[\s_-]?role|secret|credential|private)[\s_-]*key|^key$/i.test(key)) {
    return "[redacted]"
  }
  if (typeof value === "string") return sanitizeTusDiagnosticText(value)
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactTusDiagnosticValue(item))
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).slice(0, 20).map(([entryKey, entryValue]) => [
        entryKey.slice(0, 80),
        redactTusDiagnosticValue(entryValue, entryKey),
      ]),
    )
  }
  return value
}

function makeTusBodySnippet(body) {
  if (typeof body !== "string" || body.length === 0) return ""
  if (body.length > 16_384) return "[response body omitted: exceeds diagnostic limit]"

  let safeBody = body
  try {
    safeBody = JSON.stringify(redactTusDiagnosticValue(JSON.parse(body)))
  } catch {
    safeBody = sanitizeTusDiagnosticText(body) ?? ""
  }
  return safeBody.slice(0, 400)
}

export function getTusFailureDiagnostic(error) {
  const response = error?.originalResponse
  const diagnostic = {
    status: null,
    contentType: null,
    code: null,
    error: null,
    message: null,
    bodySnippet: "",
  }
  try {
    const status = typeof response?.getStatus === "function"
      ? response.getStatus()
      : null
    const body = typeof response?.getBody === "function"
      ? response.getBody()
      : null
    const contentType = typeof response?.getHeader === "function"
      ? response.getHeader("content-type")
      : null
    diagnostic.status = Number.isInteger(status) ? status : null
    diagnostic.contentType = sanitizeTusDiagnosticText(contentType) ?? null
    diagnostic.bodySnippet = makeTusBodySnippet(body)

    if (typeof body !== "string" || body.length === 0) return diagnostic
    if (body.length > 16_384) return diagnostic

    try {
      const parsed = JSON.parse(body)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        diagnostic.message = diagnostic.bodySnippet || null
        return diagnostic
      }
      diagnostic.code = sanitizeTusDiagnosticText(parsed.code ?? parsed.statusCode)
      diagnostic.error = sanitizeTusDiagnosticText(parsed.error)
      diagnostic.message = sanitizeTusDiagnosticText(parsed.message)
    } catch {
      diagnostic.message = diagnostic.bodySnippet || null
    }
  } catch {
    return diagnostic
  }
  return diagnostic
}

export function isPathOverrideRejection(result) {
  const diagnostic = result?.diagnostic
  if (![400, 403].includes(result?.status) || !diagnostic) return false

  const code = typeof diagnostic.code === "string" ? diagnostic.code.toLowerCase() : ""
  const message = [diagnostic.error, diagnostic.message, diagnostic.bodySnippet]
    .filter((value) => typeof value === "string")
    .join(" ")

  if (["invalidsignature", "invaliduploadsignature"].includes(code)) return true
  const rejection = /\b(invalid|incorrect|wrong|mismatch|does not match|not valid|unauthorized|denied|not allowed|not permitted|failed)\b/i
  const target = /\b(signature|signed path|path|objectname|object name|token)\b/i
  return (
    rejection.test(message) &&
    target.test(message) &&
    (
      /\b(invalid|incorrect|wrong|mismatch|does not match|not valid|unauthorized|denied|not allowed|not permitted|failed)\b.{0,100}\b(signature|signed path|path|objectname|object name|token)\b/i.test(message) ||
      /\b(signature|signed path|path|objectname|object name|token)\b.{0,100}\b(invalid|incorrect|wrong|mismatch|does not match|not valid|unauthorized|denied|not allowed|not permitted|failed)\b/i.test(message)
    )
  )
}

export function formatTusFailure(result) {
  const details = [
    result.diagnostic?.contentType ? `content-type=${result.diagnostic.contentType}` : null,
    result.diagnostic?.code ? `code=${result.diagnostic.code}` : null,
    result.diagnostic?.error ? `error=${result.diagnostic.error}` : null,
    result.diagnostic?.message ? `message=${result.diagnostic.message}` : null,
    result.diagnostic?.bodySnippet ? `body=${result.diagnostic.bodySnippet}` : null,
  ].filter(Boolean).join("; ")
  return `TUS upload failed${result.status ? ` (HTTP ${result.status})` : ""}${details ? `: ${details}` : ""}.`
}

export function formatLocalApiFailure(status, data) {
  const diagnostic = data && typeof data === "object" ? data.diagnostic : null
  if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) {
    return `Local ETL endpoint returned HTTP ${status}.`
  }

  const details = [
    typeof diagnostic.stage === "string"
      ? `stage=${sanitizeTusDiagnosticText(diagnostic.stage)}`
      : null,
    Number.isInteger(diagnostic.upstream_status)
      ? `upstream_status=${diagnostic.upstream_status}`
      : null,
    typeof diagnostic.code === "string"
      ? `code=${sanitizeTusDiagnosticText(diagnostic.code)}`
      : null,
    typeof diagnostic.message === "string"
      ? `message=${sanitizeTusDiagnosticText(diagnostic.message)}`
      : null,
  ].filter(Boolean).join("; ")

  return `Local ETL endpoint returned HTTP ${status}${details ? `: ${details}` : ""}.`
}

async function callLocalApi(baseUrl, cookie, path, options = {}) {
  let response
  try {
    response = await fetch(new URL(path, baseUrl), {
      ...options,
      cache: "no-store",
      redirect: "error",
      headers: {
        accept: "application/json",
        origin: baseUrl.origin,
        cookie,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
    })
  } catch {
    throw new Error("Could not reach the local ETL application endpoint.")
  }

  let data
  try {
    data = await response.json()
  } catch {
    throw new Error(`Local ETL endpoint returned HTTP ${response.status} without JSON.`)
  }

  if (!response.ok) {
    throw new Error(formatLocalApiFailure(response.status, data))
  }
  return data
}

function uploadWithTus({ endpoint, apiKey, token, objectName, contentType, bytes }) {
  return new Promise((resolve) => {
    let settled = false
    let upload
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }

    const timeout = setTimeout(() => {
      upload?.abort(false).catch(() => {})
      finish({ uploaded: false, status: null, timedOut: true })
    }, 60_000)

    try {
      upload = new Upload(bytes, {
        endpoint,
        retryDelays: [...retryDelays],
        chunkSize,
        uploadDataDuringCreation: true,
        storeFingerprintForResuming: false,
        removeFingerprintOnSuccess: true,
        headers: {
          apikey: apiKey,
          "x-signature": token,
          "x-upsert": "false",
        },
        metadata: {
          bucketName,
          objectName,
          contentType,
        },
        onProgress(bytesUploaded, bytesTotal) {
          if (bytesTotal > 0) {
            const percent = Math.floor((bytesUploaded / bytesTotal) * 100)
            process.stdout.write(`\rTUS progress: ${percent}%`)
          }
        },
        onSuccess() {
          process.stdout.write("\n")
          finish({ uploaded: true, status: upload.status ?? null, timedOut: false })
        },
        onError(error) {
          process.stdout.write("\n")
          const diagnostic = getTusFailureDiagnostic(error)
          finish({
            uploaded: false,
            status: diagnostic.status,
            diagnostic,
            timedOut: false,
          })
        },
        onShouldRetry(error) {
          const status = error.originalResponse?.getStatus()
          return status === undefined ||
            status === 0 ||
            status === 408 ||
            status === 423 ||
            status === 429 ||
            status >= 500
        },
      })
      upload.start()
    } catch {
      process.stdout.write("\n")
      finish({ uploaded: false, status: null, timedOut: false })
    }
  })
}

function reportCleanupCommand(uploadId) {
  console.log(`Manual cleanup (only after reviewing the test result):`)
  console.log(`  ETL_INTEGRATION_COOKIE is required; run: pnpm.cmd etl:storage-test --cleanup ${uploadId}`)
}

async function cleanup(baseUrl, cookie, uploadId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    throw new Error("Cleanup requires a valid upload UUID.")
  }

  const result = await callLocalApi(
    baseUrl,
    cookie,
    `/api/etl/uploads/intents/${uploadId}/integration-test`,
    { method: "DELETE" },
  )
  console.log(`Cleanup status: ${result.status}`)
  if (result.already_cleaned) console.log("The synthetic upload was already cleaned.")
}

async function runIntegration() {
  const baseUrl = getLocalBaseUrl()
  const cookie = requiredEnv("ETL_INTEGRATION_COOKIE")

  if (process.argv[2] === "--inspect") {
    const uploadId = process.argv[3]
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId ?? "")) {
      throw new Error("Inspection requires a valid upload UUID.")
    }
    if (process.argv.length > 4) {
      throw new Error("Usage: pnpm.cmd etl:storage-test --inspect <upload-id>.")
    }

    try {
      const inspection = await callLocalApi(
        baseUrl,
        cookie,
        `/api/etl/uploads/intents/${uploadId}/integration-test`,
        { method: "GET" },
      )
      console.log(
        `Verified metadata: ${inspection.metadata.size} bytes; ${inspection.metadata.content_type}; ${inspection.object_path}`,
      )
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Metadata inspection failed.")
      process.exitCode = 1
    }
    return
  }

  if (process.argv[2] === "--cleanup") {
    const uploadId = process.argv[3]
    if (!uploadId) throw new Error("Supply the upload UUID after --cleanup.")
    await cleanup(baseUrl, cookie, uploadId)
    return
  }
  if (process.argv.length > 2) {
    throw new Error("Usage: pnpm.cmd etl:storage-test [--inspect <upload-id> | --cleanup <upload-id>].")
  }

  const supabaseUrl = requiredEnv("NEXT_PUBLIC_SUPABASE_URL")
  const publishableKey = requiredEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY")
  const tusEndpoint = getTusEndpoint(supabaseUrl)
  const uploadIdRequestKey = randomUUID()
  const runId = randomUUID()
  const csvBytes = Buffer.from(testCsv, "utf8")
  const filename = `etl-storage-integration-test-${runId}.csv`
  let uploadId

  try {
    console.log("Creating a synthetic upload intent on the local application...")
    const intent = await callLocalApi(baseUrl, cookie, "/api/etl/uploads/intents", {
      method: "POST",
      body: JSON.stringify({
        requestKey: uploadIdRequestKey,
        method: "append",
        originalFileName: filename,
        declaredSizeBytes: csvBytes.byteLength,
        contentType: "text/csv",
      }),
    })
    uploadId = intent.upload_id

    const expectedPath = `incoming/v1/${uploadId}/source.csv`
    if (
      typeof uploadId !== "string" ||
      intent.object_path !== expectedPath ||
      intent.status !== "pending"
    ) {
      throw new Error("Upload-intent endpoint returned unexpected synthetic intent metadata.")
    }
    console.log(`Intent created: ${uploadId}; object path: ${expectedPath}`)

    console.log("Requesting a signed upload authorization...")
    const authorization = await callLocalApi(
      baseUrl,
      cookie,
      `/api/etl/uploads/intents/${uploadId}/signed-upload`,
      { method: "POST" },
    )
    if (
      authorization.upload_id !== uploadId ||
      authorization.bucket_name !== bucketName ||
      authorization.object_name !== expectedPath ||
      authorization.content_type !== "text/csv" ||
      authorization.declared_size_bytes !== csvBytes.byteLength ||
      typeof authorization.token !== "string" ||
      authorization.token.length === 0
    ) {
      throw new Error("Signed-upload endpoint returned unexpected authorization metadata.")
    }

    console.log("Checking that the signed token cannot be redirected to another object path...")
    const overridePath = `incoming/v1/${uploadId}/path-override.csv`
    const overrideAttempt = await uploadWithTus({
      endpoint: tusEndpoint,
      apiKey: publishableKey,
      token: authorization.token,
      objectName: overridePath,
      contentType: "text/csv",
      bytes: csvBytes,
    })
    if (overrideAttempt.uploaded) {
      throw new Error("Path-override upload unexpectedly succeeded.")
    }

    console.log("Path-override response diagnostic (secret values redacted):")
    console.log(JSON.stringify(overrideAttempt.diagnostic))
    if (!isPathOverrideRejection(overrideAttempt)) {
      throw new Error(
        `Storage response did not confirm a signature/path rejection. ${formatTusFailure(overrideAttempt)}`,
      )
    }
    console.log(
      `Path override was rejected by Storage (HTTP ${overrideAttempt.status}); continuing to the intent-bound path.`,
    )

    console.log("Uploading the synthetic CSV to the intent-bound path through TUS...")
    const finalAuthorization = await callLocalApi(
      baseUrl,
      cookie,
      `/api/etl/uploads/intents/${uploadId}/signed-upload`,
      { method: "POST" },
    )
    if (
      finalAuthorization.object_name !== expectedPath ||
      finalAuthorization.bucket_name !== bucketName ||
      finalAuthorization.content_type !== "text/csv" ||
      finalAuthorization.declared_size_bytes !== csvBytes.byteLength ||
      typeof finalAuthorization.token !== "string" ||
      finalAuthorization.token.length === 0
    ) {
      throw new Error("Could not obtain a fresh intent-bound signed upload authorization.")
    }

    const transfer = await uploadWithTus({
      endpoint: tusEndpoint,
      apiKey: publishableKey,
      token: finalAuthorization.token,
      objectName: expectedPath,
      contentType: finalAuthorization.content_type,
      bytes: csvBytes,
    })
    if (!transfer.uploaded) {
      throw new Error(
        transfer.timedOut
          ? "TUS upload timed out."
          : formatTusFailure(transfer),
      )
    }

    console.log("Checking that a second upload cannot overwrite the stored object...")
    const duplicateAuthorization = await callLocalApi(
      baseUrl,
      cookie,
      `/api/etl/uploads/intents/${uploadId}/signed-upload`,
      { method: "POST" },
    )
    if (
      duplicateAuthorization.object_name !== expectedPath ||
      duplicateAuthorization.bucket_name !== bucketName ||
      typeof duplicateAuthorization.token !== "string" ||
      duplicateAuthorization.token.length === 0
    ) {
      throw new Error("Could not obtain an intent-bound authorization for the overwrite check.")
    }

    const overwriteAttempt = await uploadWithTus({
      endpoint: tusEndpoint,
      apiKey: publishableKey,
      token: duplicateAuthorization.token,
      objectName: expectedPath,
      contentType: "text/csv",
      bytes: Buffer.from("overwrite_attempt,must_not_replace\nsynthetic-only,blocked\n", "utf8"),
    })
    if (
      overwriteAttempt.uploaded ||
      ![400, 409].includes(overwriteAttempt.status)
    ) {
      throw new Error(
        overwriteAttempt.uploaded
          ? "A second upload unexpectedly replaced the existing object."
          : `Overwrite was not confirmed as rejected by Storage. ${formatTusFailure(overwriteAttempt)}`,
      )
    }
    console.log(`Overwrite rejected by Storage (HTTP ${overwriteAttempt.status}).`)

    console.log("Checking the stored object metadata through the server-side Admin client...")
    const inspection = await callLocalApi(
      baseUrl,
      cookie,
      `/api/etl/uploads/intents/${uploadId}/integration-test`,
      { method: "GET" },
    )
    if (
      inspection.upload_id !== uploadId ||
      inspection.object_path !== expectedPath ||
      inspection.matches_intent !== true ||
      inspection.metadata?.size !== csvBytes.byteLength ||
      inspection.metadata?.content_type !== "text/csv"
    ) {
      throw new Error("Storage object metadata does not match the synthetic upload intent.")
    }

    console.log("PASS: synthetic CSV uploaded via TUS to the private intent-bound object.")
    console.log(
      `Verified metadata: ${inspection.metadata.size} bytes; ${inspection.metadata.content_type}; ${inspection.object_path}`,
    )
    console.log("No ETL job was created and no production data was changed.")
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Local Storage integration test failed.")
    if (uploadId) reportCleanupCommand(uploadId)
    process.exitCode = 1
    return
  }

  reportCleanupCommand(uploadId)
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runIntegration().catch((error) => {
    console.error(error instanceof Error ? error.message : "Local Storage integration test failed.")
    process.exitCode = 1
  })
}
