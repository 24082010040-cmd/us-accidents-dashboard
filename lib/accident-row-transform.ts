import {
  accidentTargetSchema,
  isAccidentTargetColumn,
  type AccidentColumnMapping,
  type AccidentTargetColumn,
  type AccidentTargetColumnDefinition,
} from "@/lib/accident-column-mapping"

export type TransformedValue = string | number | boolean | null

export type TransformIssueCode =
  | "required_empty"
  | "integer_invalid"
  | "integer_out_of_range"
  | "smallint_invalid"
  | "smallint_out_of_range"
  | "number_invalid"
  | "number_non_finite"
  | "timestamp_invalid"
  | "timestamp_precision_exceeds_target"
  | "boolean_invalid"
  | "latitude_out_of_range"
  | "longitude_out_of_range"
  | "month_out_of_range"
  | "hour_out_of_range"
  | "severity_out_of_range"
  | "is_severe_out_of_range"
  | "end_before_start"
  | "start_year_mismatch"
  | "start_month_mismatch"
  | "start_hour_mismatch"

export type TransformIssue = {
  recordNumber: number
  column: AccidentTargetColumn
  sourceHeader: string
  rawValue: string
  code: TransformIssueCode
  message: string
}

export type TransformNormalizationCode = "timestamp_precision_rounded"

export type TransformNormalization = {
  recordNumber: number
  column: AccidentTargetColumn
  sourceHeader: string
  rawValue: string
  normalizedValue: string
  code: TransformNormalizationCode
}

export type AccidentRowValues = Record<AccidentTargetColumn, TransformedValue>

export type AccidentRowTransformResult = {
  values: AccidentRowValues
  legacyValues: Partial<Record<AccidentTargetColumn, TransformedValue>>
  errors: TransformIssue[]
  warnings: TransformIssue[]
  normalizations: TransformNormalization[]
  convertedValueCount: number
  nullValueCount: number
}

type ParsedTimestamp = {
  value: string
  sortKey: string
  precisionRounded: boolean
}

type ParsedValue = {
  blank: boolean
  value?: TransformedValue
  timestamp?: ParsedTimestamp
  normalizationCode?: TransformNormalizationCode
  error?: {
    code: TransformIssueCode
    message: string
  }
}

type ResolvedMapping = {
  sourceHeader: string
  sourceIndex: number
  targetColumn: AccidentTargetColumn | null
  targetDefinition: AccidentTargetColumnDefinition | null
}

type LocalTimestampParseResult = { kind: "valid"; timestamp: ParsedTimestamp }

const integerPattern = /^[+-]?\d+$/
const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const timestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/

function isLeapYear(year: number) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function getDaysInMonth(year: number, month: number) {
  return [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1]
}

function incrementMicroseconds(microseconds: string) {
  const digits = microseconds.split("")
  const decimalDigits = "0123456789"

  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const digitIndex = decimalDigits.indexOf(digits[index] ?? "")
    if (digitIndex < 9) {
      digits[index] = decimalDigits[digitIndex + 1] ?? "0"
      return { microseconds: digits.join(""), carrySecond: false }
    }
    digits[index] = "0"
  }

  return { microseconds: "000000", carrySecond: true }
}

function roundFractionToMicroseconds(fraction: string) {
  const microseconds = fraction.slice(0, 6)
  const discardedDigits = fraction.slice(6)
  const firstDiscardedDigit = discardedDigits[0] ?? "0"
  const remainingDiscardedDigits = discardedDigits.slice(1)
  const retainedLastDigit = microseconds[5] ?? "0"
  const roundsUp =
    firstDiscardedDigit > "5" ||
    (firstDiscardedDigit === "5" &&
      (/[1-9]/.test(remainingDiscardedDigits) || "13579".includes(retainedLastDigit)))

  return roundsUp
    ? incrementMicroseconds(microseconds)
    : { microseconds, carrySecond: false }
}

function advanceOneSecond(parts: {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}) {
  let { year, month, day, hour, minute, second } = parts
  second += 1

  if (second > 59) {
    second = 0
    minute += 1
  }
  if (minute > 59) {
    minute = 0
    hour += 1
  }
  if (hour > 23) {
    hour = 0
    day += 1
  }
  if (day > getDaysInMonth(year, month)) {
    day = 1
    month += 1
  }
  if (month > 12) {
    month = 1
    year += 1
  }

  return { year, month, day, hour, minute, second }
}

