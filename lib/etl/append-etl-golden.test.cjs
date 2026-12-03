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

const mappingPath = path.join(__dirname, "..", "accident-column-mapping.ts")
const extractPath = path.join(__dirname, "..", "csv-extract.ts")
const transformPath = path.join(__dirname, "..", "accident-transform.ts")
const mappingModule = compileModule(mappingPath, path.join(__dirname, "mapping-under-test.cjs"))
const extractModule = compileModule(extractPath, path.join(__dirname, "extract-under-test.cjs"))
const originalLoad = Module._load
let transformModule
let rowTransformModule

try {
  Module._load = function (request, parent, isMain) {
    if (request === "@/lib/accident-column-mapping") return mappingModule.exports
    if (request === "./accident-row-transform") return rowTransformModule.exports
    return originalLoad.call(this, request, parent, isMain)
  }
  rowTransformModule = compileModule(
    path.join(__dirname, "..", "accident-row-transform.ts"),
    path.join(__dirname, "row-transform-under-test.cjs"),
  )
  transformModule = compileModule(transformPath, path.join(__dirname, "transform-under-test.cjs"))
} finally {
  Module._load = originalLoad
}

const { extractCsvFile, CsvExtractError } = extractModule.exports
const { accidentTargetSchema, detectAccidentColumnMappings } = mappingModule.exports
const { transformAccidentCsv } = transformModule.exports
const { createAccidentRowTransformer } = rowTransformModule.exports
const fixturesDirectory = path.join(__dirname, "fixtures")

function fixtureFile(fileName) {
  const source = fs.readFileSync(path.join(fixturesDirectory, fileName), "utf8")
  return {
    name: fileName,
    type: "text/csv",
    size: Buffer.byteLength(source, "utf8"),
    text: async () => source,
  }
}

async function extractFixture(fileName) {
  return extractCsvFile(fixtureFile(fileName))
}

test("extracts comma, escaped quote, and newline inside a quoted field", async () => {
  const extracted = await extractFixture("extract-normal.csv")

  assert.deepEqual(extracted.headers, ["accident_id", "city", "weather_condition"])
  assert.deepEqual(extracted.rows, [
    ["A-1", 'Los Angeles, "Downtown"', "Rain,\r\nlight"],
    ["A-2", "Portland", "Fog"],
  ])
  assert.equal(extracted.dataRowCount, 2)
  assert.equal(extracted.columnCount, 3)
})

test("strips a UTF-8 BOM only from the beginning of the file", async () => {
  const extracted = await extractFixture("extract-bom.csv")
  assert.deepEqual(extracted.headers, ["accident_id", "city"])
  assert.deepEqual(extracted.rows, [["A-1", "Test City"]])
})

test("rejects empty and duplicate normalized headers", async () => {
  await assert.rejects(
    extractFixture("extract-empty-header.csv"),
    (error) => error instanceof CsvExtractError && /CSV headers cannot be empty/i.test(error.message),
  )
  await assert.rejects(
    extractFixture("extract-duplicate-header.csv"),
    (error) => error instanceof CsvExtractError && /CSV headers contain duplicate column names/i.test(error.message),
  )
})

test("rejects malformed quoting and records with the wrong field count", async () => {
  await assert.rejects(
    extractFixture("extract-invalid-quote.csv"),
    (error) => error instanceof CsvExtractError && /opening quote was not closed/i.test(error.message),
  )
  await assert.rejects(
    extractFixture("extract-wrong-column-count.csv"),
    (error) => error instanceof CsvExtractError && /data row 1 has 1 columns; expected 2/i.test(error.message),
  )
  await assert.rejects(
    extractFixture("extract-extra-column.csv"),
    (error) => error instanceof CsvExtractError && /data row 1 has 4 columns; expected 3/i.test(error.message),
  )
})

test("maps exact target headers and leaves alias/fuzzy suggestions unselected", () => {
  const mappings = detectAccidentColumnMappings([
    " ACCIDENT_ID ",
    "Crash ID",
    "Start Latitude Value",
    "external_reference",
  ])

  assert.deepEqual(
    mappings.map(({ targetColumn, suggestedTarget }) => [targetColumn, suggestedTarget]),
    [
      ["accident_id", null],
      [null, "accident_id"],
      [null, "start_lat"],
      [null, null],
    ],
  )
})

test("keeps duplicate exact targets from being automatically assigned twice", () => {
  const mappings = detectAccidentColumnMappings(["accident_id", "accident_id"])
  assert.equal(mappings[0].targetColumn, "accident_id")
  assert.equal(mappings[1].targetColumn, null)
  assert.equal(mappings[1].suggestedTarget, "accident_id")
})

test("does not map an unknown source header and requires accident_id before transforming", async () => {
  const mappings = detectAccidentColumnMappings(["external_reference", "City_Name"])
  assert.equal(mappings.every((mapping) => mapping.targetColumn === null), true)

  const extracted = {
    headers: ["external_reference", "City_Name"],
    rows: [["A-1", "Test City"]],
    dataRowCount: 1,
    columnCount: 1,
  }
  await assert.rejects(
    transformAccidentCsv(extracted, mappings),
    /Map the required accident_id column/,
  )
})

test("rejects mappings that name a source header absent from the extracted CSV", async () => {
  const extracted = {
    headers: ["actual_header"],
    rows: [["A-1"]],
    dataRowCount: 1,
    columnCount: 1,
  }
  const mappings = [{
    sourceHeader: "missing_header",
    targetColumn: "accident_id",
    suggestedTarget: null,
  }]

  assert.throws(
    () => createAccidentRowTransformer(extracted.headers, mappings),
    /Source header "missing_header" is not present/,
  )
  await assert.rejects(transformAccidentCsv(extracted, mappings), /Source header "missing_header" is not present/)
})

