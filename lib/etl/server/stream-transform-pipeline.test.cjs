const assert = require("node:assert/strict")
const test = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

function compileModule(sourcePath, virtualPath) {
  const source = fs.readFileSync(sourcePath, "utf8")
  const output = ts.transpileModule(source, {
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

const root = path.join(__dirname, "..", "..", "..")
const mappingModule = compileModule(
  path.join(root, "lib", "accident-column-mapping.ts"),
  path.join(__dirname, "mapping-under-test.cjs"),
)
const parserModule = compileModule(
  path.join(root, "lib", "csv-stream-parser.ts"),
  path.join(__dirname, "csv-parser-under-test.cjs"),
)
const rowTransformModule = (() => {
  const originalLoad = Module._load
  try {
    Module._load = function (request, parent, isMain) {
      if (request === "@/lib/accident-column-mapping") return mappingModule.exports
      return originalLoad.call(this, request, parent, isMain)
    }
    return compileModule(
      path.join(root, "lib", "accident-row-transform.ts"),
      path.join(__dirname, "row-transform-under-test.cjs"),
    )
  } finally {
    Module._load = originalLoad
  }
})()
const appendValidationModule = compileModule(
  path.join(root, "lib", "etl", "server", "append-validation.ts"),
  path.join(__dirname, "append-validation-under-test.cjs"),
)

let mappingValidationModule
let pipelineModule
const originalLoad = Module._load
try {
  Module._load = function (request, parent, isMain) {
    if (request === "server-only") return {}
    if (request === "@/lib/accident-column-mapping") return mappingModule.exports
    if (request === "@/lib/csv-stream-parser") return parserModule.exports
    if (request === "@/lib/accident-row-transform") return rowTransformModule.exports
    if (request === "@/lib/etl/server/append-validation") return appendValidationModule.exports
    if (request === "@/lib/etl/server/stream-mapping-validation") {
      return mappingValidationModule.exports
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  mappingValidationModule = compileModule(
    path.join(root, "lib", "etl", "server", "stream-mapping-validation.ts"),
    path.join(__dirname, "mapping-validation-under-test.cjs"),
  )
  pipelineModule = compileModule(
    path.join(root, "lib", "etl", "server", "stream-transform-pipeline.ts"),
    path.join(__dirname, "stream-transform-pipeline-under-test.cjs"),
  )
} finally {
  Module._load = originalLoad
}

const { accidentTargetSchema, detectAccidentColumnMappings } = mappingModule.exports
const { validateStreamingColumnMappings } = mappingValidationModule.exports
const { transformCsvByteStream } = pipelineModule.exports
const fixturesDirectory = path.join(root, "lib", "etl", "fixtures")

async function* splitBytes(bytes, chunkSize) {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
  }
}

async function collectPipeline(source, mappings, options) {
  const batches = []
  let summary
  for await (const event of transformCsvByteStream(source, mappings, options)) {
    if (event.type === "batch") batches.push(event)
    else summary = event
  }
  assert.ok(summary, "pipeline must emit a terminal summary")
  return { batches, summary }
}

function readFixture(fileName) {
  return fs.readFileSync(path.join(fixturesDirectory, fileName))
}

function encodeCsvRow(fields) {
  return fields.map((field) => {
    if (/[",\r\n]/.test(field)) return `"${field.replace(/"/g, '""')}"`
    return field
  }).join(",")
}

async function readHeaderAndFirstRows(bytes, rowCount) {
  let headers
  const rows = []
  for await (const event of parserModule.exports.parseCsvByteStream(splitBytes(bytes, 1))) {
    if (event.type === "header") headers = event.headers
    else {
      rows.push(event.fields)
      if (rows.length === rowCount) break
    }
  }
  assert.ok(headers)
  return [headers, ...rows]
}

test("validates mapping structure, real source headers, unique targets, and required accident_id", () => {
  const headers = ["accident_id", "city"]
  const mappings = detectAccidentColumnMappings(headers)
  assert.deepEqual(validateStreamingColumnMappings(headers, mappings), mappings)

  assert.throws(
    () => validateStreamingColumnMappings(headers, mappings.slice(1)),
    (error) => error.code === "mapping_count_mismatch",
  )
  assert.throws(
    () => validateStreamingColumnMappings(headers, [
      { ...mappings[0], targetColumn: "accident_id" },
      { ...mappings[1], targetColumn: "accident_id" },
    ]),
    (error) => error.code === "target_column_duplicate",
  )
  assert.throws(
    () => validateStreamingColumnMappings(headers, [
      mappings[0],
      { ...mappings[1], targetColumn: "not_a_target" },
    ]),
    (error) => error.code === "target_column_invalid",
  )
  assert.throws(
    () => validateStreamingColumnMappings(headers, [
      { ...mappings[0], sourceHeader: "missing" },
      mappings[1],
    ]),
    (error) => error.code === "source_header_missing",
  )
  assert.throws(
    () => validateStreamingColumnMappings(["city"], [
      { sourceHeader: "city", targetColumn: "city", suggestedTarget: null },
    ]),
    (error) => error.code === "accident_id_unmapped",
  )
  assert.throws(
    () => validateStreamingColumnMappings(headers, null),
    (error) => error.code === "mapping_not_array",
  )
})

test("transforms valid rows to all 26 columns and preserves nullable values", async () => {
  const bytes = Buffer.from("accident_id,city\nA-1,   \n", "utf8")
  const result = await collectPipeline(
    splitBytes(bytes, 2),
    detectAccidentColumnMappings(["accident_id", "city"]),
  )
  const records = result.batches.flatMap((batch) => batch.records)

  assert.equal(result.summary.status, "succeeded")
  assert.deepEqual(Object.keys(records[0].values), accidentTargetSchema.map(({ name }) => name))
  assert.equal(records[0].values.accident_id, "A-1")
  assert.equal(records[0].values.city, null)
  assert.equal(records[0].values.start_time, null)
  assert.equal(result.summary.validRecordCount, 1)
  assert.equal(result.summary.invalidRecordCount, 0)
})

test("a single invalid record fails the job and excludes that record from batches", async () => {
  const bytes = Buffer.from("accident_id,year\nA-1,2020\nA-2,not-a-year\nA-3,2021\n", "utf8")
  const result = await collectPipeline(
    splitBytes(bytes, 3),
    detectAccidentColumnMappings(["accident_id", "year"]),
  )
  const records = result.batches.flatMap((batch) => batch.records)

  assert.deepEqual(records, [])
  assert.equal(result.summary.status, "failed")
  assert.equal(result.summary.totalRecordsRead, 3)
  assert.equal(result.summary.validRecordCount, 2)
  assert.equal(result.summary.invalidRecordCount, 1)
  assert.equal(result.summary.failure.code, "invalid_records")
  assert.deepEqual(result.batches, [])
  assert.ok(result.summary.errorSamples.some((sample) =>
    sample.recordNumber === 2 && sample.column === "year" && sample.code === "integer_invalid",
  ))
})

test("mapping errors and parser failures produce failed terminal summaries", async () => {
  const bytes = Buffer.from("accident_id\nA-1\nA-2,\"unfinished", "utf8")
  const mappingFailure = await collectPipeline(
    splitBytes(bytes, 2),
    [{ sourceHeader: "missing", targetColumn: "accident_id", suggestedTarget: null }],
  )
  assert.equal(mappingFailure.summary.status, "failed")
  assert.equal(mappingFailure.summary.failure.code, "source_header_missing")

  const parserFailure = await collectPipeline(
    splitBytes(bytes, 2),
    detectAccidentColumnMappings(["accident_id"]),
  )
  assert.equal(parserFailure.summary.status, "failed")
  assert.equal(parserFailure.summary.failure.code, "unterminated_quote")
  assert.equal(parserFailure.summary.failure.recordNumber, 2)
  assert.equal(parserFailure.summary.totalRecordsRead, 2)
  assert.equal(parserFailure.summary.invalidRecordCount, 1)
  assert.deepEqual(parserFailure.batches, [])
})

test("matches valid golden rows and fails the complete file when golden errors exist", async () => {
  const bytes = readFixture("transform-golden.csv")
  const expected = JSON.parse(
    fs.readFileSync(path.join(fixturesDirectory, "transform-golden.expected.json"), "utf8"),
  )
  const headers = accidentTargetSchema.map(({ name }) => name)
  const validCsv = Buffer.from(
    `${(await readHeaderAndFirstRows(bytes, 2)).map(encodeCsvRow).join("\n")}\n`,
    "utf8",
  )
  const validResult = await collectPipeline(
    splitBytes(validCsv, 1),
    detectAccidentColumnMappings(headers),
  )
  const actualRecords = validResult.batches.flatMap((batch) => batch.records)
  const expectedValidRows = expected.records.filter(({ errors }) => errors.length === 0)

  assert.deepEqual(
    actualRecords.map(({ recordNumber, values, warnings, normalizations }) => ({
      recordNumber,
      values,
      warnings,
      normalizations,
    })),
    expectedValidRows.slice(0, 2).map(({ recordNumber, values, warnings, normalizations }) => ({
      recordNumber,
      values: Object.fromEntries(
        accidentTargetSchema.map(({ name }) => [name, values[name] ?? null]),
      ),
      warnings,
      normalizations,
    })),
  )
  assert.equal(validResult.summary.status, "succeeded")
  assert.equal(validResult.summary.warningCount, 3)
  assert.ok(validResult.batches.every((batch) => batch.status === "provisional"))

  const fullResult = await collectPipeline(
    splitBytes(bytes, 1),
    detectAccidentColumnMappings(headers),
  )
  assert.equal(fullResult.summary.status, "failed")
  assert.equal(fullResult.summary.totalRecordsRead, 4)
  assert.equal(fullResult.summary.validRecordCount, 2)
  assert.equal(fullResult.summary.invalidRecordCount, 2)
  assert.equal(fullResult.summary.warningCount, 5)
  assert.equal(fullResult.summary.batchCount, 0)
  assert.deepEqual(fullResult.batches, [])
})

test("caps batches at 500 valid records", async () => {
  const lines = ["accident_id"]
  for (let index = 1; index <= 1001; index += 1) lines.push(`A-${index}`)
  const result = await collectPipeline(
    splitBytes(Buffer.from(`${lines.join("\n")}\n`, "utf8"), 257),
    detectAccidentColumnMappings(["accident_id"]),
  )

  assert.deepEqual(result.batches.map(({ records }) => records.length), [500, 500, 1])
  assert.deepEqual(result.batches.map(({ batchNumber }) => batchNumber), [1, 2, 3])
  assert.ok(result.batches.every((batch) => batch.status === "provisional"))
  assert.equal(result.summary.batchCount, 3)
  assert.equal(result.summary.validRecordCount, 1001)
  assert.equal(result.summary.status, "succeeded")
})

test("enforces the serialized byte limit for each batch", async () => {
  const headers = ["accident_id", "city"]
  const mapping = detectAccidentColumnMappings(headers)
  const oneRow = Buffer.from("accident_id,city\nA-001,Test City\n", "utf8")
  const oneRowResult = await collectPipeline(splitBytes(oneRow, 5), mapping)
  const maxBatchBytes = oneRowResult.batches[0].byteSize
  const twoRows = Buffer.from(
    "accident_id,city\nA-001,Test City\nA-002,Test City\n",
    "utf8",
  )
  const result = await collectPipeline(
    splitBytes(twoRows, 7),
    mapping,
    { maxBatchBytes },
  )

  assert.equal(result.summary.status, "succeeded")
  assert.deepEqual(result.batches.map((batch) => batch.records.length), [1, 1])
  assert.ok(result.batches.every((batch) => batch.byteSize <= maxBatchBytes))
  assert.equal(result.batches[0].byteSize, maxBatchBytes)

  const tooSmall = await collectPipeline(
    splitBytes(oneRow, 5),
    mapping,
    { maxBatchBytes: maxBatchBytes - 1 },
  )
  assert.equal(tooSmall.summary.status, "failed")
  assert.equal(tooSmall.summary.invalidRecordCount, 1)
  assert.equal(tooSmall.summary.failure.code, "invalid_records")
  assert.equal(tooSmall.summary.errorSamples[0].code, "record_exceeds_batch_bytes")
  assert.deepEqual(tooSmall.batches, [])
})

test("applies Append validation to state values and required accident_id", async () => {
  const invalidState = await collectPipeline(
    splitBytes(Buffer.from("accident_id,state\nA-1,CAL\n", "utf8"), 4),
    detectAccidentColumnMappings(["accident_id", "state"]),
  )
  assert.equal(invalidState.summary.status, "failed")
  assert.equal(invalidState.summary.invalidRecordCount, 1)
  assert.ok(invalidState.summary.errorSamples.some((sample) =>
    sample.recordNumber === 1 &&
    sample.column === "state" &&
    sample.code === "append_validation",
  ))

  const emptyId = await collectPipeline(
    splitBytes(Buffer.from("accident_id\n \n", "utf8"), 2),
    detectAccidentColumnMappings(["accident_id"]),
  )
  assert.equal(emptyId.summary.status, "failed")
  assert.equal(emptyId.summary.invalidRecordCount, 1)
})

test("rejects duplicate IDs in the same Append batch but follows existing per-batch scope", async () => {
  const mapping = detectAccidentColumnMappings(["accident_id"])
  const duplicateInBatch = await collectPipeline(
    splitBytes(Buffer.from("accident_id\nDUP\nDUP\n", "utf8"), 3),
    mapping,
  )
  assert.equal(duplicateInBatch.summary.status, "failed")
  assert.equal(duplicateInBatch.summary.validRecordCount, 1)
  assert.equal(duplicateInBatch.summary.invalidRecordCount, 1)
  assert.ok(duplicateInBatch.summary.errorSamples.some((sample) =>
    sample.recordNumber === 2 && sample.column === "accident_id",
  ))
  assert.deepEqual(duplicateInBatch.batches, [])

  const manyDuplicates = ["accident_id", ...Array(150).fill("SAME-ID")]
  const duplicateLimit = await collectPipeline(
    splitBytes(Buffer.from(`${manyDuplicates.join("\n")}\n`, "utf8"), 29),
    mapping,
  )
  assert.equal(duplicateLimit.summary.status, "failed")
  assert.equal(duplicateLimit.summary.validRecordCount, 1)
  assert.equal(duplicateLimit.summary.invalidRecordCount, 149)

  const fullBatchRows = ["accident_id", "DUP", "DUP"]
  for (let index = 3; index <= 500; index += 1) fullBatchRows.push(`ID-${index}`)
  const duplicateInFullBatch = await collectPipeline(
    splitBytes(Buffer.from(`${fullBatchRows.join("\n")}\n`, "utf8"), 113),
    mapping,
  )
  const fullBatchRecords = duplicateInFullBatch.batches.flatMap((batch) => batch.records)
  assert.equal(duplicateInFullBatch.summary.status, "failed")
  assert.equal(duplicateInFullBatch.summary.invalidRecordCount, 1)
  assert.equal(duplicateInFullBatch.batches[0].status, "provisional")
  assert.equal(fullBatchRecords.length, 499)
  assert.equal(fullBatchRecords.filter(({ values }) => values.accident_id === "DUP").length, 1)

  const rows = ["accident_id"]
  for (let index = 1; index <= 500; index += 1) {
    rows.push(`ID-${String(index).padStart(3, "0")}`)
  }
  rows.push("ID-001")
  const duplicateAcrossBatches = await collectPipeline(
    splitBytes(Buffer.from(`${rows.join("\n")}\n`, "utf8"), 257),
    mapping,
  )
  assert.equal(duplicateAcrossBatches.summary.status, "succeeded")
  assert.deepEqual(duplicateAcrossBatches.batches.map((batch) => batch.records.length), [500, 1])
})

test("Replace mode leaves duplicate accident IDs for its staging RPC to reject", async () => {
  const result = await collectPipeline(
    splitBytes(Buffer.from("accident_id\nDUP\nDUP\n", "utf8"), 3),
    detectAccidentColumnMappings(["accident_id"]),
    { method: "replace" },
  )

  assert.equal(result.summary.status, "succeeded")
  assert.equal(result.summary.validRecordCount, 2)
  assert.equal(result.summary.invalidRecordCount, 0)
  assert.deepEqual(
    result.batches[0].records.map(({ values }) => values.accident_id),
    ["DUP", "DUP"],
  )
})

test("rejects header-only input and marks a parser failure after a full batch provisional", async () => {
  const mapping = detectAccidentColumnMappings(["accident_id"])
  const headerOnly = await collectPipeline(
    splitBytes(Buffer.from("accident_id\n", "utf8"), 2),
    mapping,
  )
  assert.equal(headerOnly.summary.status, "failed")
  assert.equal(headerOnly.summary.failure.code, "no_data_records")
  assert.equal(headerOnly.summary.totalRecordsRead, 0)
  assert.deepEqual(headerOnly.batches, [])

  const lines = ["accident_id"]
  for (let index = 1; index <= 500; index += 1) lines.push(`ID-${index}`)
  lines.push('ID-501,"unfinished')
  const malformedAfterBatch = await collectPipeline(
    splitBytes(Buffer.from(lines.join("\n"), "utf8"), 127),
    mapping,
  )
  assert.equal(malformedAfterBatch.summary.status, "failed")
  assert.equal(malformedAfterBatch.summary.failure.code, "unterminated_quote")
  assert.equal(malformedAfterBatch.summary.batchCount, 1)
  assert.deepEqual(malformedAfterBatch.batches.map((batch) => batch.records.length), [500])
  assert.ok(malformedAfterBatch.batches.every((batch) => batch.status === "provisional"))
})

test("emits a batch before consuming the rest of the source", async () => {
  let rowsYielded = 0
  let sourceCancelled = false
  async function* source() {
    try {
      yield Buffer.from("accident_id\n", "utf8")
      for (let index = 1; index <= 1000; index += 1) {
        rowsYielded += 1
        yield Buffer.from(`A-${index}\n`, "utf8")
      }
    } finally {
      sourceCancelled = true
    }
  }

  const iterator = transformCsvByteStream(
    source(),
    detectAccidentColumnMappings(["accident_id"]),
  )
  const firstBatch = await iterator.next()
  assert.equal(firstBatch.done, false)
  assert.equal(firstBatch.value.type, "batch")
  assert.equal(firstBatch.value.status, "provisional")
  assert.equal(firstBatch.value.records.length, 500)
  assert.equal(rowsYielded, 500)
  const cancelled = await iterator.return()
  assert.equal(cancelled.done, true)
  assert.equal(cancelled.value, undefined)
  assert.equal(sourceCancelled, true)
})

test("reports interrupted byte sources with a structured failure", async () => {
  async function* source() {
    yield Buffer.from("accident_id\nA-1\n", "utf8")
    throw new Error("source connection closed")
  }

  const result = await collectPipeline(
    source(),
    detectAccidentColumnMappings(["accident_id"]),
  )
  assert.equal(result.summary.status, "failed")
  assert.equal(result.summary.failure.code, "stream_interrupted")
  assert.match(result.summary.failure.message, /source connection closed/)
  assert.equal(result.summary.failure.recordNumber, 2)
  assert.equal(result.summary.failure.partialRecord, false)
  assert.equal(result.summary.partialRecordNumber, null)
  assert.equal(result.summary.totalRecordsRead, 1)
  assert.equal(result.summary.validRecordCount, 1)
  assert.deepEqual(result.batches, [])
})

test("does not count an interrupted partial row as a complete record", async () => {
  async function* source() {
    yield Buffer.from("accident_id\nA-1\nA-2,", "utf8")
    throw new Error("source connection closed")
  }

  const result = await collectPipeline(
    source(),
    detectAccidentColumnMappings(["accident_id"]),
  )
  assert.equal(result.summary.status, "failed")
  assert.equal(result.summary.totalRecordsRead, 1)
  assert.equal(result.summary.partialRecordNumber, 2)
  assert.equal(result.summary.invalidRecordCount, 0)
  assert.equal(result.summary.failure.recordNumber, 2)
  assert.equal(result.summary.failure.partialRecord, true)
  assert.deepEqual(result.batches, [])
})

test("reports transformer failures with the current record number", async () => {
  const originalTransformer = rowTransformModule.exports.createAccidentRowTransformer
  rowTransformModule.exports.createAccidentRowTransformer = () => () => {
    throw new Error("transformer failure")
  }

  try {
    const result = await collectPipeline(
      splitBytes(Buffer.from("accident_id\nA-1\n", "utf8"), 4),
      detectAccidentColumnMappings(["accident_id"]),
    )
    assert.equal(result.summary.status, "failed")
    assert.equal(result.summary.failure.code, "transform_error")
    assert.equal(result.summary.failure.recordNumber, 1)
    assert.match(result.summary.failure.message, /transformer failure/)
    assert.equal(result.summary.invalidRecordCount, 1)
    assert.deepEqual(result.batches, [])
  } finally {
    rowTransformModule.exports.createAccidentRowTransformer = originalTransformer
  }
})

test("bounds error and warning samples", async () => {
  const bytes = readFixture("transform-golden.csv")
  const result = await collectPipeline(
    splitBytes(bytes, 11),
    detectAccidentColumnMappings(accidentTargetSchema.map(({ name }) => name)),
    { maxErrorSamples: 2, maxWarningSamples: 1 },
  )

  assert.equal(result.summary.errorSamples.length, 2)
  assert.equal(result.summary.warningSamples.length, 1)
  assert.equal(result.summary.failure.code, "invalid_records")
})

test("enforces parser byte limits and rejects out-of-range configuration", async () => {
  const largeField = Buffer.from(
    `accident_id,city\nA-1,${"x".repeat(64)}\n`,
    "utf8",
  )
  const recordTooLarge = await collectPipeline(
    splitBytes(largeField, 3),
    detectAccidentColumnMappings(["accident_id", "city"]),
    { parserOptions: { maxRecordBytes: 32 } },
  )
  assert.equal(recordTooLarge.summary.status, "failed")
  assert.equal(recordTooLarge.summary.failure.code, "record_too_large")
  assert.equal(recordTooLarge.summary.totalRecordsRead, 1)
  assert.equal(recordTooLarge.summary.invalidRecordCount, 1)
  assert.deepEqual(recordTooLarge.batches, [])

  const bytes = Buffer.from("accident_id\nA-1\n", "utf8")
  const invalidRecordLimit = await collectPipeline(
    splitBytes(bytes, 2),
    detectAccidentColumnMappings(["accident_id"]),
    { parserOptions: { maxRecordBytes: 0 } },
  )
  assert.equal(invalidRecordLimit.summary.failure.code, "invalid_configuration")

  const invalidBatchLimit = await collectPipeline(
    splitBytes(bytes, 2),
    detectAccidentColumnMappings(["accident_id"]),
    { maxBatchBytes: Number.MAX_SAFE_INTEGER },
  )
  assert.equal(invalidBatchLimit.summary.failure.code, "invalid_configuration")

  const invalidSampleLimit = await collectPipeline(
    splitBytes(bytes, 2),
    detectAccidentColumnMappings(["accident_id"]),
    { maxErrorSamples: -1 },
  )
  assert.equal(invalidSampleLimit.summary.failure.code, "invalid_configuration")
})

test("fails if a transformed record cannot fit in a byte-limited batch", async () => {
  const bytes = Buffer.from("accident_id,city\nA-1,Test City\n", "utf8")
  const mapping = detectAccidentColumnMappings(["accident_id", "city"])
  const normal = await collectPipeline(splitBytes(bytes, 4), mapping)
  const tooSmall = await collectPipeline(
    splitBytes(bytes, 4),
    mapping,
    { maxBatchBytes: normal.batches[0].byteSize - 1 },
  )

  assert.equal(tooSmall.summary.status, "failed")
  assert.equal(tooSmall.summary.invalidRecordCount, 1)
  assert.equal(tooSmall.summary.errorSamples[0].code, "record_exceeds_batch_bytes")
  assert.deepEqual(tooSmall.batches, [])
})

test("enforces the upper bound for parser character and column limits", async () => {
  const bytes = Buffer.from("accident_id\nA-1\n", "utf8")
  const mapping = detectAccidentColumnMappings(["accident_id"])
  for (const parserOptions of [
    { maxRecordCharacters: Number.MAX_SAFE_INTEGER },
    { maxColumns: Number.MAX_SAFE_INTEGER },
  ]) {
    const result = await collectPipeline(splitBytes(bytes, 2), mapping, { parserOptions })
    assert.equal(result.summary.status, "failed")
    assert.equal(result.summary.failure.code, "invalid_configuration")
  }
})
