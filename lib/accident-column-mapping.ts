export type AccidentTargetColumnDefinition = {
  name: string
  postgresType: string
  required: boolean
}

export const accidentTargetSchema = [
  { name: "accident_id", postgresType: "text", required: true },
  { name: "start_time", postgresType: "timestamp without time zone", required: false },
  { name: "end_time", postgresType: "timestamp without time zone", required: false },
  { name: "year", postgresType: "integer", required: false },
  { name: "month", postgresType: "integer", required: false },
  { name: "month_name", postgresType: "text", required: false },
  { name: "hour", postgresType: "integer", required: false },
  { name: "day_name", postgresType: "text", required: false },
  { name: "time_category", postgresType: "text", required: false },
  { name: "state", postgresType: "character varying", required: false },
  { name: "city", postgresType: "text", required: false },
  { name: "start_lat", postgresType: "double precision", required: false },
  { name: "start_lng", postgresType: "double precision", required: false },
  { name: "severity", postgresType: "smallint", required: false },
  { name: "severity_category", postgresType: "text", required: false },
  { name: "is_severe", postgresType: "smallint", required: false },
  { name: "weather_condition", postgresType: "text", required: false },
  { name: "temperature", postgresType: "double precision", required: false },
  { name: "wind_speed", postgresType: "double precision", required: false },
  { name: "pressure", postgresType: "double precision", required: false },
  { name: "visibility", postgresType: "double precision", required: false },
  { name: "precipitation", postgresType: "double precision", required: false },
  { name: "duration_minutes", postgresType: "double precision", required: false },
  { name: "duration_minutes_clean", postgresType: "double precision", required: false },
  { name: "duration_flag", postgresType: "boolean", required: false },
  { name: "duration_flag_extreme", postgresType: "boolean", required: false },
] as const satisfies readonly AccidentTargetColumnDefinition[]

export type AccidentTargetColumn = (typeof accidentTargetSchema)[number]["name"]

const accidentTargetColumnNames = new Set<string>(
  accidentTargetSchema.map((target) => target.name),
)

export function isAccidentTargetColumn(value: string): value is AccidentTargetColumn {
  return accidentTargetColumnNames.has(value)
}

export type AccidentColumnMapping = {
  sourceHeader: string
  targetColumn: AccidentTargetColumn | null
  suggestedTarget: AccidentTargetColumn | null
}

const suggestionAliases: Partial<Record<AccidentTargetColumn, readonly string[]>> = {
  accident_id: ["id", "id kecelakaan", "id_kecelakaan", "crash id", "crash_id"],
  start_time: ["start time", "start date time", "start_datetime"],
  end_time: ["end time", "end date time", "end_datetime"],
  year: ["tahun"],
  month: ["bulan"],
  month_name: ["month name", "nama bulan"],
  hour: ["jam"],
  day_name: ["day name", "weekday", "hari"],
  time_category: ["time category", "time of day"],
  start_lat: ["latitude", "lat", "start latitude"],
  start_lng: ["longitude", "lon", "lng", "start longitude"],
  severity_category: ["severity category", "kategori keparahan"],
  is_severe: ["is severe", "severe status"],
  weather_condition: ["weather", "weather condition", "kondisi cuaca"],
  temperature: ["temp", "suhu"],
  wind_speed: ["wind speed", "kecepatan angin"],
  pressure: ["air pressure", "tekanan udara"],
  visibility: ["jarak pandang"],
  precipitation: ["rainfall", "curah hujan"],
  duration_minutes: ["duration minutes", "durasi menit"],
  duration_minutes_clean: ["clean duration minutes", "durasi menit bersih"],
  duration_flag: ["duration flag"],
  duration_flag_extreme: ["extreme duration flag"],
}

function normalizeExactName(value: string) {
  return value.trim().toLowerCase()
}

function compactName(value: string) {
  return normalizeExactName(value).replace(/[^a-z0-9]/g, "")
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index)

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = previous[0] ?? 0
    previous[0] = leftIndex

    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = previous[rightIndex] ?? 0
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1
      previous[rightIndex] = Math.min(
        above + 1,
        (previous[rightIndex - 1] ?? 0) + 1,
        diagonal + substitutionCost,
      )
      diagonal = above
    }
  }

  return previous[right.length] ?? 0
}

function suggestTargetColumn(sourceHeader: string): AccidentTargetColumn | null {
  const compactSource = compactName(sourceHeader)
  if (!compactSource) return null

  const aliasMatches = accidentTargetSchema.filter((target) =>
    (suggestionAliases[target.name] ?? []).some((alias) => compactName(alias) === compactSource),
  )
  if (aliasMatches.length === 1) return aliasMatches[0]?.name ?? null
  if (aliasMatches.length > 1) return null

  const scores = accidentTargetSchema.map((target) => {
    const candidates = [target.name, ...(suggestionAliases[target.name] ?? [])]
    const score = Math.max(...candidates.map((candidate) => {
      const compactCandidate = compactName(candidate)
      const maxLength = Math.max(compactSource.length, compactCandidate.length)
      return maxLength === 0 ? 1 : 1 - editDistance(compactSource, compactCandidate) / maxLength
    }))
    return { target: target.name, score }
  }).sort((left, right) => right.score - left.score)

  const best = scores[0]
  const runnerUp = scores[1]
  if (!best || best.score < 0.64 || (runnerUp && best.score - runnerUp.score < 0.08)) {
    return null
  }

  return best.target
}

export function detectAccidentColumnMappings(headers: string[]): AccidentColumnMapping[] {
  const targetByNormalizedName = new Map(
    accidentTargetSchema.map((target) => [target.name.toLowerCase(), target.name]),
  )
  const assignedTargets = new Set<AccidentTargetColumn>()

  return headers.map((sourceHeader) => {
    const exactTarget = targetByNormalizedName.get(normalizeExactName(sourceHeader)) ?? null
    const targetColumn = exactTarget && !assignedTargets.has(exactTarget) ? exactTarget : null
    if (targetColumn) assignedTargets.add(targetColumn)

    return {
      sourceHeader,
      targetColumn,
      suggestedTarget: targetColumn ? null : suggestTargetColumn(sourceHeader),
    }
  })
}