function parseLocalTimestamp(value: string): LocalTimestampParseResult | null {
  const match = timestampPattern.exec(value)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? "0")
  const fraction = match[7] ?? ""
  const daysInMonth = getDaysInMonth(year, month)

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    !daysInMonth ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null
  }

  let normalizedFraction = fraction
  let normalizedParts = { year, month, day, hour, minute, second }
  const precisionRounded = fraction.length > 6
  if (fraction.length > 6) {
    const rounded = roundFractionToMicroseconds(fraction)
    normalizedFraction = rounded.microseconds
    if (rounded.carrySecond) normalizedParts = advanceOneSecond(normalizedParts)
  }

  const date = `${String(normalizedParts.year).padStart(4, "0")}-${String(normalizedParts.month).padStart(2, "0")}-${String(normalizedParts.day).padStart(2, "0")}`
  const time = `${String(normalizedParts.hour).padStart(2, "0")}:${String(normalizedParts.minute).padStart(2, "0")}:${String(normalizedParts.second).padStart(2, "0")}`
  const normalized = `${date} ${time}${normalizedFraction ? `.${normalizedFraction}` : ""}`
  const sortYear = String(normalizedParts.year).padStart(6, "0")
  const sortDate = `${sortYear}-${String(normalizedParts.month).padStart(2, "0")}-${String(normalizedParts.day).padStart(2, "0")}`
  const sortKey = `${sortDate} ${time}.${normalizedFraction.padEnd(6, "0")}`

  return {
    kind: "valid",
    timestamp: { value: normalized, sortKey, precisionRounded },
  }
}

function parseValue(
  rawValue: string,
  targetColumn: AccidentTargetColumn,
  required: boolean,
  target: AccidentTargetColumnDefinition,
): ParsedValue {
  if (
    targetColumn === "accident_id" ||
    targetColumn === "month_name" ||
    targetColumn === "day_name" ||
    targetColumn === "time_category" ||
    targetColumn === "state" ||
    targetColumn === "city" ||
    targetColumn === "severity_category" ||
    targetColumn === "weather_condition"
  ) {
    const text = rawValue.replace(/\s+/g, " ").trim()
    if (!text) {
      return required
        ? {
            blank: true,
            error: {
              code: "required_empty",
              message: "accident_id is required and cannot be empty.",
            },
          }
        : { blank: true, value: null }
    }
    return { blank: false, value: text }
  }

  const trimmed = rawValue.trim()
  if (!trimmed) {
    return required
      ? {
          blank: true,
          error: {
            code: "required_empty",
            message: `${targetColumn} is required and cannot be empty.`,
          },
        }
      : { blank: true, value: null }
  }

  if (target.postgresType === "integer") {
    if (!integerPattern.test(trimmed)) {
      return { blank: false, error: { code: "integer_invalid", message: "Value must be a whole integer." } }
    }
    const number = Number(trimmed)
    if (!Number.isSafeInteger(number) || number < -2147483648 || number > 2147483647) {
      return { blank: false, error: { code: "integer_out_of_range", message: "Value is outside the PostgreSQL integer range." } }
    }
    return { blank: false, value: number }
  }

  if (target.postgresType === "smallint") {
    if (!integerPattern.test(trimmed)) {
      return { blank: false, error: { code: "smallint_invalid", message: "Value must be a whole smallint." } }
    }
    const number = Number(trimmed)
    if (!Number.isSafeInteger(number) || number < -32768 || number > 32767) {
      return { blank: false, error: { code: "smallint_out_of_range", message: "Value is outside the PostgreSQL smallint range." } }
    }
    return { blank: false, value: number }
  }

  if (target.postgresType === "double precision") {
    if (/^[+-]?(?:NaN|Infinity)$/i.test(trimmed)) {
      return { blank: false, error: { code: "number_non_finite", message: "NaN and Infinity are not accepted." } }
    }
    if (!numberPattern.test(trimmed)) {
      return { blank: false, error: { code: "number_invalid", message: "Value is not a valid decimal number." } }
    }
    const number = Number(trimmed)
    if (!Number.isFinite(number)) {
      return { blank: false, error: { code: "number_non_finite", message: "Value must be finite; NaN and Infinity are not accepted." } }
    }
    return { blank: false, value: number }
  }

  if (target.postgresType === "timestamp without time zone") {
    const parsedTimestamp = parseLocalTimestamp(trimmed)
    if (!parsedTimestamp) {
      return {
        blank: false,
        error: {
          code: "timestamp_invalid",
          message: "Use an unambiguous local timestamp such as YYYY-MM-DD HH:mm:ss, without a timezone.",
        },
      }
    }
    return {
      blank: false,
      value: parsedTimestamp.timestamp.value,
      timestamp: parsedTimestamp.timestamp,
      ...(parsedTimestamp.timestamp.precisionRounded
        ? { normalizationCode: "timestamp_precision_rounded" as const }
        : {}),
    }
  }

  if (target.postgresType === "boolean") {
    const normalized = trimmed.toLowerCase()
    if (normalized === "true" || normalized === "1") return { blank: false, value: true }
    if (normalized === "false" || normalized === "0") return { blank: false, value: false }
    return {
      blank: false,
      error: { code: "boolean_invalid", message: "Use true, false, 1, or 0 for a boolean value." },
    }
  }

  return {
    blank: false,
    error: { code: "number_invalid", message: `Unsupported PostgreSQL type: ${target.postgresType}.` },
  }
}

