import type { DatabaseSync } from 'node:sqlite'
import {
  classifyJobReconciliation,
  competingVehicleExecution,
  type JobReconciliationAssessment,
} from './execution-reconciliation.ts'

// Authoritative publication job lifecycle states and transitions.
// Keeps operational state transitions explicit, auditable, and safe against
// duplicating uncertain publications or silently discarding unresolved failures.

export const JOB_STATUSES = [
  'pending',
  'filling',
  'awaiting_confirmation',
  'completed',
  'error',
  'canceled',
  'removed',
] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

export const RECOVERY_STATES = [
  '',
  'validating_pending',
  'validating_review',
  'validated_recovered',
  'validation_failed',
  'validation_aborted',
  'fenced_uncertain',
  'isolated_exhausted',
] as const
export type JobRecoveryState = (typeof RECOVERY_STATES)[number]

const ALLOWED_TRANSITIONS: Record<JobStatus, ReadonlySet<JobStatus>> = {
  pending: new Set<JobStatus>(['pending', 'filling', 'canceled', 'error']),
  filling: new Set<JobStatus>([
    'pending',
    'filling',
    'awaiting_confirmation',
    'completed',
    'error',
    'canceled',
  ]),
  awaiting_confirmation: new Set<JobStatus>([
    'pending',
    'filling',
    'awaiting_confirmation',
    'completed',
    'error',
    'canceled',
  ]),
  completed: new Set<JobStatus>(['completed', 'removed']),
  error: new Set<JobStatus>(['pending', 'error', 'canceled']),
  canceled: new Set<JobStatus>(['canceled']),
  removed: new Set<JobStatus>(['removed']),
}

export function isJobStatus(value: unknown): value is JobStatus {
  return typeof value === 'string' && (JOB_STATUSES as readonly string[]).includes(value)
}

export function canTransitionJobStatus(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false
}

export function assertJobTransition(from: JobStatus, to: JobStatus, context = ''): void {
  if (!canTransitionJobStatus(from, to)) {
    throw new Error(
      `Transição inválida de status de trabalho: ${from} -> ${to}${context ? ` (${context})` : ''}.`,
    )
  }
}

export type UnresolvedJobBlockingClassification =
  | 'blocks_profile_active'
  | 'blocks_profile_uncertain'
  | 'blocks_profile_restriction'
  | 'waiting_vehicle'
  | 'recoverable_via_validation'
  | 'isolatable_exhausted'

export type UnresolvedJobDecision = {
  jobId: number
  vehicleId: number
  status: string
  retryCount: number
  maxRetries: number
  recoveryState: string
  blocking: UnresolvedJobBlockingClassification
  blocksOtherVehicles: boolean
  assessment: JobReconciliationAssessment | null
  reason: string
}

export function isJobDefinitivelyExhaustedPrePublish(input: {
  status: string
  retryCount: number
  maxRetries: number
  recoveryState?: string | null
  assessment: JobReconciliationAssessment | null
}): boolean {
  if (input.status !== 'awaiting_confirmation') return false
  if (!input.assessment) return false
  // Hard fences: NEVER isolate when publication may exist, open conflict exists,
  // or account-level platform restriction applies.
  if (
    input.assessment.classification === 'publication_uncertain' ||
    input.assessment.publicationMayExist ||
    input.assessment.evidence.openConflict
  ) {
    return false
  }
  if (
    input.assessment.classification === 'platform_restriction' &&
    !input.assessment.evidence.vehicleSold
  ) {
    return false
  }
  const retriesExhausted = input.retryCount >= Math.max(1, input.maxRetries)
  const alreadyIsolated = input.recoveryState === 'isolated_exhausted'
  const vehicleSold = input.assessment.evidence.vehicleSold
  const nonRetriablePrePublish =
    input.assessment.safeForSelectorRecovery &&
    (retriesExhausted || alreadyIsolated || input.recoveryState === 'validation_failed')
  return Boolean(
    vehicleSold ||
    alreadyIsolated ||
    (retriesExhausted && input.assessment.safeForSelectorRecovery) ||
    nonRetriablePrePublish,
  )
}

