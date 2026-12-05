import type { DatabaseSync } from 'node:sqlite'
import {
  classifyJobReconciliation,
  fullHistoryPublicationMayExist,
  type JobReconciliationAssessment,
} from './execution-reconciliation.ts'
import { openResultConflict } from './result-conflicts.ts'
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

export const MAX_VALIDATION_ATTEMPTS_PER_VERSION = 2
export const VALIDATION_BACKOFF_MS = [0, 5 * 60 * 1000] as const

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
  missingFields: string[]
  failureReason: string
}

export type LatestValidationRecord = {
  id: number
  jobId: number | null
  commandUid: string
  previousSelectorVersion: string
  loadedSelectorVersion: string
  extensionVersion: string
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

function hasRecoveryColumns(db: DatabaseSync): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>
    return cols.some((c) => c.name === 'recovery_state')
  } catch {
    return false
  }
}

export function validationBudgetForVersion(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  loadedSelectorVersion: string,
  now = Date.now(),
): {
  attempts: number
  exhausted: boolean
  backoffActive: boolean
  nextEligibleAt: string | null
} {
  if (!hasValidationTable(db) || !loadedSelectorVersion) {
    return { attempts: 0, exhausted: false, backoffActive: false, nextEligibleAt: null }
  }
  const rows = db
    .prepare(
      `SELECT id, status, COALESCE(completed_at, started_at, created_at) at
       FROM selector_recovery_validations
       WHERE organization_id=? AND social_account_id=? AND loaded_selector_version=?
         AND status IN ('failed','aborted')
       ORDER BY id DESC`,
    )
    .all(organizationId, accountId, loadedSelectorVersion) as Array<{
    id: number
    status: string
    at: string | null
  }>
  const attempts = rows.length
  if (attempts >= MAX_VALIDATION_ATTEMPTS_PER_VERSION) {
    return { attempts, exhausted: true, backoffActive: false, nextEligibleAt: null }
  }
  if (attempts > 0) {
    const lastMs = parseSqliteTimestamp(rows[0]?.at)
    const delayMs = VALIDATION_BACKOFF_MS[Math.min(attempts, VALIDATION_BACKOFF_MS.length - 1)]
    if (lastMs !== null && lastMs + delayMs > now) {
      return {
        attempts,
        exhausted: false,
        backoffActive: true,
        nextEligibleAt: new Date(lastMs + delayMs).toISOString(),
      }
    }
  }
  return { attempts, exhausted: false, backoffActive: false, nextEligibleAt: null }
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
  },
): SelectorRecoveryDecision {
  const now = options.now ?? Date.now()
  const loadedSelectorVersion = sanitizeVersionToken(loadedSelectorVersionRaw)
  const hasValidLoadedVersion = parseSelectorVersion(loadedSelectorVersion) !== null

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
    if (
      !hasValidLoadedVersion ||
      !isNewerSelectorVersion(loadedSelectorVersion, previousSelectorVersion)
    ) {
      return {
        eligible: false,
        state: 'outdated_extension',
        previousSelectorVersion,
        loadedSelectorVersion: loadedSelectorVersion || null,
        attemptsSoFar: 0,
        nextEligibleAt: null,
        blockingJobId: null,
        classification: null,
        reason: loadedSelectorVersion
          ? `Executor ainda carrega seletores ${loadedSelectorVersion} (falha ocorreu em ${previousSelectorVersion}). Recarregue a extensão atualizada no Brave.`
          : `Executor não reportou versão carregada dos seletores (falha ocorreu em ${previousSelectorVersion}).`,
      }
    }

    const budget = validationBudgetForVersion(
      db,
      organizationId,
      account.id,
      loadedSelectorVersion,
      now,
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
        reason: `Validação controlada em rascunho falhou ${budget.attempts}x na versão ${loadedSelectorVersion}. Pausa mantida até nova atualização de seletores.`,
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
        reason: `Aguardando janela de espera antes de nova validação em rascunho na versão ${loadedSelectorVersion}.`,
      }
    }

    // Prefer a proven pre-publish awaiting_confirmation job on this profile (e.g. Pai Job #8).
    for (const { job, assessment } of reviewAssessments) {
      const jobFailedVersion = assessment.failedSelectorVersion || previousSelectorVersion
      if (
        !assessment.safeForSelectorRecovery ||
        !isNewerSelectorVersion(loadedSelectorVersion, jobFailedVersion)
      ) {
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
        reason: `Seletores atualizados (${jobFailedVersion} → ${loadedSelectorVersion}); validando trabalho #${job.id} em rascunho controlado.`,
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
        reason: `Seletores atualizados (${previousSelectorVersion} → ${loadedSelectorVersion}); validando circuito de seletores com trabalho #${candidate.id} em rascunho controlado.`,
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
  if (
    !hasValidLoadedVersion ||
    !isNewerSelectorVersion(loadedSelectorVersion, previousSelectorVersion)
  ) {
    return {
      eligible: false,
      state: 'outdated_extension',
      previousSelectorVersion,
      loadedSelectorVersion: loadedSelectorVersion || null,
      attemptsSoFar: 0,
      nextEligibleAt: null,
      blockingJobId: recoverable.job.id,
      classification: recoverable.assessment.classification,
      reason: loadedSelectorVersion
        ? `Executor carrega seletores ${loadedSelectorVersion}, igual ou inferior à falha (${previousSelectorVersion}) do trabalho #${recoverable.job.id}.`
        : `Executor não reportou versão de seletores carregada; trabalho #${recoverable.job.id} falhou em ${previousSelectorVersion}.`,
    }
  }

  const budget = validationBudgetForVersion(
    db,
    organizationId,
    account.id,
    loadedSelectorVersion,
    now,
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
      reason: `Validação em rascunho do trabalho #${recoverable.job.id} falhou ${budget.attempts}x na versão ${loadedSelectorVersion}.`,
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
      reason: `Aguardando janela de backoff antes de revalidar trabalho #${recoverable.job.id} na versão ${loadedSelectorVersion}.`,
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
    reason: `Seletores atualizados (${previousSelectorVersion} → ${loadedSelectorVersion}); validando trabalho #${candidate.id} em rascunho controlado sem publicar.`,
  }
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
  },
  selectorHealth: SelectorHealthReport,
  rawDraftValidation: unknown,
  expectedPhotoCount = 0,
): DraftValidationVerdict {
  const raw =
    rawDraftValidation &&
    typeof rawDraftValidation === 'object' &&
    !Array.isArray(rawDraftValidation)
      ? (rawDraftValidation as Record<string, unknown>)
      : {}

  const fieldsConfirmed = Math.max(0, Number(raw.fieldsConfirmed ?? report.filledCount) || 0)
  const fieldsTotal = Math.max(0, Number(raw.fieldsTotal ?? report.totalCount) || 0)
  const missingFields = Array.from(
    new Set([
      ...(Array.isArray(raw.missingFields) ? raw.missingFields.map(String) : []),
      ...report.missing,
      ...report.notFoundFields,
    ]),
  ).slice(0, 30)

  const fieldEntries = Array.isArray(report.fields)
    ? (report.fields as Array<Record<string, unknown>>)
    : []
  const fieldFilled = (key: string) => {
    const entry = fieldEntries.find(
      (f) => String(f?.key || f?.field || f?.name || '').toLowerCase() === key.toLowerCase(),
    )
    return entry ? entry.status === 'filled' || entry.ok === true || entry.confirmed === true : null
  }

  const locationMissing = missingFields.some((f) => /localiz|location/i.test(f))
  const locationFlowIssue = report.flowIssues.some((issue) => /localiz|location/i.test(issue))
  const locationOk =
    typeof raw.locationOk === 'boolean'
      ? raw.locationOk
      : !locationMissing && !locationFlowIssue && fieldFilled('location') !== false

  const optionsOk =
    typeof raw.optionsOk === 'boolean'
      ? raw.optionsOk
      : !report.notFoundFields.length &&
        !missingFields.some((f) =>
          /tipo|vehicleType|ano|year|fabricante|make|combust|fuel|câmbio|cambio|transmission|condi/i.test(
            f,
          ),
        )

  const dependenciesOk =
    typeof raw.dependenciesOk === 'boolean'
      ? raw.dependenciesOk
      : !missingFields.some((f) =>
          /tipo|vehicleType|ano|year|fabricante|make|modelo|model/i.test(f),
        )

  const photosOk =
    typeof raw.photosOk === 'boolean'
      ? raw.photosOk
      : expectedPhotoCount > 0
        ? report.imageCount >= Math.min(expectedPhotoCount, 1)
        : report.imageCount >= 0

  const nativeFormValid =
    typeof raw.nativeFormValid === 'boolean' ? raw.nativeFormValid : report.flowIssues.length === 0

  const groupsStageRecognized =
    typeof raw.groupsStageRecognized === 'boolean'
      ? raw.groupsStageRecognized
      : report.advanced === true

  const reasons: string[] = []
  if (report.published || report.publishAttempted)
    reasons.push('Publicação foi tentada durante modo de validação em rascunho.')
  if (fieldsTotal <= 0 || fieldsConfirmed < fieldsTotal)
    reasons.push(`Campos confirmados insuficientes (${fieldsConfirmed}/${fieldsTotal}).`)
  if (missingFields.length > 0)
    reasons.push(`Campos pendentes ou não encontrados: ${missingFields.join(', ')}.`)
  if (!locationOk) reasons.push('Localização não foi confirmada como geograficamente válida.')
  if (!optionsOk) reasons.push('Seleção efetiva das opções do formulário não foi confirmada.')
  if (!dependenciesOk)
    reasons.push('Dependência entre tipo de veículo, ano, fabricante e modelo falhou.')
  if (!photosOk) reasons.push('Upload/aceitação de fotos não confirmado.')
  if (!nativeFormValid)
    reasons.push(
      `Validação nativa do formulário acusou pendências (${report.flowIssues.join('; ') || 'erro de validação'}).`,
    )
  if (!groupsStageRecognized)
    reasons.push('Etapa de grupos/audiência (Avançar) não foi reconhecida.')
  if (report.layoutDriftSuspected || selectorHealth.severe)
    reasons.push('Sinal de deriva severa de seletores ainda presente.')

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
  },
) {
  if (!hasValidationTable(db)) return
  db.prepare(
    `INSERT INTO selector_recovery_validations
      (organization_id,social_account_id,publication_job_id,command_uid,
       previous_selector_version,loaded_selector_version,extension_version,status)
     VALUES (?,?,?,?,?,?,?,'pending')`,
  ).run(
    input.organizationId,
    input.accountId,
    input.jobId,
    input.commandUid,
    sanitizeVersionToken(input.previousSelectorVersion),
    sanitizeVersionToken(input.loadedSelectorVersion),
    sanitizeVersionToken(input.extensionVersion),
  )
  recordExecutorValidationResult(db, input.organizationId, input.accountId, {
    status: 'pending',
    selectorConfigVersion: input.loadedSelectorVersion,
    extensionVersion: input.extensionVersion,
    summary: `Validando rascunho do trabalho #${input.jobId} com seletores ${input.loadedSelectorVersion}...`,
  })
}

