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

const parserModule = compileModule(
  path.join(__dirname, "csv-stream-parser.ts"),
  path.join(__dirname, "csv-stream-parser-under-test.cjs"),
)
const extractorModule = compileModule(
  path.join(__dirname, "csv-extract.ts"),
  path.join(__dirname, "csv-extract-under-test.cjs"),
)
const { parseCsvByteStream, CsvStreamParseError } = parserModule.exports
const { extractCsvFile } = extractorModule.exports
const fixturesDirectory = path.join(__dirname, "etl", "fixtures")

function readFixture(fileName) {
  return fs.readFileSync(path.join(fixturesDirectory, fileName))
}

async function* splitBytes(bytes, chunkSize) {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
  }
}

async function collectEvents(source, options) {
  const events = []
  for await (const event of parseCsvByteStream(source, options)) events.push(event)
  return events
}

async function collectFromBytes(bytes, chunkSize, options) {
  return collectEvents(splitBytes(bytes, chunkSize), options)
}

async function extractLegacy(bytes, fileName = "fixture.csv") {
  return extractCsvFile({
    name: fileName,
    type: "text/csv",
    size: bytes.length,
    text: async () => bytes.toString("utf8"),
  })
}

function eventsToExtractedCsv(events) {
  const headers = events.filter((event) => event.type === "header")
  const records = events.filter((event) => event.type === "record")
  assert.equal(headers.length, 1)
  return {
    headers: headers[0].headers,
    rows: records.map((record) => record.fields),
    recordNumbers: records.map((record) => record.recordNumber),
  }
}

async function assertParseError(source, expectedCode) {
  await assert.rejects(
    collectEvents(source),
    (error) => error instanceof CsvStreamParseError && error.code === expectedCode,
  )
}

test("matches the legacy extractor on valid golden fixtures at small and large chunk sizes", async () => {
  const fixtureNames = [
    "extract-normal.csv",
    "extract-bom.csv",
    "extract-blank-lines.csv",
    "extract-utf8-boundaries.csv",
    "transform-golden.csv",
    "transform-integer-boundaries.csv",
  ]

  for (const fileName of fixtureNames) {
    const bytes = readFixture(fileName)
    const expected = await extractLegacy(bytes, fileName)

    for (const chunkSize of [1, 2, 3, 7, 64 * 1024]) {
      const events = await collectFromBytes(bytes, chunkSize)
      const actual = eventsToExtractedCsv(events)
      assert.deepEqual(actual.headers, expected.headers, `${fileName} headers at chunk=${chunkSize}`)
      assert.deepEqual(actual.rows, expected.rows, `${fileName} rows at chunk=${chunkSize}`)
      assert.deepEqual(
        actual.recordNumbers,
        expected.rows.map((_, index) => index + 1),
        `${fileName} record numbers at chunk=${chunkSize}`,
      )
      assert.equal(events.filter((event) => event.type === "header").length, 1)
    }
  }
})

test("handles LF, CR, and CRLF, including a CRLF split between chunks", async () => {
  const bytes = Buffer.from("accident_id,city\nA-1,LF\rA-2,CR\r\nA-3,CRLF\n", "utf8")
  const expected = await extractLegacy(bytes)

  for (const chunkSize of [1, 2, 5]) {
    const actual = eventsToExtractedCsv(await collectFromBytes(bytes, chunkSize))
    assert.deepEqual(actual.headers, expected.headers)
    assert.deepEqual(actual.rows, expected.rows)
    assert.deepEqual(actual.recordNumbers, [1, 2, 3])
  }
})

test("ignores physical blank lines without creating gaps in data record numbers", async () => {
  const bytes = readFixture("extract-blank-lines.csv")
  const events = await collectFromBytes(bytes, 1)
  const actual = eventsToExtractedCsv(events)

  assert.deepEqual(actual.rows, [["A-1", "Paris"], ["A-2", ""]])
  assert.deepEqual(actual.recordNumbers, [1, 2])
})

test("rejects empty streams, empty headers, and duplicate normalized headers with structured errors", async () => {
  await assertParseError(splitBytes(Buffer.alloc(0), 1), "no_header")
  await assertParseError(splitBytes(readFixture("extract-empty-header.csv"), 1), "empty_header")
  await assertParseError(splitBytes(readFixture("extract-duplicate-header.csv"), 1), "duplicate_header")
})

test("rejects malformed quoting and illegal text after a closing quote", async () => {
  await assertParseError(splitBytes(readFixture("extract-invalid-quote.csv"), 1), "unterminated_quote")
  await assertParseError(
    splitBytes(readFixture("extract-invalid-after-quote.csv"), 1),
    "characters_after_closing_quote",
  )
  await assertParseError(
    splitBytes(Buffer.from('accident_id,city\nA-1,New"York\n', "utf8"), 1),
    "quote_not_at_field_start",
  )
})