test("rejects duplicate target mappings before transforming rows", () => {
  const headers = ["first_id", "second_id"]
  const mappings = [
    { sourceHeader: "first_id", targetColumn: "accident_id", suggestedTarget: null },
    { sourceHeader: "second_id", targetColumn: "accident_id", suggestedTarget: null },
  ]

  assert.throws(
    () => createAccidentRowTransformer(headers, mappings),
    /Target column "accident_id" is mapped more than once/,
  )
})

test("pure row transformer returns a full target record and does not mutate its input", () => {
  const headers = ["accident_id", "city"]
  const mappings = detectAccidentColumnMappings(headers)
  const transformRow = createAccidentRowTransformer(headers, mappings)
  const row = [" A-1 ", "  Los\nAngeles  "]
  const originalRow = [...row]
  const result = transformRow(row, 1)

  assert.equal(Object.keys(result.values).length, accidentTargetSchema.length)
  assert.deepEqual(
    Object.keys(result.values),
    accidentTargetSchema.map((target) => target.name),
  )
  assert.equal(result.values.accident_id, "A-1")
  assert.equal(result.values.city, "Los Angeles")
  assert.equal(result.values.start_time, null)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.normalizations, [])
  assert.deepEqual(row, originalRow)
})

test("keeps unmapped nullable target columns absent from transformed values", async () => {
  const extracted = {
    headers: ["accident_id"],
    rows: [["A-1"]],
    dataRowCount: 1,
    columnCount: 1,
  }
  const transformed = await transformAccidentCsv(
    extracted,
    detectAccidentColumnMappings(extracted.headers),
  )

  assert.deepEqual(transformed.transformedRows[0].values, { accident_id: "A-1" })
})

test("keeps the literal NULL string distinct from empty and whitespace values", async () => {
  const extracted = {
    headers: ["accident_id", "city"],
    rows: [["A-NULL", "NULL"], ["A-empty", ""], ["A-space", "   "]],
    dataRowCount: 3,
    columnCount: 2,
  }
  const transformed = await transformAccidentCsv(
    extracted,
    detectAccidentColumnMappings(extracted.headers),
  )

  assert.deepEqual(
    transformed.transformedRows.map((row) => row.values.city),
    ["NULL", null, null],
  )
})

test("matches PostgreSQL integer and smallint bounds in the current transform", async () => {
  const extracted = await extractFixture("transform-integer-boundaries.csv")
  const transformed = await transformAccidentCsv(
    extracted,
    detectAccidentColumnMappings(extracted.headers),
  )
  const rows = transformed.transformedRows

  assert.deepEqual(
    [rows[0].values.year, rows[1].values.year],
    [-2147483648, 2147483647],
  )
  assert.deepEqual(
    [rows[0].values.severity, rows[1].values.severity, rows[0].values.is_severe, rows[1].values.is_severe],
    [1, 4, 0, 1],
  )
  assert.deepEqual(rows.slice(2).map((row) => row.errors.map((error) => error.code)), [
    ["integer_out_of_range"],
    ["smallint_out_of_range", "smallint_out_of_range"],
    ["integer_invalid", "smallint_invalid", "smallint_invalid"],
  ])
})

test("matches the explicit 26-column extraction and transform golden output", async () => {
  const extracted = await extractFixture("transform-golden.csv")
  assert.deepEqual(
    extracted.headers,
    accidentTargetSchema.map((target) => target.name),
  )

  const mappings = detectAccidentColumnMappings(extracted.headers)
  const transformed = await transformAccidentCsv(extracted, mappings)
  const transformRow = createAccidentRowTransformer(extracted.headers, mappings)
  const pureRows = extracted.rows.map((sourceRow, index) => transformRow(sourceRow, index + 1))
  const expected = JSON.parse(
    fs.readFileSync(path.join(fixturesDirectory, "transform-golden.expected.json"), "utf8"),
  )

  assert.deepEqual(
    pureRows.map((row, index) => ({
      recordNumber: index + 1,
      values: row.legacyValues,
      errors: row.errors,
      warnings: row.warnings,
      normalizations: row.normalizations,
    })),
    expected.records,
  )
  assert.deepEqual(
    pureRows.map((row, index) => ({
      recordNumber: index + 1,
      values: row.values,
      errors: row.errors,
      warnings: row.warnings,
      normalizations: row.normalizations,
    })),
    expected.records.map(({ recordNumber, values, errors, warnings, normalizations }) => ({
      recordNumber,
      values: Object.fromEntries(
        accidentTargetSchema.map((target) => [target.name, values[target.name] ?? null]),
      ),
      errors,
      warnings,
      normalizations,
    })),
  )
  assert.deepEqual(
    transformed.transformedRows.map(({ recordNumber, values, errors, warnings, normalizations }) => ({
      recordNumber,
      values,
      errors,
      warnings,
      normalizations,
    })),
    expected.records,
  )
  assert.deepEqual({
    totalRecords: transformed.summary.totalRecords,
    successfulRecords: transformed.summary.successfulRecords,
    recordsWithErrors: transformed.summary.recordsWithErrors,
    recordsWithWarnings: transformed.summary.recordsWithWarnings,
    convertedValueCount: transformed.summary.convertedValueCount,
    nullValueCount: transformed.summary.nullValueCount,
    errorTypes: transformed.summary.errorTypes,
    warningTypes: transformed.summary.warningTypes,
    normalizationTypes: transformed.summary.normalizationTypes,
  }, expected.summary)
})
