import type { DatabaseSync } from 'node:sqlite'
import { truncateUtf8String, utf8ByteLength } from '../lib/bounded-json.ts'
import {
  classifyJobReconciliation,
  competingVehicleExecution,
  conflictingVehicleRecoveryJob,
  fullHistoryPublicationMayExist,
  isPublicationResultUrl,
  vehicleRecoveryConflict,
  type JobReconciliationAssessment,
} from './execution-reconciliation.ts'
import { selectedPublicationPhotoIds } from './photo-curation.ts'
import { openResultConflict } from './result-conflicts.ts'
import { publicationDuplicateRisk } from './publication-policy.ts'
import {
  closeSelectorCircuitBreaker,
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
  audienceTargetKey,
  canonicalGroupTarget,
  groupOutcomeIdentityMethod,
  hasNewAudienceObservation,
  matchesAuthorizedAudience,
  readJobAudiencePlan,
  verifiedGroupOutcomeTargets,
  type AudiencePlan,
} from './audience-plan.ts'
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

type JobRecoveryDecision =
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
        | 'waiting_vehicle'
        | 'validation_backoff'
        | 'validation_exhausted'
        | 'audience_blocked'
        | 'no_validation_job'
      previousSelectorVersion: string | null
      loadedSelectorVersion: string | null
      attemptsSoFar: number
      preStartAborts?: number
      nextEligibleAt: string | null
      blockingJobId: number | null
      classification: string | null
      reason: string
      budgetKey?: string
      buildRelevance?: string
      failureDomain?: FailureDomain
      recoveryBlockCode?: string
      conflictingJobId?: number
    }

export type SelectorRecoveryDecision = JobRecoveryDecision & {
  jobDecisions?: ReadonlyMap<number, JobRecoveryDecision>
}

export type AudienceOutcomesSummary = {
  expected: number
  confirmed: number
  countsByStatus: Record<string, number>
  countsByAvailability: Record<string, number>
  countsByPermission: Record<string, number>
  countsByFailureReason: Record<string, number>
  observedDomSummary: Record<string, unknown> | null
}

export type DraftValidationVerdict = {
  passed: boolean
  audienceOnlyFailure?: boolean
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
    hasGroupControls?: number
    buttonState?: number
    transitionPending?: boolean
  } | null
  audienceSummary?: AudienceOutcomesSummary
  failureDomain?: FailureDomain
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
  marketplaceOnlyAuthorized?: boolean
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
  failureDomain?: string
  planningFailureDomain?: string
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

export const VALIDATION_EVIDENCE_MAX_BYTES = 16_384

const VALIDATION_EVIDENCE_KEYS = [
  'fields',
  'missing',
  'notFoundFields',
  'filledCount',
  'totalCount',
  'imageCount',
  'fieldDiagnostics',
  'fillQuality',
  'fieldTimings',
  'selectorHealth',
  'photoEvidence',
  'diagnostics',
  'draftValidation',
  'rawDraftValidation',
  'groupOutcomes',
  'groupOutcomesMissing',
  'groupsExpected',
  'groupsConfirmed',
  'groupsUnavailable',
  'selectedGroups',
  'missingGroups',
  'audienceObservationSummary',
  'flowIssues',
  'advanced',
  'published',
  'publishAttempted',
  'publishNotClicked',
  'publishPhase',
  'publishGate',
  'executionStage',
  'terminalStage',
  'unexpectedPublishSignal',
  'resultUrl',
  'layoutDriftSuspected',
  'selectorConfigVersion',
  'executionEngineVersion',
  'evidenceContractVersion',
  'buildFingerprint',
  'buildCommit',
  'extensionVersion',
  'pageLocale',
  'executionIdentity',
  'reservationState',
  'audiencePlan',
  'clickDispatched',
  'confirmationStatus',
  'externalConfirmationOrigin',
] as const

export function parseEvidenceRecord(value: unknown): Record<string, unknown> {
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

export function sanitizeAudienceScanStopReason(value: unknown) {
  return typeof value === 'string' &&
    [
      'visible_loading',
      'scroll_stalled',
      'time_limit',
      'scroll_limit',
      'execution_cancelled',
      'no_controls',
    ].includes(value)
    ? value
    : ''
}

export function summarizeAudienceOutcomes(
  outcomes: unknown[],
  expectedCount: number,
  confirmedCount: number,
  observedDomSummary: Record<string, unknown> | null = null,
): AudienceOutcomesSummary {
  const countsByStatus: Record<string, number> = Object.create(null)
  const countsByAvailability: Record<string, number> = Object.create(null)
  const countsByPermission: Record<string, number> = Object.create(null)
  const countsByFailureReason: Record<string, number> = Object.create(null)
  let matchedByIdCount = 0
  let matchedByNameCount = 0
  for (const raw of outcomes) {
    const item = asRecord(raw)
    if (!item) continue
    const status = String(item.status || 'unknown').slice(0, 40)
    if (
      status === 'confirmed' &&
      item.permission === 'allowed' &&
      item.availability === 'selected'
    ) {
      const method = groupOutcomeIdentityMethod(item)
      if (method === 'id') matchedByIdCount++
      if (method === 'exact_name') matchedByNameCount++
    }
    const availability = String(item.availability || 'unknown').slice(0, 40)
    const permission = String(item.permission || 'unknown').slice(0, 40)
    const failureReason = String(item.failureReason || '').slice(0, 60)
    countsByStatus[status] = (countsByStatus[status] || 0) + 1
    countsByAvailability[availability] = (countsByAvailability[availability] || 0) + 1
    countsByPermission[permission] = (countsByPermission[permission] || 0) + 1
    if (failureReason) {
      countsByFailureReason[failureReason] = (countsByFailureReason[failureReason] || 0) + 1
    }
  }
  return {
    expected: Math.max(0, expectedCount),
    confirmed: Math.max(0, confirmedCount),
    countsByStatus,
    countsByAvailability,
    countsByPermission,
    countsByFailureReason,
    observedDomSummary: observedDomSummary
      ? {
          ...Object.fromEntries(
            [
              'visibleCheckboxCount',
              'scrollSteps',
              'visibleWithoutIdCount',
              'ambiguousCount',
              'restrictedCount',
              'notFoundCount',
              'incompleteCount',
            ].flatMap((key) =>
              Number.isSafeInteger(observedDomSummary[key]) ? [[key, observedDomSummary[key]]] : [],
            ),
          ),
          scrollerFound: observedDomSummary.scrollerFound === true,
          ...(sanitizeAudienceScanStopReason(observedDomSummary.discoveryStopReason)
            ? {
                discoveryStopReason: sanitizeAudienceScanStopReason(
                  observedDomSummary.discoveryStopReason,
                ),
              }
            : {}),
          ...(typeof observedDomSummary.discoveryComplete === 'boolean'
            ? { discoveryComplete: observedDomSummary.discoveryComplete }
            : {}),
          matchedByIdCount,
          matchedByNameCount,
          ...(Number.isSafeInteger(observedDomSummary.matchedByIdCount) &&
          observedDomSummary.matchedByIdCount !== matchedByIdCount
            ? { executorReportedMatchedByIdCount: observedDomSummary.matchedByIdCount }
            : {}),
        }
      : null,
  }
}

function compactPhotoEvidenceForEnvelope(raw: unknown): Record<string, unknown> | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const binding = asRecord(rec.executionBinding)
  return {
    ...(Number.isFinite(Number(rec.expectedCount))
      ? { expectedCount: Number(rec.expectedCount) }
      : {}),
    ...(Number.isFinite(Number(rec.selectedCount))
      ? { selectedCount: Number(rec.selectedCount) }
      : {}),
    ...(rec.acceptedCount === null ? { acceptedCount: null } : {}),
    ...(Number.isFinite(rec.acceptedCount) ? { acceptedCount: Number(rec.acceptedCount) } : {}),
    ...(Number.isFinite(Number(rec.cumulativeSelectedCount))
      ? { cumulativeSelectedCount: Number(rec.cumulativeSelectedCount) }
      : {}),
    ...(Number.isFinite(Number(rec.cumulativeAcceptedCount))
      ? { cumulativeAcceptedCount: Number(rec.cumulativeAcceptedCount) }
      : {}),
    ...(Number.isFinite(Number(rec.completedImageCount))
      ? { completedImageCount: Number(rec.completedImageCount) }
      : {}),
    ...(Number.isFinite(Number(rec.pendingImageCount))
      ? { pendingImageCount: Number(rec.pendingImageCount) }
      : {}),
    ...(Number.isFinite(Number(rec.currentInputFileCount))
      ? { currentInputFileCount: Number(rec.currentInputFileCount) }
      : {}),
    ...(typeof rec.inputFound === 'boolean' ? { inputFound: rec.inputFound } : {}),
    ...(typeof rec.verified === 'boolean' ? { verified: rec.verified } : {}),
    ...(typeof rec.uploadCompleted === 'boolean' ? { uploadCompleted: rec.uploadCompleted } : {}),
    ...(rec.uploadMode === 'individual' ? { uploadMode: 'individual' } : {}),
    ...(binding
      ? {
          executionBinding: {
            ...(Number.isSafeInteger(Number(binding.jobId))
              ? { jobId: Number(binding.jobId) }
              : {}),
            ...(typeof binding.commandUid === 'string'
              ? { commandUid: truncateUtf8String(binding.commandUid, 120) }
              : {}),
            ...(typeof binding.documentId === 'string'
              ? { documentId: truncateUtf8String(binding.documentId, 120) }
              : {}),
          },
        }
      : {}),
  }
}

function summarizeTimingFromEvidence(
  diagnostics: unknown[],
  fieldTimings: unknown,
): Record<string, unknown> {
  const stageTransitions: Array<{ code: string; stage?: string; at?: number }> = []
  let firstAt: number | null = null
  let lastAt: number | null = null
  for (const raw of diagnostics) {
    const entry = asRecord(raw)
    if (!entry) continue
    const at = Number(entry.at)
    if (Number.isFinite(at) && at > 0) {
      if (firstAt === null || at < firstAt) firstAt = at
      if (lastAt === null || at > lastAt) lastAt = at
    }
    const code = String(entry.code || '')
    if (
      [
        'stage_transition',
        'advance_clicked',
        'audience_stage_ready',
        'location_checked',
        'photo_upload_completed',
        'groups_evaluated',
      ].includes(code) ||
      code.includes('timeout') ||
      code.includes('failed') ||
      code.includes('blocked')
    ) {
      stageTransitions.push({
        code: truncateUtf8String(code, 48),
        ...(typeof entry.stage === 'string' && entry.stage
          ? { stage: truncateUtf8String(entry.stage, 40) }
          : {}),
        ...(Number.isFinite(at) && at > 0 ? { at } : {}),
      })
    }
  }
  const timingsRec = asRecord(fieldTimings)
  const timingsCount = timingsRec ? Object.keys(timingsRec).length : 0
  return {
    diagnosticCount: diagnostics.length,
    ...(firstAt !== null && lastAt !== null ? { elapsedMs: Math.max(0, lastAt - firstAt) } : {}),
    stageEvents: stageTransitions.slice(-12),
    ...(timingsCount > 0 ? { fieldTimingsCount: timingsCount } : {}),
  }
}

const gateConditionKeys = [
  'notValidationOnly',
  'autoAdvance',
  'autoPublish',
  'advanced',
  'audienceStable',
  'fieldsReady',
  'nativeFormValid',
  'groupsReady',
  'jobIdValid',
  'reservationValid',
  'deadlineValid',
  'notCancelled',
]

export function sanitizePublishGate(value: unknown) {
  const gate = asRecord(value)
  if (!gate) return undefined
  const conditions = asRecord(gate.conditions)
  return {
    ...(typeof gate.allowed === 'boolean' ? { allowed: gate.allowed } : {}),
    conditions: Object.fromEntries(
      gateConditionKeys.flatMap((key) =>
        typeof conditions?.[key] === 'boolean' ? [[key, conditions[key]]] : [],
      ),
    ),
    blockedReasons: Array.isArray(gate.blockedReasons)
      ? gate.blockedReasons
          .filter(
            (code): code is string => typeof code === 'string' && /^[a-z0-9_-]{1,64}$/.test(code),
          )
          .slice(0, 20)
      : [],
  }
}

