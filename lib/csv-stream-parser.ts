export type CsvStreamEvent =
  | { type: "header"; headers: string[] }
  | { type: "record"; recordNumber: number; fields: string[] }

export type CsvStreamErrorCode =
  | "invalid_utf8"
  | "stream_interrupted"
  | "no_header"
  | "empty_header"
  | "duplicate_header"
  | "quote_not_at_field_start"
  | "characters_after_closing_quote"
  | "unterminated_quote"
  | "column_count_mismatch"
  | "record_too_large"
  | "too_many_columns"

export type CsvByteStream = AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>

export type CsvStreamParserOptions = {
  maxRecordCharacters?: number
  maxRecordBytes?: number
  maxColumns?: number
  signal?: AbortSignal
}

type CsvStreamErrorDetails = {
  recordNumber?: number
  expectedColumns?: number
  actualColumns?: number
  limit?: number
  partialRecord?: boolean
}

const decoderChunkBytes = 64 * 1024
export const CSV_STREAM_DEFAULT_MAX_RECORD_BYTES = 1024 * 1024
export const CSV_STREAM_MAX_RECORD_BYTES = 8 * 1024 * 1024
export const CSV_STREAM_DEFAULT_MAX_RECORD_CHARACTERS = 8 * 1024 * 1024
export const CSV_STREAM_MAX_RECORD_CHARACTERS = 8 * 1024 * 1024
export const CSV_STREAM_DEFAULT_MAX_COLUMNS = 4096
export const CSV_STREAM_MAX_COLUMNS = 4096

