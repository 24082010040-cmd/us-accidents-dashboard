const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const sourcePath = path.resolve(__dirname, "business-insights-metrics.ts")
const output = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText
const compiledPath = path.resolve(__dirname, "business-insights-metrics-under-test.cjs")
const loaded = new Module(compiledPath, module)
loaded.filename = compiledPath
loaded.paths = Module._nodeModulePaths(__dirname)
loaded.require = (request) => request === "@/lib/dashboard-summaries" ? {} : Module.prototype.require.call(loaded, request)
loaded._compile(output, compiledPath)

const {
  buildYearlyInsightRows,
  buildBusinessInsightFindings,
  buildBusinessInsightRecommendations,
  formatAccidentCountAxisTick,
  formatSeverityInsightLabel,
  getWeatherCategoryGroups,
} = loaded.exports

test("calculates absolute and percentage YoY only for an adjacent available prior year", () => {
  const rows = buildYearlyInsightRows([
    { year: 2020, total_accidents: 0, severe_accidents: 0, non_severe_accidents: 0 },
    { year: 2021, total_accidents: 12, severe_accidents: 3, non_severe_accidents: 9 },
    { year: 2023, total_accidents: 9, severe_accidents: 2, non_severe_accidents: 7 },
  ])
  assert.equal(rows[0]?.changeAbsolute, null)
  assert.equal(rows[0]?.coverageStatus, "Unknown")
  assert.equal(rows[1]?.changeAbsolute, 12)
  assert.equal(rows[1]?.changePercent, null)
  assert.equal(rows[1]?.coverageStatus, "Unknown")
  assert.equal(rows[2]?.changeAbsolute, null)
})

test("classifies full and partial calendar date spans dynamically from source bounds", () => {
  const rows = buildYearlyInsightRows([
    { year: 2016, total_accidents: 2, severe_accidents: null, non_severe_accidents: null },
    { year: 2022, total_accidents: 3, severe_accidents: null, non_severe_accidents: null },
    { year: 2023, total_accidents: 4, severe_accidents: null, non_severe_accidents: null },
  ], {
    isStale: false,
    years: [
      { year: 2016, recordCount: 2, minStartTime: "2016-02-08T00:00:00", maxStartTime: "2016-12-31T23:59:59" },
      { year: 2022, recordCount: 3, minStartTime: "2022-01-01T00:00:00", maxStartTime: "2022-12-31T23:59:59" },
      { year: 2023, recordCount: 4, minStartTime: "2023-01-01T00:00:00", maxStartTime: "2023-03-31T23:59:59" },
    ],
  })
  assert.equal(rows[0]?.coverageStatus, "Partial Year")
  assert.equal(rows[0]?.coverageQualifier, null)
  assert.equal(rows[1]?.coverageStatus, "Full-Year Date Span")
  assert.equal(rows[2]?.coverageStatus, "Partial Year")
  assert.equal(rows[2]?.coverageQualifier, "Q1")
  assert.equal(rows[0]?.coverageStartTime, "2016-02-08T00:00:00")
  assert.equal(rows[2]?.coverageEndTime, "2023-03-31T23:59:59")
  assert.equal(rows[2]?.totalAccidents, 4)
})

test("only computes YoY percent for adjacent full-year spans and explains partial comparisons", () => {
  const yearly = [
    [2016, 43151], [2017, 75650], [2018, 93512], [2019, 100772],
    [2020, 123707], [2021, 164168], [2022, 184681], [2023, 25765],
  ].map(([year, total_accidents]) => ({ year, total_accidents, severe_accidents: null, non_severe_accidents: null }))
  const coverage = {
    isStale: false,
    years: [
      { year: 2016, recordCount: 43151, minStartTime: "2016-02-08T00:00:00", maxStartTime: "2016-12-31T23:59:59" },
      ...yearly.slice(1, 7).map(({ year, total_accidents }) => ({
        year, recordCount: total_accidents, minStartTime: `${year}-01-01T00:00:00`, maxStartTime: `${year}-12-31T23:59:59`,
      })),
      { year: 2023, recordCount: 25765, minStartTime: "2023-01-01T00:00:00", maxStartTime: "2023-03-31T23:59:59" },
    ],
  }
  const rows = buildYearlyInsightRows(yearly, coverage)
  const byYear = new Map(rows.map((row) => [row.year, row]))

  assert.equal(byYear.get(2017)?.changeAbsolute, 32499)
  assert.equal(byYear.get(2017)?.changePercent, null)
  assert.equal(byYear.get(2017)?.changePercentUnavailableReason, "Previous Year Partial")
  assert.equal(byYear.get(2023)?.changeAbsolute, -158916)
  assert.equal(byYear.get(2023)?.changePercent, null)
  assert.equal(byYear.get(2023)?.changePercentUnavailableReason, "Current Year Partial")
  for (let year = 2018; year <= 2022; year += 1) {
    const row = byYear.get(year)
    const previous = byYear.get(year - 1)
    assert.equal(row?.changePercent, ((row.totalAccidents - previous.totalAccidents) / previous.totalAccidents) * 100)
    assert.equal(row?.changePercentUnavailableReason, null)
  }
})