function compactGroupOutcomeItem(item: unknown, labels: boolean): Record<string, unknown> {
  const rec = asRecord(item)
  if (!rec) return {}
  const target = canonicalGroupTarget(rec.expected)
  const id = (value: unknown) =>
    typeof value === 'string' && /^[a-z0-9._-]{1,140}$/i.test(value) ? value : undefined
  return {
    targetKey: target,
    expectedGroupId: id(rec.expectedGroupId),
    observedGroupId: id(rec.observedGroupId),
    identityMethod: groupOutcomeIdentityMethod(rec) || 'unverified',
    identityMatched: rec.identityMatched === true && Boolean(groupOutcomeIdentityMethod(rec)),
    ...(labels || target.startsWith('name:')
      ? {
          expected: truncateUtf8String(String(rec.expected || ''), 160),
          observedName: truncateUtf8String(String(rec.observedName || ''), 120),
        }
      : {}),
    status: truncateUtf8String(String(rec.status || ''), 32),
    availability: truncateUtf8String(String(rec.availability || ''), 32),
    permission: truncateUtf8String(String(rec.permission || ''), 24),
    ...(rec.failureReason
      ? { failureReason: truncateUtf8String(String(rec.failureReason), 64) }
      : {}),
  }
}

const CRITICAL_PUBLICATION_DIAGNOSTIC_CODES = new Set([
  'publish_gate_evaluated',
  'publish_gate_blocked',
  'publish_button_detected',
  'publish_button_unavailable',
  'publish_authorization_requested',
  'publish_authorization_granted',
  'publish_authorization_rejected',
  'publish_intent_persisted',
  'publish_click_dispatched',
  'publish_duplicate_prevented',
  'publication_confirmed',
  'publication_uncertain',
  'publication_not_clicked',
  'publication_result_persisted',
  'execution_tab_close_requested',
  'execution_tab_closed',
  'execution_tab_close_failed',
])

function selectPriorityDiagnostics(diagnostics: unknown[], maxCount: number): unknown[] {
  if (diagnostics.length <= maxCount) return diagnostics
  const criticalIndices = new Set<number>()
  for (let i = 0; i < diagnostics.length; i++) {
    const code = String(asRecord(diagnostics[i])?.code || '')
    if (CRITICAL_PUBLICATION_DIAGNOSTIC_CODES.has(code)) criticalIndices.add(i)
  }
  const criticalList = [...criticalIndices].slice(-maxCount)
  const remaining = Math.max(0, maxCount - criticalList.length)
  const tailIndices: number[] = []
  for (let i = diagnostics.length - 1; i >= 0 && tailIndices.length < remaining; i--) {
    if (!criticalIndices.has(i)) tailIndices.push(i)
  }
  return [...criticalList, ...tailIndices].sort((a, b) => a - b).map((idx) => diagnostics[idx])
}

