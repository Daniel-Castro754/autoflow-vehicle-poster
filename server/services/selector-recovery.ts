import type { DatabaseSync } from 'node:sqlite'
import {
  classifyJobReconciliation,
  fullHistoryPublicationMayExist,
  isPublicationResultUrl,
  type JobReconciliationAssessment,
} from './execution-reconciliation.ts'
import { selectedPublicationPhotoIds } from './photo-curation.ts'
import { openResultConflict } from './result-conflicts.ts'
import {
  closeSelectorCircuitBreaker,
  backfillLegacySelectorPauseMetadata,
  getCompiledSelectorConfigVersion,
  isNewerSelectorVersion,
  isSelectorCircuitBreakerPause,
  latestSelectorFailureVersionForAccount,
  parseSelectorVersion,
  sanitizeVersionToken,
  type SelectorHealthReport,
} from './selector-health.ts'
import { recordExecutorValidationResult } from './autonomy-sync.ts'
import { parseSqliteTimestamp } from './profile-capacity.ts'
import {
  fillQualityRates,
  makeBlockReason,
  sanitizeFieldDiagnostics,
  sanitizeFillQuality,
  type FieldDiagnostics,
} from './fill-quality.ts'
import {
  compareBuildRelevance,
  functionalBuildBudgetKey,
  getExpectedExtensionBuildIdentity,
  inferFailureDomain,
  sanitizeBuildIdentity,
  type ExtensionBuildIdentity,
  type FailureDomain,
} from './build-identity.ts'

export const MAX_VALIDATION_ATTEMPTS_PER_VERSION = 2
export const VALIDATION_BACKOFF_MS = [0, 5 * 60 * 1000] as const

export type CanonicalFormFieldKey =
  | 'vehicleType'
  | 'year'
  | 'make'
  | 'model'
  | 'mileage'
  | 'price'
  | 'transmission'
  | 'fuelType'
  | 'bodyType'
  | 'condition'
  | 'exteriorColor'
  | 'interiorColor'
  | 'description'
  | 'location'
  | 'photos'

export const AUTOMOBILE_REQUIRED_FIELDS: readonly CanonicalFormFieldKey[] = [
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
  'photos',
] as const

const NON_AUTOMOBILE_REQUIRED_FIELDS: readonly CanonicalFormFieldKey[] = [
  'vehicleType',
  'year',
  'make',
  'model',
  'mileage',
  'price',
  'condition',
  'description',
  'location',
  'photos',
] as const

const AUTOMOBILE_OPTION_FIELDS: readonly CanonicalFormFieldKey[] = [
  'vehicleType',
  'year',
  'make',
  'transmission',
  'fuelType',
  'bodyType',
  'condition',
] as const

const NON_AUTOMOBILE_OPTION_FIELDS: readonly CanonicalFormFieldKey[] = [
  'vehicleType',
  'year',
  'make',
  'condition',
] as const

const DEPENDENCY_FIELDS: readonly CanonicalFormFieldKey[] = [
  'vehicleType',
  'year',
  'make',
  'model',
] as const

const FIELD_LABELS_PT: Record<CanonicalFormFieldKey, string> = {
  vehicleType: 'Tipo de veículo',
  year: 'Ano',
  make: 'Fabricante',
  model: 'Modelo',
  mileage: 'Quilometragem',
  price: 'Preço',
  transmission: 'Câmbio',
  fuelType: 'Combustível',
  bodyType: 'Carroceria',
  condition: 'Condição do veículo',
  exteriorColor: 'Cor externa',
  interiorColor: 'Cor interna',
  description: 'Descrição',
  location: 'Localização',
  photos: 'Fotos',
}

const FIELD_ALIAS_MAP: Record<string, CanonicalFormFieldKey> = {
  vehicletype: 'vehicleType',
  'vehicle type': 'vehicleType',
  'tipo de veiculo': 'vehicleType',
  tipo: 'vehicleType',
  year: 'year',
  ano: 'year',
  make: 'make',
  fabricante: 'make',
  marca: 'make',
  model: 'model',
  modelo: 'model',
  mileage: 'mileage',
  km: 'mileage',
  quilometragem: 'mileage',
  price: 'price',
  preco: 'price',
  transmission: 'transmission',
  cambio: 'transmission',
  transmissao: 'transmission',
  fueltype: 'fuelType',
  fuel: 'fuelType',
  combustivel: 'fuelType',
  'tipo de combustivel': 'fuelType',
  bodytype: 'bodyType',
  'body style': 'bodyType',
  carroceria: 'bodyType',
  'estilo da carroceria': 'bodyType',
  condition: 'condition',
  vehiclecondition: 'condition',
  'vehicle condition': 'condition',
  condicao: 'condition',
  'condicao do veiculo': 'condition',
  exteriorcolor: 'exteriorColor',
  'exterior color': 'exteriorColor',
  'cor externa': 'exteriorColor',
  interiorcolor: 'interiorColor',
  'interior color': 'interiorColor',
  'cor interna': 'interiorColor',
  description: 'description',
  descricao: 'description',
  location: 'location',
  localizacao: 'location',
  photos: 'photos',
  photo: 'photos',
  fotos: 'photos',
  fotografias: 'photos',
  images: 'photos',
  imagens: 'photos',
}

function normalizeToken(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function canonicalizeFormField(value: unknown): CanonicalFormFieldKey | null {
  const normalized = normalizeToken(value)
  if (!normalized) return null
  return FIELD_ALIAS_MAP[normalized] ?? null
}

export function expectedFormContractForVehicle(vehicleType?: string | null): {
  kind: 'automobile' | 'other_vehicle'
  requiredFields: readonly CanonicalFormFieldKey[]
  optionFields: readonly CanonicalFormFieldKey[]
  dependencyFields: readonly CanonicalFormFieldKey[]
} {
  const norm = normalizeToken(vehicleType)
  const isNonAutomobile =
    Boolean(norm) &&
    /(moto|motociclet|quadriciclo|barco|lancha|jet\s*ski|trailer|reboque|motorhome|camper|powersport)/i.test(
      norm,
    ) &&
    !/(carro|picape|automov|caminhonet|suv|seda|hatch|van|utilitario)/i.test(norm)

  if (isNonAutomobile) {
    return {
      kind: 'other_vehicle',
      requiredFields: NON_AUTOMOBILE_REQUIRED_FIELDS,
      optionFields: NON_AUTOMOBILE_OPTION_FIELDS,
      dependencyFields: DEPENDENCY_FIELDS,
    }
  }
  return {
    kind: 'automobile',
    requiredFields: AUTOMOBILE_REQUIRED_FIELDS,
    optionFields: AUTOMOBILE_OPTION_FIELDS,
    dependencyFields: DEPENDENCY_FIELDS,
  }
}

export type PauseOrigin = 'none' | 'manual' | 'selector_circuit_breaker' | 'unknown_legacy'

export function classifyPauseOrigin(account: {
  paused?: number | boolean | null
  pauseSource?: string | null
  pauseReason?: string | null
}): PauseOrigin {
  if (!account.paused) return 'none'
  if (isSelectorCircuitBreakerPause(account)) return 'selector_circuit_breaker'
  const src = String(account.pauseSource || '')
    .trim()
    .toLowerCase()
  const reason = String(account.pauseReason || '').trim()
  if (src === 'manual' || src === 'operator' || src === 'admin') return 'manual'
  if (!src && !reason) return 'unknown_legacy'
  if (!src && /pausad[ao].*manual|operador|admin/i.test(reason)) return 'manual'
  if (!src) return 'unknown_legacy'
  return 'manual'
}

export type SelectorRecoveryDecision =
  | {
      eligible: true
      trigger: 'selector_circuit_breaker' | 'pre_publish_review'
      jobId: number
      candidateStatus: 'pending' | 'awaiting_confirmation'
      previousSelectorVersion: string
      loadedSelectorVersion: string
      attemptsSoFar: number
      reason: string
      allowRelevantBuildUpgrade?: boolean
      budgetKey?: string
      failureDomain?: FailureDomain
      loadedBuildFingerprint?: string
    }
  | {
      eligible: false
      state:
        | 'idle'
        | 'manual_pause'
        | 'outdated_extension'
        | 'unknown_baseline_version'
        | 'fenced_uncertain'
        | 'not_recoverable'
        | 'validation_backoff'
        | 'validation_exhausted'
        | 'no_validation_job'
      previousSelectorVersion: string | null
      loadedSelectorVersion: string | null
      attemptsSoFar: number
      nextEligibleAt: string | null
      blockingJobId: number | null
      classification: string | null
      reason: string
      budgetKey?: string
      buildRelevance?: string
    }

export type DraftValidationVerdict = {
  passed: boolean
  fieldsConfirmed: number
  fieldsTotal: number
  locationOk: boolean
  optionsOk: boolean
  dependenciesOk: boolean
  photosOk: boolean
  nativeFormValid: boolean
  groupsStageRecognized: boolean
  groupsSelectionConfirmed: boolean
  groupsExpected: number
  groupsConfirmed: number
  groupsUnavailable: string[]
  audienceStage: {
    state: string
    stable: boolean
    controlsConfirmed: boolean
    urlMatched: number
    stabilityObservations?: number
  } | null
  missingFields: string[]
  failureReason: string
}

export type DraftValidationEvaluationContext = {
  expectedPhotoCount: number
  jobId?: number
  commandUid?: string
  documentId?: string
  commandPurpose?: string | null
  authorizedGroupTargets?: string[]
  vehicleType?: string | null
  expectedSelectorVersion?: string | null
  previousSelectorVersion?: string | null
  workerSelectorConfigVersion?: string | null
  expectedBuildFingerprint?: string | null
  workerBuildFingerprint?: string | null
  allowRelevantBuildUpgrade?: boolean
  resultUrl?: string | null
  unexpectedPublishSignal?: boolean
  diagnostics?: unknown[]
}

function canonicalGroupTarget(value: unknown): string {
  const raw = String(value || '').trim()
  const parts = raw
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean)
  const url = parts.find((part) => /facebook\.com\/groups\//i.test(part)) || ''
  const groupKey = url.match(/facebook\.com\/groups\/([^/?#]+)/i)?.[1] || ''
  if (groupKey) return `id:${groupKey.toLocaleLowerCase()}`
  const name = parts.find((part) => part !== url) || raw
  return `name:${name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()}`
}

export type LatestValidationRecord = {
  id: number
  jobId: number | null
  commandUid: string
  previousSelectorVersion: string
  loadedSelectorVersion: string
  extensionVersion: string
  executionEngineVersion?: string
  evidenceContractVersion?: string
  buildFingerprint?: string
  budgetKey?: string
  status: string
  fieldsConfirmed: number
  fieldsTotal: number
  locationOk: boolean
  optionsOk: boolean
  dependenciesOk: boolean
  photosOk: boolean
  nativeFormValid: boolean
  groupsStageRecognized: boolean
  missingFields: string[]
  failureReason: string
  startedAt: string
  completedAt: string | null
}

function hasValidationTable(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare(
        "SELECT 1 ok FROM sqlite_master WHERE type='table' AND name='selector_recovery_validations'",
      )
      .get() as { ok?: number } | undefined
    return row?.ok === 1
  } catch {
    return false
  }
}

const VALIDATION_EVIDENCE_KEYS = [
  'fields',
  'missing',
  'notFoundFields',
  'fieldDiagnostics',
  'fillQuality',
  'fieldTimings',
  'selectorHealth',
  'diagnostics',
  'draftValidation',
  'groupOutcomes',
  'selectedGroups',
  'missingGroups',
  'flowIssues',
  'advanced',
  'published',
  'publishAttempted',
  'layoutDriftSuspected',
  'selectorConfigVersion',
  'pageLocale',
] as const

function parseEvidenceRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || !value) return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

// Keep evidence valid JSON and bounded without throwing away the execution identity or the
// field/group/photo proof that is needed to explain a recovery decision.
function validationEvidenceJson(
  report: Record<string, unknown>,
  existing: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): string {
  const evidence: Record<string, unknown> = {
    ...existing,
    evidenceVersion: 1,
  }
  for (const key of VALIDATION_EVIDENCE_KEYS) {
    if (report[key] !== undefined) evidence[key] = report[key]
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) evidence[key] = value
  }
  const serialized = JSON.stringify(evidence)
  if (serialized.length <= 8000) return serialized

  const compact: Record<string, unknown> = {
    evidenceVersion: 1,
    selectorConfigVersion: evidence.selectorConfigVersion || '',
    fields: Array.isArray(evidence.fields)
      ? evidence.fields.slice(0, 30).map((field) => {
          const item = asRecord(field)
          return item
            ? { key: String(item.key || item.name || '').slice(0, 40), ok: item.ok === true }
            : {}
        })
      : [],
    missing: Array.isArray(evidence.missing) ? evidence.missing.map(String).slice(0, 30) : [],
    notFoundFields: Array.isArray(evidence.notFoundFields)
      ? evidence.notFoundFields.map(String).slice(0, 20)
      : [],
    fieldDiagnostics: evidence.fieldDiagnostics || null,
    fillQuality: evidence.fillQuality || null,
    draftValidation: evidence.draftValidation || null,
    groupOutcomes: Array.isArray(evidence.groupOutcomes) ? evidence.groupOutcomes.slice(0, 20) : [],
    diagnostics: Array.isArray(evidence.diagnostics) ? evidence.diagnostics.slice(0, 40) : [],
    ...extra,
  }
  const compactJson = JSON.stringify(compact)
  if (compactJson.length <= 8000) return compactJson
  return JSON.stringify({
    evidenceVersion: 1,
    selectorConfigVersion: String(report.selectorConfigVersion || '').slice(0, 50),
    expectedPhotoCount: Number.isSafeInteger(Number(existing.expectedPhotoCount))
      ? Number(existing.expectedPhotoCount)
      : undefined,
    failureReason: String(extra.failureReason || '').slice(0, 500),
  })
}

function hasRecoveryColumns(db: DatabaseSync): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>
    return cols.some((c) => c.name === 'recovery_state')
  } catch {
    return false
  }
}

