const transformAssert = require("node:assert/strict")
const transformTest = require("node:test")
const Module = require("node:module")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

type AccidentTransformResult = import("./accident-transform").AccidentTransformResult

const transformModuleSource = fs.readFileSync(path.join(__dirname, "accident-transform.ts"), "utf8")
const rowTransformModuleSource = fs.readFileSync(path.join(__dirname, "accident-row-transform.ts"), "utf8")
const rowTransformModuleOutput = ts.transpileModule(rowTransformModuleSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const transformModuleOutput = ts.transpileModule(transformModuleSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText
const transformModulePath = path.join(__dirname, "accident-transform-under-test.cjs")
const rowTransformModulePath = path.join(__dirname, "accident-row-transform-under-test.cjs")
const transformModule = new Module(transformModulePath, module)
transformModule.filename = transformModulePath
transformModule.paths = Module._nodeModulePaths(__dirname)
const rowTransformModule = new Module(rowTransformModulePath, module)
rowTransformModule.filename = rowTransformModulePath
rowTransformModule.paths = Module._nodeModulePaths(__dirname)

const originalLoad = Module._load
try {
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "@/lib/accident-column-mapping") {
      return {
        accidentTargetSchema: [
          { name: "accident_id", postgresType: "text", required: true },
          { name: "start_time", postgresType: "timestamp without time zone", required: false },
          { name: "end_time", postgresType: "timestamp without time zone", required: false },
        ],
        isAccidentTargetColumn: (value: string) =>
          ["accident_id", "start_time", "end_time"].includes(value),
      }
    }
    if (request === "./accident-row-transform") return rowTransformModule.exports
    return originalLoad.call(this, request, parent, isMain)
  }
  rowTransformModule._compile(rowTransformModuleOutput, rowTransformModulePath)
  transformModule._compile(transformModuleOutput, transformModulePath)
} finally {
  Module._load = originalLoad
}

const { transformAccidentCsv } = transformModule.exports

async function transformTimestamps(
  rawValues: string[],
  column = "end_time",
  accidentIds?: Array<string | undefined>,
): Promise<AccidentTransformResult> {
  const sourceHeader = column === "start_time" ? "Start_Time_Source" : "End_Time_Source"
  const result: AccidentTransformResult | null = await transformAccidentCsv(
    {
      headers: ["Crash_ID", sourceHeader],
      rows: rawValues.map((rawValue, index) => [
        accidentIds?.[index] ?? `test-accident-${index + 1}`,
        rawValue,
      ]),
    },
    [
      { sourceHeader: "Crash_ID", targetColumn: "accident_id" },
      { sourceHeader, targetColumn: column },
    ],
  )

  if (!result) throw new Error("Synthetic test transform was cancelled.")
  return result
}

async function transformTimestamp(
  rawValue: string,
  column = "end_time",
): Promise<AccidentTransformResult> {
  return transformTimestamps([rawValue], column)
}

transformTest("accepts timestamps without fractional seconds", async () => {
  const rawValue = "2020-02-29 12:34:56"
  const result = await transformTimestamp(rawValue)

  transformAssert.equal(result.transformedRows[0].values.end_time, rawValue)
  transformAssert.equal(result.validationErrors.length, 0)
})

transformTest("accepts 1–6 fractional digits without changing them", async () => {
  for (const rawValue of [
    "2020-02-29 12:34:56.1",
    "2020-02-29 12:34:56.123456",
  ]) {
    const result = await transformTimestamp(rawValue)
    transformAssert.equal(result.transformedRows[0].values.end_time, rawValue)
    transformAssert.equal(result.validationErrors.length, 0)
  }
})

transformTest("removes only zero digits beyond six for 7-digit fractions", async () => {
  const result = await transformTimestamp("2020-02-29 12:34:56.1234560")

  transformAssert.equal(result.transformedRows[0].values.end_time, "2020-02-29 12:34:56.123456")
  transformAssert.equal(result.validationErrors.length, 0)
})

