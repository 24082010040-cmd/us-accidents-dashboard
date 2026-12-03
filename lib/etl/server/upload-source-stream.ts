import "server-only"

import type { getSupabaseAdminClient } from "@/lib/etl/server/supabase-admin"

const bucketName = "etl-source-files"

export class UploadSourceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryable: boolean,
    message: string,
  ) {
    super(message)
    this.name = "UploadSourceError"
  }
}

function isIntentObjectPath(uploadId: string, objectPath: string) {
  return objectPath === `incoming/v1/${uploadId}/source.csv`
}

function validateSignedUrl(signedUrl: string, objectPath: string) {
  const configuredUrl = process.env.SUPABASE_URL?.trim()
  if (!configuredUrl) return false

  try {
    const base = new URL(configuredUrl)
    const signed = new URL(signedUrl, base)
    const pathname = decodeURIComponent(signed.pathname)
    const expectedPath =
      `${base.pathname.replace(/\/+$/, "")}/storage/v1/object/sign/${bucketName}/${objectPath}`

    return signed.origin === base.origin &&
      signed.protocol === base.protocol &&
      signed.username === "" &&
      signed.password === "" &&
      pathname === expectedPath &&
      Boolean(signed.searchParams.get("token"))
  } catch {
    return false
  }
}

export async function openUploadSourceStream(
  admin: ReturnType<typeof getSupabaseAdminClient>,
  source: {
    uploadId: string
    bucketId: string
    objectPath: string
    contentType: string
  },
  options: {
    signal?: AbortSignal
    onStage?: (
      stage: "storage_signed_url" | "storage_download",
      phase: "started" | "completed",
    ) => void
  } = {},
): Promise<ReadableStream<Uint8Array>> {
  if (
    source.bucketId !== bucketName ||
    !isIntentObjectPath(source.uploadId, source.objectPath)
  ) {
    throw new UploadSourceError(
      "source_path_invalid",
      422,
      false,
      "Upload source path does not match its verified intent.",
    )
  }

  let signed
  try {
    options.onStage?.("storage_signed_url", "started")
    const sourceFile = admin.storage.from(bucketName) as unknown as {
      fetch: typeof fetch
      createSignedUrl: (
        path: string,
        expiresIn: number,
      ) => Promise<
        | { data: { signedUrl: string }; error: null }
        | { data: null; error: { statusCode?: string } }
      >
    }
    const originalFetch = sourceFile.fetch
    if (options.signal) {
      sourceFile.fetch = (input, init = {}) => originalFetch(input, {
        ...init,
        signal: options.signal,
      })
    }
    signed = await sourceFile.createSignedUrl(source.objectPath, 300)
  } catch {
    throw new UploadSourceError(
      "storage_signed_download_failed",
      502,
      true,
      "Unable to obtain a temporary upload source stream.",
    )
  }

  if (signed.error) {
    const missing = signed.error.statusCode === "404"
    throw new UploadSourceError(
      missing ? "source_file_not_found" : "storage_signed_download_failed",
      missing ? 404 : 502,
      true,
      missing
        ? "Verified upload source was not found in private Storage."
        : "Unable to obtain a temporary upload source stream.",
    )
  }

  if (!validateSignedUrl(signed.data.signedUrl, source.objectPath)) {
    throw new UploadSourceError(
      "storage_signed_url_invalid",
      502,
      true,
      "Storage returned an invalid temporary source URL.",
    )
  }
  options.onStage?.("storage_signed_url", "completed")

  let response: Response
  try {
    options.onStage?.("storage_download", "started")
    response = await fetch(signed.data.signedUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: options.signal,
    })
  } catch {
    throw new UploadSourceError(
      "source_stream_unavailable",
      502,
      true,
      "Unable to stream the verified upload source.",
    )
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const missing = response.status === 404
    throw new UploadSourceError(
      missing ? "source_file_not_found" : "source_stream_unavailable",
      missing ? 404 : 502,
      true,
      missing
        ? "Verified upload source was not found in private Storage."
        : "Storage could not stream the verified upload source.",
    )
  }

  const actualContentType = response.headers.get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase()
  if (actualContentType !== source.contentType) {
    await response.body?.cancel().catch(() => {})
    throw new UploadSourceError(
      "source_content_type_mismatch",
      422,
      false,
      "Upload source content type does not match its verified intent.",
    )
  }
  if (!response.body) {
    throw new UploadSourceError(
      "source_stream_empty",
      502,
      true,
      "Storage did not provide an upload source stream.",
    )
  }

  options.onStage?.("storage_download", "completed")
  return response.body
}