// Keep evidence guaranteed valid UTF-8 JSON and strictly bounded without EVER discarding
// execution identity, build identity, field/photo/native-validity proofs, audience category
// counts, timing summary, reservation state or compaction metadata.
export function validationEvidenceJson(
  report: Record<string, unknown>,
  existing: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
  maxBytes = VALIDATION_EVIDENCE_MAX_BYTES,
): string {
  const budget = Number.isFinite(maxBytes)
    ? Math.max(2048, Math.floor(maxBytes))
    : VALIDATION_EVIDENCE_MAX_BYTES
  const evidence: Record<string, unknown> = {
    ...existing,
    evidenceVersion: 1,
    evidenceSchemaVersion: 2,
  }
  for (const key of VALIDATION_EVIDENCE_KEYS) {
    if (report[key] !== undefined) evidence[key] = report[key]
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) evidence[key] = value
  }

  const rawDraft = asRecord(evidence.rawDraftValidation) ?? asRecord(report.rawDraftValidation)
  const draftVal = asRecord(evidence.draftValidation)
  const photoRaw =
    evidence.photoEvidence ??
    rawDraft?.photoEvidence ??
    draftVal?.photoEvidence ??
    report.photoEvidence ??
    null
  const outcomesArr = Array.isArray(evidence.groupOutcomes)
    ? evidence.groupOutcomes
    : Array.isArray(rawDraft?.groupOutcomes)
      ? rawDraft.groupOutcomes
      : []
  const diagnosticsArr = Array.isArray(evidence.diagnostics) ? evidence.diagnostics : []
  const fieldsArr = Array.isArray(evidence.fields) ? evidence.fields : []
  const missingArr = Array.isArray(evidence.missing) ? evidence.missing.map(String) : []
  const notFoundArr = Array.isArray(evidence.notFoundFields)
    ? evidence.notFoundFields.map(String)
    : []
  const flowIssuesArr = Array.isArray(evidence.flowIssues) ? evidence.flowIssues.map(String) : []

  const observedDomSummary =
    asRecord(evidence.audienceObservationSummary) ??
    asRecord(rawDraft?.audienceObservationSummary) ??
    null

  const expectedGroupsCount = Number.isSafeInteger(Number(draftVal?.groupsExpected))
    ? Number(draftVal?.groupsExpected)
    : Number.isSafeInteger(Number(evidence.groupsExpected))
      ? Number(evidence.groupsExpected)
      : outcomesArr.length
  const confirmedGroupsCount = Number.isSafeInteger(Number(draftVal?.groupsConfirmed))
    ? Number(draftVal?.groupsConfirmed)
    : Number.isSafeInteger(Number(evidence.groupsConfirmed))
      ? Number(evidence.groupsConfirmed)
      : outcomesArr.filter((o) => asRecord(o)?.status === 'confirmed').length

  const audienceSummary = summarizeAudienceOutcomes(
    outcomesArr,
    expectedGroupsCount,
    confirmedGroupsCount,
    observedDomSummary,
  )

  const rawIdentity =
    asRecord(evidence.executionIdentity) ??
    asRecord(extra.executionIdentity) ??
    asRecord(existing.executionIdentity) ??
    null
  const executionIdentity = rawIdentity
    ? {
        ...Object.fromEntries(
          ['jobId', 'accountId', 'policyRevision', 'tabId'].flatMap((key) =>
            Number.isSafeInteger(rawIdentity[key]) ? [[key, rawIdentity[key]]] : [],
          ),
        ),
        ...Object.fromEntries(
          ['commandUid', 'documentId', 'instanceId', 'commandPurpose'].flatMap((key) =>
            typeof rawIdentity[key] === 'string' && /^[a-z0-9._:-]{1,120}$/i.test(rawIdentity[key])
              ? [[key, rawIdentity[key]]]
              : [],
          ),
        ),
      }
    : null
  const buildIdentity = {
    extensionVersion: truncateUtf8String(
      String(evidence.extensionVersion || existing.extensionVersion || ''),
      40,
    ),
    selectorConfigVersion: truncateUtf8String(
      String(evidence.selectorConfigVersion || existing.selectorConfigVersion || ''),
      50,
    ),
    executionEngineVersion: truncateUtf8String(
      String(evidence.executionEngineVersion || existing.executionEngineVersion || ''),
      50,
    ),
    evidenceContractVersion: truncateUtf8String(
      String(evidence.evidenceContractVersion || existing.evidenceContractVersion || ''),
      50,
    ),
    buildFingerprint: truncateUtf8String(
      String(evidence.buildFingerprint || existing.buildFingerprint || ''),
      64,
    ),
    ...(evidence.buildCommit
      ? { buildCommit: truncateUtf8String(String(evidence.buildCommit), 40) }
      : {}),
  }
  const reservationState = {
    ...(typeof existing.priorRecoveryState === 'string' && existing.priorRecoveryState
      ? { priorRecoveryState: existing.priorRecoveryState }
      : {}),
    ...(Number.isSafeInteger(Number(existing.expectedPhotoCount))
      ? { expectedPhotoCount: Number(existing.expectedPhotoCount) }
      : {}),
    ...(existing.allowRelevantBuildUpgrade === true ? { allowRelevantBuildUpgrade: true } : {}),
  }
  const timingSummary = summarizeTimingFromEvidence(diagnosticsArr, evidence.fieldTimings)
  const photoCompact = compactPhotoEvidenceForEnvelope(photoRaw)
  const publishGate = sanitizePublishGate(evidence.publishGate)
  const publicationSignals = Object.fromEntries(
    [
      'published',
      'publishAttempted',
      'publishNotClicked',
      'clickDispatched',
      'unexpectedPublishSignal',
    ].flatMap((key) => (typeof evidence[key] === 'boolean' ? [[key, evidence[key]]] : [])),
  )
  const rawPlan = asRecord(evidence.audiencePlan)
  const audiencePlan = rawPlan
    ? {
        source: ['historical', 'configured', 'campaign', 'marketplace_only'].includes(
          String(rawPlan.source),
        )
          ? rawPlan.source
          : undefined,
        targetKey:
          typeof rawPlan.targetKey === 'string' && /^[a-f0-9]{24}$/.test(rawPlan.targetKey)
            ? rawPlan.targetKey
            : undefined,
        requiredCount:
          typeof rawPlan.requiredCount === 'number' && Number.isSafeInteger(rawPlan.requiredCount)
            ? Math.max(0, Math.min(20, rawPlan.requiredCount))
            : undefined,
      }
    : undefined
  const evidenceOrigin =
    extra.status === 'aborted' ? 'server_reconciliation' : 'bound_draft_validation_result'
  const fieldsSummary = {
    confirmed: Number.isSafeInteger(Number(extra.fieldsConfirmed))
      ? Number(extra.fieldsConfirmed)
      : Number(evidence.filledCount) || 0,
    total: Number.isSafeInteger(Number(extra.fieldsTotal))
      ? Number(extra.fieldsTotal)
      : Number(evidence.totalCount) || fieldsArr.length,
    locationOk: extra.locationOk === true || draftVal?.locationOk === true,
    optionsOk: extra.optionsOk === true || draftVal?.optionsOk === true,
    dependenciesOk: extra.dependenciesOk === true || draftVal?.dependenciesOk === true,
    photosOk: extra.photosOk === true || draftVal?.photosOk === true,
    missing: missingArr.slice(0, 20).map((s) => truncateUtf8String(s, 48)),
    notFoundFields: notFoundArr.slice(0, 20).map((s) => truncateUtf8String(s, 48)),
  }

  // Always attach structured summaries onto the full object too so readers have a single contract.
  evidence.buildIdentity = buildIdentity
  if (executionIdentity) evidence.executionIdentity = executionIdentity
  if (Object.keys(reservationState).length) evidence.reservationState = reservationState
  if (photoCompact && !evidence.photoEvidence) evidence.photoEvidence = photoCompact
  evidence.audienceSummary = audienceSummary
  evidence.timingSummary = timingSummary
  if (publishGate) evidence.publishGate = publishGate
  if (audiencePlan) evidence.audiencePlan = audiencePlan
  evidence.evidenceOrigin = evidenceOrigin
  evidence.publicationSignals = publicationSignals
  evidence.fieldsSummary = fieldsSummary

  delete evidence.compaction
  const originalBytes = utf8ByteLength(JSON.stringify(evidence))
  const finalizeIfFits = (candidate: Record<string, unknown>): string | null => {
    const compaction = asRecord(candidate.compaction)
    if (!compaction) return null
    const result = JSON.stringify(candidate)
    compaction.storedBytes = utf8ByteLength(result)
    const withSize = JSON.stringify(candidate)
    compaction.storedBytes = utf8ByteLength(withSize)
    const final = JSON.stringify(candidate)
    return utf8ByteLength(final) <= budget ? final : null
  }
  const exact = finalizeIfFits({
    ...evidence,
    compaction: {
      compacted: false,
      level: 0,
      originalBytes,
      storedBytes: 0,
      maxBytes: budget,
      omittedFields: [],
      omittedCounts: {},
    },
  })
  if (exact) return exact

  const mandatoryEnvelope = (
    level: number,
    omittedFields: string[],
    omittedCounts: Record<string, number>,
  ): Record<string, unknown> => ({
    evidenceVersion: 1,
    evidenceSchemaVersion: 2,
    evidenceOrigin,
    publicationSignals,
    audiencePlan,
    ...(existing.expectedPhotoCount !== undefined
      ? { expectedPhotoCount: Number(existing.expectedPhotoCount) }
      : {}),
    ...(existing.allowRelevantBuildUpgrade === true ? { allowRelevantBuildUpgrade: true } : {}),
    ...(typeof existing.expectedBuildFingerprint === 'string' && existing.expectedBuildFingerprint
      ? { expectedBuildFingerprint: existing.expectedBuildFingerprint }
      : {}),
    ...(typeof existing.priorRecoveryState === 'string' && existing.priorRecoveryState
      ? { priorRecoveryState: existing.priorRecoveryState }
      : {}),
    status: truncateUtf8String(String(extra.status || evidence.status || ''), 32),
    selectorConfigVersion: buildIdentity.selectorConfigVersion,
    buildIdentity,
    ...(executionIdentity ? { executionIdentity } : {}),
    ...(publishGate ? { publishGate } : {}),
    ...(typeof evidence.executionStage === 'string' && evidence.executionStage
      ? { executionStage: truncateUtf8String(evidence.executionStage, 40) }
      : {}),
    ...(typeof evidence.terminalStage === 'string' && evidence.terminalStage
      ? { terminalStage: truncateUtf8String(evidence.terminalStage, 40) }
      : {}),
    reservationState,
    fieldsSummary,
    nativeFormValid: extra.nativeFormValid === true || draftVal?.nativeFormValid === true,
    photoEvidence: photoCompact,
    stageRecognition: {
      advanced: evidence.advanced === true,
      groupsStageRecognized:
        extra.groupsStageRecognized === true || draftVal?.groupsStageRecognized === true,
      groupsSelectionConfirmed:
        extra.groupsSelectionConfirmed === true || draftVal?.groupsSelectionConfirmed === true,
      audienceStage: draftVal?.audienceStage ?? rawDraft?.audienceStage ?? null,
    },
    audienceSummary,
    technicalFailures: {
      ...(extra.audienceOnlyFailure === true ? { audienceOnlyFailure: true } : {}),
      ...(typeof evidence.planningFailureDomain === 'string'
        ? { planningFailureDomain: evidence.planningFailureDomain.slice(0, 40) }
        : {}),
      failureDomain: truncateUtf8String(
        String(extra.failureDomain || draftVal?.failureDomain || evidence.failureDomain || ''),
        40,
      ),
      failureReason: truncateUtf8String(
        String(extra.failureReason || draftVal?.failureReason || ''),
        420,
      ),
      flowIssues: flowIssuesArr.slice(0, 10).map((s) => truncateUtf8String(s, 140)),
      layoutDriftSuspected: evidence.layoutDriftSuspected === true,
    },
    timingSummary,
    failureReason: truncateUtf8String(
      String(extra.failureReason || draftVal?.failureReason || ''),
      420,
    ),
    fieldsConfirmed: Number.isSafeInteger(Number(extra.fieldsConfirmed))
      ? Number(extra.fieldsConfirmed)
      : Number(evidence.filledCount) || 0,
    fieldsTotal: Number.isSafeInteger(Number(extra.fieldsTotal))
      ? Number(extra.fieldsTotal)
      : Number(evidence.totalCount) || fieldsArr.length,
    locationOk: extra.locationOk === true || draftVal?.locationOk === true,
    optionsOk: extra.optionsOk === true || draftVal?.optionsOk === true,
    dependenciesOk: extra.dependenciesOk === true || draftVal?.dependenciesOk === true,
    photosOk: extra.photosOk === true || draftVal?.photosOk === true,
    groupsStageRecognized:
      extra.groupsStageRecognized === true || draftVal?.groupsStageRecognized === true,
    groupsSelectionConfirmed:
      extra.groupsSelectionConfirmed === true || draftVal?.groupsSelectionConfirmed === true,
    compaction: {
      compacted: true,
      level,
      originalBytes,
      storedBytes: 0,
      maxBytes: budget,
      omittedFields: [...new Set(omittedFields)].filter(
        (key) => Object.hasOwn(evidence, key) || key.includes('.'),
      ),
      omittedCounts,
    },
  })

  // Tier 2: Mandatory envelope + compact fields + all 20 compact groupOutcomes + last 25 diagnostics + fillQuality
  {
    const omittedFields = [
      'fieldTimings',
      'rawDraftValidation',
      'selectedGroups',
      'groupOutcomes.durationMs',
      'groupOutcomes.scrollOperations',
    ]
    const omittedCounts: Record<string, number> = {}
    const keptDiags = selectPriorityDiagnostics(diagnosticsArr, 25)
    if (diagnosticsArr.length > keptDiags.length) {
      omittedCounts.diagnostics = diagnosticsArr.length - keptDiags.length
    }
    const keptOutcomes = outcomesArr.slice(0, 20).map((item) => compactGroupOutcomeItem(item, true))
    if (outcomesArr.length > keptOutcomes.length) {
      omittedCounts.groupOutcomes = outcomesArr.length - keptOutcomes.length
    }
    const tier2Obj = {
      ...mandatoryEnvelope(1, omittedFields, omittedCounts),
      fields: fieldsArr.slice(0, 25).map((field) => {
        const item = asRecord(field)
        return item
          ? {
              key: truncateUtf8String(String(item.key || item.name || ''), 36),
              ok: item.ok === true,
            }
          : {}
      }),
      fieldDiagnostics: evidence.fieldDiagnostics || null,
      fillQuality: evidence.fillQuality || null,
      groupOutcomes: keptOutcomes,
      diagnostics: keptDiags,
    }
    const fit = finalizeIfFits(tier2Obj)
    if (fit) return fit
  }

  // Tier 3: Mandatory envelope + all 20 ultra-compact groupOutcomes + up to 12 key diagnostics
  {
    const omittedFields = [
      'fields',
      'fieldDiagnostics',
      'fieldTimings',
      'rawDraftValidation',
      'selectedGroups',
      'selectorHealth',
      'groupOutcomes.displayLabelsForIds',
      'groupOutcomes.durationMs',
      'groupOutcomes.scrollOperations',
    ]
    const omittedCounts: Record<string, number> = {
      fields: fieldsArr.length,
    }
    const keyDiagsFiltered = diagnosticsArr.filter((entry) => {
      const code = String(asRecord(entry)?.code || '')
      return (
        CRITICAL_PUBLICATION_DIAGNOSTIC_CODES.has(code) ||
        code.includes('stage') ||
        code.includes('group') ||
        code.includes('photo') ||
        code.includes('location') ||
        code.includes('fail') ||
        code.includes('block') ||
        code.includes('timeout') ||
        code.includes('error')
      )
    })
    const keyDiags = selectPriorityDiagnostics(keyDiagsFiltered, 12)
    if (diagnosticsArr.length > keyDiags.length) {
      omittedCounts.diagnostics = diagnosticsArr.length - keyDiags.length
    }
    const ultraOutcomes = outcomesArr
      .slice(0, 20)
      .map((item) => compactGroupOutcomeItem(item, false))
    if (outcomesArr.length > ultraOutcomes.length) {
      omittedCounts.groupOutcomes = outcomesArr.length - ultraOutcomes.length
    }
    const tier3Obj: Record<string, unknown> = {
      ...mandatoryEnvelope(2, omittedFields, omittedCounts),
      fillQuality: evidence.fillQuality || null,
      groupOutcomes: ultraOutcomes,
      diagnostics: keyDiags,
    }
    const fit = finalizeIfFits(tier3Obj)
    if (fit) return fit
    const fitWithoutTrace = finalizeIfFits({
      ...tier3Obj,
      diagnostics: [],
      compaction: {
        ...asRecord(tier3Obj.compaction),
        omittedCounts: { ...omittedCounts, diagnostics: diagnosticsArr.length },
      },
    })
    if (fitWithoutTrace) return fitWithoutTrace
  }

  // Tier 4: Guaranteed-fit mandatory envelope with sample unconfirmed reasons (NEVER a 4-key stub!)
  {
    const omittedFields = [
      'fields',
      'fieldDiagnostics',
      'fillQuality',
      'fieldTimings',
      'selectorHealth',
      'diagnostics',
      'groupOutcomes',
      'rawDraftValidation',
      'selectedGroups',
    ]
    const omittedCounts: Record<string, number> = {
      fields: fieldsArr.length,
      diagnostics: diagnosticsArr.length,
      groupOutcomes: outcomesArr.length,
    }
    const sampleUnconfirmed = outcomesArr
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && item.status !== 'confirmed'),
      )
      .slice(0, 8)
      .map((item) => ({
        targetKey: canonicalGroupTarget(item.expected),
        status: truncateUtf8String(String(item.status || ''), 32),
        identityMethod: groupOutcomeIdentityMethod(item) || 'unverified',
      }))
    const tier4Obj = {
      ...mandatoryEnvelope(3, omittedFields, omittedCounts),
      sampleUnconfirmedGroups: sampleUnconfirmed,
    }
    const fit = finalizeIfFits(tier4Obj)
    if (fit) return fit

    // Final safety valve if budget is unusually small: drop sampleUnconfirmedGroups & stageEvents
    const minimalEnvelope = mandatoryEnvelope(
      4,
      [...omittedFields, 'sampleUnconfirmedGroups'],
      omittedCounts,
    )
    const timing = asRecord(minimalEnvelope.timingSummary)
    if (timing) delete timing.stageEvents
    const minimalFit = finalizeIfFits(minimalEnvelope)
    if (minimalFit) return minimalFit

    // Tighten verbose string fields inside the mandatory envelope so budget is ALWAYS respected.
    minimalEnvelope.failureReason = truncateUtf8String(
      String(minimalEnvelope.failureReason || ''),
      160,
    )
    const tech = asRecord(minimalEnvelope.technicalFailures)
    if (tech) {
      tech.failureReason = truncateUtf8String(String(tech.failureReason || ''), 160)
      tech.flowIssues = []
    }
    const aud = asRecord(minimalEnvelope.audienceSummary)
    if (aud) aud.observedDomSummary = null
    const tightenedFit = finalizeIfFits(minimalEnvelope)
    if (tightenedFit) return tightenedFit
    const essential = {
      evidenceVersion: 1,
      evidenceSchemaVersion: 2,
      evidenceOrigin,
      status: minimalEnvelope.status,
      executionIdentity,
      buildIdentity,
      reservationState,
      photoEvidence: photoCompact,
      nativeFormValid: minimalEnvelope.nativeFormValid,
      audienceSummary: {
        expected: audienceSummary.expected,
        confirmed: audienceSummary.confirmed,
        countsByStatus: audienceSummary.countsByStatus,
      },
      timingSummary: { diagnosticCount: diagnosticsArr.length, elapsedMs: timingSummary.elapsedMs },
      technicalFailures: {
        failureDomain: tech?.failureDomain,
        audienceOnlyFailure: tech?.audienceOnlyFailure,
        planningFailureDomain: tech?.planningFailureDomain,
      },
      publicationSignals,
      compaction: {
        compacted: true,
        level: 5,
        originalBytes,
        storedBytes: 0,
        maxBytes: budget,
        omittedFields: ['details'],
        omittedCounts,
      },
    }
    const essentialFit = finalizeIfFits(essential)
    if (essentialFit) return essentialFit
    // An arbitrary caller-provided budget can be smaller than even the essential envelope.
    const compact = {
      ...essential,
      audienceSummary: {
        expected: audienceSummary.expected,
        confirmed: audienceSummary.confirmed,
        countsByStatus: Object.fromEntries(
          Object.entries(audienceSummary.countsByStatus).slice(0, 6),
        ),
      },
      photoEvidence: photoCompact
        ? {
            expectedCount: photoCompact.expectedCount,
            acceptedCount: photoCompact.acceptedCount,
            verified: photoCompact.verified,
          }
        : null,
      reservationState: {},
    }
    return (
      finalizeIfFits(compact) ??
      finalizeIfFits({
        evidenceVersion: 1,
        evidenceSchemaVersion: 2,
        compaction: {
          compacted: true,
          level: 6,
          originalBytes,
          storedBytes: 0,
          maxBytes: budget,
          omittedFields: ['evidence'],
          omittedCounts,
        },
      })!
    )
  }
}