transformTest("removes only zero digits beyond six for 8-digit fractions", async () => {
  const result = await transformTimestamp("2020-02-29 12:34:56.12345600")

  transformAssert.equal(result.transformedRows[0].values.end_time, "2020-02-29 12:34:56.123456")
  transformAssert.equal(result.validationErrors.length, 0)
})

transformTest("removes only three zero digits beyond six for 9-digit fractions", async () => {
  const result = await transformTimestamp("2020-02-29 12:34:56.123456000")

  transformAssert.equal(result.transformedRows[0].values.end_time, "2020-02-29 12:34:56.123456")
  transformAssert.equal(result.validationErrors.length, 0)
})

transformTest("rounds nonzero digits beyond six without floating-point arithmetic", async () => {
  const rawValue = "2020-02-29 12:34:56.123456789"
  const result = await transformTimestamp(rawValue)

  transformAssert.equal(result.transformedRows[0].values.end_time, "2020-02-29 12:34:56.123457")
  transformAssert.equal(result.validationErrors.length, 0)
  transformAssert.equal(result.normalizations[0].code, "timestamp_precision_rounded")
  transformAssert.equal(result.normalizations[0].rawValue, rawValue)
  transformAssert.equal(result.normalizations[0].normalizedValue, "2020-02-29 12:34:56.123457")
})

transformTest("rounds PostgreSQL-verified examples to the confirmed microseconds", async () => {
  const examples = [
    {
      rawValue: "2023-03-28 15:10:24.045736300",
      expectedValue: "2023-03-28 15:10:24.045736",
    },
    {
      rawValue: "2022-10-14 22:06:24.986487900",
      expectedValue: "2022-10-14 22:06:24.986488",
    },
    {
      accidentId: "A-3711604",
      rawValue: "2022-08-29 21:07:42.897633300",
      expectedValue: "2022-08-29 21:07:42.897633",
    },
    {
      accidentId: "A-3884425",
      rawValue: "2022-04-06 23:44:35.940950200",
      expectedValue: "2022-04-06 23:44:35.940950",
    },
    {
      accidentId: "A-3892523",
      rawValue: "2022-10-12 19:41:03.964257100",
      expectedValue: "2022-10-12 19:41:03.964257",
    },
    {
      accidentId: "A-4078457",
      rawValue: "2022-04-07 00:05:33.160265100",
      expectedValue: "2022-04-07 00:05:33.160265",
    },
    {
      accidentId: "A-4100659",
      rawValue: "2023-02-06 18:36:48.889980200",
      expectedValue: "2023-02-06 18:36:48.889980",
    },
    {
      accidentId: "A-4108615",
      rawValue: "2022-04-07 00:02:41.433128400",
      expectedValue: "2022-04-07 00:02:41.433128",
    },
    {
      accidentId: "A-4164199",
      rawValue: "2022-04-21 18:09:11.658362400",
      expectedValue: "2022-04-21 18:09:11.658362",
    },
    {
      accidentId: "A-4259044",
      rawValue: "2022-04-27 17:41:36.563291600",
      expectedValue: "2022-04-27 17:41:36.563292",
    },
  ]
  const rawValues = examples.map(({ rawValue }) => rawValue)
  const expected = examples.map(({ expectedValue }) => expectedValue)
  const result = await transformTimestamps(
    rawValues,
    "end_time",
    examples.map(({ accidentId }) => accidentId),
  )

  transformAssert.equal(examples.length, 10)
  transformAssert.deepEqual(
    result.transformedRows.map((row) => row.values.end_time),
    expected,
  )
  transformAssert.deepEqual(
    result.transformedRows.map((row) => row.values.accident_id),
    examples.map(({ accidentId }, index) => accidentId ?? `test-accident-${index + 1}`),
  )
  transformAssert.deepEqual(
    result.originalRows.map((row) => row[1]),
    rawValues,
  )
  transformAssert.deepEqual(
    result.normalizations.map((normalization) => normalization.normalizedValue),
    expected,
  )
  transformAssert.equal(result.summary.normalizationTypes[0].code, "timestamp_precision_rounded")
  transformAssert.equal(result.summary.normalizationTypes[0].count, 10)
})