export function abortDraftValidationInTx(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  commandUid: string,
  reason: string,
) {
  if (!hasValidationTable(db) || !commandUid) return
  const row = db
    .prepare(
      `SELECT id, loaded_selector_version loadedSelectorVersion, extension_version extensionVersion
       FROM selector_recovery_validations
       WHERE organization_id=? AND command_uid=? AND status='pending'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(organizationId, commandUid) as
    { id: number; loadedSelectorVersion: string; extensionVersion: string } | undefined
  if (!row) return
  db.prepare(
    `UPDATE selector_recovery_validations
     SET status='aborted',failure_reason=?,completed_at=CURRENT_TIMESTAMP
     WHERE id=?`,
  ).run(reason.slice(0, 500), row.id)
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
  nextJobStatus: 'pending' | 'awaiting_confirmation'
  recoveredJobIds: number[]
  circuitBreakerClosed: boolean
  summary: string
} {
  const cleanSelectorVersion = sanitizeVersionToken(input.loadedSelectorVersion)
  const cleanExtVersion = sanitizeVersionToken(input.extensionVersion)
  const summary = input.verdict.passed
    ? `Validação aprovada (${input.verdict.fieldsConfirmed}/${input.verdict.fieldsTotal} campos, localização e etapa de grupos OK em ${cleanSelectorVersion || 'nova versão'}).`
    : `Validação falhou (${input.verdict.fieldsConfirmed}/${input.verdict.fieldsTotal}): ${input.verdict.failureReason}`

  if (hasValidationTable(db)) {
    const existing = db
      .prepare(
        `SELECT id FROM selector_recovery_validations
         WHERE organization_id=? AND command_uid=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(input.organizationId, input.commandUid) as { id: number } | undefined
    if (existing) {
      db.prepare(
        `UPDATE selector_recovery_validations
         SET status=?,loaded_selector_version=CASE WHEN ?!='' THEN ? ELSE loaded_selector_version END,
             extension_version=CASE WHEN ?!='' THEN ? ELSE extension_version END,
             fields_confirmed=?,fields_total=?,location_ok=?,options_ok=?,dependencies_ok=?,
             photos_ok=?,native_form_valid=?,groups_stage_recognized=?,missing_fields=?,
             failure_reason=?,evidence_json=?,completed_at=CURRENT_TIMESTAMP
         WHERE id=?`,
      ).run(
        input.verdict.passed ? 'passed' : 'failed',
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
        JSON.stringify(input.report).slice(0, 8000),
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
        `SELECT j.id, v.status vehicleStatus, v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='awaiting_confirmation'
           AND j.id<>? AND j.paused=0 AND j.extension_visible=1`,
      )
      .all(input.organizationId, input.accountId, input.jobId) as Array<{
      id: number
      vehicleStatus: string
      soldAt: string | null
    }>
    for (const other of otherReviews) {
      if (other.vehicleStatus === 'Vendido' || other.soldAt !== null) continue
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
    const row = db
      .prepare(
        `SELECT id, publication_job_id jobId, command_uid commandUid,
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
) {
  const compiledSelectorVersion = getCompiledSelectorConfigVersion()
  const selectorVersionOutdated = Boolean(
    compiledSelectorVersion &&
    (!loadedSelectorVersion ||
      isNewerSelectorVersion(compiledSelectorVersion, loadedSelectorVersion)),
  )
  const lastValidation = latestValidationForAccount(db, organizationId, account.id)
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
      ).attempts,
      maxAttempts: MAX_VALIDATION_ATTEMPTS_PER_VERSION,
      previousSelectorVersion: lastValidation?.previousSelectorVersion || null,
      loadedSelectorVersion: loadedSelectorVersion || null,
      compiledSelectorVersion: compiledSelectorVersion || null,
      selectorVersionOutdated,
      nextEligibleAt: null,
      blockingJobId: activeValidationCmd.jobId,
      classification: null,
      lastValidation,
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
      nextEligibleAt: null,
      blockingJobId: decision.jobId,
      classification: decision.trigger,
      lastValidation,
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
    nextEligibleAt: decision.nextEligibleAt,
    blockingJobId: decision.blockingJobId,
    classification: decision.classification,
    lastValidation,
  }
}
