export type ExtractedCsv = {
  headers: string[]
  rows: string[][]
  dataRowCount: number
  columnCount: number
}

export class CsvExtractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CsvExtractError"
  }
}

const allowedCsvMimeTypes = new Set([
  "application/csv",
  "application/octet-stream",
  "application/vnd.ms-excel",
  "text/csv",
  "text/plain",
])

function normalizeHeaderForValidation(header: string) {
  return header.trim().toLowerCase().replace(/[\s-]+/g, "_")
}

function parseCsvRecords(text: string): string[][] {
  const records: string[][] = []
  let record: string[] = []
  let field = ""
  let insideQuotedField = false
  let quoteClosed = false
  let atFieldStart = true
  let recordHasCharacters = false

  function finishField() {
    record.push(field)
    field = ""
    quoteClosed = false
    atFieldStart = true
  }

  function finishRecord() {
    finishField()
    if (recordHasCharacters) records.push(record)
    record = []
    recordHasCharacters = false
  }

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]

    if (insideQuotedField) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          insideQuotedField = false
          quoteClosed = true
        }
      } else {
        field += character
      }
      recordHasCharacters = true
      continue
    }

    if (quoteClosed) {
      if (character === ",") {
        recordHasCharacters = true
        finishField()
        continue
      }
      if (character === "\r" || character === "\n") {
        finishRecord()
        if (character === "\r" && text[index + 1] === "\n") index += 1
        continue
      }
      throw new CsvExtractError(
        "Invalid CSV format: unexpected characters after a closing quote.",
      )
    }

    if (character === ",") {
      recordHasCharacters = true
      finishField()
    } else if (character === "\r" || character === "\n") {
      finishRecord()
      if (character === "\r" && text[index + 1] === "\n") index += 1
    } else if (character === '"') {
      if (!atFieldStart) {
        throw new CsvExtractError(
          "Invalid CSV format: a quote must appear at the beginning of a value.",
        )
      }
      insideQuotedField = true
      recordHasCharacters = true
    } else {
      field += character
      atFieldStart = false
      recordHasCharacters = true
    }
  }

  if (insideQuotedField) {
    throw new CsvExtractError("Invalid CSV format: an opening quote was not closed.")
  }

  if (recordHasCharacters || record.length > 0 || field.length > 0 || quoteClosed) {
    finishRecord()
  }

  return records
}

export async function extractCsvFile(file: File): Promise<ExtractedCsv> {
  if (!file.name.toLowerCase().endsWith(".csv")) {
    throw new CsvExtractError("This is not a CSV file. Choose a file with the .csv extension.")
  }

  const mimeType = file.type.toLowerCase()
  if (mimeType && !allowedCsvMimeTypes.has(mimeType)) {
    throw new CsvExtractError("This is not a CSV file. Choose a valid CSV text file.")
  }

  if (file.size === 0) {
    throw new CsvExtractError("The CSV file is empty.")
  }

  let text: string
  try {
    text = await file.text()
  } catch {
    throw new CsvExtractError("The browser could not read the file.")
  }

  if (text.startsWith("\uFEFF")) text = text.slice(1)
  if (text.length === 0) {
    throw new CsvExtractError("The CSV file is empty.")
  }

  const records = parseCsvRecords(text)
  const headers = records[0]
  if (!headers || headers.length === 0) {
    throw new CsvExtractError("The CSV does not contain a header row.")
  }

  const normalizedHeaders = headers.map(normalizeHeaderForValidation)
  if (normalizedHeaders.some((header) => header.length === 0)) {
    throw new CsvExtractError("CSV headers cannot be empty.")
  }

  if (new Set(normalizedHeaders).size !== normalizedHeaders.length) {
    throw new CsvExtractError("CSV headers contain duplicate column names.")
  }

  const rows = records.slice(1)
  const invalidRowIndex = rows.findIndex((row) => row.length !== headers.length)
  if (invalidRowIndex !== -1) {
    throw new CsvExtractError(
      `Invalid CSV format: data row ${invalidRowIndex + 1} has ${rows[invalidRowIndex]?.length ?? 0} columns; expected ${headers.length}.`,
    )
  }

  return {
    headers,
    rows,
    dataRowCount: rows.length,
    columnCount: headers.length,
  }
}
