import "server-only"

import {
  isAccidentTargetColumn,
  type AccidentColumnMapping,
} from "@/lib/accident-column-mapping"

export type StreamingMappingErrorCode =
  | "mapping_not_array"
  | "mapping_count_mismatch"
  | "mapping_entry_invalid"
  | "mapping_unexpected_property"
  | "source_header_missing"
  | "source_header_duplicate"
  | "source_header_ambiguous"
  | "target_column_invalid"
  | "target_column_duplicate"
  | "accident_id_unmapped"

export class StreamingMappingValidationError extends Error {
  constructor(
    readonly code: StreamingMappingErrorCode,
    message: string,
    readonly sourceHeader?: string,
    readonly targetColumn?: string,
  ) {
    super(message)
    this.name = "StreamingMappingValidationError"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeHeaderForValidation(header: string) {
  return header.trim().toLowerCase().replace(/[\s-]+/g, "_")
}

export function validateStreamingColumnMappings(
  headers: readonly string[],
  input: unknown,
): AccidentColumnMapping[] {
  if (!Array.isArray(input)) {
    throw new StreamingMappingValidationError(
      "mapping_not_array",
      "Column mappings must be an array.",
    )
  }
  if (input.length !== headers.length) {
    throw new StreamingMappingValidationError(
      "mapping_count_mismatch",
      `Column mapping count (${input.length}) does not match parsed header count (${headers.length}).`,
    )
  }

  const normalizedHeaders = headers.map(normalizeHeaderForValidation)
  if (new Set(normalizedHeaders).size !== normalizedHeaders.length) {
    throw new StreamingMappingValidationError(
      "source_header_ambiguous",
      "Parsed CSV headers are empty or duplicated after normalization.",
    )
  }
  const headerNames = new Set(headers)
  const mappedSources = new Set<string>()
  const mappedTargets = new Set<string>()
  const normalizedMappings: AccidentColumnMapping[] = []

  for (const candidate of input) {
    if (!isRecord(candidate)) {
      throw new StreamingMappingValidationError(
        "mapping_entry_invalid",
        "Each column mapping must be an object.",
      )
    }

    const allowedKeys = ["sourceHeader", "targetColumn", "suggestedTarget"]
    if (
      Object.keys(candidate).length !== allowedKeys.length ||
      Object.keys(candidate).some((key) => !allowedKeys.includes(key))
    ) {
      throw new StreamingMappingValidationError(
        "mapping_unexpected_property",
        "Each mapping must contain only sourceHeader, targetColumn, and suggestedTarget.",
      )
    }

    if (
      typeof candidate.sourceHeader !== "string" ||
      !Object.prototype.hasOwnProperty.call(candidate, "targetColumn") ||
      !Object.prototype.hasOwnProperty.call(candidate, "suggestedTarget")
    ) {
      throw new StreamingMappingValidationError(
        "mapping_entry_invalid",
        "Each mapping must contain sourceHeader, targetColumn, and suggestedTarget.",
      )
    }

    const sourceHeader = candidate.sourceHeader
    if (!headerNames.has(sourceHeader)) {
      throw new StreamingMappingValidationError(
        "source_header_missing",
        `Source header "${sourceHeader}" is not present in the parsed CSV header.`,
        sourceHeader,
      )
    }
    if (mappedSources.has(sourceHeader)) {
      throw new StreamingMappingValidationError(
        "source_header_duplicate",
        `Source header "${sourceHeader}" is mapped more than once.`,
        sourceHeader,
      )
    }
    mappedSources.add(sourceHeader)

    const targetColumn = candidate.targetColumn
    if (targetColumn !== null && (
      typeof targetColumn !== "string" || !isAccidentTargetColumn(targetColumn)
    )) {
      throw new StreamingMappingValidationError(
        "target_column_invalid",
        `Target column for source header "${sourceHeader}" is not supported.`,
        sourceHeader,
        typeof targetColumn === "string" ? targetColumn : undefined,
      )
    }
    if (typeof targetColumn === "string" && mappedTargets.has(targetColumn)) {
      throw new StreamingMappingValidationError(
        "target_column_duplicate",
        `Target column "${targetColumn}" is mapped more than once.`,
        sourceHeader,
        targetColumn,
      )
    }
    if (typeof targetColumn === "string") mappedTargets.add(targetColumn)

    const suggestedTarget = candidate.suggestedTarget
    if (suggestedTarget !== null && (
      typeof suggestedTarget !== "string" || !isAccidentTargetColumn(suggestedTarget)
    )) {
      throw new StreamingMappingValidationError(
        "mapping_entry_invalid",
        `Suggested target for source header "${sourceHeader}" is invalid.`,
        sourceHeader,
      )
    }

    normalizedMappings.push({
      sourceHeader,
      targetColumn,
      suggestedTarget,
    })
  }

  if (mappedSources.size !== headers.length) {
    throw new StreamingMappingValidationError(
      "source_header_missing",
      "Every parsed source header must appear exactly once in the mapping.",
    )
  }
  if (!mappedTargets.has("accident_id")) {
    throw new StreamingMappingValidationError(
      "accident_id_unmapped",
      "The required accident_id target column must be mapped.",
      undefined,
      "accident_id",
    )
  }

  return normalizedMappings
}