test("unknowns absent, null, invalid, stale, or count-mismatched coverage", () => {
  const yearly = [{ year: 2023, total_accidents: 2, severe_accidents: null, non_severe_accidents: null }]
  const unknown = (coverage) => buildYearlyInsightRows(yearly, coverage)[0]
  assert.equal(unknown(null)?.coverageStatus, "Unknown")
  assert.equal(unknown({ isStale: false, years: [] })?.coverageStatus, "Unknown")
  assert.equal(unknown({ isStale: false, years: [{ year: 2023, recordCount: 2, minStartTime: null, maxStartTime: null }] })?.coverageStatus, "Unknown")
  assert.equal(unknown({ isStale: false, years: [{ year: 2023, recordCount: 2, minStartTime: "bad", maxStartTime: "also bad" }] })?.coverageStatus, "Unknown")
  assert.equal(unknown({ isStale: true, years: [{ year: 2023, recordCount: 2, minStartTime: "2023-01-01T00:00:00", maxStartTime: "2023-12-31T00:00:00" }] })?.coverageStatus, "Unknown")
  assert.equal(unknown({ isStale: false, years: [{ year: 2023, recordCount: 1, minStartTime: "2023-01-01T00:00:00", maxStartTime: "2023-12-31T00:00:00" }] })?.coverageStatus, "Unknown")
})

test("formats Accident Count by Hour axis ticks as grouped whole numbers", () => {
  assert.equal(formatAccidentCountAxisTick(20000), "20,000")
  assert.equal(formatAccidentCountAxisTick(40000), "40,000")
  assert.equal(formatAccidentCountAxisTick("60000"), "60,000")
  assert.equal(formatAccidentCountAxisTick("60,000"), "60,000")
  assert.equal(formatAccidentCountAxisTick("not-a-count"), "—")
})

test("labels each source severity row distinctly without changing its category", () => {
  assert.deepEqual([
    formatSeverityInsightLabel("Non-Severe (1-2)", 1),
    formatSeverityInsightLabel("Non-Severe (1-2)", 2),
    formatSeverityInsightLabel("Severe (3-4)", 3),
    formatSeverityInsightLabel("Severe (3-4)", 4),
  ], [
    "Non-Severe (1-2) · Severity 1",
    "Non-Severe (1-2) · Severity 2",
    "Severe (3-4) · Severity 3",
    "Severe (3-4) · Severity 4",
  ])
  assert.equal(formatSeverityInsightLabel(" ", 2), "Severity 2")
  assert.equal(formatSeverityInsightLabel(null, null), "Unlabeled severity")
})

test("creates only findings supported by supplied summary and aggregate data", () => {
  const findings = buildBusinessInsightFindings({
    kpi: { totalAccidents: 21, totalStates: 2 },
    periodLabel: "2021–2022",
    yearlyRows: buildYearlyInsightRows([
      { year: 2021, total_accidents: 10, severe_accidents: null, non_severe_accidents: null },
      { year: 2022, total_accidents: 11, severe_accidents: null, non_severe_accidents: null },
    ]),
    severityRows: [{ severity: 2, severity_category: null, total_accidents: 7, percentage: 33.33 }],
    stateRows: [{ state: "CA", total_accidents: 15, percentage: 71.4 }],
    hourGroups: [{ dimension: 8, accidentCount: 5, sharePercent: 25 }],
  })
  assert.equal(findings.length, 5)
  assert.match(findings[0].detail, /2021–2022/)
  assert.ok(findings.some((finding) => finding.detail.includes("not an exposure-adjusted risk rate")))
})