function hasValidationBuildColumns(db: DatabaseSync): boolean {
  if (!hasValidationTable(db)) return false
  try {
    const cols = db.prepare('PRAGMA table_info(selector_recovery_validations)').all() as Array<{
      name: string
    }>
    return (
      cols.some((c) => c.name === 'budget_key') &&
      cols.some((c) => c.name === 'execution_engine_version') &&
      cols.some((c) => c.name === 'build_fingerprint')
    )
  } catch {
    return false
  }
}

function readJobFailureBuild(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
): Partial<ExtensionBuildIdentity> {
  try {
    const cols = db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>
    const hasBuildCols =
      cols.some((c) => c.name === 'execution_engine_version') &&
      cols.some((c) => c.name === 'build_fingerprint')
    const row = db
      .prepare(
        hasBuildCols
          ? `SELECT extension_version extensionVersion, selector_config_version selectorConfigVersion,
              execution_engine_version executionEngineVersion, evidence_contract_version evidenceContractVersion,
              build_fingerprint buildFingerprint, fill_report fillReport
             FROM publication_jobs WHERE organization_id=? AND id=?`
          : `SELECT extension_version extensionVersion, selector_config_version selectorConfigVersion,
              fill_report fillReport
             FROM publication_jobs WHERE organization_id=? AND id=?`,
      )
      .get(organizationId, jobId) as
      | {
          extensionVersion?: string
          selectorConfigVersion?: string
          executionEngineVersion?: string
          evidenceContractVersion?: string
          buildFingerprint?: string
          fillReport?: string
        }
      | undefined
    if (!row) return {}
    let reportParsed: Record<string, unknown> = {}
    try {
      const p = JSON.parse(row.fillReport || '{}')
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        reportParsed = p as Record<string, unknown>
      }
    } catch {
      reportParsed = {}
    }
    return sanitizeBuildIdentity({
      extensionVersion: row.extensionVersion || reportParsed.extensionVersion,
      selectorConfigVersion: row.selectorConfigVersion || reportParsed.selectorConfigVersion,
      executionEngineVersion: row.executionEngineVersion || reportParsed.executionEngineVersion,
      evidenceContractVersion: row.evidenceContractVersion || reportParsed.evidenceContractVersion,
      buildFingerprint: row.buildFingerprint || reportParsed.buildFingerprint,
    })
  } catch {
    return {}
  }
}