function resolveMappings(
  headers: string[],
  mappings: AccidentColumnMapping[],
): ResolvedMapping[] {
  if (mappings.length !== headers.length) {
    throw new Error(
      `Column mapping count (${mappings.length}) does not match extracted header count (${headers.length}).`,
    )
  }

  const headerIndexes = new Map<string, number>()
  headers.forEach((header, index) => {
    if (headerIndexes.has(header)) {
      throw new Error(`Source header "${header}" occurs more than once in extracted CSV headers.`)
    }
    headerIndexes.set(header, index)
  })

  const mappedSources = new Set<string>()
  const mappedTargets = new Set<AccidentTargetColumn>()
  const resolved = mappings.map((mapping) => {
    if (!mapping || typeof mapping.sourceHeader !== "string") {
      throw new Error("Every column mapping must include a source header.")
    }
    const sourceIndex = headerIndexes.get(mapping.sourceHeader)
    if (sourceIndex === undefined) {
      throw new Error(
        `Source header "${mapping.sourceHeader}" is not present in extracted CSV headers.`,
      )
    }
    if (mappedSources.has(mapping.sourceHeader)) {
      throw new Error(`Source header "${mapping.sourceHeader}" is mapped more than once.`)
    }
    mappedSources.add(mapping.sourceHeader)

    const targetColumn = mapping.targetColumn
    if (targetColumn !== null && !isAccidentTargetColumn(targetColumn)) {
      throw new Error(
        `Invalid target column in mapping for source header "${mapping.sourceHeader}".`,
      )
    }
    if (targetColumn && mappedTargets.has(targetColumn)) {
      throw new Error(`Target column "${targetColumn}" is mapped more than once.`)
    }
    if (targetColumn) mappedTargets.add(targetColumn)
    const targetDefinition = targetColumn
      ? accidentTargetSchema.find((target) => target.name === targetColumn) ?? null
      : null
    if (targetColumn && !targetDefinition) {
      throw new Error(
        `Invalid target column in mapping for source header "${mapping.sourceHeader}".`,
      )
    }

    return {
      sourceHeader: mapping.sourceHeader,
      sourceIndex,
      targetColumn,
      targetDefinition,
    }
  })

  if (mappedSources.size !== headers.length) {
    throw new Error("Column mappings must account for every extracted CSV header.")
  }
  if (!mappedTargets.has("accident_id")) {
    throw new Error("Map the required accident_id column before running Transform.")
  }

  return resolved
}

function createEmptyRecord(): AccidentRowValues {
  const values = {} as AccidentRowValues
  for (const target of accidentTargetSchema) values[target.name] = null
  return values
}