test("pairs the highest individual severity title with that source row's count and percentage", () => {
  const yearlyRows = buildYearlyInsightRows([
    { year: 2022, total_accidents: 184681, severe_accidents: null, non_severe_accidents: null },
    { year: 2023, total_accidents: 25765, severe_accidents: null, non_severe_accidents: null },
  ], {
    isStale: false,
    years: [
      { year: 2022, recordCount: 184681, minStartTime: "2022-01-01T00:00:00", maxStartTime: "2022-12-31T23:59:59" },
      { year: 2023, recordCount: 25765, minStartTime: "2023-01-01T00:00:00", maxStartTime: "2023-03-31T23:59:59" },
    ],
  })
  const findings = buildBusinessInsightFindings({
    kpi: { totalAccidents: 811406, totalStates: 50 },
    periodLabel: "2022–2023",
    yearlyRows,
    severityRows: [
      { severity: 1, severity_category: "Non-Severe (1-2)", total_accidents: 12000, percentage: 1.48 },
      { severity: 2, severity_category: "Non-Severe (1-2)", total_accidents: 646683, percentage: 79.7 },
      { severity: 3, severity_category: "Severe (3-4)", total_accidents: 164723, percentage: 20.3 },
    ],
    stateRows: [],
    hourGroups: [],
  })

  assert.equal(findings.length, 3)
  assert.deepEqual(findings.map(({ key }) => key), ["dataset-total", "latest-year", "severity"])
  const latestYear = findings.find(({ key }) => key === "latest-year")
  const severity = findings.find(({ key }) => key === "severity")
  assert.equal(latestYear.title, "2023 recorded 25,765 accidents (Q1 only)")
  assert.equal(latestYear.detail, "The available data covers January–March 2023. Absolute difference from 2022: -158,916 accidents. YoY is not comparable because 2023 is a partial year.")
  assert.equal(severity.title, "Severity 2 has the highest reported accident count")
  assert.equal(severity.detail, "646,683 accidents, representing 79.70% as reported by the summary source.")
})

test("recommendations stay investigative and include measured values", () => {
  const yearlyRows = buildYearlyInsightRows([
    { year: 2021, total_accidents: 10, severe_accidents: null, non_severe_accidents: null },
    { year: 2022, total_accidents: 13, severe_accidents: null, non_severe_accidents: null },
  ])
  const recommendations = buildBusinessInsightRecommendations({
    yearlyRows,
    leadingState: { state: "CA", accidentCount: 8 },
    hour: { validRecords: 8, nullRecords: 1, invalidRecords: 0 },
    dayName: { validRecords: 8, nullRecords: 1, blankRecords: 0 },
    weatherCondition: {
      nonNullRecords: 7,
      nullRecords: 2,
      blankRecords: 0,
      leadingGroup: { dimension: "Clear", accidentCount: 4 },
    },
    totalRecords: 9,
  })
  assert.ok(recommendations.some(({ text }) => text.includes("changed by 3")))
  assert.ok(recommendations.some(({ text }) => text.includes("Review time-field coverage")))
  assert.ok(recommendations.some(({ text }) => text.includes("do not establish weather-related risk")))
})

test("weather chart categories exclude empty and whitespace values but retain literal '(blank)' labels", () => {
  const groups = [
    { dimension: "", accidentCount: 20, sharePercent: 20 },
    { dimension: "   ", accidentCount: 10, sharePercent: 10 },
    { dimension: "(blank)", accidentCount: 5, sharePercent: 5 },
    { dimension: "Clear", accidentCount: 65, sharePercent: 65 },
  ]
  const chartGroups = getWeatherCategoryGroups(groups)

  assert.deepEqual(chartGroups.map(({ dimension }) => dimension), ["(blank)", "Clear"])
  assert.equal(chartGroups.reduce((sum, group) => sum + group.sharePercent, 0), 70)
  assert.equal(groups.reduce((sum, group) => sum + group.sharePercent, 0), 100)
})

test("blank weather groups cannot become a recommendation, while literal '(blank)' remains valid", () => {
  const input = {
    yearlyRows: [],
    leadingState: null,
    hour: { validRecords: 1, nullRecords: 0, invalidRecords: 0 },
    dayName: { validRecords: 1, nullRecords: 0, blankRecords: 0 },
    weatherCondition: {
      nonNullRecords: 1,
      nullRecords: 0,
      blankRecords: 1,
      leadingGroup: { dimension: "  ", accidentCount: 1 },
    },
    totalRecords: 1,
  }
  const blankRecommendations = buildBusinessInsightRecommendations(input)
  assert.equal(blankRecommendations.some(({ key }) => key === "weather-sample"), false)

  const literalRecommendations = buildBusinessInsightRecommendations({
    ...input,
    weatherCondition: {
      ...input.weatherCondition,
      blankRecords: 0,
      leadingGroup: { dimension: "(blank)", accidentCount: 1 },
    },
  })
  assert.ok(literalRecommendations.some(({ key, text }) => key === "weather-sample" && text.includes("(blank)")))
})