export function classifyUnresolvedJobBlocking(
  db: DatabaseSync,
  organizationId: number,
  job: {
    id: number
    vehicleId: number
    status: string
    retryCount: number
    maxRetries: number
    recoveryState?: string | null
    hasActiveLease?: boolean
  },
  options?: {
    selectorRecoveryEligible?: boolean
    validationExhaustedOnCurrentBuild?: boolean
    audienceBlocked?: boolean
  },
): UnresolvedJobDecision {
  const recoveryState = String(job.recoveryState || '')

  if (job.status === 'filling' || job.hasActiveLease) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'blocks_profile_active',
      blocksOtherVehicles: true,
      assessment: null,
      reason: `Trabalho #${job.id} ainda está em execução ativa ou com reserva vigente.`,
    }
  }

  const assessment = classifyJobReconciliation(db, organizationId, job.id)
  if (!assessment) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'blocks_profile_uncertain',
      blocksOtherVehicles: true,
      assessment: null,
      reason: `Trabalho #${job.id} requer revisão antes de novos despachos.`,
    }
  }

  if (
    assessment.classification === 'publication_uncertain' ||
    assessment.publicationMayExist ||
    assessment.evidence.openConflict
  ) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'blocks_profile_uncertain',
      blocksOtherVehicles: true,
      assessment,
      reason: assessment.reason,
    }
  }

  if (assessment.classification === 'platform_restriction' && !assessment.evidence.vehicleSold) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'blocks_profile_restriction',
      blocksOtherVehicles: true,
      assessment,
      reason: assessment.reason,
    }
  }

  const competing =
    assessment.safeForSelectorRecovery &&
    competingVehicleExecution(db, organizationId, job.vehicleId, job.id)
  if (competing) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'waiting_vehicle',
      blocksOtherVehicles: false,
      assessment,
      reason: `Trabalho #${job.id} aguarda o fim da execução #${competing.id} do mesmo veículo.`,
    }
  }

  if (options?.selectorRecoveryEligible && assessment.safeForSelectorRecovery) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState,
      blocking: 'recoverable_via_validation',
      blocksOtherVehicles: true,
      assessment,
      reason: `Trabalho #${job.id} elegível para validação controlada em rascunho na build atual.`,
    }
  }

  const retriesExhausted = job.retryCount >= Math.max(1, job.maxRetries)
  const canIsolate =
    job.status === 'awaiting_confirmation' &&
    !assessment.publicationMayExist &&
    !assessment.evidence.openConflict &&
    (assessment.evidence.vehicleSold ||
      recoveryState === 'isolated_exhausted' ||
      (assessment.safeForSelectorRecovery &&
        (retriesExhausted ||
          options?.validationExhaustedOnCurrentBuild ||
          options?.audienceBlocked)))

  if (canIsolate) {
    return {
      jobId: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState: recoveryState || 'isolated_exhausted',
      blocking: 'isolatable_exhausted',
      blocksOtherVehicles: false,
      assessment,
      reason: options?.audienceBlocked
        ? 'Destinos obrigatórios indisponíveis para este trabalho. Outros veículos permanecem elegíveis.'
        : assessment.evidence.vehicleSold
          ? `Trabalho #${job.id} refere-se a veículo vendido; isolado sem bloquear outros veículos do perfil.`
          : `Trabalho #${job.id} falhou antes de qualquer tentativa de publicação (${job.retryCount}/${job.maxRetries} tentativas) e foi isolado sem bloquear outros veículos elegíveis.`,
    }
  }

  return {
    jobId: job.id,
    vehicleId: job.vehicleId,
    status: job.status,
    retryCount: job.retryCount,
    maxRetries: job.maxRetries,
    recoveryState,
    blocking: 'recoverable_via_validation',
    blocksOtherVehicles: true,
    assessment,
    reason: assessment.reason,
  }
}

export function markJobIsolatedExhaustedInTx(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  reason: string,
  recordJobEvent?: (
    organizationId: number,
    jobId: number,
    eventType: string,
    createdBy?: number | null,
    details?: Record<string, unknown>,
  ) => void,
): boolean {
  try {
    const existing = db
      .prepare(
        `SELECT status, recovery_state recoveryState
         FROM publication_jobs WHERE organization_id=? AND id=?`,
      )
      .get(organizationId, jobId) as { status: string; recoveryState?: string } | undefined
    if (!existing || existing.status !== 'awaiting_confirmation') return false
    if (existing.recoveryState === 'isolated_exhausted') return false
    db.prepare(
      `UPDATE publication_jobs
       SET recovery_state='isolated_exhausted', last_recovery_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND id=? AND status='awaiting_confirmation'`,
    ).run(organizationId, jobId)
    recordJobEvent?.(organizationId, jobId, 'job_isolated_exhausted', null, {
      reason: reason.slice(0, 300),
      preservesStatus: 'awaiting_confirmation',
    })
    return true
  } catch {
    return false
  }
}