export function resolveExpectedJobPhotoCount(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  vehicleId: number,
  commandUid?: string,
): number {
  if (commandUid && hasValidationTable(db)) {
    try {
      const row = db
        .prepare(
          `SELECT evidence_json evidenceJson
           FROM selector_recovery_validations
           WHERE organization_id=? AND command_uid=?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(organizationId, commandUid) as { evidenceJson?: string } | undefined
      if (row?.evidenceJson) {
        const parsed = JSON.parse(row.evidenceJson) as Record<string, unknown>
        const recorded = Number(parsed.expectedPhotoCount)
        if (Number.isSafeInteger(recorded) && recorded >= 1 && recorded <= 20) {
          return recorded
        }
      }
    } catch {
      // Fall through to event/selection resolution.
    }
  }
  if (commandUid) {
    try {
      const evt = db
        .prepare(
          `SELECT details FROM publication_job_events
           WHERE organization_id=? AND publication_job_id=? AND event_type='draft_validation_started'
           ORDER BY id DESC LIMIT 5`,
        )
        .all(organizationId, jobId) as Array<{ details: string }>
      for (const item of evt) {
        const parsed = JSON.parse(item.details || '{}') as Record<string, unknown>
        if (parsed.commandUid === commandUid) {
          const recorded = Number(parsed.expectedPhotoCount)
          if (Number.isSafeInteger(recorded) && recorded >= 1 && recorded <= 20) {
            return recorded
          }
        }
      }
    } catch {
      // Fall through to authoritative curated selection.
    }
  }
  try {
    const selected = selectedPublicationPhotoIds(db, organizationId, vehicleId)
    return Math.min(20, Math.max(0, selected.length))
  } catch {
    // Fail closed on photo curation conflict or empty inventory (0 fails validation).
    return 0
  }
}

export function validationBudgetForVersion(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  loadedSelectorVersion: string,
  now = Date.now(),
  budgetKey?: string,
): {
  attempts: number
  preStartAborts: number
  exhausted: boolean
  backoffActive: boolean
  nextEligibleAt: string | null
} {
  if (!hasValidationTable(db) || (!loadedSelectorVersion && !budgetKey)) {
    return {
      attempts: 0,
      preStartAborts: 0,
      exhausted: false,
      backoffActive: false,
      nextEligibleAt: null,
    }
  }
  const withBuildCols = hasValidationBuildColumns(db)
  const isModernBuildBudgetKey = Boolean(
    withBuildCols && budgetKey && budgetKey !== loadedSelectorVersion,
  )
  const useLegacyFallbackKey = Boolean(withBuildCols && budgetKey && !isModernBuildBudgetKey)
  const rows = (
    isModernBuildBudgetKey
      ? // Modern fingerprinted build: count ONLY validations recorded for this exact functional
        // build key. Never attribute pre-v45 legacy rows (budget_key='') to a newer build.
        db
          .prepare(
            `SELECT id, status, failure_reason failureReason, COALESCE(completed_at, started_at, created_at) at
             FROM selector_recovery_validations
             WHERE organization_id=? AND social_account_id=?
               AND budget_key=?
               AND status IN ('failed','aborted')
             ORDER BY id DESC`,
          )
          .all(organizationId, accountId, budgetKey!)
      : useLegacyFallbackKey
        ? db
            .prepare(
              `SELECT id, status, failure_reason failureReason, COALESCE(completed_at, started_at, created_at) at
               FROM selector_recovery_validations
               WHERE organization_id=? AND social_account_id=?
                 AND (budget_key=? OR (budget_key='' AND loaded_selector_version=?))
                 AND status IN ('failed','aborted')
               ORDER BY id DESC`,
            )
            .all(organizationId, accountId, budgetKey!, loadedSelectorVersion)
        : db
            .prepare(
              `SELECT id, status, failure_reason failureReason, COALESCE(completed_at, started_at, created_at) at
               FROM selector_recovery_validations
               WHERE organization_id=? AND social_account_id=? AND loaded_selector_version=?
                 AND status IN ('failed','aborted')
               ORDER BY id DESC`,
            )
            .all(organizationId, accountId, loadedSelectorVersion)
  ) as Array<{
    id: number
    status: string
    failureReason: string | null
    at: string | null
  }>

  // Pre-start command expirations and pre-start init rejections (command never even
  // reached /start or executed a form field) do not burn the 2-attempt selector validation
  // failure budget, but are bounded separately (max 4) to prevent loops.
  const PRE_START_ABORT_REASONS = new Set([
    'pre_start_command_expired',
    'content_script_unavailable',
    'content_script_build_mismatch',
    'page_load_timeout',
    'tab_closed',
    'init_attempts_exhausted',
    'navigation_loop_detected',
    'tab_create_failed',
    'local_state_changed',
    'local_pause',
    'executor_busy',
  ])
  const isPreStartAbort = (row: { status: string; failureReason: string | null }) =>
    row.status === 'aborted' &&
    typeof row.failureReason === 'string' &&
    (PRE_START_ABORT_REASONS.has(row.failureReason) || row.failureReason.startsWith('pre_start_'))
  const preStartRows = rows.filter(isPreStartAbort)
  const effectiveRows = rows.filter((r) => !isPreStartAbort(r))
  const attempts = effectiveRows.length
  const preStartAborts = preStartRows.length
  if (attempts >= MAX_VALIDATION_ATTEMPTS_PER_VERSION || preStartAborts >= 4) {
    return { attempts, preStartAborts, exhausted: true, backoffActive: false, nextEligibleAt: null }
  }
  if (attempts > 0) {
    const lastMs = parseSqliteTimestamp(effectiveRows[0]?.at)
    const delayMs = VALIDATION_BACKOFF_MS[Math.min(attempts, VALIDATION_BACKOFF_MS.length - 1)]
    if (lastMs !== null && lastMs + delayMs > now) {
      return {
        attempts,
        preStartAborts,
        exhausted: false,
        backoffActive: true,
        nextEligibleAt: new Date(lastMs + delayMs).toISOString(),
      }
    }
  }
  return { attempts, preStartAborts, exhausted: false, backoffActive: false, nextEligibleAt: null }
}

export function evaluateSelectorRecoveryCandidate(
  db: DatabaseSync,
  organizationId: number,
  account: {
    id: number
    paused: number
    pauseSource?: string | null
    pauseReason?: string | null
    pauseSelectorVersion?: string | null
    mode: string
  },
  loadedSelectorVersionRaw: string,
  options: {
    quarantinedJobIds: Set<number>
    publicationDuplicateRisk: (
      organizationId: number,
      vehicleId: number,
      excludeJobId?: number,
    ) => (Record<string, unknown> & { message: string }) | null
    now?: number
    loadedBuild?: Partial<ExtensionBuildIdentity> | null
    expectedBuild?: ExtensionBuildIdentity | null
  },
): SelectorRecoveryDecision {
  const now = options.now ?? Date.now()
  const loadedSelectorVersion = sanitizeVersionToken(
    loadedSelectorVersionRaw || options.loadedBuild?.selectorConfigVersion,
  )
  const hasValidLoadedVersion = parseSelectorVersion(loadedSelectorVersion) !== null
  const loadedBuildClean = sanitizeBuildIdentity({
    ...options.loadedBuild,
    selectorConfigVersion: loadedSelectorVersion,
  })
  const expectedBuild = options.expectedBuild ?? getExpectedExtensionBuildIdentity()
  const computedBudgetKey = functionalBuildBudgetKey(loadedBuildClean)

  // Older pauses may predate the source/version columns. Record the source only when
  // the legacy reason has selector-specific evidence. Leave the version empty when
  // history cannot establish it, so recovery never invents a baseline.
  if (account.paused !== 0 && isSelectorCircuitBreakerPause(account)) {
    const legacyBaseline =
      account.pauseSelectorVersion ||
      latestSelectorFailureVersionForAccount(db, organizationId, account.id)
    backfillLegacySelectorPauseMetadata(db, organizationId, account.id, legacyBaseline)
  }

  const unresolvedJobs = db
    .prepare(
      `SELECT j.id, j.vehicle_id vehicleId, j.status, j.paused, j.extension_visible visible,
        v.status vehicleStatus, v.sold_at soldAt
       FROM publication_jobs j
       JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.social_account_id=?
         AND (j.status IN ('filling','awaiting_confirmation')
           OR (j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP))
       ORDER BY j.id ASC`,
    )
    .all(organizationId, account.id) as Array<{
    id: number
    vehicleId: number
    status: string
    paused: number
    visible: number
    vehicleStatus: string
    soldAt: string | null
  }>

  const activeFilling = unresolvedJobs.find((j) => j.status === 'filling')
  if (activeFilling) {
    return {
      eligible: false,
      state: 'not_recoverable',
      previousSelectorVersion: null,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: activeFilling.id,
      classification: null,
      reason: `Trabalho #${activeFilling.id} ainda está em execução ativa.`,
    }
  }

  const reviewAssessments: Array<{
    job: (typeof unresolvedJobs)[number]
    assessment: JobReconciliationAssessment
  }> = []
  for (const job of unresolvedJobs) {
    if (job.status !== 'awaiting_confirmation') continue
    const assessment = classifyJobReconciliation(db, organizationId, job.id)
    if (assessment) reviewAssessments.push({ job, assessment })
  }

  // Hard fence: ANY uncertain publication or open conflict on this profile blocks automatic recovery.
  const uncertain = reviewAssessments.find(
    (entry) =>
      entry.assessment.classification === 'publication_uncertain' ||
      entry.assessment.publicationMayExist ||
      entry.assessment.evidence.openConflict,
  )
  if (uncertain) {
    return {
      eligible: false,
      state: 'fenced_uncertain',
      previousSelectorVersion: uncertain.assessment.failedSelectorVersion,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: uncertain.job.id,
      classification: 'publication_uncertain',
      reason: uncertain.assessment.reason,
    }
  }

  // Hard fence: ANY unresolved account-level platform restriction (checkpoint, auth, account
  // restriction, Facebook publish limit) blocks selector recovery on this profile.
  const platformRestricted = reviewAssessments.find(
    (entry) =>
      entry.assessment.classification === 'platform_restriction' &&
      !entry.assessment.evidence.vehicleSold,
  )
  if (platformRestricted) {
    return {
      eligible: false,
      state: 'not_recoverable',
      previousSelectorVersion: platformRestricted.assessment.failedSelectorVersion,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: platformRestricted.job.id,
      classification: 'platform_restriction',
      reason: platformRestricted.assessment.reason,
    }
  }

  // Case 1: Profile paused in server.
  if (account.paused !== 0) {
    if (!isSelectorCircuitBreakerPause(account)) {
      return {
        eligible: false,
        state: 'manual_pause',
        previousSelectorVersion: null,
        loadedSelectorVersion: loadedSelectorVersion || null,
        attemptsSoFar: 0,
        nextEligibleAt: null,
        blockingJobId: null,
        classification: null,
        reason: account.pauseReason || 'Automação deste perfil pausada manualmente no servidor.',
      }
    }

    const previousSelectorVersion = latestSelectorFailureVersionForAccount(
      db,
      organizationId,
      account.id,
      account.pauseSelectorVersion,
    )
    if (!previousSelectorVersion) {
      return {
        eligible: false,
        state: 'unknown_baseline_version',
        previousSelectorVersion: null,
        loadedSelectorVersion: loadedSelectorVersion || null,
        attemptsSoFar: 0,
        nextEligibleAt: null,
        blockingJobId: null,
        classification: null,
        reason: 'Versão anterior dos seletores não identificada para validar atualização.',
      }
    }
    const lastFailedVal = latestValidationForAccount(db, organizationId, account.id)
    const lastFailedBuild: Partial<ExtensionBuildIdentity> = {
      selectorConfigVersion:
        lastFailedVal?.status === 'failed' && lastFailedVal.loadedSelectorVersion
          ? lastFailedVal.loadedSelectorVersion
          : previousSelectorVersion,
      executionEngineVersion:
        lastFailedVal?.status === 'failed' ? lastFailedVal.executionEngineVersion || '' : '',
      evidenceContractVersion:
        lastFailedVal?.status === 'failed' ? lastFailedVal.evidenceContractVersion || '' : '',
      buildFingerprint:
        lastFailedVal?.status === 'failed' ? lastFailedVal.buildFingerprint || '' : '',
    }
    const cbFailureDomain = inferFailureDomain({
      errorCode: lastFailedVal?.failureReason || account.pauseReason || '',
    })
    const cbSelectorNewer =
      hasValidLoadedVersion &&
      isNewerSelectorVersion(loadedSelectorVersion, previousSelectorVersion)
    const cbBuildCheck = !cbSelectorNewer
      ? compareBuildRelevance(loadedBuildClean, lastFailedBuild, cbFailureDomain, expectedBuild)
      : null
    const cbAllowRelevantUpgrade = Boolean(
      !cbSelectorNewer && cbBuildCheck?.status === 'relevant_fix',
    )
    if (!cbSelectorNewer && !cbAllowRelevantUpgrade) {
      return {
        eligible: false,
        state: 'outdated_extension',
        previousSelectorVersion,
        loadedSelectorVersion: loadedSelectorVersion || null,
        attemptsSoFar: 0,
        nextEligibleAt: null,
        blockingJobId: null,
        classification: null,
        buildRelevance: cbBuildCheck?.status,
        reason:
          cbBuildCheck?.reason ||
          (loadedSelectorVersion
            ? `Executor ainda carrega seletores ${loadedSelectorVersion} (falha ocorreu em ${previousSelectorVersion}). Recarregue a extensão atualizada no Brave.`
            : `Executor não reportou versão carregada dos seletores (falha ocorreu em ${previousSelectorVersion}).`),
      }
    }

    const budget = validationBudgetForVersion(
      db,
      organizationId,
      account.id,
      loadedSelectorVersion,
      now,
      computedBudgetKey,
    )
    if (budget.exhausted) {
      return {
        eligible: false,
        state: 'validation_exhausted',
        previousSelectorVersion,
        loadedSelectorVersion,
        attemptsSoFar: budget.attempts,
        nextEligibleAt: null,
        blockingJobId: null,
        classification: null,
        budgetKey: computedBudgetKey,
        reason: `Validação controlada em rascunho falhou ${budget.attempts}x na build ${computedBudgetKey || loadedSelectorVersion}. Pausa mantida até nova correção relevante.`,
      }
    }
    if (budget.backoffActive) {
      return {
        eligible: false,
        state: 'validation_backoff',
        previousSelectorVersion,
        loadedSelectorVersion,
        attemptsSoFar: budget.attempts,
        nextEligibleAt: budget.nextEligibleAt,
        blockingJobId: null,
        classification: null,
        budgetKey: computedBudgetKey,
        reason: `Aguardando janela de espera antes de nova validação em rascunho na build ${computedBudgetKey || loadedSelectorVersion}.`,
      }
    }

    // Prefer a proven pre-publish awaiting_confirmation job on this profile (e.g. Pai Job #8).
    for (const { job, assessment } of reviewAssessments) {
      const jobFailedVersion = assessment.failedSelectorVersion || previousSelectorVersion
      const jobSelectorNewer = isNewerSelectorVersion(loadedSelectorVersion, jobFailedVersion)
      const jobFailedBuild = readJobFailureBuild(db, organizationId, job.id)
      const jobDomain = inferFailureDomain({
        classification: assessment.classification,
        errorCode: assessment.reason,
        missingFields: assessment.missingFields,
      })
      const jobBuildRelevant =
        !jobSelectorNewer &&
        compareBuildRelevance(
          loadedBuildClean,
          { ...jobFailedBuild, selectorConfigVersion: jobFailedVersion },
          jobDomain,
          expectedBuild,
        ).status === 'relevant_fix'
      if (!assessment.safeForSelectorRecovery || (!jobSelectorNewer && !jobBuildRelevant)) {
        continue
      }
      if (job.vehicleStatus === 'Vendido' || job.soldAt !== null) continue
      if (job.paused !== 0 || job.visible !== 1) continue
      if (options.quarantinedJobIds.has(job.id)) continue
      if (openResultConflict(db, organizationId, job.id)) continue
      if (fullHistoryPublicationMayExist(db, organizationId, job.id)) continue
      if (options.publicationDuplicateRisk(organizationId, job.vehicleId, job.id)) continue
      return {
        eligible: true,
        trigger: 'selector_circuit_breaker',
        jobId: job.id,
        candidateStatus: 'awaiting_confirmation',
        previousSelectorVersion: jobFailedVersion,
        loadedSelectorVersion,
        attemptsSoFar: budget.attempts,
        allowRelevantBuildUpgrade: !jobSelectorNewer && jobBuildRelevant,
        budgetKey: computedBudgetKey,
        failureDomain: jobDomain,
        loadedBuildFingerprint: loadedBuildClean.buildFingerprint || '',
        reason: jobSelectorNewer
          ? `Seletores atualizados (${jobFailedVersion} → ${loadedSelectorVersion}); validando trabalho #${job.id} em rascunho controlado.`
          : `Build do motor/contrato atualizada (${computedBudgetKey}); validando trabalho #${job.id} em rascunho controlado.`,
      }
    }

    // If there are non-recoverable awaiting_confirmation jobs, do not bypass them.
    if (reviewAssessments.length > 0) {
      const first = reviewAssessments[0]
      return {
        eligible: false,
        state: 'not_recoverable',
        previousSelectorVersion,
        loadedSelectorVersion,
        attemptsSoFar: budget.attempts,
        nextEligibleAt: null,
        blockingJobId: first.job.id,
        classification: first.assessment.classification,
        reason: first.assessment.reason,
      }
    }

    // Otherwise validate a pending job on the paused profile (e.g. Mãe Job #4).
    const pendingCandidates = db
      .prepare(
        `SELECT j.id, j.vehicle_id vehicleId, j.paused, j.extension_visible visible,
          v.status vehicleStatus, v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
           AND j.paused=0 AND j.extension_visible=1
           AND j.publish_attempt_at IS NULL
           AND (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at)<=CURRENT_TIMESTAMP)
         ORDER BY j.queue_priority ASC, COALESCE(j.scheduled_at, j.created_at) ASC, j.id ASC
         LIMIT 15`,
      )
      .all(organizationId, account.id) as Array<{
      id: number
      vehicleId: number
      paused: number
      visible: number
      vehicleStatus: string
      soldAt: string | null
    }>

    for (const candidate of pendingCandidates) {
      if (candidate.vehicleStatus === 'Vendido' || candidate.soldAt !== null) continue
      if (options.quarantinedJobIds.has(candidate.id)) continue
      if (openResultConflict(db, organizationId, candidate.id)) continue
      if (fullHistoryPublicationMayExist(db, organizationId, candidate.id)) continue
      if (options.publicationDuplicateRisk(organizationId, candidate.vehicleId, candidate.id))
        continue
      return {
        eligible: true,
        trigger: 'selector_circuit_breaker',
        jobId: candidate.id,
        candidateStatus: 'pending',
        previousSelectorVersion,
        loadedSelectorVersion,
        attemptsSoFar: budget.attempts,
        allowRelevantBuildUpgrade: cbAllowRelevantUpgrade,
        budgetKey: computedBudgetKey,
        failureDomain: cbFailureDomain,
        loadedBuildFingerprint: loadedBuildClean.buildFingerprint || '',
        reason: cbSelectorNewer
          ? `Seletores atualizados (${previousSelectorVersion} → ${loadedSelectorVersion}); validando circuito de seletores com trabalho #${candidate.id} em rascunho controlado.`
          : `Build do motor/contrato atualizada (${computedBudgetKey}); validando circuito com trabalho #${candidate.id} em rascunho controlado.`,
      }
    }

    return {
      eligible: false,
      state: 'no_validation_job',
      previousSelectorVersion,
      loadedSelectorVersion,
      attemptsSoFar: budget.attempts,
      nextEligibleAt: null,
      blockingJobId: null,
      classification: null,
      reason:
        'Nenhum trabalho elegível disponível na fila para executar validação controlada em rascunho.',
    }
  }

  // Case 2: Profile active (not paused), blocked by awaiting_confirmation job(s) (e.g. Daniel Job #7).
  if (reviewAssessments.length === 0) {
    return {
      eligible: false,
      state: 'idle',
      previousSelectorVersion: null,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: null,
      classification: null,
      reason: 'Nenhum bloqueio de seletor pendente de recuperação.',
    }
  }

  const recoverable = reviewAssessments.find((entry) => entry.assessment.safeForSelectorRecovery)
  if (!recoverable) {
    const first = reviewAssessments[0]
    return {
      eligible: false,
      state: 'not_recoverable',
      previousSelectorVersion: first.assessment.failedSelectorVersion,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: first.job.id,
      classification: first.assessment.classification,
      reason: first.assessment.reason,
    }
  }

  const previousSelectorVersion =
    recoverable.assessment.failedSelectorVersion ||
    latestSelectorFailureVersionForAccount(db, organizationId, account.id)
  if (!previousSelectorVersion) {
    return {
      eligible: false,
      state: 'unknown_baseline_version',
      previousSelectorVersion: null,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: recoverable.job.id,
      classification: recoverable.assessment.classification,
      reason: `Trabalho #${recoverable.job.id} não possui versão anterior de seletores identificada.`,
    }
  }
  const reviewJobFailureBuild = readJobFailureBuild(db, organizationId, recoverable.job.id)
  const reviewFailureDomain = inferFailureDomain({
    classification: recoverable.assessment.classification,
    errorCode: recoverable.assessment.reason,
    missingFields: recoverable.assessment.missingFields,
  })
  const reviewSelectorNewer =
    hasValidLoadedVersion && isNewerSelectorVersion(loadedSelectorVersion, previousSelectorVersion)
  const reviewBuildCheck = !reviewSelectorNewer
    ? compareBuildRelevance(
        loadedBuildClean,
        {
          ...reviewJobFailureBuild,
          selectorConfigVersion: previousSelectorVersion,
        },
        reviewFailureDomain,
        expectedBuild,
      )
    : null
  const reviewAllowRelevantUpgrade = Boolean(
    !reviewSelectorNewer && reviewBuildCheck?.status === 'relevant_fix',
  )
  if (!reviewSelectorNewer && !reviewAllowRelevantUpgrade) {
    return {
      eligible: false,
      state: 'outdated_extension',
      previousSelectorVersion,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: recoverable.job.id,
      classification: recoverable.assessment.classification,
      buildRelevance: reviewBuildCheck?.status,
      reason:
        reviewBuildCheck?.reason ||
        (loadedSelectorVersion
          ? `Executor carrega seletores ${loadedSelectorVersion}, igual ou inferior à falha (${previousSelectorVersion}) do trabalho #${recoverable.job.id}.`
          : `Executor não reportou versão de seletores carregada; trabalho #${recoverable.job.id} falhou em ${previousSelectorVersion}.`),
    }
  }

  const budget = validationBudgetForVersion(
    db,
    organizationId,
    account.id,
    loadedSelectorVersion,
    now,
    computedBudgetKey,
  )
  if (budget.exhausted) {
    return {
      eligible: false,
      state: 'validation_exhausted',
      previousSelectorVersion,
      loadedSelectorVersion,
      attemptsSoFar: budget.attempts,
      nextEligibleAt: null,
      blockingJobId: recoverable.job.id,
      classification: recoverable.assessment.classification,
      budgetKey: computedBudgetKey,
      reason: `Validação em rascunho do trabalho #${recoverable.job.id} falhou ${budget.attempts}x na build ${computedBudgetKey || loadedSelectorVersion}.`,
    }
  }
  if (budget.backoffActive) {
    return {
      eligible: false,
      state: 'validation_backoff',
      previousSelectorVersion,
      loadedSelectorVersion,
      attemptsSoFar: budget.attempts,
      nextEligibleAt: budget.nextEligibleAt,
      blockingJobId: recoverable.job.id,
      classification: recoverable.assessment.classification,
      budgetKey: computedBudgetKey,
      reason: `Aguardando janela de backoff antes de revalidar trabalho #${recoverable.job.id} na build ${computedBudgetKey || loadedSelectorVersion}.`,
    }
  }

  const candidate = recoverable.job
  if (
    candidate.vehicleStatus === 'Vendido' ||
    candidate.soldAt !== null ||
    candidate.paused !== 0 ||
    candidate.visible !== 1 ||
    options.quarantinedJobIds.has(candidate.id) ||
    openResultConflict(db, organizationId, candidate.id) ||
    fullHistoryPublicationMayExist(db, organizationId, candidate.id) ||
    Boolean(options.publicationDuplicateRisk(organizationId, candidate.vehicleId, candidate.id))
  ) {
    return {
      eligible: false,
      state: 'not_recoverable',
      previousSelectorVersion,
      loadedSelectorVersion,
      attemptsSoFar: budget.attempts,
      nextEligibleAt: null,
      blockingJobId: candidate.id,
      classification: recoverable.assessment.classification,
      reason: `Trabalho #${candidate.id} não atende às condições operacionais para validação controlada.`,
    }
  }

  return {
    eligible: true,
    trigger: 'pre_publish_review',
    jobId: candidate.id,
    candidateStatus: 'awaiting_confirmation',
    previousSelectorVersion,
    loadedSelectorVersion,
    attemptsSoFar: budget.attempts,
    allowRelevantBuildUpgrade: reviewAllowRelevantUpgrade,
    budgetKey: computedBudgetKey,
    failureDomain: reviewFailureDomain,
    loadedBuildFingerprint: loadedBuildClean.buildFingerprint || '',
    reason: reviewSelectorNewer
      ? `Seletores atualizados (${previousSelectorVersion} → ${loadedSelectorVersion}); validando trabalho #${candidate.id} em rascunho controlado sem publicar.`
      : `Build do motor/contrato atualizada (${computedBudgetKey}); validando trabalho #${candidate.id} em rascunho controlado sem publicar.`,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function truthyFlag(value: unknown): boolean {
  return value === true || value === 1
}

function falsyFlag(value: unknown): boolean {
  return value === false || value === 0
}

function extractLocationProofFromDiagnostics(
  diagnostics: unknown[] | undefined,
): Record<string, unknown> | null {
  if (!Array.isArray(diagnostics)) return null
  for (let i = diagnostics.length - 1; i >= 0; i--) {
    const entry = asRecord(diagnostics[i])
    if (!entry) continue
    if (
      entry.code === 'location_checked' ||
      entry.step === 'location_checked' ||
      entry.event === 'location_checked'
    ) {
      return {
        controlFound: entry.controlFound,
        matched: entry.matched,
        invalid: entry.locationInvalid,
        nativeValid: entry.locationNativeValid,
        proofState: entry.locationProofState,
        geoKind: entry.locationGeoKind,
        matchMode: entry.locationMatchMode,
      }
    }
  }
  return null
}

function evaluateLocationProof(proof: Record<string, unknown> | null): {
  ok: boolean
  reason: string
} {
  if (!proof) {
    return {
      ok: false,
      reason: 'Evidência geográfica de localização ausente no relatório de validação.',
    }
  }
  const controlFound = truthyFlag(proof.controlFound)
  const matched = truthyFlag(proof.matched) || truthyFlag(proof.ok)
  const invalid = truthyFlag(proof.invalid)
  const listOpen = truthyFlag(proof.listOpen)
  const listBusy = truthyFlag(proof.listBusy)
  const nativeValidNum =
    typeof proof.nativeValid === 'boolean' ? (proof.nativeValid ? 1 : 0) : Number(proof.nativeValid)
  const proofStateNum = Number(proof.proofState)
  const matchModeNum = Number(proof.matchMode)
  const geoKind =
    typeof proof.geoKind === 'string' ? proof.geoKind.toLowerCase() : Number(proof.geoKind)
  const entityKindOk =
    geoKind === 1 ||
    geoKind === 3 ||
    (typeof geoKind === 'string' && /^(city|cidade|municipality)$/i.test(geoKind))

  if (!controlFound)
    return { ok: false, reason: 'Controle de localização não foi comprovado no DOM.' }
  if (invalid)
    return { ok: false, reason: 'Validação nativa do Facebook marcou a localização como inválida.' }
  if (listOpen || listBusy)
    return { ok: false, reason: 'Lista de sugestões de localização permaneceu aberta ou ocupada.' }
  if (!matched) return { ok: false, reason: 'Valor da localização não foi confirmado.' }
  if (!Number.isFinite(nativeValidNum) || nativeValidNum < 1)
    return { ok: false, reason: 'Validação nativa da localização não foi comprovada.' }
  if (!Number.isFinite(proofStateNum) || proofStateNum < 1)
    return {
      ok: false,
      reason: 'Localização sem comprovação geográfica de seleção/sugestão (proofState ausente).',
    }
  if (!entityKindOk)
    return {
      ok: false,
      reason: 'Tipo geográfico da localização não foi confirmado como cidade/município.',
    }
  if (!Number.isFinite(matchModeNum) || matchModeNum < 1)
    return { ok: false, reason: 'Modo de correspondência da localização não confirmado.' }
  if (geoKind === 3 && proofStateNum < 2)
    return { ok: false, reason: 'Comprovação por catálogo oficial da localização está incompleta.' }
  return { ok: true, reason: '' }
}

function evaluatePhotoEvidence(
  photoEvidence: Record<string, unknown> | null,
  reportedImageCount: number,
  expectedPhotoCount: number,
  photosFieldConfirmed: boolean,
  rawPhotosOk: unknown,
  expectedExecutionBinding?: { jobId?: number; commandUid?: string; documentId?: string },
): { ok: boolean; reason: string } {
  if (!Number.isSafeInteger(expectedPhotoCount) || expectedPhotoCount < 1) {
    return {
      ok: false,
      reason:
        'Seleção esperada de fotografias do trabalho não foi comprovada (>= 1 foto obrigatória).',
    }
  }
  if (rawPhotosOk === false) {
    return { ok: false, reason: 'Executor reportou falha no upload/aceitação das fotografias.' }
  }
  if (!photosFieldConfirmed) {
    return { ok: false, reason: 'Campo Fotos não foi positivamente confirmado no relatório.' }
  }
  if (!Number.isSafeInteger(reportedImageCount) || reportedImageCount !== expectedPhotoCount) {
    return {
      ok: false,
      reason: `Quantidade de fotos confirmadas (${reportedImageCount}) diverge da seleção atribuída ao trabalho (${expectedPhotoCount}).`,
    }
  }
  if (!photoEvidence) {
    return {
      ok: false,
      reason: 'Evidência detalhada de upload/aceitação de fotografias ausente no relatório.',
    }
  }
  const evExpected = Number(photoEvidence.expectedCount)
  const evAccepted = Number(photoEvidence.cumulativeAcceptedCount)
  const evSelected = Number(photoEvidence.cumulativeSelectedCount)
  const evCurrentInput = Number(photoEvidence.currentInputFileCount)
  const evCompleted = Number(photoEvidence.completedImageCount)
  const evPending = Number(photoEvidence.pendingImageCount ?? 0)
  const uploadCompleted = photoEvidence.uploadCompleted === true
  const verified = photoEvidence.verified === true
  const inputFound = photoEvidence.inputFound !== false
  const cumulativeEvidencePresent =
    Object.hasOwn(photoEvidence, 'cumulativeSelectedCount') &&
    Object.hasOwn(photoEvidence, 'cumulativeAcceptedCount') &&
    Object.hasOwn(photoEvidence, 'completedImageCount') &&
    Object.hasOwn(photoEvidence, 'pendingImageCount')

  if (!cumulativeEvidencePresent) {
    return {
      ok: false,
      reason: 'Evidência cumulativa por execução das fotografias está ausente ou obsoleta.',
    }
  }
  if (expectedExecutionBinding?.commandUid) {
    const binding = asRecord(photoEvidence.executionBinding)
    if (
      !binding ||
      Number(binding.jobId) !== Number(expectedExecutionBinding.jobId) ||
      String(binding.commandUid || '') !== expectedExecutionBinding.commandUid ||
      String(binding.documentId || '') !== String(expectedExecutionBinding.documentId || '')
    ) {
      return {
        ok: false,
        reason: 'Evidência fotográfica pertence a outra execução, comando ou documento.',
      }
    }
  }

  if (!Number.isSafeInteger(evExpected) || evExpected !== expectedPhotoCount) {
    return {
      ok: false,
      reason: `Total de fotos esperado reportado (${photoEvidence.expectedCount ?? 'ausente'}) diverge do atribuído ao trabalho (${expectedPhotoCount}).`,
    }
  }
  if (!Number.isSafeInteger(evAccepted) || evAccepted !== expectedPhotoCount) {
    return {
      ok: false,
      reason: `Fotos aceitas pelo Facebook (${photoEvidence.acceptedCount ?? 'ausente'}) inferiores ao esperado (${expectedPhotoCount}).`,
    }
  }
  if (!Number.isSafeInteger(evSelected) || evSelected < expectedPhotoCount) {
    return {
      ok: false,
      reason: `Arquivos selecionados para upload (${Number.isSafeInteger(evSelected) ? evSelected : 'ausente'}) inconsistentes com ${expectedPhotoCount} foto(s) esperadas.`,
    }
  }
  if (!Number.isSafeInteger(evCompleted) || evCompleted !== expectedPhotoCount || evPending !== 0) {
    return {
      ok: false,
      reason: `Registro cumulativo de fotografias incompleto (${evCompleted}/${expectedPhotoCount} concluídas, ${evPending} pendentes).`,
    }
  }
  // In individual upload mode, Facebook keeps only the latest single file (1) or clears input.files (0)
  // after accepting each upload into the listing preview gallery. Reject batch contradictions (>1).
  if (!Number.isSafeInteger(evCurrentInput) || (evCurrentInput !== 1 && evCurrentInput !== 0)) {
    return {
      ok: false,
      reason: 'O contador atual do input de fotos não corresponde ao upload individual esperado.',
    }
  }
  if (!inputFound || !verified || !uploadCompleted) {
    return {
      ok: false,
      reason: 'Conclusão e verificação do upload das fotografias no Marketplace não confirmadas.',
    }
  }
  return { ok: true, reason: '' }
}

export function evaluateDraftValidationReport(
  report: {
    filledCount: number
    totalCount: number
    imageCount: number
    missing: string[]
    notFoundFields: string[]
    flowIssues: string[]
    advanced: boolean
    published: boolean
    publishAttempted: boolean
    layoutDriftSuspected: boolean
    fields: unknown[]
    selectedGroups: string[]
    selectorConfigVersion?: string
    resultUrl?: string
    diagnostics?: unknown[]
    fieldDiagnostics?: FieldDiagnostics | null
  },
  selectorHealth: SelectorHealthReport,
  rawDraftValidation: unknown,
  expectedPhotoOrContext: number | DraftValidationEvaluationContext = 0,
): DraftValidationVerdict {
  const ctx: DraftValidationEvaluationContext =
    typeof expectedPhotoOrContext === 'number'
      ? { expectedPhotoCount: expectedPhotoOrContext }
      : expectedPhotoOrContext

  const raw = asRecord(rawDraftValidation) ?? {}
  const contract = expectedFormContractForVehicle(ctx.vehicleType)
  const expectedFieldCount = contract.requiredFields.length
  const expectedFieldSet = new Set<CanonicalFormFieldKey>(contract.requiredFields)

  const reasons: string[] = []
  const contradictions: string[] = []

  const reportedMissingCanonical = new Set<CanonicalFormFieldKey>()
  const reportedMissingRaw = [
    ...(Array.isArray(raw.missingFields) ? raw.missingFields.map(String) : []),
    ...report.missing,
    ...report.notFoundFields,
  ]
  for (const label of reportedMissingRaw) {
    const canon = canonicalizeFormField(label)
    if (canon) reportedMissingCanonical.add(canon)
  }

  const fieldEntries = Array.isArray(report.fields) ? report.fields : []
  const seenCanonical = new Set<CanonicalFormFieldKey>()
  const duplicateFields: string[] = []
  const invalidFieldEntries: string[] = []
  const confirmedCanonical = new Set<CanonicalFormFieldKey>()

  if (fieldEntries.length === 0) {
    reasons.push('Relatório detalhado dos campos preenchidos ausente.')
  } else {
    for (const rawEntry of fieldEntries) {
      const entry = asRecord(rawEntry)
      if (!entry) {
        invalidFieldEntries.push('(entrada inválida)')
        continue
      }
      const rawName = entry.key ?? entry.field ?? entry.name
      const canon = canonicalizeFormField(rawName)
      if (!canon) {
        invalidFieldEntries.push(String(rawName || '(vazio)').slice(0, 40))
        continue
      }
      if (seenCanonical.has(canon)) {
        duplicateFields.push(FIELD_LABELS_PT[canon])
        continue
      }
      seenCanonical.add(canon)

      const positiveFlag =
        entry.ok === true || entry.confirmed === true || entry.status === 'filled'
      const negativeFlag =
        entry.ok === false ||
        entry.confirmed === false ||
        entry.notFound === true ||
        entry.status === 'missing' ||
        entry.status === 'failed'

      if (positiveFlag && negativeFlag) {
        contradictions.push(
          `Campo "${FIELD_LABELS_PT[canon]}" com sinal positivo e negativo simultâneo.`,
        )
        continue
      }
      if (positiveFlag && reportedMissingCanonical.has(canon)) {
        contradictions.push(
          `Campo "${FIELD_LABELS_PT[canon]}" marcado como confirmado mas listado como ausente.`,
        )
        continue
      }
      if (positiveFlag && expectedFieldSet.has(canon)) {
        confirmedCanonical.add(canon)
      }
    }
  }

  const missingRequired = contract.requiredFields
    .filter((key) => !confirmedCanonical.has(key))
    .map((key) => FIELD_LABELS_PT[key])

  const missingFields = Array.from(new Set([...reportedMissingRaw, ...missingRequired])).slice(
    0,
    30,
  )

  const fieldsConfirmed = confirmedCanonical.size
  const fieldsTotal = expectedFieldCount

  const unexpectedPublishUrl =
    isPublicationResultUrl(ctx.resultUrl) || isPublicationResultUrl(report.resultUrl)
  if (
    report.published ||
    report.publishAttempted ||
    ctx.unexpectedPublishSignal === true ||
    unexpectedPublishUrl
  ) {
    reasons.push(
      'Sinal inesperado de publicação ou tentativa de publicação durante validação em rascunho.',
    )
  }

  if (duplicateFields.length > 0) {
    reasons.push(
      `Campos duplicados no relatório: ${Array.from(new Set(duplicateFields)).join(', ')}.`,
    )
  }
  if (invalidFieldEntries.length > 0) {
    reasons.push(
      `Entradas de campo inválidas ou desconhecidas: ${invalidFieldEntries.slice(0, 5).join(', ')}.`,
    )
  }
  if (contradictions.length > 0) {
    reasons.push(`Evidências contraditórias: ${contradictions.join(' ')}`)
  }

  // Strict cross-check of totals: reject truncated reports (e.g. 1/1), mismatched totals,
  // or inconsistent filled counts.
  const reportedTotalCount = Number(report.totalCount)
  const reportedFilledCount = Number(report.filledCount)
  const rawFieldsTotal = raw.fieldsTotal !== undefined ? Number(raw.fieldsTotal) : null
  const rawFieldsConfirmed = raw.fieldsConfirmed !== undefined ? Number(raw.fieldsConfirmed) : null

  if (
    fieldEntries.length !== expectedFieldCount ||
    reportedTotalCount !== expectedFieldCount ||
    (rawFieldsTotal !== null && rawFieldsTotal !== expectedFieldCount)
  ) {
    reasons.push(
      `Total de campos inconsistente com o contrato (${reportedTotalCount}/${expectedFieldCount} esperados; entradas=${fieldEntries.length}).`,
    )
  }
  if (
    reportedFilledCount !== fieldsConfirmed ||
    (rawFieldsConfirmed !== null && rawFieldsConfirmed !== fieldsConfirmed)
  ) {
    reasons.push(
      `Contagem de campos confirmados inconsistente (reportado=${reportedFilledCount}, comprovado=${fieldsConfirmed}).`,
    )
  }
  if (fieldsConfirmed < expectedFieldCount) {
    reasons.push(
      `Campos obrigatórios confirmados insuficientes (${fieldsConfirmed}/${expectedFieldCount}).`,
    )
  }
  if (missingFields.length > 0) {
    reasons.push(`Campos pendentes ou não encontrados: ${missingFields.join(', ')}.`)
  }

  // Independent geographical location verification (never accept absence of error alone).
  const locationMissing =
    !confirmedCanonical.has('location') ||
    reportedMissingCanonical.has('location') ||
    missingFields.some((f) => /localiz|location/i.test(f))
  const locationFlowIssue = report.flowIssues.some((issue) => /localiz|location/i.test(issue))
  const rawLocationProof =
    asRecord(raw.locationEvidence) ??
    extractLocationProofFromDiagnostics(ctx.diagnostics ?? report.diagnostics)
  const locationProofEval = evaluateLocationProof(rawLocationProof)
  const locationOk =
    raw.locationOk !== false && !locationMissing && !locationFlowIssue && locationProofEval.ok
  if (!locationOk) {
    reasons.push(
      locationProofEval.reason || 'Localização não foi confirmada como geograficamente válida.',
    )
  }

  // Independent verification of combobox/option fields.
  const allOptionsConfirmed = contract.optionFields.every((key) => confirmedCanonical.has(key))
  const optionsOk =
    raw.optionsOk !== false && report.notFoundFields.length === 0 && allOptionsConfirmed
  if (!optionsOk) {
    reasons.push(
      'Seleção efetiva de todas as opções obrigatórias do formulário não foi comprovada.',
    )
  }

  // Independent verification of dependent vehicle fields (vehicleType -> year -> make -> model).
  const allDependenciesConfirmed = contract.dependencyFields.every((key) =>
    confirmedCanonical.has(key),
  )
  const dependenciesOk = raw.dependenciesOk !== false && allDependenciesConfirmed
  if (!dependenciesOk) {
    reasons.push('Dependência entre tipo de veículo, ano, fabricante e modelo não foi confirmada.')
  }

  // Strict photo selection and upload completion verification (NEVER fallback to 1 photo!).
  const photoEval = evaluatePhotoEvidence(
    asRecord(raw.photoEvidence),
    Number(report.imageCount),
    ctx.expectedPhotoCount,
    confirmedCanonical.has('photos') && !reportedMissingCanonical.has('photos'),
    raw.photosOk,
    ctx.commandPurpose === 'draft_validation'
      ? {
          jobId: ctx.jobId,
          commandUid: ctx.commandUid,
          documentId: ctx.documentId,
        }
      : undefined,
  )
  const photosOk = photoEval.ok
  if (!photosOk) {
    reasons.push(photoEval.reason)
  }

  // Native form validation requires explicit positive confirmation (never default to true on silence).
  const rawFormInvalidCount =
    raw.formInvalidCount !== undefined ? Number(raw.formInvalidCount) : null
  const formInvalidCountBad =
    rawFormInvalidCount !== null &&
    (!Number.isFinite(rawFormInvalidCount) || rawFormInvalidCount > 0)
  // Audience/group failures belong to a separate validation domain. They cannot invalidate a
  // vehicle form whose fields and native validity were positively confirmed.
  const nativeFormValid =
    raw.nativeFormValid === true &&
    fieldsConfirmed === fieldsTotal &&
    report.notFoundFields.length === 0 &&
    !formInvalidCountBad
  if (!nativeFormValid) {
    reasons.push(
      `Validação nativa do formulário não confirmada positivamente (${report.flowIssues.join('; ') || 'sem comprovação positiva de validade nativa'}).`,
    )
  }

  // Decouple three independent checks so verdict flags and failure reasons never contradict:
  // 1) audienceStageControlsOk / groupsStageRecognized (did we genuinely reach & stabilize on step 2?)
  // 2) nativeFormValid (checked independently above)
  // 3) groupsSelectionConfirmed (were all authorized groups selected & confirmed?)
  const groupsExpected = Number(raw.groupsExpected)
  const groupsConfirmed = Number(raw.groupsConfirmed)
  const groupsUnavailable = Array.isArray(raw.groupsUnavailable) ? raw.groupsUnavailable : []
  const audienceStage = asRecord(raw.audienceStage)
  const audienceControlsConfirmed =
    ctx.commandPurpose !== 'draft_validation' ||
    (audienceStage?.state === 'audience_ready' &&
      audienceStage.stable === true &&
      audienceStage.controlsConfirmed === true &&
      Number(audienceStage.stabilityObservations) >= 2)
  const groupsStageContradiction =
    (raw.groupsStageRecognized === true && report.advanced !== true) ||
    (raw.groupsStageRecognized === false && report.advanced === true)
  const groupsStageRecognized =
    !groupsStageContradiction &&
    report.advanced === true &&
    raw.groupsStageRecognized === true &&
    audienceControlsConfirmed

  const authorizedGroups = new Set(
    (ctx.authorizedGroupTargets || []).map(canonicalGroupTarget).filter(Boolean),
  )
  const selectedGroups = new Set(
    (Array.isArray(report.selectedGroups) ? report.selectedGroups : [])
      .map(canonicalGroupTarget)
      .filter(Boolean),
  )
  const reportRecord = report as Record<string, unknown>
  const groupOutcomes = Array.isArray(raw.groupOutcomes)
    ? raw.groupOutcomes
    : Array.isArray(reportRecord.groupOutcomes)
      ? reportRecord.groupOutcomes
      : []
  const confirmedOutcomes = groupOutcomes.filter((item) => {
    const outcome = asRecord(item)
    if (
      !outcome ||
      outcome.status !== 'confirmed' ||
      outcome.identityMatched !== true ||
      outcome.availability !== 'selected'
    ) {
      return false
    }
    const expected = canonicalGroupTarget(outcome.expected)
    if (!authorizedGroups.has(expected)) return false
    if (expected.startsWith('id:')) {
      const expectedId = String(outcome.expectedGroupId || '')
        .trim()
        .toLowerCase()
      const observedId = String(outcome.observedGroupId || '')
        .trim()
        .toLowerCase()
      return expectedId === expected.slice(3) && observedId === expectedId
    }
    const observedName = String(outcome.observedName || '').trim()
    return Boolean(observedName) && canonicalGroupTarget(observedName) === expected
  })
  const confirmedGroupOutcomes = new Set(
    confirmedOutcomes.map((item) => canonicalGroupTarget(asRecord(item)?.expected)).filter(Boolean),
  )
  const authorizedGroupsMatch =
    authorizedGroups.size > 0 &&
    groupOutcomes.length === authorizedGroups.size &&
    selectedGroups.size === authorizedGroups.size &&
    [...authorizedGroups].every((target) => selectedGroups.has(target)) &&
    confirmedGroupOutcomes.size === authorizedGroups.size &&
    [...authorizedGroups].every((target) => confirmedGroupOutcomes.has(target))
  const groupsSelectionConfirmed =
    ctx.commandPurpose !== 'draft_validation' ||
    (authorizedGroupsMatch &&
      Number.isSafeInteger(groupsExpected) &&
      groupsExpected === authorizedGroups.size &&
      Number.isSafeInteger(groupsConfirmed) &&
      groupsConfirmed === authorizedGroups.size &&
      groupsUnavailable.length === 0)

  if (groupsStageContradiction) {
    reasons.push(
      'Contradição entre avanço de etapa (advanced) e reconhecimento da etapa de grupos.',
    )
  } else if (!groupsStageRecognized) {
    reasons.push(
      report.advanced === true && raw.groupsStageRecognized === true && !audienceControlsConfirmed
        ? 'Etapa de grupos aberta, mas estabilidade/controles da audiência não foram positivamente confirmados.'
        : 'Etapa de grupos/audiência (Avançar) não foi positivamente reconhecida.',
    )
  } else if (!groupsSelectionConfirmed) {
    if (authorizedGroups.size === 0) {
      reasons.push(
        'Etapa de grupos reconhecida, mas nenhum grupo autorizado foi configurado para validação.',
      )
    } else {
      const unavailNote = groupsUnavailable.length
        ? `; indisponíveis: ${groupsUnavailable.map(String).slice(0, 5).join(', ')}`
        : ''
      reasons.push(
        `Etapa de grupos reconhecida, mas seleção de grupos incompleta (${confirmedGroupOutcomes.size}/${authorizedGroups.size} confirmados${unavailNote}).`,
      )
    }
  }

  if (report.layoutDriftSuspected || selectorHealth.severe) {
    reasons.push('Sinal de deriva severa de seletores ainda presente.')
  }

  // Strict selector version and build fingerprint binding when validation context is provided.
  const executedVersion = sanitizeVersionToken(report.selectorConfigVersion)
  const healthVersion = sanitizeVersionToken(selectorHealth.configVersion)
  const expectedVersion = sanitizeVersionToken(ctx.expectedSelectorVersion)
  const previousVersion = sanitizeVersionToken(ctx.previousSelectorVersion)
  const workerVersion = sanitizeVersionToken(ctx.workerSelectorConfigVersion)
  const executedFingerprint = sanitizeBuildIdentity({
    buildFingerprint: (report as Record<string, unknown>).buildFingerprint,
  }).buildFingerprint
  const expectedFingerprint = sanitizeBuildIdentity({
    buildFingerprint: ctx.expectedBuildFingerprint,
  }).buildFingerprint
  const workerFingerprint = sanitizeBuildIdentity({
    buildFingerprint: ctx.workerBuildFingerprint,
  }).buildFingerprint

  if (expectedVersion) {
    if (!executedVersion || !parseSelectorVersion(executedVersion)) {
      reasons.push(
        `Versão dos seletores efetivamente executada ausente ou inválida (esperada: ${expectedVersion}).`,
      )
    } else if (executedVersion !== expectedVersion) {
      reasons.push(
        `Versão dos seletores executada (${executedVersion}) diverge da versão autorizada para a validação (${expectedVersion}).`,
      )
    }
    if (healthVersion && executedVersion && healthVersion !== executedVersion) {
      reasons.push(
        `Contradição de versão de seletores entre relatório (${executedVersion}) e telemetria (${healthVersion}).`,
      )
    }
    if (workerVersion && executedVersion && workerVersion !== executedVersion) {
      reasons.push(
        `Divergência entre versão do service worker (${workerVersion}) e do content script (${executedVersion}).`,
      )
    }
  }
  if (workerFingerprint && executedFingerprint && workerFingerprint !== executedFingerprint) {
    reasons.push(
      `Divergência de build entre service worker (${workerFingerprint}) e content script (${executedFingerprint}); recarregue a aba e a extensão.`,
    )
  }
  if (expectedFingerprint && executedFingerprint && expectedFingerprint !== executedFingerprint) {
    reasons.push(
      `Fingerprint da build executada (${executedFingerprint}) diverge da build autorizada (${expectedFingerprint}).`,
    )
  }
  if (
    previousVersion &&
    (!executedVersion ||
      (!isNewerSelectorVersion(executedVersion, previousVersion) &&
        !(ctx.allowRelevantBuildUpgrade === true && executedVersion === expectedVersion)))
  ) {
    reasons.push(
      `Versão executada (${executedVersion || 'ausente'}) não é superior à versão da falha anterior (${previousVersion}).`,
    )
  }

  // Reject contradictory false flag explicitly set on boolean fields
  if (falsyFlag(raw.locationOk) && locationOk) {
    reasons.push('Contradição no estado de localização.')
  }

  // Manufacturer: the structured diagnostic must agree with the field list, and its exact
  // failure (e.g. option absent from the form) leads the reason instead of a generic count.
  const makeDiagnostics = report.fieldDiagnostics?.make ?? null
  if (makeDiagnostics) {
    if (!makeDiagnostics.confirmed && confirmedCanonical.has('make')) {
      reasons.push('Contradição: Fabricante listado como confirmado sem confirmação no controle.')
    }
    const makeReason = makeBlockReason(report.fieldDiagnostics ?? null)
    if (makeReason) reasons.unshift(`Fabricante: ${makeReason}.`)
  }

  return {
    passed: reasons.length === 0,
    fieldsConfirmed,
    fieldsTotal,
    locationOk,
    optionsOk,
    dependenciesOk,
    photosOk,
    nativeFormValid,
    groupsStageRecognized,
    groupsSelectionConfirmed,
    groupsExpected: Number.isSafeInteger(groupsExpected) ? groupsExpected : 0,
    groupsConfirmed: Number.isSafeInteger(groupsConfirmed) ? groupsConfirmed : 0,
    groupsUnavailable: groupsUnavailable.map(String).slice(0, 20),
    audienceStage: audienceStage
      ? {
          state: String(audienceStage.state || '').slice(0, 40),
          stable: audienceStage.stable === true,
          controlsConfirmed: audienceStage.controlsConfirmed === true,
          urlMatched: truthyFlag(audienceStage.urlMatched) ? 1 : 0,
        }
      : null,
    missingFields,
    failureReason: reasons.join(' ').slice(0, 500),
  }
}

export function recordDraftValidationStartedInTx(
  db: DatabaseSync,
  input: {
    organizationId: number
    accountId: number
    jobId: number
    commandUid: string
    previousSelectorVersion: string
    loadedSelectorVersion: string
    extensionVersion: string
    executionEngineVersion?: string
    evidenceContractVersion?: string
    buildFingerprint?: string
    budgetKey?: string
    failureDomain?: string
    allowRelevantBuildUpgrade?: boolean
    expectedPhotoCount?: number
  },
) {
  if (!hasValidationTable(db)) return
  const initialEvidenceObj: Record<string, unknown> = {}
  if (Number.isSafeInteger(input.expectedPhotoCount) && (input.expectedPhotoCount ?? 0) > 0) {
    initialEvidenceObj.expectedPhotoCount = input.expectedPhotoCount
  }
  if (input.allowRelevantBuildUpgrade) {
    initialEvidenceObj.allowRelevantBuildUpgrade = true
  }
  if (input.buildFingerprint) {
    initialEvidenceObj.expectedBuildFingerprint = input.buildFingerprint
  }
  const initialEvidence = JSON.stringify(initialEvidenceObj)
  const cleanBuild = sanitizeBuildIdentity({
    selectorConfigVersion: input.loadedSelectorVersion,
    executionEngineVersion: input.executionEngineVersion,
    evidenceContractVersion: input.evidenceContractVersion,
    buildFingerprint: input.buildFingerprint,
  })
  const budgetKey = input.budgetKey || functionalBuildBudgetKey(cleanBuild)
  if (hasValidationBuildColumns(db)) {
    db.prepare(
      `INSERT INTO selector_recovery_validations
        (organization_id,social_account_id,publication_job_id,command_uid,
         previous_selector_version,loaded_selector_version,extension_version,
         execution_engine_version,evidence_contract_version,build_fingerprint,budget_key,failure_domain,
         status,evidence_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
    ).run(
      input.organizationId,
      input.accountId,
      input.jobId,
      input.commandUid,
      sanitizeVersionToken(input.previousSelectorVersion),
      sanitizeVersionToken(input.loadedSelectorVersion),
      sanitizeVersionToken(input.extensionVersion),
      cleanBuild.executionEngineVersion || '',
      cleanBuild.evidenceContractVersion || '',
      cleanBuild.buildFingerprint || '',
      budgetKey,
      String(input.failureDomain || '').slice(0, 40),
      initialEvidence,
    )
  } else {
    db.prepare(
      `INSERT INTO selector_recovery_validations
        (organization_id,social_account_id,publication_job_id,command_uid,
         previous_selector_version,loaded_selector_version,extension_version,status,evidence_json)
       VALUES (?,?,?,?,?,?,?,'pending',?)`,
    ).run(
      input.organizationId,
      input.accountId,
      input.jobId,
      input.commandUid,
      sanitizeVersionToken(input.previousSelectorVersion),
      sanitizeVersionToken(input.loadedSelectorVersion),
      sanitizeVersionToken(input.extensionVersion),
      initialEvidence,
    )
  }
  recordExecutorValidationResult(db, input.organizationId, input.accountId, {
    status: 'pending',
    selectorConfigVersion: input.loadedSelectorVersion,
    extensionVersion: input.extensionVersion,
    summary: `Validando rascunho do trabalho #${input.jobId} com seletores ${input.loadedSelectorVersion}...`,
  })
}

export function updateDraftValidationExpectedPhotosInTx(
  db: DatabaseSync,
  organizationId: number,
  commandUid: string,
  expectedPhotoCount: number,
) {
  if (!hasValidationTable(db) || !commandUid) return
  if (!Number.isSafeInteger(expectedPhotoCount) || expectedPhotoCount < 1) return
  const row = db
    .prepare(
      `SELECT id, evidence_json evidenceJson
       FROM selector_recovery_validations
       WHERE organization_id=? AND command_uid=? AND status='pending'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(organizationId, commandUid) as { id: number; evidenceJson: string } | undefined
  if (!row) return
  let existing: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.evidenceJson || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>
    }
  } catch {
    existing = {}
  }
  existing.expectedPhotoCount = expectedPhotoCount
  db.prepare(`UPDATE selector_recovery_validations SET evidence_json=? WHERE id=?`).run(
    JSON.stringify(existing).slice(0, 8000),
    row.id,
  )
}

export function readPendingValidationRecord(
  db: DatabaseSync,
  organizationId: number,
  commandUid: string,
): {
  id: number
  previousSelectorVersion: string
  loadedSelectorVersion: string
  status: string
  buildFingerprint?: string
  allowRelevantBuildUpgrade?: boolean
} | null {
  if (!hasValidationTable(db) || !commandUid) return null
  try {
    const withBuild = hasValidationBuildColumns(db)
    const row = db
      .prepare(
        withBuild
          ? `SELECT id, previous_selector_version previousSelectorVersion,
               loaded_selector_version loadedSelectorVersion, status,
               build_fingerprint buildFingerprint, evidence_json evidenceJson
             FROM selector_recovery_validations
             WHERE organization_id=? AND command_uid=?
             ORDER BY id DESC LIMIT 1`
          : `SELECT id, previous_selector_version previousSelectorVersion,
               loaded_selector_version loadedSelectorVersion, status,
               evidence_json evidenceJson
             FROM selector_recovery_validations
             WHERE organization_id=? AND command_uid=?
             ORDER BY id DESC LIMIT 1`,
      )
      .get(organizationId, commandUid) as
      | {
          id: number
          previousSelectorVersion: string
          loadedSelectorVersion: string
          status: string
          buildFingerprint?: string
          evidenceJson?: string
        }
      | undefined
    if (!row) return null
    let allowRelevantBuildUpgrade = false
    try {
      const parsed = JSON.parse(row.evidenceJson || '{}') as Record<string, unknown>
      allowRelevantBuildUpgrade = parsed.allowRelevantBuildUpgrade === true
    } catch {
      allowRelevantBuildUpgrade = false
    }
    return {
      id: row.id,
      previousSelectorVersion: row.previousSelectorVersion,
      loadedSelectorVersion: row.loadedSelectorVersion,
      status: row.status,
      buildFingerprint: row.buildFingerprint || '',
      allowRelevantBuildUpgrade,
    }
  } catch {
    return null
  }
}

export function abortDraftValidationInTx(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  commandUid: string,
  reason: string,
  evidence: Record<string, unknown> = {},
) {
  if (!hasValidationTable(db) || !commandUid) return
  const row = db
    .prepare(
      `SELECT id, loaded_selector_version loadedSelectorVersion, extension_version extensionVersion,
          evidence_json evidenceJson
       FROM selector_recovery_validations
       WHERE organization_id=? AND command_uid=? AND status='pending'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(organizationId, commandUid) as
    | {
        id: number
        loadedSelectorVersion: string
        extensionVersion: string
        evidenceJson: string
      }
    | undefined
  if (!row) return
  const evidenceJson = validationEvidenceJson(evidence, parseEvidenceRecord(row.evidenceJson), {
    status: 'aborted',
    failureReason: reason.slice(0, 500),
  })
  db.prepare(
    `UPDATE selector_recovery_validations
     SET status='aborted',failure_reason=?,evidence_json=?,completed_at=CURRENT_TIMESTAMP
     WHERE id=?`,
  ).run(reason.slice(0, 500), evidenceJson, row.id)
  recordExecutorValidationResult(db, organizationId, accountId, {
    status: 'aborted',
    selectorConfigVersion: row.loadedSelectorVersion,
    extensionVersion: row.extensionVersion,
    summary: `Validação abortada: ${reason}`.slice(0, 300),
  })
}

export function completeDraftValidationInTx(
  db: DatabaseSync,
  input: {
    organizationId: number
    accountId: number
    jobId: number
    commandUid: string
    leaseToken: string
    loadedSelectorVersion: string
    extensionVersion: string
    verdict: DraftValidationVerdict
    report: Record<string, unknown>
    preValidationStatus: 'pending' | 'awaiting_confirmation'
    expectedPolicyRevision?: number
    publicationDuplicateRisk?: (
      organizationId: number,
      vehicleId: number,
      excludeJobId?: number,
    ) => (Record<string, unknown> & { message: string }) | null
    recordJobEvent: (
      organizationId: number,
      jobId: number,
      eventType: string,
      createdBy?: number | null,
      details?: Record<string, unknown>,
    ) => void
  },
): {
  passed: boolean
  aborted?: boolean
  nextJobStatus: 'pending' | 'awaiting_confirmation'
  recoveredJobIds: number[]
  circuitBreakerClosed: boolean
  summary: string
} {
  const cleanSelectorVersion = sanitizeVersionToken(input.loadedSelectorVersion)
  const cleanExtVersion = sanitizeVersionToken(input.extensionVersion)

  // Re-check live administrative pause / policy state inside the write transaction before
  // ever approving or requeuing: a manual pause or policy change applied mid-validation
  // MUST abort recovery and remain strictly intact.
  if (input.verdict.passed) {
    const acc = db
      .prepare(
        `SELECT a.automation_paused paused, a.automation_pause_source pauseSource,
          a.automation_pause_reason pauseReason, a.status, COALESCE(u.active, 0) ownerActive,
          COALESCE(ap.mode,'disabled') mode
         FROM social_accounts a
         LEFT JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(input.accountId, input.organizationId) as
      | {
          paused: number
          pauseSource?: string
          pauseReason?: string
          status?: string
          ownerActive?: number
          mode?: string
        }
      | undefined
    const policyRow = db
      .prepare(
        'SELECT central_managed managed, enabled, revision FROM autonomy_policies WHERE organization_id=?',
      )
      .get(input.organizationId) as
      { managed?: number; enabled?: number; revision?: number } | undefined

    const manualPauseApplied = Boolean(
      acc && acc.paused !== 0 && !isSelectorCircuitBreakerPause(acc),
    )
    const policyDisabled = Boolean(
      policyRow && (policyRow.managed !== 1 || policyRow.enabled !== 1),
    )
    const policyRevisionChanged = Boolean(
      typeof input.expectedPolicyRevision === 'number' &&
      policyRow &&
      policyRow.revision !== input.expectedPolicyRevision,
    )
    const accountUnavailable = Boolean(!acc || acc.status !== 'connected' || acc.ownerActive !== 1)
    const modeDisabled = Boolean(acc && !['supervised', 'full'].includes(String(acc.mode || '')))

    if (
      accountUnavailable ||
      manualPauseApplied ||
      policyDisabled ||
      policyRevisionChanged ||
      modeDisabled
    ) {
      const abortReason = manualPauseApplied
        ? 'admin_manual_pause_during_validation'
        : policyDisabled
          ? 'central_policy_disabled_during_validation'
          : policyRevisionChanged
            ? 'policy_revision_changed_during_validation'
            : accountUnavailable
              ? 'profile_unavailable_during_validation'
              : 'profile_mode_changed_during_validation'
      const restoreStatus: 'pending' | 'awaiting_confirmation' =
        input.preValidationStatus === 'pending' ? 'pending' : 'awaiting_confirmation'
      abortDraftValidationInTx(
        db,
        input.organizationId,
        input.accountId,
        input.commandUid,
        abortReason,
      )
      if (hasRecoveryColumns(db)) {
        db.prepare(
          `UPDATE publication_jobs
           SET status=?,started_at=NULL,
               last_lease_token=COALESCE(lease_token,last_lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               execution_stage='',execution_stage_updated_at=NULL,
               recovery_state='validation_aborted',last_recovery_at=CURRENT_TIMESTAMP,
               updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=?`,
        ).run(restoreStatus, input.jobId, input.organizationId)
      } else {
        db.prepare(
          `UPDATE publication_jobs
           SET status=?,started_at=NULL,
               last_lease_token=COALESCE(lease_token,last_lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=?`,
        ).run(restoreStatus, input.jobId, input.organizationId)
      }
      input.recordJobEvent(input.organizationId, input.jobId, 'selector_recovery_aborted', null, {
        commandUid: input.commandUid,
        reason: abortReason,
        preservedStatus: restoreStatus,
      })
      return {
        passed: false,
        aborted: true,
        nextJobStatus: restoreStatus,
        recoveredJobIds: [],
        circuitBreakerClosed: false,
        summary: `Recuperação abortada (${abortReason}); pausa administrativa ou política vigente preservada.`,
      }
    }
  }

  const summary = input.verdict.passed
    ? `Validação aprovada (${input.verdict.fieldsConfirmed}/${input.verdict.fieldsTotal} campos, localização, fotos e etapa de grupos OK em ${cleanSelectorVersion || 'nova versão'}).`
    : `Validação falhou (${input.verdict.fieldsConfirmed}/${input.verdict.fieldsTotal}): ${input.verdict.failureReason}`

  if (hasValidationTable(db)) {
    const existing = db
      .prepare(
        `SELECT id,evidence_json evidenceJson FROM selector_recovery_validations
         WHERE organization_id=? AND command_uid=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(input.organizationId, input.commandUid) as
      { id: number; evidenceJson: string } | undefined
    if (existing) {
      db.prepare(
        `UPDATE selector_recovery_validations
         SET status=?,loaded_selector_version=CASE WHEN ?!=0 AND ?!='' THEN ? ELSE loaded_selector_version END,
             extension_version=CASE WHEN ?!='' THEN ? ELSE extension_version END,
             fields_confirmed=?,fields_total=?,location_ok=?,options_ok=?,dependencies_ok=?,
             photos_ok=?,native_form_valid=?,groups_stage_recognized=?,missing_fields=?,
             failure_reason=?,evidence_json=?,completed_at=CURRENT_TIMESTAMP
         WHERE id=?`,
      ).run(
        input.verdict.passed ? 'passed' : 'failed',
        input.verdict.passed ? 1 : 0,
        cleanSelectorVersion,
        cleanSelectorVersion,
        cleanExtVersion,
        cleanExtVersion,
        input.verdict.fieldsConfirmed,
        input.verdict.fieldsTotal,
        input.verdict.locationOk ? 1 : 0,
        input.verdict.optionsOk ? 1 : 0,
        input.verdict.dependenciesOk ? 1 : 0,
        input.verdict.photosOk ? 1 : 0,
        input.verdict.nativeFormValid ? 1 : 0,
        input.verdict.groupsStageRecognized ? 1 : 0,
        JSON.stringify(input.verdict.missingFields),
        input.verdict.failureReason,
        validationEvidenceJson(input.report, parseEvidenceRecord(existing.evidenceJson), {
          status: input.verdict.passed ? 'passed' : 'failed',
          failureReason: input.verdict.failureReason,
          fieldsConfirmed: input.verdict.fieldsConfirmed,
          fieldsTotal: input.verdict.fieldsTotal,
          locationOk: input.verdict.locationOk,
          optionsOk: input.verdict.optionsOk,
          dependenciesOk: input.verdict.dependenciesOk,
          photosOk: input.verdict.photosOk,
          nativeFormValid: input.verdict.nativeFormValid,
          groupsStageRecognized: input.verdict.groupsStageRecognized,
        }),
        existing.id,
      )
    }
  }

  recordExecutorValidationResult(db, input.organizationId, input.accountId, {
    status: input.verdict.passed ? 'passed' : 'failed',
    selectorConfigVersion: cleanSelectorVersion,
    extensionVersion: cleanExtVersion,
    summary,
  })

  if (input.verdict.passed) {
    let circuitBreakerClosed = false
    const acc = db
      .prepare(
        `SELECT automation_paused paused, automation_pause_source pauseSource,
          automation_pause_reason pauseReason
         FROM social_accounts WHERE id=? AND organization_id=?`,
      )
      .get(input.accountId, input.organizationId) as
      { paused: number; pauseSource?: string; pauseReason?: string } | undefined
    if (acc && isSelectorCircuitBreakerPause(acc)) {
      closeSelectorCircuitBreaker(db, input.organizationId, input.accountId)
      circuitBreakerClosed = true
      input.recordJobEvent(
        input.organizationId,
        input.jobId,
        'selector_circuit_breaker_closed',
        null,
        {
          accountId: input.accountId,
          selectorConfigVersion: cleanSelectorVersion,
          commandUid: input.commandUid,
          fieldsConfirmed: input.verdict.fieldsConfirmed,
          fieldsTotal: input.verdict.fieldsTotal,
        },
      )
    }

    // Requeue the validated job cleanly back to pending (zero real publication happened).
    if (hasRecoveryColumns(db)) {
      db.prepare(
        `UPDATE publication_jobs
         SET status='pending',error_code=NULL,scheduled_at=NULL,started_at=NULL,filled_at=NULL,
             fill_report=?,extension_version=?,selector_config_version=?,
             last_lease_token=COALESCE(lease_token,last_lease_token),
             lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
             execution_stage='',execution_stage_updated_at=NULL,
             recovery_state='validated_recovered',last_recovery_at=CURRENT_TIMESTAMP,
             last_recovery_selector_version=?,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(
        JSON.stringify(input.report),
        cleanExtVersion.slice(0, 30),
        cleanSelectorVersion,
        cleanSelectorVersion,
        input.jobId,
        input.organizationId,
      )
    } else {
      db.prepare(
        `UPDATE publication_jobs
         SET status='pending',error_code=NULL,scheduled_at=NULL,started_at=NULL,filled_at=NULL,
             fill_report=?,extension_version=?,
             last_lease_token=COALESCE(lease_token,last_lease_token),
             lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(
        JSON.stringify(input.report),
        cleanExtVersion.slice(0, 30),
        input.jobId,
        input.organizationId,
      )
    }

    const recoveredJobIds = [input.jobId]

    // Also recover any other awaiting_confirmation jobs on this exact profile whose full history
    // proves safe pre-publish selector failure on an older selector version.
    const otherReviews = db
      .prepare(
        `SELECT j.id, j.vehicle_id vehicleId, v.status vehicleStatus, v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='awaiting_confirmation'
           AND j.id<>? AND j.paused=0 AND j.extension_visible=1`,
      )
      .all(input.organizationId, input.accountId, input.jobId) as Array<{
      id: number
      vehicleId: number
      vehicleStatus: string
      soldAt: string | null
    }>
    for (const other of otherReviews) {
      if (other.vehicleStatus === 'Vendido' || other.soldAt !== null) continue
      if (input.publicationDuplicateRisk?.(input.organizationId, other.vehicleId, other.id))
        continue
      const assessment = classifyJobReconciliation(db, input.organizationId, other.id)
      if (
        !assessment ||
        !assessment.safeForSelectorRecovery ||
        !assessment.failedSelectorVersion ||
        !isNewerSelectorVersion(cleanSelectorVersion, assessment.failedSelectorVersion)
      ) {
        continue
      }
      if (hasRecoveryColumns(db)) {
        db.prepare(
          `UPDATE publication_jobs
           SET status='pending',error_code=NULL,scheduled_at=NULL,started_at=NULL,filled_at=NULL,
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               recovery_state='validated_recovered',last_recovery_at=CURRENT_TIMESTAMP,
               last_recovery_selector_version=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='awaiting_confirmation'`,
        ).run(cleanSelectorVersion, other.id, input.organizationId)
      } else {
        db.prepare(
          `UPDATE publication_jobs
           SET status='pending',error_code=NULL,scheduled_at=NULL,started_at=NULL,filled_at=NULL,
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='awaiting_confirmation'`,
        ).run(other.id, input.organizationId)
      }
      input.recordJobEvent(input.organizationId, other.id, 'selector_recovery_requeued', null, {
        validatedByJobId: input.jobId,
        previousSelectorVersion: assessment.failedSelectorVersion,
        loadedSelectorVersion: cleanSelectorVersion,
        classification: assessment.classification,
      })
      recoveredJobIds.push(other.id)
    }

    input.recordJobEvent(input.organizationId, input.jobId, 'selector_recovery_validated', null, {
      commandUid: input.commandUid,
      selectorConfigVersion: cleanSelectorVersion,
      extensionVersion: cleanExtVersion,
      fieldsConfirmed: input.verdict.fieldsConfirmed,
      fieldsTotal: input.verdict.fieldsTotal,
      locationOk: input.verdict.locationOk,
      photosOk: input.verdict.photosOk,
      groupsStageRecognized: input.verdict.groupsStageRecognized,
      circuitBreakerClosed,
      recoveredJobIds,
    })

    return {
      passed: true,
      nextJobStatus: 'pending',
      recoveredJobIds,
      circuitBreakerClosed,
      summary,
    }
  }

  // Validation failed: preserve protective pause/block and original failed selector baseline
  // while tracking bounded recovery attempts per candidate selector version.
  const nextJobStatus: 'pending' | 'awaiting_confirmation' =
    input.preValidationStatus === 'pending' ? 'pending' : 'awaiting_confirmation'

  if (hasRecoveryColumns(db)) {
    db.prepare(
      `UPDATE publication_jobs
       SET status=?,extension_version=?,
           last_lease_token=COALESCE(lease_token,last_lease_token),
           lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
           execution_stage='',execution_stage_updated_at=NULL,
           recovery_state='validation_failed',recovery_attempts=COALESCE(recovery_attempts,0)+1,
           last_recovery_at=CURRENT_TIMESTAMP,last_recovery_selector_version=?,
           updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=?`,
    ).run(
      nextJobStatus,
      cleanExtVersion.slice(0, 30),
      cleanSelectorVersion,
      input.jobId,
      input.organizationId,
    )
  } else {
    db.prepare(
      `UPDATE publication_jobs
       SET status=?,extension_version=?,
           last_lease_token=COALESCE(lease_token,last_lease_token),
           lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=?`,
    ).run(nextJobStatus, cleanExtVersion.slice(0, 30), input.jobId, input.organizationId)
  }

  input.recordJobEvent(input.organizationId, input.jobId, 'selector_recovery_failed', null, {
    commandUid: input.commandUid,
    selectorConfigVersion: cleanSelectorVersion,
    extensionVersion: cleanExtVersion,
    fieldsConfirmed: input.verdict.fieldsConfirmed,
    fieldsTotal: input.verdict.fieldsTotal,
    missingFields: input.verdict.missingFields,
    failureReason: input.verdict.failureReason,
  })

  return {
    passed: false,
    nextJobStatus,
    recoveredJobIds: [],
    circuitBreakerClosed: false,
    summary,
  }
}

export function latestValidationForAccount(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
): LatestValidationRecord | null {
  if (!hasValidationTable(db)) return null
  try {
    const withBuild = hasValidationBuildColumns(db)
    const row = db
      .prepare(
        withBuild
          ? `SELECT id, publication_job_id jobId, command_uid commandUid,
              previous_selector_version previousSelectorVersion,
              loaded_selector_version loadedSelectorVersion,
              extension_version extensionVersion,
              execution_engine_version executionEngineVersion,
              evidence_contract_version evidenceContractVersion,
              build_fingerprint buildFingerprint,
              budget_key budgetKey,
              status,
              fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
              location_ok locationOk, options_ok optionsOk, dependencies_ok dependenciesOk,
              photos_ok photosOk, native_form_valid nativeFormValid,
              groups_stage_recognized groupsStageRecognized,
              missing_fields missingFields, failure_reason failureReason,
              started_at startedAt, completed_at completedAt
             FROM selector_recovery_validations
             WHERE organization_id=? AND social_account_id=?
             ORDER BY id DESC LIMIT 1`
          : `SELECT id, publication_job_id jobId, command_uid commandUid,
              previous_selector_version previousSelectorVersion,
              loaded_selector_version loadedSelectorVersion,
              extension_version extensionVersion, status,
              fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
              location_ok locationOk, options_ok optionsOk, dependencies_ok dependenciesOk,
              photos_ok photosOk, native_form_valid nativeFormValid,
              groups_stage_recognized groupsStageRecognized,
              missing_fields missingFields, failure_reason failureReason,
              started_at startedAt, completed_at completedAt
             FROM selector_recovery_validations
             WHERE organization_id=? AND social_account_id=?
             ORDER BY id DESC LIMIT 1`,
      )
      .get(organizationId, accountId) as
      | {
          id: number
          jobId: number | null
          commandUid: string
          previousSelectorVersion: string
          loadedSelectorVersion: string
          extensionVersion: string
          executionEngineVersion?: string
          evidenceContractVersion?: string
          buildFingerprint?: string
          budgetKey?: string
          status: string
          fieldsConfirmed: number
          fieldsTotal: number
          locationOk: number
          optionsOk: number
          dependenciesOk: number
          photosOk: number
          nativeFormValid: number
          groupsStageRecognized: number
          missingFields: string
          failureReason: string
          startedAt: string
          completedAt: string | null
        }
      | undefined
    if (!row) return null
    let missingFields: string[] = []
    try {
      const parsed = JSON.parse(row.missingFields || '[]')
      if (Array.isArray(parsed)) missingFields = parsed.map(String)
    } catch {
      missingFields = []
    }
    return {
      id: row.id,
      jobId: row.jobId,
      commandUid: row.commandUid,
      previousSelectorVersion: row.previousSelectorVersion,
      loadedSelectorVersion: row.loadedSelectorVersion,
      extensionVersion: row.extensionVersion,
      executionEngineVersion: row.executionEngineVersion || '',
      evidenceContractVersion: row.evidenceContractVersion || '',
      buildFingerprint: row.buildFingerprint || '',
      budgetKey: row.budgetKey || '',
      status: row.status,
      fieldsConfirmed: row.fieldsConfirmed,
      fieldsTotal: row.fieldsTotal,
      locationOk: Boolean(row.locationOk),
      optionsOk: Boolean(row.optionsOk),
      dependenciesOk: Boolean(row.dependenciesOk),
      photosOk: Boolean(row.photosOk),
      nativeFormValid: Boolean(row.nativeFormValid),
      groupsStageRecognized: Boolean(row.groupsStageRecognized),
      missingFields,
      failureReason: row.failureReason,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
    }
  } catch {
    return null
  }
}

export type HistoricalFillSummary = {
  jobId: number
  filledCount: number
  totalCount: number
  selectorConfigVersion: string
  missing: string[]
  blockReason: string
  quality: ReturnType<typeof fillQualityRates>
  updatedAt: string | null
}

// The job's stored fill report (the historical execution), kept apart from the latest
// recovery validation so the panel never mixes the two.
export function historicalFillReportForJob(
  db: DatabaseSync,
  organizationId: number,
  jobId: number | null | undefined,
): HistoricalFillSummary | null {
  if (!jobId) return null
  try {
    const row = db
      .prepare(
        `SELECT fill_report fillReport, updated_at updatedAt
         FROM publication_jobs WHERE id=? AND organization_id=?`,
      )
      .get(jobId, organizationId) as { fillReport: string; updatedAt: string | null } | undefined
    if (!row?.fillReport) return null
    const parsed = asRecord(JSON.parse(row.fillReport))
    if (!parsed) return null
    const fieldDiagnostics = sanitizeFieldDiagnostics(parsed.fieldDiagnostics)
    const missing = Array.isArray(parsed.missing)
      ? parsed.missing.map((item) => String(item).slice(0, 40)).slice(0, 8)
      : []
    return {
      jobId,
      filledCount: Math.max(0, Number(parsed.filledCount) || 0),
      totalCount: Math.max(0, Number(parsed.totalCount) || 0),
      selectorConfigVersion: sanitizeVersionToken(parsed.selectorConfigVersion) || '',
      missing,
      blockReason:
        makeBlockReason(fieldDiagnostics) ||
        (missing.length ? `Campos não confirmados: ${missing.join(', ')}` : ''),
      quality: fillQualityRates(sanitizeFillQuality(parsed.fillQuality)),
      updatedAt: row.updatedAt,
    }
  } catch {
    return null
  }
}

export function summarizeProfileRecoveryState(
  db: DatabaseSync,
  organizationId: number,
  account: {
    id: number
    paused: number
    pauseSource?: string | null
    pauseReason?: string | null
    pauseSelectorVersion?: string | null
    mode: string
  },
  loadedSelectorVersion: string,
  now = Date.now(),
  loadedBuild?: Partial<ExtensionBuildIdentity> | null,
) {
  const compiledSelectorVersion = getCompiledSelectorConfigVersion()
  const expectedBuild = getExpectedExtensionBuildIdentity()
  const cleanLoadedBuild = sanitizeBuildIdentity({
    ...loadedBuild,
    selectorConfigVersion: loadedSelectorVersion || loadedBuild?.selectorConfigVersion,
  })
  const budgetKey = functionalBuildBudgetKey(cleanLoadedBuild)
  const pauseOrigin = classifyPauseOrigin(account)
  const selectorVersionOutdated = Boolean(
    compiledSelectorVersion &&
    (!loadedSelectorVersion ||
      isNewerSelectorVersion(compiledSelectorVersion, loadedSelectorVersion)),
  )
  const buildFingerprintOutdated = Boolean(
    expectedBuild?.buildFingerprint &&
    cleanLoadedBuild.buildFingerprint &&
    expectedBuild.buildFingerprint !== cleanLoadedBuild.buildFingerprint,
  )
  const lastValidation = latestValidationForAccount(db, organizationId, account.id)
  const historicalFillFor = (jobId: number | null | undefined) =>
    historicalFillReportForJob(db, organizationId, jobId ?? lastValidation?.jobId ?? null)
  const activeValidationCmd = (() => {
    try {
      return db
        .prepare(
          `SELECT command_uid commandUid, publication_job_id jobId, delivery_state deliveryState,
            selector_config_version selectorConfigVersion, started_at startedAt
           FROM central_execution_commands
           WHERE organization_id=? AND social_account_id=? AND command_purpose='draft_validation'
             AND delivery_state IN ('issued','delivered','acknowledged','started')
           ORDER BY id DESC LIMIT 1`,
        )
        .get(organizationId, account.id) as
        | {
            commandUid: string
            jobId: number
            deliveryState: string
            selectorConfigVersion: string
            startedAt: string | null
          }
        | undefined
    } catch {
      return undefined
    }
  })()

  if (activeValidationCmd) {
    return {
      state: 'validating' as const,
      reason: `Validação controlada em rascunho em andamento para trabalho #${activeValidationCmd.jobId} (seletores ${activeValidationCmd.selectorConfigVersion || loadedSelectorVersion || 'novos'}).`,
      attempts: validationBudgetForVersion(
        db,
        organizationId,
        account.id,
        loadedSelectorVersion,
        now,
        budgetKey,
      ).attempts,
      maxAttempts: MAX_VALIDATION_ATTEMPTS_PER_VERSION,
      previousSelectorVersion: lastValidation?.previousSelectorVersion || null,
      loadedSelectorVersion: loadedSelectorVersion || null,
      compiledSelectorVersion: compiledSelectorVersion || null,
      selectorVersionOutdated,
      buildFingerprintOutdated,
      budgetKey: budgetKey || null,
      pauseOrigin,
      nextEligibleAt: null,
      blockingJobId: activeValidationCmd.jobId,
      classification: null,
      lastValidation,
      historicalFill: historicalFillFor(activeValidationCmd.jobId),
    }
  }

  const decision = evaluateSelectorRecoveryCandidate(
    db,
    organizationId,
    account,
    loadedSelectorVersion,
    {
      quarantinedJobIds: new Set<number>(),
      publicationDuplicateRisk: () => null,
      now,
      loadedBuild: cleanLoadedBuild,
      expectedBuild,
    },
  )

  if (decision.eligible) {
    return {
      state: 'validation_pending' as const,
      reason: decision.reason,
      attempts: decision.attemptsSoFar,
      maxAttempts: MAX_VALIDATION_ATTEMPTS_PER_VERSION,
      previousSelectorVersion: decision.previousSelectorVersion,
      loadedSelectorVersion: decision.loadedSelectorVersion,
      compiledSelectorVersion: compiledSelectorVersion || null,
      selectorVersionOutdated,
      buildFingerprintOutdated,
      budgetKey: budgetKey || null,
      pauseOrigin,
      nextEligibleAt: null,
      blockingJobId: decision.jobId,
      classification: decision.trigger,
      lastValidation,
      historicalFill: historicalFillFor(decision.jobId),
    }
  }

  const recoveredRecently =
    decision.state === 'idle' && lastValidation?.status === 'passed' ? ('recovered' as const) : null

  return {
    state: recoveredRecently || decision.state,
    reason: recoveredRecently
      ? `Recuperado automaticamente após validação em rascunho (${lastValidation!.fieldsConfirmed}/${lastValidation!.fieldsTotal} campos em ${lastValidation!.loadedSelectorVersion}).`
      : decision.reason,
    attempts: decision.attemptsSoFar,
    maxAttempts: MAX_VALIDATION_ATTEMPTS_PER_VERSION,
    previousSelectorVersion: decision.previousSelectorVersion,
    loadedSelectorVersion: decision.loadedSelectorVersion,
    compiledSelectorVersion: compiledSelectorVersion || null,
    selectorVersionOutdated,
    buildFingerprintOutdated,
    budgetKey: budgetKey || null,
    pauseOrigin,
    nextEligibleAt: decision.nextEligibleAt,
    blockingJobId: decision.blockingJobId,
    classification: decision.classification,
    lastValidation,
    historicalFill: historicalFillFor(decision.blockingJobId),
  }
}