function utf8ByteLength(character: string) {
  const codePoint = character.codePointAt(0) ?? 0
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

function normalizeHeaderForValidation(header: string) {
  return header.trim().toLowerCase().replace(/[\s-]+/g, "_")
}

export class CsvStreamParseError extends Error {
  readonly code: CsvStreamErrorCode
  readonly recordNumber?: number
  readonly expectedColumns?: number
  readonly actualColumns?: number
  readonly limit?: number
  readonly partialRecord?: boolean

  constructor(
    code: CsvStreamErrorCode,
    message: string,
    details: CsvStreamErrorDetails = {},
  ) {
    super(message)
    this.name = "CsvStreamParseError"
    this.code = code
    this.recordNumber = details.recordNumber
    this.expectedColumns = details.expectedColumns
    this.actualColumns = details.actualColumns
    this.limit = details.limit
    this.partialRecord = details.partialRecord
  }
}

class CsvRecordParser {
  private readonly maxRecordCharacters: number
  private readonly maxRecordBytes: number
  private readonly maxColumns: number
  private record: string[] = []
  private field = ""
  private insideQuotedField = false
  private pendingQuotedQuote = false
  private quoteClosed = false
  private atFieldStart = true
  private recordHasCharacters = false
  private skipNextLineFeed = false
  private recordCharacters = 0
  private recordBytes = 0
  private headers: string[] | null = null
  private dataRecordCount = 0

  constructor(maxRecordCharacters: number, maxRecordBytes: number, maxColumns: number) {
    this.maxRecordCharacters = maxRecordCharacters
    this.maxRecordBytes = maxRecordBytes
    this.maxColumns = maxColumns
  }

  get nextRecordNumber() {
    return this.headers ? this.dataRecordCount + 1 : undefined
  }

  get hasPartialRecord() {
    return (
      this.recordHasCharacters ||
      this.record.length > 0 ||
      this.field.length > 0 ||
      this.insideQuotedField ||
      this.pendingQuotedQuote ||
      this.quoteClosed
    )
  }

  push(character: string): CsvStreamEvent | null {
    if (this.skipNextLineFeed) {
      this.skipNextLineFeed = false
      if (character === "\n") return null
    }

    this.recordCharacters += character.length
    if (this.recordCharacters > this.maxRecordCharacters) {
      throw new CsvStreamParseError(
        "record_too_large",
        `CSV record exceeds the configured limit of ${this.maxRecordCharacters} characters.`,
        { recordNumber: this.currentRecordNumber(), limit: this.maxRecordCharacters },
      )
    }
    const isRecordSeparator =
      (character === "\r" || character === "\n") &&
      (!this.insideQuotedField || this.pendingQuotedQuote)
    if (!isRecordSeparator) {
      this.recordBytes += utf8ByteLength(character)
      if (this.recordBytes > this.maxRecordBytes) {
        throw new CsvStreamParseError(
          "record_too_large",
          `CSV record exceeds the configured limit of ${this.maxRecordBytes} UTF-8 bytes.`,
          { recordNumber: this.currentRecordNumber(), limit: this.maxRecordBytes },
        )
      }
    }

    while (true) {
      if (this.pendingQuotedQuote) {
        this.pendingQuotedQuote = false
        if (character === '"') {
          this.field += '"'
          this.recordHasCharacters = true
          return null
        }
        this.insideQuotedField = false
        this.quoteClosed = true
      }

      if (this.insideQuotedField) {
        if (character === '"') {
          this.pendingQuotedQuote = true
        } else {
          this.field += character
          this.recordHasCharacters = true
        }
        return null
      }

      if (this.quoteClosed) {
        if (character === ",") {
          this.recordHasCharacters = true
          this.finishField()
          return null
        }
        if (character === "\r" || character === "\n") {
          const event = this.finishRecord()
          if (character === "\r") this.skipNextLineFeed = true
          return event
        }
        throw new CsvStreamParseError(
          "characters_after_closing_quote",
          "Invalid CSV format: unexpected characters after a closing quote.",
          { recordNumber: this.currentRecordNumber() },
        )
      }

      if (character === ",") {
        this.recordHasCharacters = true
        this.finishField()
      } else if (character === "\r" || character === "\n") {
        const event = this.finishRecord()
        if (character === "\r") this.skipNextLineFeed = true
        return event
      } else if (character === '"') {
        if (!this.atFieldStart) {
          throw new CsvStreamParseError(
            "quote_not_at_field_start",
            "Invalid CSV format: a quote must appear at the beginning of a value.",
            { recordNumber: this.currentRecordNumber() },
          )
        }
        this.insideQuotedField = true
        this.recordHasCharacters = true
      } else {
        this.field += character
        this.atFieldStart = false
        this.recordHasCharacters = true
      }
      return null
    }
  }

  finish(): CsvStreamEvent | null {
    if (this.pendingQuotedQuote) {
      this.pendingQuotedQuote = false
      this.insideQuotedField = false
      this.quoteClosed = true
    }
    if (this.insideQuotedField) {
      throw new CsvStreamParseError(
        "unterminated_quote",
        "Invalid CSV format: an opening quote was not closed.",
        { recordNumber: this.currentRecordNumber() },
      )
    }

    let event: CsvStreamEvent | null = null
    if (this.recordHasCharacters || this.record.length > 0 || this.field.length > 0 || this.quoteClosed) {
      event = this.finishRecord()
    }
    if (!this.headers) {
      throw new CsvStreamParseError("no_header", "The CSV does not contain a header row.")
    }
    return event
  }

  private currentRecordNumber() {
    return this.headers ? this.dataRecordCount + 1 : 0
  }

  private finishField() {
    if (this.record.length >= this.maxColumns) {
      throw new CsvStreamParseError(
        "too_many_columns",
        `CSV record exceeds the configured limit of ${this.maxColumns} columns.`,
        { recordNumber: this.currentRecordNumber(), limit: this.maxColumns },
      )
    }
    this.record.push(this.field)
    this.field = ""
    this.quoteClosed = false
    this.atFieldStart = true
  }

  private finishRecord(): CsvStreamEvent | null {
    this.finishField()

    let event: CsvStreamEvent | null = null
    if (this.recordHasCharacters) {
      if (!this.headers) {
        const normalizedHeaders = this.record.map(normalizeHeaderForValidation)
        if (normalizedHeaders.some((header) => header.length === 0)) {
          throw new CsvStreamParseError("empty_header", "CSV headers cannot be empty.")
        }
        if (new Set(normalizedHeaders).size !== normalizedHeaders.length) {
          throw new CsvStreamParseError(
            "duplicate_header",
            "CSV headers contain duplicate column names.",
          )
        }
        this.headers = [...this.record]
        event = { type: "header", headers: [...this.headers] }
      } else {
        const recordNumber = this.dataRecordCount + 1
        if (this.record.length !== this.headers.length) {
          throw new CsvStreamParseError(
            "column_count_mismatch",
            `Invalid CSV format: data row ${recordNumber} has ${this.record.length} columns; expected ${this.headers.length}.`,
            {
              recordNumber,
              expectedColumns: this.headers.length,
              actualColumns: this.record.length,
            },
          )
        }
        this.dataRecordCount = recordNumber
        event = {
          type: "record",
          recordNumber,
          fields: [...this.record],
        }
      }
    }

    this.record = []
    this.field = ""
    this.insideQuotedField = false
    this.pendingQuotedQuote = false
    this.quoteClosed = false
    this.atFieldStart = true
    this.recordHasCharacters = false
    this.recordCharacters = 0
    this.recordBytes = 0
    return event
  }
}

async function* readByteChunks(
  source: CsvByteStream,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (typeof (source as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (source as ReadableStream<Uint8Array>).getReader()
    let completed = false
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
        let result: ReadableStreamReadResult<Uint8Array>
        if (signal) {
          let onAbort: (() => void) | undefined
          try {
            result = await Promise.race([
              reader.read(),
              new Promise<never>((_resolve, reject) => {
                onAbort = () => {
                  void reader.cancel(signal.reason).catch(() => {})
                  reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
                }
                signal.addEventListener("abort", onAbort, { once: true })
                if (signal.aborted) onAbort()
              }),
            ])
          } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort)
          }
        } else {
          result = await reader.read()
        }
        if (result.done) {
          completed = true
          return
        }
        yield result.value
      }
    } finally {
      try {
        if (!completed) {
          const cancellation = reader.cancel(signal?.reason).catch(() => {})
          if (signal?.aborted) void cancellation
          else await cancellation
        }
      } finally {
        reader.releaseLock()
      }
    }
  }

  for await (const chunk of source as AsyncIterable<Uint8Array>) {
    yield chunk
  }
}

