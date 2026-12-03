const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const { createHash } = require("node:crypto")
const ts = require("typescript")

function compileModule(sourcePath, virtualPath) {
  const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText
  const loaded = new Module(virtualPath, module)
  loaded.filename = virtualPath
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(output, virtualPath)
  return loaded
}

const root = path.resolve(__dirname, "..", "..", "..")
const parserModule = compileModule(
  path.join(root, "lib", "csv-stream-parser.ts"),
  path.join(__dirname, "upload-verification-parser-under-test.cjs"),
)
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "server-only") return {}
  if (request === "@/lib/csv-stream-parser") return parserModule.exports
  if (request === "@/lib/etl/server/append-validation") {
    return { APPEND_BATCH_MAX_RECORDS: 500 }
  }
  return originalLoad.call(this, request, parent, isMain)
}
const verificationModule = compileModule(
  path.join(root, "lib", "etl", "server", "upload-verification.ts"),
  path.join(__dirname, "upload-verification-under-test.cjs"),
)
Module._load = originalLoad

const {
  UploadVerificationError,
  UPLOAD_VERIFICATION_LEASE_RENEW_INTERVAL_MS,
  verifyUploadedCsvStream,
} = verificationModule.exports

async function* byteChunks(bytes, chunkSize = 7) {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
  }
}

async function assertFailure(source, declaredSizeBytes, expectedCode, options = {}) {
  await assert.rejects(
    verifyUploadedCsvStream(source, { declaredSizeBytes, ...options }),
    (error) => error instanceof UploadVerificationError && error.code === expectedCode,
  )
}

test("hashes valid CSV incrementally and excludes the header from row and batch counts", async () => {
  const bytes = Buffer.from(
    "accident_id,city\r\nA-1,Paris\r\nA-2,東京\r\n",
    "utf8",
  )
  const result = await verifyUploadedCsvStream(byteChunks(bytes, 2), {
    declaredSizeBytes: bytes.length,
  })

  assert.equal(result.actualSizeBytes, bytes.length)
  assert.equal(result.sourceSha256, createHash("sha256").update(bytes).digest("hex"))
  assert.equal(result.expectedRows, 2)
  assert.equal(result.expectedBatches, 1)
})

test("counts expected batches using the existing 500-record ETL limit", async () => {
  const rows = Array.from({ length: 501 }, (_, index) => `A-${index},Paris`).join("\n")
  const bytes = Buffer.from(`accident_id,city\n${rows}\n`, "utf8")
  const result = await verifyUploadedCsvStream(byteChunks(bytes, 4096), {
    declaredSizeBytes: bytes.length,
  })

  assert.equal(result.expectedRows, 501)
  assert.equal(result.expectedBatches, 2)
})

test("stops counting Append rows when the existing job creation limit is exceeded", async () => {
  const bytes = Buffer.from("accident_id\nA-1\nA-2\nA-3\n", "utf8")
  await assert.rejects(
    verifyUploadedCsvStream(byteChunks(bytes), {
      declaredSizeBytes: bytes.length,
      maxRows: 2,
    }),
    (error) =>
      error instanceof UploadVerificationError &&
      error.code === "row_count_limit_exceeded",
  )
})

test("rejects empty CSV and header-only CSV", async () => {
  const empty = Buffer.alloc(0)
  await assertFailure(byteChunks(empty), 1, "no_header")

  const headerOnly = Buffer.from("accident_id,city\n", "utf8")
  await assertFailure(byteChunks(headerOnly), headerOnly.length, "no_data_records")
})

test("rejects invalid UTF-8 and inconsistent column counts", async () => {
  const invalidUtf8 = Buffer.concat([
    Buffer.from("accident_id,city\nA-1,", "utf8"),
    Buffer.from([0xc3, 0x28]),
    Buffer.from("\n", "utf8"),
  ])
  await assertFailure(byteChunks(invalidUtf8), invalidUtf8.length, "invalid_utf8")

  const inconsistent = Buffer.from("accident_id,city\nA-1\n", "utf8")
  await assertFailure(byteChunks(inconsistent), inconsistent.length, "column_count_mismatch")
})

test("marks interrupted streams retryable without accepting partial metadata", async () => {
  async function* interrupted() {
    yield Buffer.from("accident_id,city\nA-1,", "utf8")
    throw new Error("transport stopped")
  }

  await assert.rejects(
    verifyUploadedCsvStream(interrupted(), { declaredSizeBytes: 64 }),
    (error) =>
      error instanceof UploadVerificationError &&
      error.code === "stream_interrupted" &&
      error.retryable,
  )
})

test("renews the verification lease during a long byte stream", async () => {
  const bytes = Buffer.from("accident_id,city\nA-1,Paris\n", "utf8")
  const originalNow = Date.now
  let now = 1_000
  let renewals = 0
  Date.now = () => now

  async function* delayedChunks() {
    yield bytes.subarray(0, 16)
    now += UPLOAD_VERIFICATION_LEASE_RENEW_INTERVAL_MS
    yield bytes.subarray(16)
  }

  try {
    const result = await verifyUploadedCsvStream(delayedChunks(), {
      declaredSizeBytes: bytes.length,
      renewLease: async () => {
        renewals += 1
      },
    })
    assert.equal(result.expectedRows, 1)
    assert.equal(renewals, 1)
  } finally {
    Date.now = originalNow
  }
})

test("enforces file size and rejects a completed stream with a different byte count", async () => {
  const oversized = Buffer.from("accident_id,city\nA-1,Paris\n", "utf8")
  await assertFailure(
    byteChunks(oversized),
    oversized.length - 1,
    "source_too_large",
    { maxSizeBytes: oversized.length - 1 },
  )
  await assertFailure(
    byteChunks(oversized),
    oversized.length,
    "invalid_file_size",
    { maxSizeBytes: oversized.length - 1 },
  )

  const valid = Buffer.from("accident_id,city\nA-1,Paris\n", "utf8")
  await assertFailure(byteChunks(valid), valid.length + 1, "source_size_mismatch")
})