transformTest("rounds exact half cases to nearest with ties to even", async () => {
  const cases = [
    ["2020-01-01 00:00:00.123456500", "2020-01-01 00:00:00.123456"],
    ["2020-01-01 00:00:00.123455500", "2020-01-01 00:00:00.123456"],
    ["2020-01-01 00:00:00.123456501", "2020-01-01 00:00:00.123457"],
    ["2020-01-01 00:00:00.123456400", "2020-01-01 00:00:00.123456"],
  ]

  for (const [rawValue, expected] of cases) {
    const result = await transformTimestamp(rawValue)
    transformAssert.equal(result.transformedRows[0].values.end_time, expected)
  }
})

transformTest("carries rounding across seconds, minutes, days, months, years, and leap days", async () => {
  const cases = [
    ["2020-01-01 12:34:56.999999900", "2020-01-01 12:34:57.000000"],
    ["2020-01-01 12:34:59.999999900", "2020-01-01 12:35:00.000000"],
    ["2023-01-01 23:59:59.999999900", "2023-01-02 00:00:00.000000"],
    ["2023-12-31 23:59:59.999999900", "2024-01-01 00:00:00.000000"],
    ["2024-02-28 23:59:59.999999900", "2024-02-29 00:00:00.000000"],
    ["2024-02-29 23:59:59.999999900", "2024-03-01 00:00:00.000000"],
  ]

  for (const [rawValue, expected] of cases) {
    const result = await transformTimestamp(rawValue)
    transformAssert.equal(result.transformedRows[0].values.end_time, expected)
    transformAssert.equal(result.validationErrors.length, 0)
  }
})

transformTest("counts each timestamp rounded as a separate normalization", async () => {
  const rawValues = [
    "2020-01-01 00:00:00",
    "2020-01-01 00:00:00.123456",
    "2020-01-01 00:00:00.1234564",
    "2020-01-01 00:00:00.123456500",
  ]
  const result = await transformTimestamps(rawValues, "start_time")

  transformAssert.equal(result.normalizations.length, 2)
  transformAssert.equal(result.transformedRows[0].normalizations.length, 0)
  transformAssert.equal(result.transformedRows[2].normalizations[0].column, "start_time")
  transformAssert.equal(result.summary.normalizationTypes.length, 1)
  transformAssert.equal(result.summary.normalizationTypes[0].code, "timestamp_precision_rounded")
  transformAssert.equal(result.summary.normalizationTypes[0].count, 2)
  transformAssert.equal(result.validationErrors.length, 0)
})

transformTest("rejects more than 9 fractional digits as an invalid timestamp", async () => {
  const result = await transformTimestamp("2020-02-29 12:34:56.1234567890")

  transformAssert.equal(result.validationErrors[0].code, "timestamp_invalid")
  transformAssert.equal(result.validationErrors.length, 1)
})

transformTest("preserves calendar validation", async () => {
  const result = await transformTimestamp("2021-02-29 12:34:56")

  transformAssert.equal(result.validationErrors[0].code, "timestamp_invalid")
})

transformTest("continues to reject timezone-bearing timestamps", async () => {
  const result = await transformTimestamp("2020-02-29 12:34:56.123456Z")

  transformAssert.equal(result.validationErrors[0].code, "timestamp_invalid")
})

transformTest("preserves original raw timestamp values when normalized output is produced", async () => {
  const rawValue = " 2020-02-29 12:34:56.123456000 "
  const result = await transformTimestamp(rawValue)

  transformAssert.equal(result.originalRows[0][1], rawValue)
  transformAssert.equal(result.transformedRows[0].values.end_time, "2020-02-29 12:34:56.123456")
  transformAssert.equal(result.validationErrors.length, 0)
})
