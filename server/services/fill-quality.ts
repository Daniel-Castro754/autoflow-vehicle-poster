// Structured, bounded fill-report blocks sent by the content script. Closed vocabulary and
// short vehicle-catalog strings only (manufacturer names); never URLs, tokens or page text.

const SELECTION_RESULTS = new Set([
  'confirmed',
  'option_unavailable',
  'ambiguous',
  'still_expanded',
  'not_committed',
  'control_not_found',
  'disabled',
  'dependency_unmet',
  'list_not_opened',
  'identity_conflict',
  'not_attempted',
])
const FAILURE_REASONS = new Set([...SELECTION_RESULTS, 'dependency_changed'])
const EQUIVALENCE = new Set(['exact', 'equivalent', 'none'])
const FIELD_KEYS = new Set([
  'vehicleType',
  'year',
  'make',
  'model',
  'mileage',
  'price',
  'transmission',
  'fuelType',
  'bodyType',
  'condition',
  'exteriorColor',
  'interiorColor',
  'description',
  'location',
])
const CONTROL_KINDS = new Set([
  'select',
  'textarea',
  'input',
  'input_combobox',
  'label_combobox',
  'custom_combobox',
  'other',
  'missing',
  '',
])

function shortText(value: unknown, max = 60) {
  // Control characters and angle brackets become spaces (no markup or log injection).
  const cleaned = [...String(value ?? '')]
    .map((char) => {
      const code = char.charCodeAt(0)
      return code < 0x20 || code === 0x7f || char === '<' || char === '>' ? ' ' : char
    })
    .join('')
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, max)
}
function boundedInt(value: unknown, max: number) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, max) : 0
}

export type MakeModelCheckDiagnostics = {
  method: 'leading_make_token' | 'none'
  contradiction: boolean
  compatibilityProven: false
  limitation: 'textual_check_only'
}

export type MakeFieldDiagnostics = {
  registered: string
  expected: string[]
  observed: string
  confirmed: boolean
  equivalence: string
  chosen: string
  selectionResult: string
  controlFound: boolean
  controlKind: string
  optionCount: number
  approximateCount: number
  duplicateCount: number
  listOpen: boolean
  failureReason: string
  durationMs: number
  modelCheck?: MakeModelCheckDiagnostics
}

export type FieldDiagnostics = {
  make: MakeFieldDiagnostics | null
  dependencies: { invalidated: string[]; unmet: string[] }
}

export function sanitizeFieldDiagnostics(value: unknown): FieldDiagnostics | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  const rawMake = input.make
  let make: MakeFieldDiagnostics | null = null
  if (rawMake && typeof rawMake === 'object' && !Array.isArray(rawMake)) {
    const m = rawMake as Record<string, unknown>
    const selectionResult = shortText(m.selectionResult, 30)
    const failureReason = shortText(m.failureReason, 30)
    const equivalence = shortText(m.equivalence, 20)
    const controlKind = shortText(m.controlKind, 30)
    const rawModelCheck =
      m.modelCheck && typeof m.modelCheck === 'object' && !Array.isArray(m.modelCheck)
        ? (m.modelCheck as Record<string, unknown>)
        : null
    const modelCheck: MakeModelCheckDiagnostics | undefined = rawModelCheck
      ? {
          method: rawModelCheck.method === 'leading_make_token' ? 'leading_make_token' : 'none',
          contradiction: rawModelCheck.contradiction === true,
          // Textual heuristic can only detect explicit brand contradiction; never full proof.
          compatibilityProven: false,
          limitation: 'textual_check_only',
        }
      : undefined
    make = {
      registered: shortText(m.registered),
      expected: Array.isArray(m.expected)
        ? m.expected
            .map((item) => shortText(item))
            .filter(Boolean)
            .slice(0, 5)
        : [],
      observed: shortText(m.observed),
      confirmed: m.confirmed === true,
      equivalence: EQUIVALENCE.has(equivalence) ? equivalence : 'none',
      chosen: m.confirmed === true ? shortText(m.chosen) : '',
      selectionResult: SELECTION_RESULTS.has(selectionResult) ? selectionResult : 'not_attempted',
      controlFound: m.controlFound === true,
      controlKind: CONTROL_KINDS.has(controlKind) ? controlKind : 'other',
      optionCount: boundedInt(m.optionCount, 500),
      approximateCount: boundedInt(m.approximateCount, 50),
      duplicateCount: boundedInt(m.duplicateCount, 50),
      listOpen: m.listOpen === true,
      failureReason:
        m.confirmed === true ? '' : FAILURE_REASONS.has(failureReason) ? failureReason : '',
      durationMs: boundedInt(m.durationMs, 3_600_000),
      ...(modelCheck ? { modelCheck } : {}),
    }
  }
  const deps =
    input.dependencies && typeof input.dependencies === 'object'
      ? (input.dependencies as Record<string, unknown>)
      : {}
  const keys = (list: unknown) =>
    Array.isArray(list)
      ? [...new Set(list.map(String).filter((key) => FIELD_KEYS.has(key)))].slice(0, 5)
      : []
  return { make, dependencies: { invalidated: keys(deps.invalidated), unmet: keys(deps.unmet) } }
}