export type ValidationEvidenceIntegrityReport = {
  validationId: number
  commandUid: string
  jobId: number
  accountId: number
  evidenceValid: boolean
  evidenceBytes: number
  evidenceLength: number
  compacted: boolean
  compactionLevel: number
  omittedFields: string[]
  omittedCounts: Record<string, number>
  missingEssentialKeys: string[]
  reconciledFromEvents: {
    commandFound: boolean
    commandRecord: Record<string, unknown> | null
    correlatedEvents: Array<{
      eventId: number
      eventType: string
      createdAt: string
      detailsValid: boolean
      extractedSummary: Record<string, unknown>
    }>
    selectorHealthEventsCount: number
    openIncidentsCount: number
  }
  unrecoverableFields: string[]
}

const ESSENTIAL_DIAGNOSTIC_KEYS = [
  'executionIdentity',
  'buildIdentity',
  'photoEvidence',
  'audienceSummary',
  'timingSummary',
  'fieldsSummary',
] as const

/**
 * Strictly read-only forensic inspection of a selector_recovery_validations row.
 * Never mutates historical records and never fabricates discarded fields — only correlates
 * facts actually recorded in central_execution_commands, publication_job_events,
 * operational_incidents, and selector_health_events.
 */
export function inspectValidationEvidenceIntegrity(
  db: DatabaseSync,
  organizationId: number,
  validationRow: {
    id: number
    socialAccountId: number
    publicationJobId: number
    commandUid: string
    evidenceJson: string
    startedAt?: string | null
    completedAt?: string | null
    createdAt?: string | null
  },
): ValidationEvidenceIntegrityReport {
  const raw = String(validationRow.evidenceJson || '')
  let parsed: Record<string, unknown> | null = null
  let evidenceValid = false
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>
      evidenceValid = true
    }
  } catch {
    evidenceValid = false
  }

  const compaction = parsed ? asRecord(parsed.compaction) : null
  const compacted = compaction?.compacted === true
  const compactionLevel = Number.isSafeInteger(Number(compaction?.level))
    ? Number(compaction?.level)
    : 0
  const omittedFields = Array.isArray(compaction?.omittedFields)
    ? compaction.omittedFields.map(String)
    : []
  const omittedCounts: Record<string, number> = {}
  const rawOmittedCounts = asRecord(compaction?.omittedCounts)
  if (rawOmittedCounts) {
    for (const [k, v] of Object.entries(rawOmittedCounts)) {
      if (Number.isFinite(Number(v))) omittedCounts[k] = Number(v)
    }
  }

  const missingEssentialKeys: string[] = []
  if (!parsed) {
    missingEssentialKeys.push(...ESSENTIAL_DIAGNOSTIC_KEYS, 'groupOutcomes', 'diagnostics')
  } else {
    for (const key of ESSENTIAL_DIAGNOSTIC_KEYS) {
      if (parsed[key] === undefined || parsed[key] === null) {
        missingEssentialKeys.push(key)
      }
    }
  }

  let commandRecord: Record<string, unknown> | null = null
  try {
    const cmd = db
      .prepare(
        `SELECT command_uid commandUid, command_purpose commandPurpose,
                authorized_instance_id instanceId, policy_revision policyRevision,
                autonomy_mode autonomyMode, delivery_state deliveryState,
                stage, stage_updated_at stageUpdatedAt, last_heartbeat_at lastHeartbeatAt,
                max_execution_deadline_at maxExecutionDeadlineAt,
                execution_tab_id tabId, execution_document document, execution_document_id documentId,
                selector_config_version selectorConfigVersion, execution_engine_version executionEngineVersion,
                evidence_contract_version evidenceContractVersion, build_commit buildCommit,
                build_fingerprint buildFingerprint, decision_reason decisionReason,
                started_at startedAt, completed_at completedAt
         FROM central_execution_commands
         WHERE organization_id=? AND command_uid=?
         LIMIT 1`,
      )
      .get(organizationId, validationRow.commandUid) as Record<string, unknown> | undefined
    if (cmd) commandRecord = cmd
  } catch {
    commandRecord = null
  }

  const correlatedEvents: ValidationEvidenceIntegrityReport['reconciledFromEvents']['correlatedEvents'] =
    []
  try {
    const windowStart = validationRow.startedAt || validationRow.createdAt || null
    const windowEnd = validationRow.completedAt || null
    const eventRows = db
      .prepare(
        `SELECT id, event_type eventType, details, created_at createdAt,
                json_valid(details) detailsValid
         FROM publication_job_events
         WHERE organization_id=? AND publication_job_id=?
           AND (
             (json_valid(details)=1 AND json_extract(details,'$.commandUid')=?)
             OR (
               event_type IN ('execution_diagnostics','draft_validation_started','selector_recovery_started','selector_recovery_failed','selector_recovery_validated','selector_recovery_aborted')
               AND (? IS NULL OR datetime(created_at) >= datetime(?, '-10 seconds'))
               AND (? IS NULL OR datetime(created_at) <= datetime(?, '+30 seconds'))
             )
           )
         ORDER BY id ASC LIMIT 25`,
      )
      .all(
        organizationId,
        validationRow.publicationJobId,
        validationRow.commandUid,
        windowStart,
        windowStart,
        windowEnd,
        windowEnd,
      ) as Array<{
      id: number
      eventType: string
      details: string
      createdAt: string
      detailsValid: number
    }>
    for (const ev of eventRows) {
      const evParsed = ev.detailsValid === 1 ? parseEvidenceRecord(ev.details) : {}
      const summary: Record<string, unknown> = {}
      if (typeof evParsed.commandUid === 'string') summary.commandUid = evParsed.commandUid
      if (Number.isSafeInteger(Number(evParsed.expectedPhotoCount))) {
        summary.expectedPhotoCount = Number(evParsed.expectedPhotoCount)
      }
      if (Array.isArray(evParsed.authorizedGroupTargets)) {
        summary.authorizedGroupTargetsCount = evParsed.authorizedGroupTargets.length
      }
      if (Array.isArray(evParsed.diagnostics)) {
        summary.diagnosticsCount = evParsed.diagnostics.length
      }
      if (typeof evParsed.failureReason === 'string' && evParsed.failureReason) {
        summary.failureReason = truncateUtf8String(evParsed.failureReason, 200)
      }
      correlatedEvents.push({
        eventId: ev.id,
        eventType: ev.eventType,
        createdAt: ev.createdAt,
        detailsValid: ev.detailsValid === 1,
        extractedSummary: summary,
      })
    }
  } catch {
    // Best-effort read-only correlation.
  }

  let selectorHealthEventsCount = 0
  let openIncidentsCount = 0
  try {
    const sh = db
      .prepare(
        `SELECT COUNT(*) c FROM selector_health_events
         WHERE organization_id=? AND publication_job_id=?`,
      )
      .get(organizationId, validationRow.publicationJobId) as { c?: number } | undefined
    selectorHealthEventsCount = Number(sh?.c) || 0
    const inc = db
      .prepare(
        `SELECT COUNT(*) c FROM operational_incidents
         WHERE organization_id=? AND publication_job_id=? AND status IN ('open','acknowledged')`,
      )
      .get(organizationId, validationRow.publicationJobId) as { c?: number } | undefined
    openIncidentsCount = Number(inc?.c) || 0
  } catch {
    // Best-effort counts.
  }

  const unrecoverableFields: string[] = []
  if (!evidenceValid) {
    unrecoverableFields.push('evidence_json_corrupted_truncated')
  }
  const hasDiagnosticsInEvents = correlatedEvents.some(
    (e) => e.eventType === 'execution_diagnostics' && e.detailsValid,
  )
  if (
    (!parsed || (!parsed.groupOutcomes && !parsed.audienceSummary)) &&
    !omittedFields.includes('groupOutcomes')
  ) {
    unrecoverableFields.push('groupOutcomes')
  }
  if ((!parsed || !parsed.photoEvidence) && !evidenceValid) {
    unrecoverableFields.push('photoEvidence')
  }
  if ((!parsed || (!parsed.diagnostics && !parsed.timingSummary)) && !hasDiagnosticsInEvents) {
    unrecoverableFields.push('diagnostics')
  }

  return {
    validationId: validationRow.id,
    commandUid: validationRow.commandUid,
    jobId: validationRow.publicationJobId,
    accountId: validationRow.socialAccountId,
    evidenceValid,
    evidenceBytes: utf8ByteLength(raw),
    evidenceLength: raw.length,
    compacted,
    compactionLevel,
    omittedFields,
    omittedCounts,
    missingEssentialKeys,
    reconciledFromEvents: {
      commandFound: Boolean(commandRecord),
      commandRecord,
      correlatedEvents,
      selectorHealthEventsCount,
      openIncidentsCount,
    },
    unrecoverableFields,
  }
}

