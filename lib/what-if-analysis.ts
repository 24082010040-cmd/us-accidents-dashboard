export type WhatIfScenarioInput = {
  actualTotal: number
  actualSevere: number
  actualNonSevere: number
  overallReductionPercent: number
  additionalSevereReductionPercent: number
}

export type WhatIfScenarioResult = {
  projectedSevere: number
  projectedNonSevere: number
  projectedTotal: number
  totalReduction: number
  reductionPercentage: number | null
}

export function calculateWhatIfScenario({
  actualTotal,
  actualSevere,
  actualNonSevere,
  overallReductionPercent,
  additionalSevereReductionPercent,
}: WhatIfScenarioInput): WhatIfScenarioResult | null {
  const counts = [actualTotal, actualSevere, actualNonSevere]
  const reductions = [overallReductionPercent, additionalSevereReductionPercent]

  if (
    !counts.every(Number.isFinite) ||
    counts.some((count) => count < 0) ||
    !reductions.every((reduction) => Number.isFinite(reduction) && reduction >= 0 && reduction <= 50)
  ) {
    return null
  }

  const overallFactor = 1 - overallReductionPercent / 100
  const projectedNonSevere = actualNonSevere * overallFactor
  const projectedSevere =
    actualSevere * overallFactor * (1 - additionalSevereReductionPercent / 100)
  const projectedTotal = projectedSevere + projectedNonSevere
  const totalReduction = actualTotal - projectedTotal

  return {
    projectedSevere,
    projectedNonSevere,
    projectedTotal,
    totalReduction,
    reductionPercentage: actualTotal === 0 ? null : (totalReduction / actualTotal) * 100,
  }
}