// Separate quality indicators. `selectorHealth.successRate` only measures that critical
// controls were located; it never proves that values were filled, selected or accepted.
export type FillQuality = {
  controlsLocated: number
  controlsTotal: number
  filledConfirmed: number
  filledTotal: number
  selectionsConfirmed: number
  selectionsTotal: number
  revalidatedConfirmed: number
  revalidatedTotal: number
  revalidationPasses: number
  nativeFormValid: boolean
  formInvalidCount: number
  nextStageRecognized: boolean
}

export function sanitizeFillQuality(value: unknown): FillQuality | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const q = value as Record<string, unknown>
  const pair = (num: unknown, den: unknown, max = 30) => {
    const total = boundedInt(den, max)
    return [Math.min(boundedInt(num, max), total), total] as const
  }
  const [controlsLocated, controlsTotal] = pair(q.controlsLocated, q.controlsTotal)
  const [filledConfirmed, filledTotal] = pair(q.filledConfirmed, q.filledTotal)
  const [selectionsConfirmed, selectionsTotal] = pair(q.selectionsConfirmed, q.selectionsTotal)
  const [revalidatedConfirmed, revalidatedTotal] = pair(q.revalidatedConfirmed, q.revalidatedTotal)
  return {
    controlsLocated,
    controlsTotal,
    filledConfirmed,
    filledTotal,
    selectionsConfirmed,
    selectionsTotal,
    revalidatedConfirmed,
    revalidatedTotal,
    revalidationPasses: boundedInt(q.revalidationPasses, 100),
    nativeFormValid: q.nativeFormValid === true,
    formInvalidCount: boundedInt(q.formInvalidCount, 20),
    nextStageRecognized: q.nextStageRecognized === true,
  }
}

export function sanitizeFieldTimings(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [key, ms] of Object.entries(value as Record<string, unknown>)) {
    if (FIELD_KEYS.has(key)) out[key] = boundedInt(ms, 3_600_000)
  }
  return out
}

const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 1000 : 0)

// Rates for display: kept separate on purpose so a 100% control-location rate is never read as
// operational success.
export function fillQualityRates(quality: FillQuality | null) {
  if (!quality) return null
  return {
    controlLocationRate: rate(quality.controlsLocated, quality.controlsTotal),
    fillRate: rate(quality.filledConfirmed, quality.filledTotal),
    confirmedSelectionRate: rate(quality.selectionsConfirmed, quality.selectionsTotal),
    revalidationRate: rate(quality.revalidatedConfirmed, quality.revalidatedTotal),
    nativeFormValid: quality.nativeFormValid,
    nextStageRecognized: quality.nextStageRecognized,
  }
}

const REASON_LABELS: Record<string, string> = {
  option_unavailable: 'fabricante indisponível na lista do formulário',
  ambiguous: 'fabricante com opções duplicadas ou ambíguas',
  identity_conflict:
    'equivalência de fabricante contradiz o nome de marca no modelo (verificação textual)',
  still_expanded: 'lista de fabricantes permaneceu aberta sem seleção',
  not_committed: 'fabricante não confirmado no controle',
  control_not_found: 'controle do fabricante não localizado',
  disabled: 'controle do fabricante desabilitado',
  list_not_opened: 'lista de fabricantes não abriu',
  dependency_changed: 'fabricante invalidado por alteração de Tipo/Ano',
  dependency_unmet: 'dependência do fabricante não atendida',
}

// Short, human-readable blocking reason derived only from sanitized diagnostics.
export function makeBlockReason(diagnostics: FieldDiagnostics | null): string {
  const make = diagnostics?.make
  if (!make || make.confirmed) return ''
  const label = REASON_LABELS[make.failureReason] || 'fabricante não confirmado'
  const expected = make.expected.length ? ` (esperado: ${make.expected.join(' / ')})` : ''
  const options =
    make.failureReason === 'option_unavailable' && make.optionCount > 0
      ? `; ${make.optionCount} opções verificadas`
      : ''
  return `${label}: "${make.registered}"${expected}${options}`.slice(0, 240)
}