export function createAccidentRowTransformer(
  headers: string[],
  mappings: AccidentColumnMapping[],
): (sourceRow: string[], recordNumber: number) => AccidentRowTransformResult {
  const sourceHeaders = [...headers]
  const resolvedMappings = resolveMappings(sourceHeaders, mappings.map((mapping) => ({ ...mapping })))

  return (sourceRow, recordNumber) => {
    if (sourceRow.length !== sourceHeaders.length) {
      throw new Error(
        `Source row ${recordNumber} has ${sourceRow.length} fields; expected ${sourceHeaders.length}.`,
      )
    }

    const values = createEmptyRecord()
    const legacyValues: Partial<Record<AccidentTargetColumn, TransformedValue>> = {}
    const errors: TransformIssue[] = []
    const warnings: TransformIssue[] = []
    const normalizations: TransformNormalization[] = []
    const rawValuesByTarget = new Map<AccidentTargetColumn, string>()
    const timestampsByTarget = new Map<AccidentTargetColumn, ParsedTimestamp>()
    const mappingByTarget = new Map<AccidentTargetColumn, ResolvedMapping>()
    let convertedValueCount = 0
    let nullValueCount = 0

    const addIssue = (
      targetColumn: AccidentTargetColumn,
      rawValue: string,
      code: TransformIssueCode,
      message: string,
      kind: "error" | "warning",
    ) => {
      const mapping = mappingByTarget.get(targetColumn)
      const issue: TransformIssue = {
        recordNumber,
        column: targetColumn,
        sourceHeader: mapping?.sourceHeader ?? targetColumn,
        rawValue,
        code,
        message,
      }
      if (kind === "error") errors.push(issue)
      else warnings.push(issue)
    }

    for (const mapping of resolvedMappings) {
      const targetColumn = mapping.targetColumn
      const targetDefinition = mapping.targetDefinition
      if (!targetColumn || !targetDefinition) continue

      const rawValue = sourceRow[mapping.sourceIndex] ?? ""
      mappingByTarget.set(targetColumn, mapping)
      rawValuesByTarget.set(targetColumn, rawValue)

      const parsed = parseValue(rawValue, targetColumn, targetDefinition.required, targetDefinition)
      if (parsed.error) {
        addIssue(targetColumn, rawValue, parsed.error.code, parsed.error.message, "error")
        continue
      }

      if (parsed.blank) nullValueCount += 1
      else convertedValueCount += 1
      if ("value" in parsed) {
        values[targetColumn] = parsed.value ?? null
        legacyValues[targetColumn] = parsed.value ?? null
      }
      if (parsed.timestamp) timestampsByTarget.set(targetColumn, parsed.timestamp)
      if (parsed.normalizationCode && typeof parsed.value === "string") {
        normalizations.push({
          recordNumber,
          column: targetColumn,
          sourceHeader: mapping.sourceHeader,
          rawValue,
          normalizedValue: parsed.value,
          code: parsed.normalizationCode,
        })
      }

      const value = parsed.value
      if (typeof value !== "number") continue

      if (targetColumn === "start_lat" && (value < -90 || value > 90)) {
        addIssue(targetColumn, rawValue, "latitude_out_of_range", "Latitude must be between -90 and 90.", "error")
      } else if (targetColumn === "start_lng" && (value < -180 || value > 180)) {
        addIssue(targetColumn, rawValue, "longitude_out_of_range", "Longitude must be between -180 and 180.", "error")
      } else if (targetColumn === "month" && (value < 1 || value > 12)) {
        addIssue(targetColumn, rawValue, "month_out_of_range", "Month must be between 1 and 12.", "error")
      } else if (targetColumn === "hour" && (value < 0 || value > 23)) {
        addIssue(targetColumn, rawValue, "hour_out_of_range", "Hour must be between 0 and 23.", "error")
      } else if (targetColumn === "severity" && (value < 1 || value > 4)) {
        addIssue(targetColumn, rawValue, "severity_out_of_range", "Severity must be between 1 and 4.", "error")
      } else if (targetColumn === "is_severe" && value !== 0 && value !== 1) {
        addIssue(targetColumn, rawValue, "is_severe_out_of_range", "is_severe must be 0 or 1.", "error")
      }
    }

    const startTimestamp = timestampsByTarget.get("start_time")
    const endTimestamp = timestampsByTarget.get("end_time")
    if (startTimestamp && endTimestamp && endTimestamp.sortKey < startTimestamp.sortKey) {
      const rawValue = rawValuesByTarget.get("end_time") ?? ""
      addIssue("end_time", rawValue, "end_before_start", "end_time is earlier than start_time.", "error")
    }

    const checkDateComponent = (
      targetColumn: "year" | "month" | "hour",
      expected: number,
      code: "start_year_mismatch" | "start_month_mismatch" | "start_hour_mismatch",
      label: string,
    ) => {
      const value = values[targetColumn]
      if (startTimestamp && typeof value === "number" && value !== expected) {
        addIssue(
          targetColumn,
          rawValuesByTarget.get(targetColumn) ?? "",
          code,
          `${targetColumn} (${value}) does not match ${label} in start_time (${expected}).`,
          "warning",
        )
      }
    }

    if (startTimestamp) {
      const dateParts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):/.exec(startTimestamp.value)
      if (dateParts) {
        checkDateComponent("year", Number(dateParts[1]), "start_year_mismatch", "year")
        checkDateComponent("month", Number(dateParts[2]), "start_month_mismatch", "month")
        checkDateComponent("hour", Number(dateParts[4]), "start_hour_mismatch", "hour")
      }
    }

    return {
      values,
      legacyValues,
      errors,
      warnings,
      normalizations,
      convertedValueCount,
      nullValueCount,
    }
  }
}