export function readPriorRecoveryStateForCommand(
  db: DatabaseSync,
  organizationId: number,
  commandUid: string,
): string {
  if (!hasValidationTable(db) || !commandUid) return ''
  try {
    const row = db
      .prepare(
        `SELECT evidence_json evidenceJson FROM selector_recovery_validations
         WHERE organization_id=? AND command_uid=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(organizationId, commandUid) as { evidenceJson?: string } | undefined
    if (!row?.evidenceJson) return ''
    const parsed = parseEvidenceRecord(row.evidenceJson)
    const direct = typeof parsed.priorRecoveryState === 'string' ? parsed.priorRecoveryState : ''
    if (direct) return direct
    const resState = asRecord(parsed.reservationState)
    return typeof resState?.priorRecoveryState === 'string' ? resState.priorRecoveryState : ''
  } catch {
    return ''
  }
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

export function readJobFailureBuild(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
): Partial<ExtensionBuildIdentity> & { source?: string } {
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
    const historicReport = reportParsed.draftValidation ? {} : sanitizeBuildIdentity(reportParsed)
    const storedBuild = sanitizeBuildIdentity(row)
    const command = hasBuildCols
      ? db
          .prepare(
            `SELECT selector_config_version selectorConfigVersion,execution_engine_version executionEngineVersion,
         evidence_contract_version evidenceContractVersion,build_fingerprint buildFingerprint,build_commit buildCommit
       FROM central_execution_commands WHERE organization_id=? AND publication_job_id=?
         AND command_purpose='publish' AND started_at IS NOT NULL
         AND decision_reason IN ('fill_incomplete','fill_error','draft_not_published','form_pre_submit_failed')
       ORDER BY id DESC LIMIT 1`,
          )
          .get(organizationId, jobId)
      : null
    const commandBuild = sanitizeBuildIdentity(command)
    return {
      ...storedBuild,
      ...commandBuild,
      ...historicReport,
      source: historicReport.buildFingerprint
        ? 'fill_report'
        : commandBuild.buildFingerprint
          ? 'publication_command'
          : storedBuild.buildFingerprint
            ? 'job_record'
            : 'unverified',
    }
  } catch {
    return {}
  }
}

function jobReportFailureDomain(
  report: Record<string, unknown>,
  assessment?: JobReconciliationAssessment,
) {
  const strings = (value: unknown) => (Array.isArray(value) ? value.map(String) : [])
  return inferFailureDomain({
    classification: assessment?.classification,
    missingFields: assessment?.missingFields,
    notFoundFields: strings(report.notFoundFields),
    missingGroups: strings(report.missingGroups),
    groupOutcomes: Array.isArray(report.groupOutcomes) ? report.groupOutcomes : [],
    groupsStageRecognized: report.advanced === true,
    flowIssues: strings(report.flowIssues),
  })
}

function latestJobValidationFailure(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
) {
  if (!hasValidationBuildColumns(db)) return null
  const row = db
    .prepare(
      `SELECT status,failure_domain domain,loaded_selector_version selectorConfigVersion,
              execution_engine_version executionEngineVersion,evidence_contract_version evidenceContractVersion,
              build_fingerprint buildFingerprint
       FROM selector_recovery_validations
       WHERE organization_id=? AND social_account_id=? AND publication_job_id=? AND status IN ('passed','failed')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(org, accountId, jobId) as
    ({ status: string; domain: FailureDomain } & Partial<ExtensionBuildIdentity>) | undefined
  return row?.status === 'failed' ? row : null
}

export function jobHasUnresolvedAudienceValidation(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
) {
  if (!hasValidationBuildColumns(db)) return false
  // Only an approved draft can supersede an earlier audience failure.
  const row = db
    .prepare(
      `SELECT status
       FROM selector_recovery_validations
       WHERE organization_id=? AND social_account_id=? AND publication_job_id=?
         AND (
           status='passed' OR (
             status='failed' AND (
               failure_domain IN ('audience_availability','audience_identity') OR
               CASE WHEN json_valid(evidence_json) THEN
                 json_type(evidence_json,'$.audienceOnlyFailure')='true' OR
                 json_type(evidence_json,'$.technicalFailures.audienceOnlyFailure')='true'
               ELSE 0 END
             )
           )
         )
       ORDER BY id DESC LIMIT 1`,
    )
    .get(org, accountId, jobId) as { status: string } | undefined
  return row?.status === 'failed'
}

function audienceValidationBudget(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
  plan: AudiencePlan,
  now: number,
) {
  const key = 'audience:' + plan.targetKey
  if (!hasValidationBuildColumns(db))
    return { key, attempts: 0, nextEligibleAt: null, exhausted: false }
  const rows = db
    .prepare(
      "SELECT v.command_uid commandUid,v.budget_key budgetKey,v.evidence_json evidenceJson,v.completed_at completedAt,c.started_at commandStartedAt FROM selector_recovery_validations v LEFT JOIN central_execution_commands c ON c.organization_id=v.organization_id AND c.command_uid=v.command_uid WHERE v.organization_id=? AND v.social_account_id=? AND v.publication_job_id=? AND ((v.status='failed' AND v.failure_domain='audience_availability') OR (v.status='aborted' AND v.budget_key=? AND c.started_at IS NOT NULL)) ORDER BY v.id DESC",
    )
    .all(org, accountId, jobId, key) as Array<{
    commandUid: string
    budgetKey: string
    evidenceJson: string
    completedAt: string | null
  }>
  // Older validations carried their authorized target set in the command's start event.
  // Their observations apply only when the set is the same as the current plan.
  const snapshots = db
    .prepare(
      "SELECT details FROM publication_job_events WHERE organization_id=? AND publication_job_id=? AND event_type='draft_validation_started' AND json_valid(details)=1",
    )
    .all(org, jobId) as Array<{ details: string }>
  const keysByCommand = new Map<string, string>()
  for (const { details } of snapshots) {
    const snapshot = parseEvidenceRecord(details)
    if (typeof snapshot.commandUid === 'string' && Array.isArray(snapshot.authorizedGroupTargets)) {
      keysByCommand.set(snapshot.commandUid, audienceTargetKey(snapshot.authorizedGroupTargets))
    }
  }
  const matching = rows.filter((row) => {
    const snapshotKey = keysByCommand.get(row.commandUid)
    return snapshotKey !== undefined ? snapshotKey === plan.targetKey : row.budgetKey === key
  })
  const latest = matching[0]
  const latestAt = parseSqliteTimestamp(latest?.completedAt)
  const attempts = matching.length
  if (latestAt === null) return { key, attempts, nextEligibleAt: null, exhausted: attempts > 0 }
  if (attempts >= MAX_VALIDATION_ATTEMPTS_PER_VERSION) {
    // A fresh positive observation of a previously missing target can justify one probe.
    // Never grant a fresh availability budget solely because the executor was rebuilt.
    const targets = new Set(plan.requiredTargets.map(canonicalGroupTarget))
    // A timeout still consumes an attempt, but it cannot erase the latest observed audience.
    let unavailable = new Set<string>()
    for (const row of matching) {
      const evidence = parseEvidenceRecord(row.evidenceJson)
      const outcomes =
        Array.isArray(evidence.groupOutcomes) && evidence.groupOutcomes.length
          ? evidence.groupOutcomes
          : Array.isArray(evidence.sampleUnconfirmedGroups)
            ? evidence.sampleUnconfirmedGroups
            : []
      const observed = new Map<string, string>()
      for (const item of outcomes) {
        const outcome = asRecord(item)
        const status = outcome?.status ?? outcome?.st
        if (!outcome || typeof status !== 'string' || !status) continue
        const id = String(outcome.expectedGroupId || outcome.eId || '')
          .trim()
          .toLowerCase()
        const target =
          typeof outcome.targetKey === 'string'
            ? outcome.targetKey
            : id && targets.has('id:' + id)
              ? 'id:' + id
              : canonicalGroupTarget(outcome.expected)
        if (targets.has(target)) observed.set(target, status)
      }
      if (observed.size) {
        unavailable = new Set(
          [...observed].filter(([, status]) => status !== 'confirmed').map(([target]) => target),
        )
        break
      }
    }
    const recentAttempts = matching.filter((row) => {
      const at = parseSqliteTimestamp(row.completedAt)
      return at !== null && now - at < 86_400_000
    }).length
    if (
      recentAttempts >= MAX_VALIDATION_ATTEMPTS_PER_VERSION ||
      !hasNewAudienceObservation(db, org, accountId, unavailable, latestAt, now)
    )
      return { key, attempts, nextEligibleAt: null, exhausted: true }
  }
  const next = latestAt + VALIDATION_BACKOFF_MS[1]
  return {
    key,
    attempts,
    nextEligibleAt: next > now ? new Date(next).toISOString() : null,
    exhausted: false,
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

const PRE_START_ABORT_REASONS = new Set([
  'pre_start_command_expired',
  'content_script_unavailable',
  'content_script_build_mismatch',
  'page_load_timeout',
  'marketplace_form_timeout',
  'tab_closed',
  'init_attempts_exhausted',
  'navigation_loop_detected',
  'tab_create_failed',
  'local_state_changed',
  'local_pause',
  'executor_busy',
])

function isPreStartFailure(reason: string) {
  return PRE_START_ABORT_REASONS.has(reason) || reason.startsWith('pre_start_')
}

export function validationBudgetForVersion(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  loadedSelectorVersion: string,
  now = Date.now(),
  budgetKey?: string,
  jobId?: number,
  dispatchFingerprint?: string,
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
  const buildFilter = isModernBuildBudgetKey
    ? 'v.budget_key=?'
    : useLegacyFallbackKey
      ? "(v.budget_key=? OR (v.budget_key='' AND v.loaded_selector_version=?))"
      : 'v.loaded_selector_version=?'
  const buildParams = isModernBuildBudgetKey
    ? [budgetKey!]
    : useLegacyFallbackKey
      ? [budgetKey!, loadedSelectorVersion]
      : [loadedSelectorVersion]
  // An executor-only fix can repair delivery, but cannot reset form failures.
  // The functional key ends in selectorsHash:engineHash:backgroundHash.
  const formPrefix =
    withBuildCols && budgetKey?.match(/^(.+\|h:[a-f0-9]+:[a-f0-9]+:)[a-f0-9]+$/i)?.[1]
  const rows = db
    .prepare(
      `SELECT v.status,v.failure_reason failureReason,
              COALESCE(v.completed_at,v.started_at,v.created_at) at,
              c.id commandId,c.started_at commandStartedAt,
              ${withBuildCols ? 'v.budget_key rowKey,v.build_fingerprint fingerprint' : "'' rowKey,'' fingerprint"}
       FROM selector_recovery_validations v
       LEFT JOIN central_execution_commands c
         ON c.organization_id=v.organization_id AND c.command_uid=v.command_uid
         AND c.social_account_id=v.social_account_id AND c.publication_job_id=v.publication_job_id
         AND c.command_purpose='draft_validation'
       WHERE v.organization_id=? AND v.social_account_id=? AND (${buildFilter}
         ${formPrefix ? "OR (substr(v.budget_key,1,length(?))=? AND v.failure_domain IN ('engine','selectors','audience_identity'))" : ''})
         ${jobId === undefined ? '' : 'AND v.publication_job_id=?'}
         AND v.status IN ('failed','aborted')
       ORDER BY v.id DESC`,
    )
    .all(
      organizationId,
      accountId,
      ...buildParams,
      ...(formPrefix ? [formPrefix, formPrefix] : []),
      ...(jobId === undefined ? [] : [jobId]),
    ) as Array<{
    status: string
    failureReason: string | null
    rowKey: string
    fingerprint: string
    at: string | null
    commandId: number | null
    commandStartedAt: string | null
  }>

  // Preserve reason-based classification for legacy validations without a command record.
  const isPreStartAbort = (row: (typeof rows)[number]) => {
    if (row.status !== 'aborted') return false
    if (row.commandId !== null) return row.commandStartedAt === null
    const reason = row.failureReason ?? ''
    return isPreStartFailure(reason)
  }
  // Audience budgets follow the target set across builds. A command that never
  // started is evidence about delivery on that executor build, not those groups.
  const preStartRows = rows.filter(
    (row) =>
      isPreStartAbort(row) &&
      (!isModernBuildBudgetKey || row.rowKey === budgetKey) &&
      (!budgetKey?.startsWith('audience:') ||
        !dispatchFingerprint ||
        !row.fingerprint ||
        row.fingerprint === dispatchFingerprint),
  )
  const effectiveRows = rows.filter((r) => !isPreStartAbort(r))
  const attempts = effectiveRows.length
  const preStartAborts = preStartRows.length
  if (attempts >= MAX_VALIDATION_ATTEMPTS_PER_VERSION || preStartAborts >= 4) {
    return { attempts, preStartAborts, exhausted: true, backoffActive: false, nextEligibleAt: null }
  }
  let nextEligibleMs = 0
  if (attempts > 0) {
    const lastMs = parseSqliteTimestamp(effectiveRows[0]?.at)
    const delayMs = VALIDATION_BACKOFF_MS[Math.min(attempts, VALIDATION_BACKOFF_MS.length - 1)]
    if (lastMs !== null && lastMs + delayMs > now) {
      nextEligibleMs = Math.max(nextEligibleMs, lastMs + delayMs)
    }
  }
  if (preStartAborts >= 2) {
    const PRE_START_BACKOFF_MS = [0, 0, 120_000, 300_000]
    const lastPreStartMs = parseSqliteTimestamp(preStartRows[0]?.at)
    const delayMs = PRE_START_BACKOFF_MS[Math.min(preStartAborts, PRE_START_BACKOFF_MS.length - 1)]
    if (lastPreStartMs !== null && lastPreStartMs + delayMs > now) {
      nextEligibleMs = Math.max(nextEligibleMs, lastPreStartMs + delayMs)
    }
  }
  if (nextEligibleMs > now) {
    return {
      attempts,
      preStartAborts,
      exhausted: false,
      backoffActive: true,
      nextEligibleAt: new Date(nextEligibleMs).toISOString(),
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

  const withRecoveryCols = hasRecoveryColumns(db)
  const unresolvedJobs = db
    .prepare(
      `SELECT j.id, j.vehicle_id vehicleId, j.status, j.paused, j.extension_visible visible,
        ${withRecoveryCols ? "COALESCE(j.recovery_state,'') recoveryState," : "'' recoveryState,"}
        j.fill_report fillReport,j.recovery_attempts recoveryAttempts,
        CASE WHEN datetime(j.lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END hasActiveLease,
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
    recoveryState: string
    fillReport: string | null
    recoveryAttempts: number
    hasActiveLease: number
    vehicleStatus: string
    soldAt: string | null
  }>

  const activeFilling = unresolvedJobs.find((j) => j.status === 'filling' || j.hasActiveLease === 1)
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

  const circuitBreaker = account.paused !== 0 && isSelectorCircuitBreakerPause(account)
  const pausedBaseline = circuitBreaker
    ? latestSelectorFailureVersionForAccount(
        db,
        organizationId,
        account.id,
        account.pauseSelectorVersion,
      )
    : null
  const blocked = (
    state: Extract<JobRecoveryDecision, { eligible: false }>['state'],
    reason: string,
    jobId: number | null = null,
    previousSelectorVersion: string | null = null,
    rest: Partial<Extract<JobRecoveryDecision, { eligible: false }>> = {},
  ): Extract<JobRecoveryDecision, { eligible: false }> => ({
    eligible: false,
    state,
    reason,
    previousSelectorVersion,
    loadedSelectorVersion: loadedSelectorVersion || null,
    attemptsSoFar: 0,
    nextEligibleAt: null,
    blockingJobId: jobId,
    classification: null,
    ...rest,
  })

  if (account.paused !== 0 && !circuitBreaker) {
    return blocked('manual_pause', account.pauseReason || 'Automação pausada no servidor.')
  }

  const evaluateJob = (
    job: {
      id: number
      vehicleId: number
      status: string
      paused: number
      visible: number
      vehicleStatus: string
      soldAt: string | null
      fillReport: string | null
    },
    assessment?: JobReconciliationAssessment,
  ): JobRecoveryDecision => {
    const lastFailure = latestJobValidationFailure(db, organizationId, account.id, job.id)
    const pendingBaseline =
      job.status === 'pending' && !circuitBreaker ? sanitizeBuildIdentity(lastFailure) : {}
    const previous =
      pendingBaseline.selectorConfigVersion || assessment?.failedSelectorVersion || pausedBaseline
    const lastDomain = lastFailure?.domain
    const historicalDomain = jobReportFailureDomain(parseEvidenceRecord(job.fillReport), assessment)
    const domain =
      lastDomain && lastDomain !== 'unknown'
        ? lastDomain
        : historicalDomain !== 'unknown'
          ? historicalDomain
          : circuitBreaker
            ? 'selectors'
            : 'unknown'
    const reject = (
      state: Extract<JobRecoveryDecision, { eligible: false }>['state'],
      reason: string,
      rest: Partial<Extract<JobRecoveryDecision, { eligible: false }>> = {},
    ) =>
      blocked(state, reason, job.id, previous, {
        classification: assessment?.classification ?? null,
        failureDomain: domain,
        ...rest,
      })

    const block = (code: string, detail: string, conflictingJobId?: number) =>
      reject('not_recoverable', `Trabalho #${job.id}: ${detail}`, {
        recoveryBlockCode: code,
        ...(conflictingJobId ? { conflictingJobId } : {}),
      })
    if (assessment && !assessment.safeForSelectorRecovery)
      return block('reconciliation', assessment.reason)
    if (job.vehicleStatus === 'Vendido' || job.soldAt !== null)
      return block('vehicle_sold', 'veículo marcado como vendido.')
    if (job.paused !== 0) return block('job_paused', 'trabalho pausado.')
    if (job.visible !== 1) return block('job_hidden', 'trabalho oculto para o executor.')
    if (options.quarantinedJobIds.has(job.id))
      return block('quarantined_result', 'resultado local em quarentena.')
    if (openResultConflict(db, organizationId, job.id))
      return block('result_conflict', 'conflito de resultado em aberto.')
    if (!assessment && fullHistoryPublicationMayExist(db, organizationId, job.id))
      return block('publication_history', 'o histórico indica possível publicação.')
    const duplicate = options.publicationDuplicateRisk(organizationId, job.vehicleId, job.id)
    if (duplicate)
      return block(
        typeof duplicate.type === 'string' ? duplicate.type : 'duplicate_risk',
        `risco de duplicidade. ${duplicate.message}`,
        typeof duplicate.jobId === 'number' ? duplicate.jobId : undefined,
      )
    const competing = competingVehicleExecution(db, organizationId, job.vehicleId, job.id)
    if (competing)
      return reject(
        'waiting_vehicle',
        `Trabalho #${job.id} aguarda o trabalho #${competing.id} do mesmo veículo terminar.`,
        { recoveryBlockCode: 'vehicle_execution_conflict', conflictingJobId: competing.id },
      )
    const competingJobId = conflictingVehicleRecoveryJob(
      db,
      organizationId,
      job.vehicleId,
      job.id,
      true,
    )
    if (competingJobId !== null)
      return block(
        'vehicle_execution_conflict',
        `o trabalho #${competingJobId} do mesmo veículo tem execução, reserva ou resultado pendente de reconciliação.`,
        competingJobId,
      )
    const baseline = { ...readJobFailureBuild(db, organizationId, job.id), ...pendingBaseline }
    const buildCheck = compareBuildRelevance(
      loadedBuildClean,
      { ...baseline, selectorConfigVersion: previous || '' },
      domain,
      expectedBuild,
    )
    const selectorNewer =
      previous !== null && isNewerSelectorVersion(loadedSelectorVersion, previous)
    const audience = domain === 'audience_availability'
    if (
      !hasValidLoadedVersion ||
      buildCheck.status === 'incompatible_build' ||
      (audience && previous && isNewerSelectorVersion(previous, loadedSelectorVersion))
    ) {
      return reject('outdated_extension', buildCheck.reason, { buildRelevance: buildCheck.status })
    }
    if (!previous && !audience) {
      return reject(
        'unknown_baseline_version',
        'Versão da falha anterior do trabalho #' + job.id + ' não identificada.',
      )
    }
    if (!audience && !selectorNewer && buildCheck.status !== 'relevant_fix') {
      return reject('outdated_extension', buildCheck.reason, { buildRelevance: buildCheck.status })
    }

    let budgetKey = computedBudgetKey
    let availabilityBudget: ReturnType<typeof audienceValidationBudget> | undefined
    const plan = readJobAudiencePlan(db, organizationId, account.id, job.id, now)
    if (plan.restriction || (audience && plan.source === 'marketplace_only')) {
      return reject(
        'audience_blocked',
        plan.ambiguityReason ||
          'Destinos obrigatórios do trabalho #' +
            job.id +
            ' indisponíveis na configuração atual (' +
            (plan.restriction || 'historical_audience_unavailable') +
            ').',
      )
    }
    if (audience) {
      availabilityBudget = audienceValidationBudget(
        db,
        organizationId,
        account.id,
        job.id,
        plan,
        now,
      )
      budgetKey = availabilityBudget.key
      if (availabilityBudget.exhausted) {
        return reject(
          'audience_blocked',
          'Trabalho #' +
            job.id +
            ' aguarda nova evidência de disponibilidade dos destinos obrigatórios.',
          { attemptsSoFar: availabilityBudget.attempts, budgetKey },
        )
      }
    }
    const budget = validationBudgetForVersion(
      db,
      organizationId,
      account.id,
      loadedSelectorVersion,
      now,
      budgetKey,
      job.id,
      loadedBuildClean.buildFingerprint,
    )
    const attemptsSoFar = availabilityBudget?.attempts ?? budget.attempts
    if (budget.preStartAborts >= 4 || (!audience && budget.exhausted)) {
      return reject(
        'validation_exhausted',
        budget.preStartAborts >= 4
          ? `Trabalho #${job.id} atingiu o limite de falhas antes do início no executor.`
          : 'Limite de validação em rascunho atingido para o trabalho #' + job.id + '.',
        {
          attemptsSoFar,
          preStartAborts: budget.preStartAborts,
          budgetKey,
          ...(budget.preStartAborts >= 4 ? { failureDomain: 'background_dispatch' as const } : {}),
        },
      )
    }
    const nextEligibleAt =
      availabilityBudget?.nextEligibleAt || (budget.backoffActive ? budget.nextEligibleAt : null)
    if (nextEligibleAt) {
      return reject(
        'validation_backoff',
        'Aguardando backoff antes de revalidar o trabalho #' + job.id + '.',
        { attemptsSoFar, nextEligibleAt, preStartAborts: budget.preStartAborts, budgetKey },
      )
    }
    return {
      eligible: true,
      trigger: circuitBreaker ? 'selector_circuit_breaker' : 'pre_publish_review',
      jobId: job.id,
      candidateStatus: job.status === 'pending' ? 'pending' : 'awaiting_confirmation',
      previousSelectorVersion: previous || '',
      loadedSelectorVersion,
      attemptsSoFar,
      allowRelevantBuildUpgrade:
        !selectorNewer && (audience || buildCheck.status === 'relevant_fix'),
      budgetKey,
      failureDomain: domain,
      loadedBuildFingerprint: loadedBuildClean.buildFingerprint || '',
      reason: audience
        ? 'Validando em rascunho os destinos autorizados do trabalho #' + job.id + '.'
        : 'Validando o trabalho #' +
          job.id +
          ' em rascunho com seletores ' +
          loadedSelectorVersion +
          '.',
    }
  }

  const jobDecisions = new Map<number, JobRecoveryDecision>()
  const reviews = reviewAssessments.sort(
    (a, b) => a.job.recoveryAttempts - b.job.recoveryAttempts || a.job.id - b.job.id,
  )
  for (const { job, assessment } of reviews) {
    const decision = evaluateJob(job, assessment)
    jobDecisions.set(job.id, decision)
    if (decision.eligible) return { ...decision, jobDecisions }
  }

  // A successful probe releases only the profile's selector pause. Other pending
  // jobs with a failed validation still need their own successful draft.
  if (circuitBreaker || withRecoveryCols) {
    const pending = db
      .prepare(
        `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible visible,
         j.fill_report fillReport,j.recovery_state recoveryState,v.status vehicleStatus,v.sold_at soldAt
       FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
         AND j.paused=0 AND j.extension_visible=1 AND j.publish_attempt_at IS NULL
         ${circuitBreaker ? '' : "AND j.recovery_state IN ('validation_failed','validation_aborted','isolated_exhausted')"}
         AND (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at)<=CURRENT_TIMESTAMP)
       ORDER BY j.recovery_attempts,j.queue_priority,COALESCE(j.scheduled_at,j.created_at),j.id`,
      )
      .all(organizationId, account.id) as Array<
      Parameters<typeof evaluateJob>[0] & { recoveryState: string }
    >
    for (const job of pending) {
      if (
        !circuitBreaker &&
        job.recoveryState !== 'validation_failed' &&
        !jobHasUnresolvedAudienceValidation(db, organizationId, account.id, job.id)
      )
        continue
      const decision = evaluateJob(job)
      jobDecisions.set(job.id, decision)
      if (decision.eligible) return { ...decision, jobDecisions }
    }
  }

  const remaining = [...jobDecisions.values()]
  const fallback =
    remaining.find(
      (decision) =>
        !decision.eligible &&
        !['audience_blocked', 'validation_exhausted'].includes(decision.state),
    ) || remaining[0]
  if (fallback) return { ...fallback, jobDecisions }

  return circuitBreaker
    ? blocked(
        pausedBaseline ? 'no_validation_job' : 'unknown_baseline_version',
        pausedBaseline
          ? 'Nenhum trabalho elegível para validar o circuito de seletores.'
          : 'Versão anterior dos seletores não identificada.',
        null,
        pausedBaseline,
      )
    : blocked('idle', 'Nenhum bloqueio pendente de recuperação.')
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
      audienceStage.transitionPending !== true &&
      (truthyFlag(audienceStage.hasGroupControls) ||
        [1, 2].includes(Number(audienceStage.buttonState))) &&
      Number(audienceStage.stabilityObservations) >= 2)
  const groupsStageContradiction = raw.groupsStageRecognized === true && report.advanced !== true
  const groupsStageRecognized =
    !groupsStageContradiction &&
    report.advanced === true &&
    raw.groupsStageRecognized === true &&
    audienceControlsConfirmed

  const authorizedGroups = new Set(
    (ctx.authorizedGroupTargets || []).map(canonicalGroupTarget).filter(Boolean),
  )
  const reportRecord = report as Record<string, unknown>
  const groupOutcomes = Array.isArray(raw.groupOutcomes)
    ? raw.groupOutcomes
    : Array.isArray(reportRecord.groupOutcomes)
      ? reportRecord.groupOutcomes
      : []
  const confirmedGroupOutcomes = new Set(
    [...verifiedGroupOutcomeTargets(groupOutcomes)].filter((target) =>
      authorizedGroups.has(target),
    ),
  )
  const selectedCountAndOutcomesMatch = matchesAuthorizedAudience(
    ctx.authorizedGroupTargets || [],
    {
      selectedGroups: report.selectedGroups,
      missingGroups: groupsUnavailable,
      groupOutcomes,
    },
  )
  const groupsSelectionConfirmed =
    ctx.commandPurpose !== 'draft_validation' ||
    ((authorizedGroups.size > 0 || ctx.marketplaceOnlyAuthorized === true) &&
      selectedCountAndOutcomesMatch &&
      raw.groupsSelectionComplete !== false &&
      raw.unexpectedGroupsSelected !== true &&
      Number.isSafeInteger(groupsExpected) &&
      groupsExpected === authorizedGroups.size &&
      Number.isSafeInteger(groupsConfirmed) &&
      groupsConfirmed === authorizedGroups.size &&
      groupsUnavailable.length === 0)

  const observedDomSummary =
    asRecord(raw.audienceObservationSummary) ??
    asRecord(reportRecord.audienceObservationSummary) ??
    null
  const audienceSummary = summarizeAudienceOutcomes(
    groupOutcomes,
    authorizedGroups.size || (Number.isSafeInteger(groupsExpected) ? groupsExpected : 0),
    confirmedGroupOutcomes.size,
    observedDomSummary,
  )

  const reasonsBeforeAudience = reasons.length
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
    if (raw.unexpectedGroupsSelected === true) {
      reasons.push('Há grupos selecionados fora do plano autorizado.')
    } else if (authorizedGroups.size === 0) {
      reasons.push(
        'Etapa de grupos reconhecida, mas nenhum grupo autorizado foi configurado para validação.',
      )
    } else {
      const breakdown: string[] = []
      const st = audienceSummary.countsByStatus
      if (st.identity_unobservable) {
        breakdown.push(`identidade não observável no DOM: ${st.identity_unobservable}`)
      }
      if (st.ambiguous_identity) {
        breakdown.push(`identidade ambígua: ${st.ambiguous_identity}`)
      }
      if (st.identity_mismatch) {
        breakdown.push(`identidade divergente: ${st.identity_mismatch}`)
      }
      if (st.platform_restricted) {
        breakdown.push(`restrição da plataforma: ${st.platform_restricted}`)
      }
      if (st.permission_denied) {
        breakdown.push(`sem permissão comprovada: ${st.permission_denied}`)
      }
      if (st.confirmation_unknown) {
        breakdown.push(`confirmação do controle incerta: ${st.confirmation_unknown}`)
      }
      if (st.list_incomplete) {
        breakdown.push(`lista de audiência sem conclusão: ${st.list_incomplete}`)
      }
      if (st.not_found) {
        breakdown.push(`ausentes na lista visível: ${st.not_found}`)
      }
      const unavailNote =
        breakdown.length > 0
          ? `; diagnóstico: ${breakdown.join(', ')}`
          : groupsUnavailable.length
            ? `; indisponíveis: ${groupsUnavailable.map(String).slice(0, 5).join(', ')}`
            : ''
      reasons.push(
        `Etapa de grupos reconhecida, mas seleção de grupos incompleta (${confirmedGroupOutcomes.size}/${authorizedGroups.size} confirmados${unavailNote}).`,
      )
    }
  }

  const audienceReasonCount = reasons.length - reasonsBeforeAudience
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

  const technicalProofComplete =
    fieldsConfirmed === fieldsTotal &&
    locationOk &&
    optionsOk &&
    dependenciesOk &&
    photosOk &&
    nativeFormValid &&
    !report.layoutDriftSuspected &&
    !selectorHealth.severe
  const computedFailureDomain: FailureDomain | undefined =
    reasons.length === 0
      ? undefined
      : !technicalProofComplete
        ? report.notFoundFields.length > 0
          ? 'selectors'
          : 'engine'
        : inferFailureDomain({
            missingFields,
            notFoundFields: report.notFoundFields,
            groupOutcomesMissing:
              ctx.commandPurpose === 'draft_validation' &&
              authorizedGroups.size > 0 &&
              groupOutcomes.length === 0,
            groupOutcomes: groupOutcomes
              .map((item) => asRecord(item))
              .filter((item): item is Record<string, unknown> => Boolean(item))
              .map((item) => ({
                status: typeof item.status === 'string' ? item.status : undefined,
                identityMatched: item.identityMatched === true,
                availability: typeof item.availability === 'string' ? item.availability : undefined,
                permission: typeof item.permission === 'string' ? item.permission : undefined,
                failureReason:
                  typeof item.failureReason === 'string' ? item.failureReason : undefined,
              })),
            groupsStageRecognized,
            missingGroups: groupsUnavailable.map(String),
            flowIssues: report.flowIssues,
            classification:
              fieldsConfirmed < fieldsTotal
                ? 'selector_or_form_failure'
                : 'pre_publish_fill_failure',
          })

  const audienceOnlyFailure =
    ctx.commandPurpose === 'draft_validation' &&
    technicalProofComplete &&
    groupsStageRecognized &&
    !groupsSelectionConfirmed &&
    authorizedGroups.size > 0 &&
    groupOutcomes.some((rawOutcome) => {
      const outcome = asRecord(rawOutcome)
      return (
        outcome &&
        authorizedGroups.has(canonicalGroupTarget(outcome.expected)) &&
        typeof outcome.status === 'string' &&
        outcome.status !== 'confirmed'
      )
    }) &&
    audienceReasonCount > 0 &&
    reasons.length === audienceReasonCount &&
    raw.unexpectedGroupsSelected !== true &&
    !audienceSummary.countsByPermission.denied &&
    Boolean(expectedFingerprint && executedFingerprint === expectedFingerprint)

  return {
    passed: reasons.length === 0,
    ...(audienceOnlyFailure ? { audienceOnlyFailure } : {}),
    fieldsConfirmed,
    fieldsTotal,
    locationOk,
    optionsOk,
    dependenciesOk,
    photosOk,
    nativeFormValid,
    groupsStageRecognized,
    groupsSelectionConfirmed,
    groupsExpected:
      ctx.commandPurpose === 'draft_validation'
        ? authorizedGroups.size
        : Number.isSafeInteger(groupsExpected)
          ? groupsExpected
          : 0,
    groupsConfirmed:
      ctx.commandPurpose === 'draft_validation'
        ? confirmedGroupOutcomes.size
        : Number.isSafeInteger(groupsConfirmed)
          ? groupsConfirmed
          : 0,
    groupsUnavailable: groupsUnavailable.map(String).slice(0, 20),
    audienceStage: audienceStage
      ? {
          state: String(audienceStage.state || '').slice(0, 40),
          stable: audienceStage.stable === true,
          controlsConfirmed: audienceStage.controlsConfirmed === true,
          stabilityObservations: Math.max(
            0,
            Math.min(10, Number(audienceStage.stabilityObservations) || 0),
          ),
          urlMatched: truthyFlag(audienceStage.urlMatched) ? 1 : 0,
          hasGroupControls: truthyFlag(audienceStage.hasGroupControls) ? 1 : 0,
          buttonState: [1, 2].includes(Number(audienceStage.buttonState))
            ? Number(audienceStage.buttonState)
            : 0,
          ...(typeof audienceStage.transitionPending === 'boolean'
            ? { transitionPending: audienceStage.transitionPending }
            : {}),
        }
      : null,
    audienceSummary,
    ...(computedFailureDomain ? { failureDomain: computedFailureDomain } : {}),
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
    priorRecoveryState?: string
    instanceId?: string
    policyRevision?: number
  },
) {
  if (!hasValidationTable(db)) return
  const initialEvidenceObj: Record<string, unknown> = {
    evidenceVersion: 1,
    evidenceSchemaVersion: 2,
    executionIdentity: {
      commandUid: input.commandUid,
      jobId: input.jobId,
      accountId: input.accountId,
      ...(input.instanceId ? { instanceId: input.instanceId } : {}),
      ...(Number.isSafeInteger(input.policyRevision)
        ? { policyRevision: input.policyRevision }
        : {}),
      commandPurpose: 'draft_validation',
    },
  }
  if (Number.isSafeInteger(input.expectedPhotoCount) && (input.expectedPhotoCount ?? 0) > 0) {
    initialEvidenceObj.expectedPhotoCount = input.expectedPhotoCount
  }
  if (input.allowRelevantBuildUpgrade) {
    initialEvidenceObj.allowRelevantBuildUpgrade = true
  }
  if (input.buildFingerprint) {
    initialEvidenceObj.expectedBuildFingerprint = input.buildFingerprint
  }
  if (input.failureDomain) initialEvidenceObj.planningFailureDomain = input.failureDomain
  if (input.priorRecoveryState) {
    initialEvidenceObj.priorRecoveryState = String(input.priorRecoveryState).slice(0, 40)
  }
  const initialEvidence = validationEvidenceJson({}, initialEvidenceObj, {
    status: 'pending',
    selectorConfigVersion: sanitizeVersionToken(input.loadedSelectorVersion),
    executionEngineVersion: sanitizeVersionToken(input.executionEngineVersion),
    evidenceContractVersion: sanitizeVersionToken(input.evidenceContractVersion),
    buildFingerprint: String(input.buildFingerprint || '').slice(0, 64),
    extensionVersion: sanitizeVersionToken(input.extensionVersion),
  })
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
  const existing = parseEvidenceRecord(row.evidenceJson)
  existing.expectedPhotoCount = expectedPhotoCount
  const updatedJson = validationEvidenceJson({}, existing, { expectedPhotoCount })
  db.prepare(`UPDATE selector_recovery_validations SET evidence_json=? WHERE id=?`).run(
    updatedJson,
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
  budgetKey?: string
} | null {
  if (!hasValidationTable(db) || !commandUid) return null
  try {
    const withBuild = hasValidationBuildColumns(db)
    const row = db
      .prepare(
        withBuild
          ? `SELECT id, previous_selector_version previousSelectorVersion,
               loaded_selector_version loadedSelectorVersion, status,
               build_fingerprint buildFingerprint, budget_key budgetKey, evidence_json evidenceJson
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
          budgetKey?: string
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
      budgetKey: row.budgetKey || '',
      allowRelevantBuildUpgrade,
    }
  } catch {
    return null
  }
}

export function readValidationPlanningDomain(
  status: unknown,
  storedDomain: unknown,
  rawEvidence: unknown,
) {
  const evidence = parseEvidenceRecord(rawEvidence)
  const planned =
    evidence.planningFailureDomain ?? asRecord(evidence.technicalFailures)?.planningFailureDomain
  if (typeof planned === 'string' && planned) return planned
  return status !== 'failed' && typeof storedDomain === 'string' && storedDomain
    ? storedDomain
    : undefined
}

export function draftAbortFailureDomain(reason: string): FailureDomain {
  if (
    isPreStartFailure(reason) ||
    ['acknowledged_never_started', 'start_response_lost_tab_closed'].includes(reason)
  )
    return 'background_dispatch'
  if (
    reason === 'draft_validation_stage_timeout' ||
    reason === 'draft_validation_deadline_exceeded'
  )
    return 'engine'
  return 'unknown'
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
  const dispatchFailure = isPreStartFailure(reason) && hasValidationBuildColumns(db)
  const evidenceJson = validationEvidenceJson(evidence, parseEvidenceRecord(row.evidenceJson), {
    status: 'aborted',
    failureDomain: draftAbortFailureDomain(reason),
    failureReason: reason.slice(0, 500),
  })
  db.prepare(
    `UPDATE selector_recovery_validations
     SET status='aborted',failure_reason=?,evidence_json=?,completed_at=CURRENT_TIMESTAMP
       ${dispatchFailure ? ",failure_domain='background_dispatch'" : ''}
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
  let closeCircuitOnAudienceFailure = false
  if (input.verdict.passed || input.verdict.audienceOnlyFailure) {
    const acc = db
      .prepare(
        `SELECT a.automation_paused paused, a.automation_pause_source pauseSource,
          a.automation_pause_reason pauseReason, a.automation_pause_selector_version pauseSelectorVersion,
          a.status, COALESCE(u.active, 0) ownerActive,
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
          pauseSelectorVersion?: string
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
    closeCircuitOnAudienceFailure = Boolean(
      input.verdict.audienceOnlyFailure &&
      acc &&
      isSelectorCircuitBreakerPause(acc) &&
      acc.pauseSelectorVersion &&
      isNewerSelectorVersion(cleanSelectorVersion, acc.pauseSelectorVersion),
    )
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
      const parsedExisting = parseEvidenceRecord(existing.evidenceJson)
      const reportedBuild = sanitizeBuildIdentity({
        selectorConfigVersion: cleanSelectorVersion,
        executionEngineVersion: input.report.executionEngineVersion,
        evidenceContractVersion: input.report.evidenceContractVersion,
        buildFingerprint: input.report.buildFingerprint,
        buildCommit: input.report.buildCommit,
      })
      const existingExecId = asRecord(parsedExisting.executionIdentity) || {}
      const reportExecId = asRecord(input.report.executionIdentity) || {}
      const mergedExecutionIdentity = {
        ...existingExecId,
        ...reportExecId,
        commandUid: input.commandUid,
        jobId: input.jobId,
        accountId: input.accountId,
        commandPurpose: 'draft_validation',
      }
      const persistedEvidenceJson = validationEvidenceJson(input.report, parsedExisting, {
        status: input.verdict.passed ? 'passed' : 'failed',
        audienceOnlyFailure: input.verdict.audienceOnlyFailure === true,
        failureReason: input.verdict.failureReason,
        failureDomain: input.verdict.failureDomain || '',
        fieldsConfirmed: input.verdict.fieldsConfirmed,
        fieldsTotal: input.verdict.fieldsTotal,
        locationOk: input.verdict.locationOk,
        optionsOk: input.verdict.optionsOk,
        dependenciesOk: input.verdict.dependenciesOk,
        photosOk: input.verdict.photosOk,
        nativeFormValid: input.verdict.nativeFormValid,
        groupsStageRecognized: input.verdict.groupsStageRecognized,
        groupsSelectionConfirmed: input.verdict.groupsSelectionConfirmed,
        executionIdentity: mergedExecutionIdentity,
      })
      if (hasValidationBuildColumns(db)) {
        db.prepare(
          `UPDATE selector_recovery_validations
           SET status=?,loaded_selector_version=CASE WHEN ?!=0 AND ?!='' THEN ? ELSE loaded_selector_version END,
               extension_version=CASE WHEN ?!='' THEN ? ELSE extension_version END,
               execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
               evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
               build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
               failure_domain=CASE WHEN ?!='' THEN ? ELSE failure_domain END,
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
          reportedBuild.executionEngineVersion || '',
          reportedBuild.executionEngineVersion || '',
          reportedBuild.evidenceContractVersion || '',
          reportedBuild.evidenceContractVersion || '',
          reportedBuild.buildFingerprint || '',
          reportedBuild.buildFingerprint || '',
          input.verdict.failureDomain || '',
          input.verdict.failureDomain || '',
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
          persistedEvidenceJson,
          existing.id,
        )
      } else {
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
          persistedEvidenceJson,
          existing.id,
        )
      }
    }
  }

  recordExecutorValidationResult(db, input.organizationId, input.accountId, {
    status: input.verdict.passed ? 'passed' : 'failed',
    selectorConfigVersion: cleanSelectorVersion,
    extensionVersion: cleanExtVersion,
    summary,
  })

  let circuitBreakerClosed = false
  if (input.verdict.passed || closeCircuitOnAudienceFailure) {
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
          audienceOnlyFailure: closeCircuitOnAudienceFailure && !input.verdict.passed,
        },
      )
    }
  }
  if (input.verdict.passed) {
    // Requeue the validated job while retaining its publication schedule.
    if (hasRecoveryColumns(db)) {
      db.prepare(
        `UPDATE publication_jobs
         SET status='pending',error_code=NULL,started_at=NULL,filled_at=NULL,
             last_lease_token=COALESCE(lease_token,last_lease_token),
             lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
             execution_stage='',execution_stage_updated_at=NULL,
             recovery_state='validated_recovered',last_recovery_at=CURRENT_TIMESTAMP,
             last_recovery_selector_version=?,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(cleanSelectorVersion, input.jobId, input.organizationId)
    } else {
      db.prepare(
        `UPDATE publication_jobs
         SET status='pending',error_code=NULL,started_at=NULL,filled_at=NULL,
             last_lease_token=COALESCE(lease_token,last_lease_token),
             lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(input.jobId, input.organizationId)
    }

    const recoveredJobIds = [input.jobId]

    // Also recover any other awaiting_confirmation jobs on this exact profile whose full history
    // proves safe pre-publish selector failure on an older selector version.
    const otherReviews = db
      .prepare(
        `SELECT j.id, j.vehicle_id vehicleId, j.fill_report fillReport, v.status vehicleStatus, v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='awaiting_confirmation'
           AND j.id<>? AND j.paused=0 AND j.extension_visible=1
           AND j.lease_token IS NULL`,
      )
      .all(input.organizationId, input.accountId, input.jobId) as Array<{
      id: number
      vehicleId: number
      fillReport: string | null
      vehicleStatus: string
      soldAt: string | null
    }>
    for (const other of otherReviews) {
      if (other.vehicleStatus === 'Vendido' || other.soldAt !== null) continue
      if (input.publicationDuplicateRisk?.(input.organizationId, other.vehicleId, other.id))
        continue
      if (vehicleRecoveryConflict(db, input.organizationId, other.vehicleId, other.id)) continue
      const assessment = classifyJobReconciliation(db, input.organizationId, other.id)
      if (!assessment || !assessment.safeForSelectorRecovery || !assessment.failedSelectorVersion) {
        continue
      }
      const otherDomain = jobReportFailureDomain(parseEvidenceRecord(other.fillReport), assessment)
      if (
        otherDomain === 'audience_availability' ||
        otherDomain === 'audience_identity' ||
        jobHasUnresolvedAudienceValidation(db, input.organizationId, input.accountId, other.id)
      )
        continue
      const otherSelectorNewer = isNewerSelectorVersion(
        cleanSelectorVersion,
        assessment.failedSelectorVersion,
      )
      const loadedBuildForCascade = sanitizeBuildIdentity({
        ...input.report,
        selectorConfigVersion: cleanSelectorVersion,
      })
      const otherBuildRelevant =
        !otherSelectorNewer &&
        Boolean(loadedBuildForCascade.buildFingerprint) &&
        compareBuildRelevance(
          loadedBuildForCascade,
          {
            ...readJobFailureBuild(db, input.organizationId, other.id),
            selectorConfigVersion: assessment.failedSelectorVersion,
          },
          inferFailureDomain({
            classification: assessment.classification,
            errorCode: assessment.reason,
            missingFields: assessment.missingFields,
          }),
          getExpectedExtensionBuildIdentity(),
        ).status === 'relevant_fix'
      if (!otherSelectorNewer && !otherBuildRelevant) {
        continue
      }
      if (hasRecoveryColumns(db)) {
        db.prepare(
          `UPDATE publication_jobs
           SET status='pending',error_code=NULL,started_at=NULL,filled_at=NULL,
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               recovery_state='validated_recovered',last_recovery_at=CURRENT_TIMESTAMP,
               last_recovery_selector_version=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='awaiting_confirmation'`,
        ).run(cleanSelectorVersion, other.id, input.organizationId)
      } else {
        db.prepare(
          `UPDATE publication_jobs
           SET status='pending',error_code=NULL,started_at=NULL,filled_at=NULL,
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

  // Validation failed: preserve protective pause/block, original failed selector baseline,
  // AND any prior isolated_exhausted state (so a failed validation never clobbers isolation!).
  const nextJobStatus: 'pending' | 'awaiting_confirmation' =
    input.preValidationStatus === 'pending' ? 'pending' : 'awaiting_confirmation'
  const priorRecoveryState = readPriorRecoveryStateForCommand(
    db,
    input.organizationId,
    input.commandUid,
  )
  const restoredRecoveryState =
    priorRecoveryState === 'isolated_exhausted' && nextJobStatus === 'awaiting_confirmation'
      ? 'isolated_exhausted'
      : 'validation_failed'

  if (hasRecoveryColumns(db)) {
    db.prepare(
      `UPDATE publication_jobs
       SET status=?,
           last_lease_token=COALESCE(lease_token,last_lease_token),
           lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
           execution_stage='',execution_stage_updated_at=NULL,
           recovery_state=?,recovery_attempts=COALESCE(recovery_attempts,0)+1,
           last_recovery_at=CURRENT_TIMESTAMP,last_recovery_selector_version=?,
           updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=?`,
    ).run(
      nextJobStatus,
      restoredRecoveryState,
      cleanSelectorVersion,
      input.jobId,
      input.organizationId,
    )
  } else {
    db.prepare(
      `UPDATE publication_jobs
       SET status=?,
           last_lease_token=COALESCE(lease_token,last_lease_token),
           lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=?`,
    ).run(nextJobStatus, input.jobId, input.organizationId)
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
    circuitBreakerClosed,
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
              failure_domain failureDomain,
              evidence_json evidenceJson,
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
          failureDomain?: string
          evidenceJson?: string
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
      failureDomain:
        row.status === 'aborted'
          ? draftAbortFailureDomain(row.failureReason)
          : row.status === 'failed'
            ? row.failureDomain || undefined
            : undefined,
      planningFailureDomain: readValidationPlanningDomain(
        row.status,
        row.failureDomain,
        row.evidenceJson,
      ),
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
           FROM central_execution_commands c
           WHERE c.organization_id=? AND c.social_account_id=? AND c.command_purpose='draft_validation'
             AND EXISTS(SELECT 1 FROM selector_recovery_validations v
               WHERE v.organization_id=c.organization_id AND v.social_account_id=c.social_account_id
                 AND v.publication_job_id=c.publication_job_id AND v.command_uid=c.command_uid AND v.status='pending')
             AND ((c.delivery_state IN ('issued','delivered','acknowledged') AND datetime(c.expires_at)>CURRENT_TIMESTAMP)
               OR (c.delivery_state='started' AND EXISTS(SELECT 1 FROM publication_jobs j
                 WHERE j.organization_id=c.organization_id AND j.id=c.publication_job_id
                   AND j.social_account_id=c.social_account_id AND j.status='filling'
                   AND j.lease_token=c.reservation_token AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP)))
           ORDER BY c.id DESC LIMIT 1`,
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
      state:
        activeValidationCmd.deliveryState === 'started'
          ? ('validating' as const)
          : ('validation_pending' as const),
      reason:
        activeValidationCmd.deliveryState === 'started'
          ? 'Validação em rascunho em execução para o trabalho #' + activeValidationCmd.jobId + '.'
          : 'Comando de validação do trabalho #' + activeValidationCmd.jobId + ' aguarda início.',
      attempts: validationBudgetForVersion(
        db,
        organizationId,
        account.id,
        loadedSelectorVersion,
        now,
        budgetKey,
        activeValidationCmd.jobId,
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
      publicationDuplicateRisk: (org, vehicle, job) =>
        publicationDuplicateRisk(db, org, vehicle, job, true),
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
    recoveryBlockCode: decision.recoveryBlockCode,
    conflictingJobId: decision.conflictingJobId,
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