test("rejects rows with fewer or more columns and exposes expected and actual widths", async () => {
  for (const [fileName, expectedColumns, actualColumns] of [
    ["extract-wrong-column-count.csv", 2, 1],
    ["extract-extra-column.csv", 3, 4],
  ]) {
    await assert.rejects(
      collectFromBytes(readFixture(fileName), 1),
      (error) =>
        error instanceof CsvStreamParseError &&
        error.code === "column_count_mismatch" &&
        error.recordNumber === 1 &&
        error.expectedColumns === expectedColumns &&
        error.actualColumns === actualColumns,
    )
  }
})

test("rejects invalid and incomplete UTF-8 rather than inserting replacement characters", async () => {
  const invalid = Buffer.concat([
    Buffer.from("accident_id,city\nA-1,", "utf8"),
    Buffer.from([0xc3, 0x28]),
    Buffer.from("\n", "utf8"),
  ])
  const incomplete = Buffer.concat([
    Buffer.from("accident_id,city\nA-1,", "utf8"),
    Buffer.from([0xe2, 0x82]),
  ])

  await assert.rejects(
    collectFromBytes(invalid, 1),
    (error) => error instanceof CsvStreamParseError && error.code === "invalid_utf8",
  )
  await assert.rejects(
    collectFromBytes(incomplete, 2),
    (error) => error instanceof CsvStreamParseError && error.code === "invalid_utf8",
  )
})

test("stops buffering a record or adding fields after configured limits", async () => {
  const largeRecord = Buffer.from("id,city\nA-1,1234567\n", "utf8")
  await assert.rejects(
    collectFromBytes(largeRecord, 1, { maxRecordCharacters: 10 }),
    (error) =>
      error instanceof CsvStreamParseError &&
      error.code === "record_too_large" &&
      error.limit === 10,
  )

  await assert.rejects(
    collectFromBytes(Buffer.from("a,b,c\n", "utf8"), 1, { maxColumns: 2 }),
    (error) =>
      error instanceof CsvStreamParseError &&
      error.code === "too_many_columns" &&
      error.limit === 2,
  )
})

test("enforces UTF-8 byte limits and hard parser configuration ceilings", async () => {
  const multibyteRecord = Buffer.from("id,city\nA-1,éé\n", "utf8")
  await assert.rejects(
    collectFromBytes(multibyteRecord, 1, { maxRecordBytes: 7 }),
    (error) =>
      error instanceof CsvStreamParseError &&
      error.code === "record_too_large" &&
      error.recordNumber === 1 &&
      error.limit === 7 &&
      /UTF-8 bytes/.test(error.message),
  )

  for (const options of [
    { maxRecordBytes: Number.MAX_SAFE_INTEGER },
    { maxRecordCharacters: Number.MAX_SAFE_INTEGER },
    { maxColumns: Number.MAX_SAFE_INTEGER },
  ]) {
    await assert.rejects(
      collectFromBytes(Buffer.from("id\nA-1\n", "utf8"), 1, options),
      RangeError,
    )
  }
})

test("reports whether an interrupted source contains a partial data record", async () => {
  async function* source() {
    yield Buffer.from("id\nA-1,", "utf8")
    throw new Error("source closed")
  }

  await assert.rejects(
    collectEvents(source()),
    (error) =>
      error instanceof CsvStreamParseError &&
      error.code === "stream_interrupted" &&
      error.recordNumber === 1 &&
      error.partialRecord === true,
  )
})

test("accepts a Web ReadableStream byte source", async () => {
  const bytes = readFixture("extract-utf8-boundaries.csv")
  let offset = 0
  const source = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const nextOffset = Math.min(offset + 2, bytes.length)
      controller.enqueue(bytes.subarray(offset, nextOffset))
      offset = nextOffset
    },
  })

  const actual = eventsToExtractedCsv(await collectEvents(source))
  const expected = await extractLegacy(bytes, "extract-utf8-boundaries.csv")
  assert.deepEqual(actual.headers, expected.headers)
  assert.deepEqual(actual.rows, expected.rows)
})

test("cancels a Web ReadableStream when the parser iterator closes early", async () => {
  let cancelled = false
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("id\nA-1\n", "utf8"))
    },
    cancel() {
      cancelled = true
    },
  })

  const iterator = parseCsvByteStream(source)
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { type: "header", headers: ["id"] },
  })
  await iterator.return()
  assert.equal(cancelled, true)
})

test("yields each record before reading the rest of the source", async () => {
  let chunksRead = 0
  async function* source() {
    chunksRead += 1
    yield Buffer.from("accident_id,city\n", "utf8")
    chunksRead += 1
    yield Buffer.from("A-1,Paris\n", "utf8")
    chunksRead += 1
    yield Buffer.from("A-2,Rome\n", "utf8")
  }

  const iterator = parseCsvByteStream(source())
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { type: "header", headers: ["accident_id", "city"] },
  })
  assert.equal(chunksRead, 1)
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { type: "record", recordNumber: 1, fields: ["A-1", "Paris"] },
  })
  assert.equal(chunksRead, 2)
  await iterator.return()
})