function decodeChunk(
  decoder: TextDecoder,
  bytes: Uint8Array,
  stream: boolean,
): string {
  try {
    return decoder.decode(bytes, { stream })
  } catch (error) {
    if (error instanceof TypeError) {
      throw new CsvStreamParseError(
        "invalid_utf8",
        "The CSV contains invalid UTF-8 bytes. Parsing stopped without replacing any characters.",
      )
    }
    throw error
  }
}

/**
 * Emits the header followed by one CSV record at a time. Invalid or incomplete UTF-8 produces
 * a `CsvStreamParseError` with the `invalid_utf8` code; replacement characters are not inserted.
 * Record size is limited by UTF-8 bytes and character count; line separators do not count
 * toward the byte limit. The parser only retains the record currently being processed.
 */
export async function* parseCsvByteStream(
  source: CsvByteStream,
  options: CsvStreamParserOptions = {},
): AsyncGenerator<CsvStreamEvent> {
  const maxRecordCharacters =
    options.maxRecordCharacters ?? CSV_STREAM_DEFAULT_MAX_RECORD_CHARACTERS
  const maxRecordBytes = options.maxRecordBytes ?? CSV_STREAM_DEFAULT_MAX_RECORD_BYTES
  const maxColumns = options.maxColumns ?? CSV_STREAM_DEFAULT_MAX_COLUMNS
  if (
    !Number.isSafeInteger(maxRecordCharacters) ||
    maxRecordCharacters < 1 ||
    maxRecordCharacters > CSV_STREAM_MAX_RECORD_CHARACTERS
  ) {
    throw new RangeError(
      `maxRecordCharacters harus berupa bilangan bulat antara 1 dan ${CSV_STREAM_MAX_RECORD_CHARACTERS}.`,
    )
  }
  if (
    !Number.isSafeInteger(maxRecordBytes) ||
    maxRecordBytes < 1 ||
    maxRecordBytes > CSV_STREAM_MAX_RECORD_BYTES
  ) {
    throw new RangeError(
      `maxRecordBytes harus berupa bilangan bulat antara 1 dan ${CSV_STREAM_MAX_RECORD_BYTES}.`,
    )
  }
  if (!Number.isSafeInteger(maxColumns) || maxColumns < 1 || maxColumns > CSV_STREAM_MAX_COLUMNS) {
    throw new RangeError(`maxColumns harus berupa bilangan bulat antara 1 dan ${CSV_STREAM_MAX_COLUMNS}.`)
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const parser = new CsvRecordParser(maxRecordCharacters, maxRecordBytes, maxColumns)
  let initialCharacterProcessed = false

  const processText = function* (decodedText: string): Generator<CsvStreamEvent> {
    let text = decodedText
    if (!initialCharacterProcessed && text.length > 0) {
      initialCharacterProcessed = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    for (const character of text) {
      const event = parser.push(character)
      if (event) yield event
    }
  }

  try {
    for await (const chunk of readByteChunks(source, options.signal)) {
      if (!(chunk instanceof Uint8Array)) {
        throw new TypeError("CSV byte stream must yield Uint8Array chunks.")
      }
      for (let offset = 0; offset < chunk.length; offset += decoderChunkBytes) {
        const byteSlice = chunk.subarray(offset, Math.min(offset + decoderChunkBytes, chunk.length))
        const decodedText = decodeChunk(decoder, byteSlice, true)
        yield* processText(decodedText)
      }
    }
  } catch (error) {
    if (error instanceof CsvStreamParseError) throw error
    const message = error instanceof Error ? error.message : "The CSV byte source failed."
    throw new CsvStreamParseError(
      "stream_interrupted",
      `CSV byte stream was interrupted: ${message}`,
      {
        recordNumber: parser.nextRecordNumber,
        partialRecord: parser.hasPartialRecord,
      },
    )
  }

  const finalText = decodeChunk(decoder, new Uint8Array(), false)
  yield* processText(finalText)
  const finalEvent = parser.finish()
  if (finalEvent) yield finalEvent
}
