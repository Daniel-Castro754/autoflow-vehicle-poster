import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { WORKFLOW_VERSION, executionVersion, stageLimitSeconds } from './publication-workflow.ts'
import { logger } from '../lib/logger.ts'
import { serializeBoundedJsonString } from '../lib/bounded-json.ts'
import { setRequestCorrelation } from '../lib/request-context.ts'
import { autonomyProfilePolicy, AutonomyPolicyError } from './autonomy-policy.ts'
import {
  centralManaged,
  centralReservationGuard,
  hasUnmeteredImmediateCampaignJob,
  hasConflictingListing,
  type ActiveAutonomyMode,
  type AutonomyMode,
  type CommandPurpose,
} from './autonomy-guard.ts'
import {
  readLiveExecutorPresence,
  recordApplication,
  recordPauseOffer,
  recordStagedObservation,
  reportedApplication,
  takePauseRelease,
  updateExecutorFeedback,
  type PauseReason,
} from './autonomy-sync.ts'
import { persistConsumerHistory } from './consumer-history.ts'
import {
  recordConsumerDecision,
  recordConsumerState,
  sanitizeConsumerDiagnostic,
} from './execution-diagnostics.ts'
import { openResultConflict } from './result-conflicts.ts'
import { ambiguousPublicationReport, publicationMayExist } from './publication-evidence.ts'
import {
  classifyJobReconciliation,
  vehicleRecoveryConflict,
  fullHistoryPublicationMayExist,
} from './execution-reconciliation.ts'
import {
  backfillLegacySelectorPauseMetadata,
  isSelectorCircuitBreakerPause,
  latestSelectorFailureVersionForAccount,
  sanitizeVersionToken,
} from './selector-health.ts'
import {
  abortDraftValidationInTx,
  evaluateSelectorRecoveryCandidate,
  jobHasUnresolvedAudienceValidation,
  readPendingValidationRecord,
  readPriorRecoveryStateForCommand,
  recordDraftValidationStartedInTx,
  updateDraftValidationExpectedPhotosInTx,
} from './selector-recovery.ts'
import { profileCapacity, parseSqliteTimestamp } from './profile-capacity.ts'
import { calculateBackoff } from '../lib/retry.ts'
import { PhotoCurationConflict, publicationPhotoPayload } from './photo-curation.ts'
import { prepareListingForPublication } from './publication-service.ts'
import {
  calculateListingHash,
  DuplicateListingHashError,
  listingSnapshotForVehicle,
  reserveListingHash,
} from './duplicate-checker.ts'
import {
  reconcileCampaignReservationsInTx,
  extendCampaignReservationsInTx,
  releaseCampaignReservationsForJobInTx,
  reserveCampaignGroupsForJobInTx,
} from './campaign-distribution.ts'
import { sanitizeBuildIdentity } from './build-identity.ts'
import { classifyUnresolvedJobBlocking, markJobIsolatedExhaustedInTx } from './job-lifecycle.ts'
import {
  audienceTargetKey,
  marketplaceOnlyRequested,
  readCampaignReservationTargets,
  readCommandAudienceSnapshot,
  readJobAudiencePlan,
} from './audience-plan.ts'
import { recordOperationalSignal } from './operational-incidents.ts'

export const CENTRAL_PROTOCOL_VERSION = 3
export const COMMAND_TTL_MS = 120_000
export const MANUAL_COMMAND_TTL_MS = 180_000
export const MAX_COMMAND_REDELIVERIES = 3
export const STAGE_TIMEOUT_MAX_SECONDS = 300
export const HARD_DEADLINE_GRACE_SECONDS = 120
const DECISION_RETENTION_LIMIT = 500
const INSTANCE_ID_PATTERN = /^[a-zA-Z0-9_-]{12,100}$/
const COMMAND_UID_PATTERN = /^[a-zA-Z0-9_-]{12,120}$/
const TOKEN_PATTERN = /^[a-f0-9]{24,128}$/

export class CentralCommandError extends Error {
  status: number
  code: string
  extra?: Record<string, unknown>
  constructor(status: number, message: string, code: string, extra?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

export type OrchestratorAuth = {
  userId: number
  organizationId: number
  sessionId?: string
}

type Group = { id: number; name: string; groupKey: string; url: string }

export type OrchestratorDeps = {
  allowedExtensionAccount: (accountId: number, auth: OrchestratorAuth) => unknown
  jobsIncludeSoldVehicle: (ids: number[], organizationId: number) => boolean
  publicationDuplicateRisk: (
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
    fromAccountId?: number | null,
    toAccountId?: number | null,
  ) => void
  marketplaceGroups?: (organizationId: number, activeOnly?: boolean) => Group[]
  groupTarget?: (group: Pick<Group, 'name' | 'url'>) => string
  imageBaseUrl?: string
  imageVariantSecret?: string
}

export type SerializedExecutionCommand = {
  protocol: 3
  commandId: number
  commandUid: string
  organizationId: number
  accountId: number
  jobId: number
  instanceId: string
  policyRevision: number
  mode: ActiveAutonomyMode
  autoPublish: boolean
  commandPurpose?: CommandPurpose
  validationOnly?: boolean
  triggerSource: 'orchestrator' | 'manual_operator'
  reservationToken: string
  expiresAt: string
  deliveryState: string
  ackState: string
  deliveryAttempts: number
  tabId: number | null
  document: string
  documentId: string
  redelivered?: boolean
  immediateCampaignOverride?: boolean
}

type CommandRow = {
  id: number
  commandUid: string
  organizationId: number
  accountId: number
  jobId: number
  instanceId: string
  sessionId: string
  userId: number
  policyRevision: number
  autonomyMode: ActiveAutonomyMode
  autoPublish: number
  commandPurpose: CommandPurpose
  selectorConfigVersion: string
  triggerSource: 'orchestrator' | 'manual_operator'
  reservationToken: string
  deliveryState: string
  ackState: string
  deliveryAttempts: number
  expiresAt: string
  tabId: number | null
  document: string
  documentId: string
  decisionReason: string
  stage?: string | null
  maxExecutionDeadlineAt?: string | null
  executionEngineVersion?: string
  evidenceContractVersion?: string
  buildFingerprint?: string
}

function hasCommandBuildColumns(db: DatabaseSync): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(central_execution_commands)').all() as Array<{
      name: string
    }>
    return cols.some((c) => c.name === 'build_fingerprint')
  } catch {
    return false
  }
}

const commandSelectColumns = `id,command_uid commandUid,organization_id organizationId,social_account_id accountId,
  publication_job_id jobId,authorized_instance_id instanceId,authorized_session_id sessionId,
  authorized_user_id userId,policy_revision policyRevision,autonomy_mode autonomyMode,
  auto_publish autoPublish,COALESCE(command_purpose,'publish') commandPurpose,
  COALESCE(selector_config_version,'') selectorConfigVersion,
  trigger_source triggerSource,reservation_token reservationToken,
  delivery_state deliveryState,ack_state ackState,delivery_attempts deliveryAttempts,
  expires_at expiresAt,execution_tab_id tabId,execution_document document,
  execution_document_id documentId,decision_reason decisionReason,
  COALESCE(stage,'') stage,max_execution_deadline_at maxExecutionDeadlineAt`

function serializeCommand(row: CommandRow, redelivered = false): SerializedExecutionCommand {
  const isDraftValidation = row.commandPurpose === 'draft_validation'
  return {
    protocol: 3,
    commandId: row.id,
    commandUid: row.commandUid,
    organizationId: row.organizationId,
    accountId: row.accountId,
    jobId: row.jobId,
    instanceId: row.instanceId,
    policyRevision: row.policyRevision,
    mode: row.autonomyMode,
    autoPublish: !isDraftValidation && row.autonomyMode === 'full' && row.autoPublish === 1,
    commandPurpose: row.commandPurpose,
    ...(isDraftValidation ? { validationOnly: true } : {}),
    triggerSource: row.triggerSource,
    reservationToken: row.reservationToken,
    expiresAt: row.expiresAt,
    deliveryState: row.deliveryState,
    ackState: row.ackState,
    deliveryAttempts: row.deliveryAttempts,
    tabId: row.tabId,
    document: row.document || '',
    documentId: row.documentId || '',
    ...(redelivered ? { redelivered: true } : {}),
  }
}

function serializeCommandForDelivery(
  db: DatabaseSync,
  row: CommandRow,
  redelivered = false,
): SerializedExecutionCommand {
  const command = serializeCommand(row, redelivered)
  if (hasUnmeteredImmediateCampaignJob(db, row.organizationId, row.accountId, row.jobId))
    command.immediateCampaignOverride = true
  return command
}

const alwaysRecordDecisions = new Set([
  'dispatched',
  'manual_dispatched',
  'selector_recovery_dispatched',
  'selector_recovery_passed',
  'selector_recovery_failed',
  'selector_recovery_aborted',
  'execution_deadline_exceeded',
  'command_acknowledged',
  'command_rejected',
  'execution_started',
  'execution_start_recovered',
  'execution_completed',
  'recovered_expired_command',
  'recovered_unstarted_command',
  'start_preflight_rejected',
  'recovered_lost_start',
  'recovered_orphan_command',
  'command_revoked',
  'recovered_transient',
  'fenced_uncertain',
  'fenced_conflict',
  'reconciled_confirmed',
])

const centralCommandsTableCache = new WeakMap<DatabaseSync, boolean>()

function hasCentralCommandsTable(db: DatabaseSync): boolean {
  const cached = centralCommandsTableCache.get(db)
  if (cached === true) return true
  const row = db
    .prepare(
      "SELECT 1 ok FROM sqlite_master WHERE type='table' AND name='central_execution_commands'",
    )
    .get() as { ok?: number } | undefined
  const exists = row?.ok === 1
  if (exists) centralCommandsTableCache.set(db, true)
  return exists
}

export function recordOrchestratorDecision(
  db: DatabaseSync,
  input: {
    organizationId: number
    accountId?: number | null
    jobId?: number | null
    commandUid?: string
    decision: string
    reason: string
    policyRevision?: number | null
    autonomyMode?: string
    details?: Record<string, unknown>
  },
) {
  try {
    const accountId = input.accountId ?? null
    const jobId = input.jobId ?? null
    const revision = input.policyRevision ?? null
    if (!alwaysRecordDecisions.has(input.decision)) {
      const recent = db
        .prepare(
          `SELECT id,decision,reason,policy_revision policyRevision
           FROM central_orchestrator_decisions
           WHERE organization_id=? AND social_account_id IS ?
             AND datetime(created_at)>=datetime('now','-60 seconds')
           ORDER BY id DESC LIMIT 1`,
        )
        .get(input.organizationId, accountId) as
        { id: number; decision: string; reason: string; policyRevision: number | null } | undefined
      if (
        recent &&
        recent.decision === input.decision &&
        recent.reason === input.reason &&
        recent.policyRevision === revision
      ) {
        return
      }
    }
    const serialized = serializeBoundedJsonString(input.details ?? {}, 8_000, {
      essentialKeys: ['blockingJobId', 'commandUid', 'jobId', 'reason', 'code'],
    })
    db.prepare(
      `INSERT INTO central_orchestrator_decisions
        (organization_id,social_account_id,publication_job_id,command_uid,decision,reason,policy_revision,autonomy_mode,details)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.organizationId,
      accountId,
      jobId,
      String(input.commandUid || '').slice(0, 120),
      String(input.decision).slice(0, 80),
      String(input.reason).slice(0, 240),
      revision,
      String(input.autonomyMode || '').slice(0, 30),
      serialized,
    )
    db.prepare(
      `DELETE FROM central_orchestrator_decisions
       WHERE organization_id=? AND id NOT IN (
         SELECT id FROM central_orchestrator_decisions WHERE organization_id=? ORDER BY id DESC LIMIT ?
       )`,
    ).run(input.organizationId, input.organizationId, DECISION_RETENTION_LIMIT)
  } catch {
    // Decision logging is best-effort and must not block transactions.
  }
}

function recordJobEventInline(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  eventType: string,
  createdBy: number | null,
  details: Record<string, unknown>,
) {
  const serialized = serializeBoundedJsonString(details ?? {}, 16_000, {
    essentialKeys: ['commandUid', 'accountId', 'jobId', 'reason', 'code', 'buildFingerprint'],
  })
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,created_by,details)
     VALUES (?,?,?,?,?)`,
  ).run(organizationId, jobId, eventType, createdBy, serialized)
  try {
    recordOperationalSignal(db, organizationId, jobId, eventType, details, createdBy)
  } catch {
    // Operational incident signal is best-effort inside inline orchestrator transactions.
  }
}

function isSessionActive(db: DatabaseSync, org: number, userId: number, sessionId: string) {
  if (!sessionId) return false
  return Boolean(
    db
      .prepare(
        `SELECT s.id FROM auth_sessions s JOIN users u ON u.id=s.user_id
         WHERE s.id=? AND s.organization_id=? AND s.user_id=?
           AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
           AND u.organization_id=? AND u.active=1`,
      )
      .get(sessionId, org, userId, org),
  )
}

/** Reconciles orphaned or inconsistent `started` commands inside an active write
 * transaction (e.g. after server/extension crash, manual transition, persistence
 * error, lease divergence or lease expiry). NEVER releases a job with uncertain
 * publication evidence or an open result conflict.
 */
export function reconcileOrphanExecutionCommandsInTx(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { reconciledCount: number; fencedCount: number } {
  const startedRows = (
    organizationId !== undefined
      ? db
          .prepare(
            `SELECT ${commandSelectColumns} FROM central_execution_commands
             WHERE organization_id=? AND delivery_state='started'`,
          )
          .all(organizationId)
      : db
          .prepare(
            `SELECT ${commandSelectColumns} FROM central_execution_commands
             WHERE delivery_state='started'`,
          )
          .all()
  ) as CommandRow[]

  let reconciledCount = 0
  let fencedCount = 0
  for (const cmd of startedRows) {
    const job = db
      .prepare(
        `SELECT j.id,j.status,j.started_at startedAt,j.lease_token leaseToken,
         j.lease_expires_at leaseExpiresAt,j.publish_attempt_at publishAttemptAt,
         j.fill_report fillReport,j.execution_document_id executionDocumentId,
         j.execution_stage executionStage,j.execution_stage_updated_at executionStageUpdatedAt,
         j.recovery_state recoveryState,
         j.retry_count retryCount,COALESCE(j.max_retries,s.max_retries,3) maxRetries,
         COALESCE(s.stuck_timeout_minutes,15) timeoutMinutes,
         v.status vehicleStatus,v.sold_at soldAt
         FROM publication_jobs j
         LEFT JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
         WHERE j.id=? AND j.organization_id=?`,
      )
      .get(cmd.jobId, cmd.organizationId) as
      | {
          id: number
          status: string
          startedAt: string | null
          leaseToken: string | null
          leaseExpiresAt: string | null
          publishAttemptAt: string | null
          fillReport: string | null
          executionDocumentId: string | null
          executionStage: string | null
          executionStageUpdatedAt: string | null
          recoveryState: string | null
          retryCount: number
          maxRetries: number
          timeoutMinutes: number
          vehicleStatus: string | null
          soldAt: string | null
        }
      | undefined

    // Case 1: Job record removed or missing.
    if (!job) {
      const updated = db
        .prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
               decision_reason='orphan_job_missing',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        )
        .run(cmd.id)
      if (updated.changes === 1) {
        reconciledCount++
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            cmd.organizationId,
            cmd.accountId,
            cmd.commandUid,
            'orphan_job_missing',
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'recovered_orphan_command',
          reason: `Comando órfão #${cmd.commandUid} encerrado (trabalho #${cmd.jobId} ausente).`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: 'orphan_job_missing' },
        })
      }
      continue
    }

    // Case 2: Job already transitioned out of 'filling' (completed/canceled/error/pending/awaiting_confirmation/removed).
    if (job.status !== 'filling') {
      const nextState = job.status === 'completed' ? 'completed' : 'revoked'
      const reasonCode = `orphan_reconciled_${job.status}`
      if (job.leaseToken === cmd.reservationToken && job.status !== 'awaiting_confirmation') {
        db.prepare(
          `UPDATE publication_jobs
           SET last_lease_token=COALESCE(last_lease_token,lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status=? AND lease_token=?`,
        ).run(cmd.jobId, cmd.organizationId, job.status, cmd.reservationToken)
      }
      const updated = db
        .prepare(
          `UPDATE central_execution_commands
           SET delivery_state=?,completed_at=CURRENT_TIMESTAMP,
               decision_reason=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        )
        .run(nextState, reasonCode, cmd.id)
      if (updated.changes === 1) {
        reconciledCount++
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            cmd.organizationId,
            cmd.accountId,
            cmd.commandUid,
            reasonCode,
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'recovered_orphan_command',
          reason: `Comando órfão reconciliado com estado atual do trabalho #${cmd.jobId} (${job.status}).`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: reasonCode, jobStatus: job.status },
        })
        recordJobEventInline(
          db,
          cmd.organizationId,
          cmd.jobId,
          'central_command_orphan_reconciled',
          null,
          { commandUid: cmd.commandUid, accountId: cmd.accountId, reason: reasonCode },
        )
      }
      continue
    }

    // Case 3: Job is 'filling' but belongs to a different/cleared lease token.
    if (job.leaseToken !== cmd.reservationToken) {
      const updated = db
        .prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
               decision_reason='orphan_lease_diverged',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        )
        .run(cmd.id)
      if (updated.changes === 1) {
        reconciledCount++
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            cmd.organizationId,
            cmd.accountId,
            cmd.commandUid,
            'orphan_lease_diverged',
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'recovered_orphan_command',
          reason: `Comando órfão revogado por divergência de token de reserva no trabalho #${cmd.jobId}.`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: 'orphan_lease_diverged' },
        })
        recordJobEventInline(
          db,
          cmd.organizationId,
          cmd.jobId,
          'central_command_orphan_reconciled',
          null,
          { commandUid: cmd.commandUid, accountId: cmd.accountId, reason: 'orphan_lease_diverged' },
        )
      }
      continue
    }

    // Case 4: Active 'filling' job matching this command's token whose lease expired,
    // whose stage timed out without progress, OR whose hard maximum execution deadline elapsed.
    const leaseExpiresMs = parseSqliteTimestamp(job.leaseExpiresAt)
    const leaseExpired = leaseExpiresMs === null || leaseExpiresMs <= now
    const startedMs = parseSqliteTimestamp(job.startedAt)
    const elapsedSeconds =
      startedMs !== null
        ? Math.max(0, Math.floor((now - startedMs) / 1000))
        : job.timeoutMinutes * 60
    const hardDeadlineExceeded =
      startedMs !== null && elapsedSeconds >= job.timeoutMinutes * 60 + HARD_DEADLINE_GRACE_SECONDS
    const stageUpdatedMs = parseSqliteTimestamp(job.executionStageUpdatedAt)
    const stageTimeoutSeconds = stageLimitSeconds(
      job.executionStage || '',
      leaseExpired && job.executionStage
        ? executionVersion(db, cmd.organizationId, cmd.jobId, cmd.commandUid)
        : 0,
      Math.min(STAGE_TIMEOUT_MAX_SECONDS, Math.max(60, job.timeoutMinutes * 60)),
    )
    const stageTimedOut =
      leaseExpired &&
      Boolean(job.executionStage) &&
      job.executionStage !== 'publishing' &&
      stageUpdatedMs !== null &&
      now - stageUpdatedMs >= stageTimeoutSeconds * 1000

    if (!leaseExpired && !hardDeadlineExceeded) continue

    const possiblePublication = fullHistoryPublicationMayExist(
      db,
      cmd.organizationId,
      cmd.jobId,
      job,
      { includeOpenConflict: false },
    )
    const conflictingResult = openResultConflict(db, cmd.organizationId, cmd.jobId)
    if (possiblePublication || conflictingResult) {
      if (cmd.commandPurpose === 'draft_validation') {
        abortDraftValidationInTx(
          db,
          cmd.organizationId,
          cmd.accountId,
          cmd.commandUid,
          conflictingResult ? 'open_result_conflict' : 'publication_uncertain',
        )
      }
      const fenced = db
        .prepare(
          `UPDATE publication_jobs
           SET status='awaiting_confirmation',paused=1,extension_visible=0,error_code=NULL,
               fill_report=?,last_lease_token=COALESCE(lease_token,last_lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               execution_stage='',execution_stage_updated_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?`,
        )
        .run(
          possiblePublication
            ? JSON.stringify(ambiguousPublicationReport(job.fillReport))
            : job.fillReport,
          cmd.jobId,
          cmd.organizationId,
          cmd.reservationToken,
        )
      if (fenced.changes === 1) {
        const fenceReason = conflictingResult ? 'orphan_fenced_conflict' : 'orphan_fenced_uncertain'
        db.prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
               decision_reason=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        ).run(fenceReason, cmd.id)
        fencedCount++
        reconciledCount++
        releaseCampaignReservationsForJobInTx(db, cmd.organizationId, cmd.jobId, 'fenced', {
          reason: fenceReason,
        })
        recordJobEventInline(db, cmd.organizationId, cmd.jobId, 'stalled_publish_ambiguous', null, {
          commandUid: cmd.commandUid,
          recoveredBy: 'orphan_reconciler',
          reason: fenceReason,
          hardDeadlineExceeded,
        })
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: conflictingResult ? 'fenced_conflict' : 'fenced_uncertain',
          reason: conflictingResult
            ? `Comando órfão #${cmd.jobId} com conflito aberto mantido bloqueado para revisão.`
            : `Comando órfão #${cmd.jobId} com publicação incerta mantido bloqueado; nunca liberado por expiração.`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: fenceReason, hardDeadlineExceeded },
        })
      }
      continue
    }

    if (job.vehicleStatus === 'Vendido' || job.soldAt !== null) {
      if (cmd.commandPurpose === 'draft_validation') {
        abortDraftValidationInTx(
          db,
          cmd.organizationId,
          cmd.accountId,
          cmd.commandUid,
          'vehicle_sold',
        )
      }
      const fencedSold = db
        .prepare(
          `UPDATE publication_jobs
           SET status='awaiting_confirmation',paused=1,extension_visible=0,
               error_code='Veículo marcado como vendido durante a execução.',
               last_lease_token=COALESCE(lease_token,last_lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               execution_stage='',execution_stage_updated_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?`,
        )
        .run(cmd.jobId, cmd.organizationId, cmd.reservationToken)
      if (fencedSold.changes === 1) {
        db.prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
               decision_reason='orphan_vehicle_sold',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        ).run(cmd.id)
        fencedCount++
        reconciledCount++
        releaseCampaignReservationsForJobInTx(db, cmd.organizationId, cmd.jobId, 'fenced', {
          reason: 'orphan_vehicle_sold',
        })
        recordJobEventInline(db, cmd.organizationId, cmd.jobId, 'stalled_vehicle_sold', null, {
          commandUid: cmd.commandUid,
          recoveredBy: 'orphan_reconciler',
        })
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'fenced_uncertain',
          reason: `Veículo vendido detectado ao reconciliar comando órfão do trabalho #${cmd.jobId}.`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: 'orphan_vehicle_sold' },
        })
      }
      continue
    }

    // No publish evidence and vehicle not sold. Recover immediately if document
    // was never bound (e.g. lost /start response), executor session died, stage
    // timed out without progress, hard deadline elapsed, or stuck_timeout_minutes elapsed.
    const unboundDocument = !job.executionDocumentId && !cmd.documentId
    const sessionDead = !isSessionActive(db, cmd.organizationId, cmd.userId, cmd.sessionId)
    const elapsedMinutes =
      startedMs !== null ? Math.max(0, Math.floor((now - startedMs) / 60000)) : job.timeoutMinutes
    if (
      !unboundDocument &&
      !sessionDead &&
      !hardDeadlineExceeded &&
      !stageTimedOut &&
      elapsedMinutes < job.timeoutMinutes
    )
      continue

    // Controlled draft validation expired/stalled: restore job to pre-validation status cleanly,
    // preserving prior isolated_exhausted state if the job was already isolated before validation.
    if (cmd.commandPurpose === 'draft_validation') {
      const restoreStatus =
        job.recoveryState === 'validating_pending' ? 'pending' : 'awaiting_confirmation'
      const priorRecoveryState = readPriorRecoveryStateForCommand(
        db,
        cmd.organizationId,
        cmd.commandUid,
      )
      const restoredRecoveryState =
        priorRecoveryState === 'isolated_exhausted' && restoreStatus === 'awaiting_confirmation'
          ? 'isolated_exhausted'
          : 'validation_failed'
      const abortReason = hardDeadlineExceeded
        ? 'draft_validation_deadline_exceeded'
        : stageTimedOut
          ? 'draft_validation_stage_timeout'
          : 'draft_validation_lease_expired'
      const restored = db
        .prepare(
          `UPDATE publication_jobs
           SET status=?,started_at=NULL,
               last_lease_token=COALESCE(lease_token,last_lease_token),
               lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
               execution_stage='',execution_stage_updated_at=NULL,
               recovery_state=?,recovery_attempts=COALESCE(recovery_attempts,0)+1,
               last_recovery_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
             AND publish_attempt_at IS NULL`,
        )
        .run(
          restoreStatus,
          restoredRecoveryState,
          cmd.jobId,
          cmd.organizationId,
          cmd.reservationToken,
        )
      if (restored.changes === 1) {
        db.prepare(
          `UPDATE central_execution_commands
           SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
               decision_reason=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        ).run(abortReason, cmd.id)
        abortDraftValidationInTx(
          db,
          cmd.organizationId,
          cmd.accountId,
          cmd.commandUid,
          abortReason,
          {
            executionIdentity: {
              commandUid: cmd.commandUid,
              jobId: cmd.jobId,
              accountId: cmd.accountId,
              commandPurpose: 'draft_validation',
            },
            reservationState: {
              stage: cmd.stage || '',
              maxExecutionDeadlineAt: cmd.maxExecutionDeadlineAt || null,
              restoredStatus: restoreStatus,
              priorRecoveryState,
            },
          },
        )
        reconciledCount++
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'selector_recovery_aborted',
          reason: `Validação em rascunho do trabalho #${cmd.jobId} expirou (${abortReason}); estado original (${restoreStatus}) preservado.`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { abortReason, restoreStatus, hardDeadlineExceeded, stageTimedOut },
        })
      }
      continue
    }

    const exhausted = job.retryCount >= Math.max(1, job.maxRetries)
    if (exhausted) {
      const errored = db
        .prepare(
          `UPDATE publication_jobs
           SET status='error',error_code='Execução órfã expirou sem confirmação da extensão.',
               last_lease_token=NULL,publish_attempt_at=NULL,lease_token=NULL,
               lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
             AND publish_attempt_at IS NULL`,
        )
        .run(cmd.jobId, cmd.organizationId, cmd.reservationToken)
      if (errored.changes === 1) {
        db.prepare(
          `UPDATE central_execution_commands
           SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
               decision_reason='orphan_lease_expired_exhausted',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='started'`,
        ).run(cmd.id)
        reconciledCount++
        releaseCampaignReservationsForJobInTx(db, cmd.organizationId, cmd.jobId, 'error', {
          reason: 'orphan_lease_expired_exhausted',
        })
        recordJobEventInline(db, cmd.organizationId, cmd.jobId, 'stalled_exhausted', null, {
          commandUid: cmd.commandUid,
          recoveredBy: 'orphan_reconciler',
          retryCount: job.retryCount,
          maxRetries: job.maxRetries,
          unboundDocument,
          sessionDead,
        })
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'recovered_orphan_command',
          reason: `Comando órfão do trabalho #${cmd.jobId} expirou com orçamento de retry esgotado.`,
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { orphanReason: 'orphan_lease_expired_exhausted', unboundDocument, sessionDead },
        })
      }
      continue
    }

    const delayMs = calculateBackoff(job.retryCount + 1, 60000, 600000, true)
    const nextScheduledAt = new Date(now + delayMs).toISOString()
    const requeued = db
      .prepare(
        `UPDATE publication_jobs
         SET status='pending',error_code=NULL,scheduled_at=?,fill_report='',
             started_at=NULL,filled_at=NULL,last_lease_token=NULL,publish_attempt_at=NULL,
             retry_count=retry_count+1,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
             updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
           AND publish_attempt_at IS NULL`,
      )
      .run(nextScheduledAt, cmd.jobId, cmd.organizationId, cmd.reservationToken)
    if (requeued.changes === 1) {
      db.prepare(
        `UPDATE central_execution_commands
         SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
             decision_reason='orphan_lease_expired_recovered',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND delivery_state='started'`,
      ).run(cmd.id)
      reconciledCount++
      releaseCampaignReservationsForJobInTx(db, cmd.organizationId, cmd.jobId, 'retry_scheduled', {
        reason: 'orphan_lease_expired_recovered',
      })
      recordJobEventInline(
        db,
        cmd.organizationId,
        cmd.jobId,
        'central_command_orphan_reconciled',
        null,
        {
          commandUid: cmd.commandUid,
          accountId: cmd.accountId,
          recoveredBy: 'orphan_reconciler',
          unboundDocument,
          sessionDead,
          retryCount: job.retryCount + 1,
          maxRetries: job.maxRetries,
          delaySeconds: Math.round(delayMs / 1000),
          scheduledAt: nextScheduledAt,
        },
      )
      recordOrchestratorDecision(db, {
        organizationId: cmd.organizationId,
        accountId: cmd.accountId,
        jobId: cmd.jobId,
        commandUid: cmd.commandUid,
        decision: 'recovered_orphan_command',
        reason: `Comando órfão do trabalho #${cmd.jobId} sem evidência de publicação reconciliado com backoff (${Math.round(delayMs / 1000)}s).`,
        policyRevision: cmd.policyRevision,
        autonomyMode: cmd.autonomyMode,
        details: {
          orphanReason: 'orphan_lease_expired_recovered',
          unboundDocument,
          sessionDead,
          nextScheduledAt,
        },
      })
    }
  }
  return { reconciledCount, fencedCount }
}

/** Expires or revokes stale unstarted commands AND reconciles orphaned started
 * commands inside an active write transaction. Never releases uncertain
 * publication evidence.
 */
export function expireStaleExecutionCommandsInTx(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { expiredCount: number; revokedCount: number; reconciledOrphansCount: number } {
  const rows = (
    organizationId !== undefined
      ? db
          .prepare(
            `SELECT ${commandSelectColumns} FROM central_execution_commands
             WHERE organization_id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
          )
          .all(organizationId)
      : db
          .prepare(
            `SELECT ${commandSelectColumns} FROM central_execution_commands
             WHERE delivery_state IN ('issued','delivered','acknowledged')`,
          )
          .all()
  ) as CommandRow[]

  let expiredCount = 0
  let revokedCount = 0
  for (const cmd of rows) {
    const expiresAtMs = parseSqliteTimestamp(cmd.expiresAt)
    if (expiresAtMs === null || expiresAtMs <= now) {
      const updated = db
        .prepare(
          `UPDATE central_execution_commands
           SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
               decision_reason='pre_start_command_expired',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
        )
        .run(cmd.id)
      if (updated.changes === 1) {
        expiredCount++
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            cmd.organizationId,
            cmd.accountId,
            cmd.commandUid,
            'pre_start_command_expired',
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'recovered_expired_command',
          reason:
            'Comando de execução expirou antes de iniciar o preenchimento; trabalho preservado na fila.',
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
        })
        recordJobEventInline(db, cmd.organizationId, cmd.jobId, 'central_command_expired', null, {
          commandUid: cmd.commandUid,
          accountId: cmd.accountId,
          policyRevision: cmd.policyRevision,
        })
      }
      continue
    }

    const policy = db
      .prepare(
        'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
      )
      .get(cmd.organizationId) as { managed: number; enabled: number; revision: number } | undefined
    const account = db
      .prepare(
        `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
         a.automation_pause_reason pauseReason,a.status,a.platform,a.browser_profile profile,
         COALESCE(ap.mode,'disabled') mode,u.active ownerActive
         FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(cmd.accountId, cmd.organizationId) as
      | {
          paused: number
          pauseSource: string | null
          pauseReason: string | null
          status: string
          platform: string
          profile: string | null
          mode: AutonomyMode
          ownerActive: number
        }
      | undefined
    const job = db
      .prepare(
        `SELECT j.status,j.paused,j.extension_visible visible,j.publish_attempt_at publishAttemptAt,
         j.fill_report fillReport,v.status vehicleStatus,v.sold_at soldAt
         FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
      )
      .get(cmd.jobId, cmd.organizationId, cmd.accountId) as
      | {
          status: string
          paused: number
          visible: number
          publishAttemptAt: string | null
          fillReport: string | null
          vehicleStatus: string
          soldAt: string | null
        }
      | undefined

    const isDraftValidation = cmd.commandPurpose === 'draft_validation'
    const allowedPausedValidation =
      isDraftValidation && Boolean(account && isSelectorCircuitBreakerPause(account))
    const jobStatusAllowed = isDraftValidation
      ? Boolean(job && ['pending', 'awaiting_confirmation'].includes(job.status))
      : Boolean(job && job.status === 'pending')

    let revokeReason = ''
    if (
      !policy ||
      policy.managed !== 1 ||
      (policy.enabled !== 1 &&
        !hasUnmeteredImmediateCampaignJob(db, cmd.organizationId, cmd.accountId, cmd.jobId))
    )
      revokeReason = 'central_disabled'
    else if (policy.revision !== cmd.policyRevision) revokeReason = 'policy_revision_changed'
    else if (
      !account ||
      account.platform !== 'facebook' ||
      account.ownerActive !== 1 ||
      !account.profile?.trim() ||
      (account.paused !== 0 && !allowedPausedValidation) ||
      account.status !== 'connected'
    )
      revokeReason = 'profile_unavailable'
    else if (account.mode !== cmd.autonomyMode) revokeReason = 'profile_mode_changed'
    else if (!isSessionActive(db, cmd.organizationId, cmd.userId, cmd.sessionId))
      revokeReason = 'executor_session_revoked'
    else if (!job || !jobStatusAllowed || job.paused !== 0 || job.visible !== 1)
      revokeReason = 'job_no_longer_pending'
    else if (job.vehicleStatus === 'Vendido' || job.soldAt !== null) revokeReason = 'vehicle_sold'
    else if (
      fullHistoryPublicationMayExist(db, cmd.organizationId, cmd.jobId, job) ||
      openResultConflict(db, cmd.organizationId, cmd.jobId)
    )
      revokeReason = 'publication_evidence_or_conflict'

    if (revokeReason) {
      const updated = db
        .prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',decision_reason=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
        )
        .run(revokeReason, cmd.id)
      if (updated.changes === 1) {
        revokedCount++
        if (isDraftValidation) {
          abortDraftValidationInTx(
            db,
            cmd.organizationId,
            cmd.accountId,
            cmd.commandUid,
            revokeReason,
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: cmd.organizationId,
          accountId: cmd.accountId,
          jobId: cmd.jobId,
          commandUid: cmd.commandUid,
          decision: 'command_revoked',
          reason: `Comando revogado antes do início (${revokeReason}).`,
          policyRevision: policy?.revision ?? cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
          details: { revokeReason },
        })
        recordJobEventInline(db, cmd.organizationId, cmd.jobId, 'central_command_revoked', null, {
          commandUid: cmd.commandUid,
          accountId: cmd.accountId,
          reason: revokeReason,
        })
      }
    }
  }
  const orphans = reconcileOrphanExecutionCommandsInTx(db, organizationId, now)
  reconcileCampaignReservationsInTx(db, organizationId, now)
  // Defensive reconciliation: any selector_recovery_validations row still 'pending' whose
  // underlying central_execution_commands row is already terminal (expired/revoked/completed)
  // is closed as aborted so it never stays stuck in pending nor hides from pre-start budgets.
  try {
    const stalePendingValidations = (
      organizationId !== undefined
        ? db
            .prepare(
              `SELECT v.organization_id organizationId, v.social_account_id accountId,
                      v.command_uid commandUid, c.delivery_state deliveryState,
                      COALESCE(c.decision_reason,'') decisionReason,c.started_at startedAt
               FROM selector_recovery_validations v
               JOIN central_execution_commands c ON c.command_uid=v.command_uid
                 AND c.organization_id=v.organization_id AND c.publication_job_id=v.publication_job_id
                 AND c.social_account_id=v.social_account_id AND c.command_purpose='draft_validation'
               WHERE v.organization_id=? AND v.status='pending'
                 AND c.delivery_state IN ('expired','revoked','completed')`,
            )
            .all(organizationId)
        : db
            .prepare(
              `SELECT v.organization_id organizationId, v.social_account_id accountId,
                      v.command_uid commandUid, c.delivery_state deliveryState,
                      COALESCE(c.decision_reason,'') decisionReason,c.started_at startedAt
               FROM selector_recovery_validations v
               JOIN central_execution_commands c ON c.command_uid=v.command_uid
                 AND c.organization_id=v.organization_id AND c.publication_job_id=v.publication_job_id
                 AND c.social_account_id=v.social_account_id AND c.command_purpose='draft_validation'
               WHERE v.status='pending'
                 AND c.delivery_state IN ('expired','revoked','completed')`,
            )
            .all()
    ) as Array<{
      organizationId: number
      accountId: number
      commandUid: string
      deliveryState: string
      decisionReason: string
      startedAt: string | null
    }>
    for (const stale of stalePendingValidations) {
      const abortReason =
        stale.deliveryState === 'expired' && !stale.startedAt
          ? 'pre_start_command_expired'
          : stale.decisionReason || 'command_' + stale.deliveryState
      abortDraftValidationInTx(
        db,
        stale.organizationId,
        stale.accountId,
        stale.commandUid,
        abortReason,
      )
    }
  } catch {
    /* selector_recovery_validations table may not exist in legacy test fixtures */
  }
  return { expiredCount, revokedCount, reconciledOrphansCount: orphans.reconciledCount }
}

export function expireStaleExecutionCommands(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { expiredCount: number; revokedCount: number; reconciledOrphansCount: number } {
  if (!hasCentralCommandsTable(db))
    return { expiredCount: 0, revokedCount: 0, reconciledOrphansCount: 0 }
  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    const result = expireStaleExecutionCommandsInTx(db, organizationId, now)
    db.exec('COMMIT')
    inTx = false
    return result
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

export function pollExecutionCommand(
  db: DatabaseSync,
  auth: OrchestratorAuth,
  raw: unknown,
  deps: OrchestratorDeps,
  now = Date.now(),
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new CentralCommandError(400, 'Requisição de comando inválida.', 'invalid_payload')
  const body = raw as Record<string, unknown>
  const accountId = Number(body.accountId)
  const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
  const protocol = Number(body.protocol)
  if (
    !Number.isSafeInteger(accountId) ||
    accountId <= 0 ||
    !deps.allowedExtensionAccount(accountId, auth)
  )
    throw new CentralCommandError(403, 'Perfil do Brave não autorizado.', 'account_forbidden')
  if (!INSTANCE_ID_PATTERN.test(instanceId))
    throw new CentralCommandError(
      400,
      'Identificação local da extensão inválida.',
      'invalid_instance',
    )
  if (protocol !== CENTRAL_PROTOCOL_VERSION)
    throw new CentralCommandError(
      400,
      'Versão de protocolo incompatível com o orquestrador central.',
      'protocol_unsupported',
    )
  if (!auth.sessionId || !isSessionActive(db, auth.organizationId, auth.userId, auth.sessionId))
    throw new CentralCommandError(
      401,
      'Sessão da extensão inválida ou revogada.',
      'session_invalid',
    )

  let receivedRevision: number | null
  if (body.receivedRevision === null || body.receivedRevision === undefined) {
    receivedRevision = null
  } else if (
    typeof body.receivedRevision === 'number' &&
    Number.isSafeInteger(body.receivedRevision) &&
    body.receivedRevision >= 0
  ) {
    receivedRevision = body.receivedRevision
  } else {
    throw new CentralCommandError(
      400,
      'Revisão de política informada pelo executor é inválida.',
      'invalid_revision',
    )
  }
  const localPause = (typeof body.localPause === 'string' ? body.localPause : 'none') as PauseReason
  const facebookSession =
    body.facebookSession &&
    typeof body.facebookSession === 'object' &&
    !Array.isArray(body.facebookSession)
      ? (body.facebookSession as Record<string, unknown>)
      : null
  const facebookReady = typeof facebookSession?.ready === 'boolean' ? facebookSession.ready : null
  const facebookReason =
    typeof facebookSession?.reason === 'string' ? facebookSession.reason.slice(0, 160) : ''
  const quarantinedJobIds = new Set(
    Array.isArray(body.quarantinedJobIds)
      ? body.quarantinedJobIds
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0)
          .slice(0, 100)
      : [],
  )
  const openMarketplaceTabIds = Array.isArray(body.openMarketplaceTabIds)
    ? new Set(
        body.openMarketplaceTabIds
          .map(Number)
          .filter((id) => Number.isSafeInteger(id) && id > 0)
          .slice(0, 50),
      )
    : null
  const hasPendingWork = body.hasPendingWork === true
  const hasUnresolvedResults = body.hasUnresolvedResults === true
  const loadedBuild = sanitizeBuildIdentity(body)
  const loadedExtensionVersion = sanitizeVersionToken(body.extensionVersion)
  const loadedSelectorVersion = sanitizeVersionToken(body.selectorConfigVersion)
  const hasCommandBuildCols = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(central_execution_commands)').all() as Array<{
        name: string
      }>
      return cols.some((c) => c.name === 'build_fingerprint')
    } catch {
      return false
    }
  })()

  const currentPolicy = autonomyProfilePolicy(db, auth.organizationId, accountId)
  if (receivedRevision !== null && receivedRevision > currentPolicy.revision) {
    throw new CentralCommandError(
      400,
      'Revisão de política informada pelo executor excede a revisão vigente.',
      'invalid_revision',
    )
  }

  // Update liveness and advisory diagnostics (same guarantees as /presence).
  db.prepare(
    'UPDATE social_accounts SET last_seen_at=CURRENT_TIMESTAMP,status=?,last_consumer_auto_run=? WHERE id=? AND organization_id=?',
  ).run(
    'connected',
    typeof body.autoRun === 'boolean' ? Number(body.autoRun) : null,
    accountId,
    auth.organizationId,
  )
  recordConsumerState(db, auth.organizationId, accountId, body.autoRun, now, {
    source: 'commands_poll',
    diagnostic: body.diagnostic,
    policyRevision: receivedRevision,
  })
  recordConsumerDecision(db, auth.organizationId, accountId, body.diagnostic, now)
  try {
    persistConsumerHistory(
      db,
      auth.organizationId,
      accountId,
      body.autoRun,
      body.diagnostic,
      body.diagnosticHistory,
    )
  } catch {
    logger.warn('CentralOrchestrator', 'Falha ao persistir histórico de presença', {
      organizationId: auth.organizationId,
      accountId,
    })
  }
  const diagnostic = sanitizeConsumerDiagnostic(body.diagnostic)
  if (diagnostic) {
    logger.info('CentralOrchestrator', 'Poll do executor recebido', {
      organizationId: auth.organizationId,
      accountId,
      protocol,
      autoRun: typeof body.autoRun === 'boolean' ? body.autoRun : null,
      autoRunSource: 'commands_poll',
      policyRevision: receivedRevision,
      ...diagnostic,
    })
  }

  // Never coerce an omitted or stale revision into the current server revision.
  const syncPayload = {
    protocol: CENTRAL_PROTOCOL_VERSION,
    instanceId,
    receivedRevision,
    localPause,
  }
  const recorded = recordStagedObservation(
    db,
    auth.organizationId,
    accountId,
    currentPolicy.revision,
    syncPayload,
    now,
    {
      userId: auth.userId,
      sessionId: auth.sessionId,
      facebookReady,
      facebookReason,
      ...(loadedExtensionVersion ? { extensionVersion: loadedExtensionVersion } : {}),
      ...(loadedSelectorVersion ? { selectorConfigVersion: loadedSelectorVersion } : {}),
      ...(loadedBuild.executionEngineVersion
        ? { executionEngineVersion: loadedBuild.executionEngineVersion }
        : {}),
      ...(loadedBuild.evidenceContractVersion
        ? { evidenceContractVersion: loadedBuild.evidenceContractVersion }
        : {}),
      ...(loadedBuild.buildCommit ? { buildCommit: loadedBuild.buildCommit } : {}),
      ...(loadedBuild.buildFingerprint ? { buildFingerprint: loadedBuild.buildFingerprint } : {}),
      ...(loadedBuild.componentHashes ? { componentHashes: loadedBuild.componentHashes } : {}),
    },
  )
  if (recorded && body.autonomyApplication !== undefined) {
    recordApplication(
      db,
      auth.organizationId,
      accountId,
      auth.userId,
      auth.sessionId,
      body.autonomyApplication,
      body.autoRun,
      now,
    )
  }
  if (recorded && body.autonomyPause !== undefined) {
    recordPauseOffer(
      db,
      auth.organizationId,
      accountId,
      auth.userId,
      auth.sessionId,
      body.autonomyPause,
      body.autoRun,
      now,
    )
  }
  const autonomyRelease = takePauseRelease(
    db,
    auth.organizationId,
    accountId,
    currentPolicy.revision,
    now,
  )
  const buildPolicySync = (sentRevision: number) => {
    const applied = reportedApplication(db, auth.organizationId, accountId, sentRevision, now)
    const appliedRevision = applied?.revision ?? null
    const state =
      appliedRevision === sentRevision
        ? ('applied' as const)
        : receivedRevision === sentRevision
          ? ('received_not_applied' as const)
          : receivedRevision !== null
            ? ('sent_awaiting_receipt' as const)
            : ('not_reported' as const)
    return { sentRevision, receivedRevision, appliedRevision, state }
  }

  if (!centralManaged(db, auth.organizationId)) {
    return {
      managed: false,
      protocol: CENTRAL_PROTOCOL_VERSION,
      centralPolicy: currentPolicy,
      policySync: buildPolicySync(currentPolicy.revision),
      decision: 'legacy_staged',
      reason: 'Organização operando em modo legado (staged_only).',
      command: null,
      ...(autonomyRelease ? { autonomyRelease } : {}),
    }
  }

  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    expireStaleExecutionCommandsInTx(db, auth.organizationId, now)

    const policy = db
      .prepare(
        'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
      )
      .get(auth.organizationId) as
      { managed: number; enabled: number; revision: number } | undefined
    const refreshedPolicy = autonomyProfilePolicy(db, auth.organizationId, accountId)
    const capacity = profileCapacity(db, auth.organizationId, accountId, now)
    const nextScheduledRow = db
      .prepare(
        `SELECT MIN(scheduled_at) scheduledAt FROM publication_jobs
         WHERE organization_id=? AND social_account_id=? AND extension_visible=1 AND paused=0
           AND status='pending' AND scheduled_at IS NOT NULL AND datetime(scheduled_at)>CURRENT_TIMESTAMP
           AND NOT EXISTS (SELECT 1 FROM vehicles v WHERE v.id=publication_jobs.vehicle_id AND (v.status='Vendido' OR v.sold_at IS NOT NULL))`,
      )
      .get(auth.organizationId, accountId) as { scheduledAt?: string | null }
    const nextScheduledAt = nextScheduledRow?.scheduledAt ?? null

    const finishNoCommand = (
      decision: string,
      reason: string,
      autonomyMode: string,
      extra?: Record<string, unknown>,
    ) => {
      recordOrchestratorDecision(db, {
        organizationId: auth.organizationId,
        accountId,
        jobId: typeof extra?.blockingJobId === 'number' ? extra.blockingJobId : undefined,
        decision,
        reason,
        policyRevision: policy?.revision ?? null,
        autonomyMode,
        details: extra,
      })
      db.exec('COMMIT')
      inTx = false
      return {
        managed: true,
        protocol: CENTRAL_PROTOCOL_VERSION,
        centralPolicy: refreshedPolicy,
        policySync: buildPolicySync(refreshedPolicy.revision),
        capacity,
        nextAllowedAt: capacity.nextAllowedAt,
        nextScheduledAt,
        decision,
        reason,
        command: null,
        ...(autonomyRelease ? { autonomyRelease } : {}),
        ...(extra?.activeCommand ? { activeCommand: extra.activeCommand } : {}),
        ...(extra?.recoveryCommand ? { recoveryCommand: extra.recoveryCommand } : {}),
        ...(Number.isSafeInteger(Number(extra?.blockingJobId)) && Number(extra?.blockingJobId) > 0
          ? { blockingJobId: Number(extra?.blockingJobId) }
          : {}),
      }
    }

    const hasImmediateCampaignJob = hasUnmeteredImmediateCampaignJob(
      db,
      auth.organizationId,
      accountId,
    )
    if (!policy || policy.managed !== 1 || (policy.enabled !== 1 && !hasImmediateCampaignJob)) {
      return finishNoCommand(
        'blocked_policy',
        'Autorização global da Central de Autonomia desligada.',
        refreshedPolicy.profile.desiredMode,
      )
    }

    const account = db
      .prepare(
        `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
         a.automation_pause_reason pauseReason,a.automation_pause_selector_version pauseSelectorVersion,
         a.status,a.platform,a.browser_profile profile,COALESCE(ap.mode,'disabled') mode,u.active ownerActive
         FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(accountId, auth.organizationId) as
      | {
          paused: number
          pauseSource: string | null
          pauseReason: string | null
          pauseSelectorVersion: string | null
          status: string
          platform: string
          profile: string | null
          mode: AutonomyMode
          ownerActive: number
        }
      | undefined

    if (
      !account ||
      account.platform !== 'facebook' ||
      account.ownerActive !== 1 ||
      !account.profile?.trim() ||
      account.status !== 'connected'
    ) {
      return finishNoCommand(
        'blocked_profile',
        'Perfil indisponível, sem associação Brave válida ou responsável inativo.',
        account?.mode || 'disabled',
      )
    }

    const issueDraftValidationCommand = (recovery: {
      trigger: 'selector_circuit_breaker' | 'pre_publish_review'
      jobId: number
      previousSelectorVersion: string
      loadedSelectorVersion: string
      reason: string
      allowRelevantBuildUpgrade?: boolean
      budgetKey?: string
      failureDomain?: string
      loadedBuildFingerprint?: string
    }) => {
      const activeMode: ActiveAutonomyMode = account.mode === 'full' ? 'full' : 'supervised'
      const commandUid = randomUUID().replace(/-/g, '')
      const reservationToken = randomBytes(24).toString('hex')
      const expiresAt = new Date(now + COMMAND_TTL_MS).toISOString()
      const inserted = hasCommandBuildCols
        ? db
            .prepare(
              `INSERT INTO central_execution_commands
                (command_uid,organization_id,social_account_id,publication_job_id,
                 authorized_instance_id,authorized_session_id,authorized_user_id,
                 policy_revision,autonomy_mode,auto_publish,command_purpose,selector_config_version,
                 execution_engine_version,evidence_contract_version,build_commit,build_fingerprint,
                 trigger_source,reservation_token,delivery_state,ack_state,delivery_attempts,
                 expires_at,delivered_at,decision_reason)
               VALUES (?,?,?,?,?,?,?,?,?,0,'draft_validation',?,?,?,?,?,'orchestrator',?,'delivered','pending',1,?,CURRENT_TIMESTAMP,?)`,
            )
            .run(
              commandUid,
              auth.organizationId,
              accountId,
              recovery.jobId,
              instanceId,
              auth.sessionId!,
              auth.userId,
              policy.revision,
              activeMode,
              recovery.loadedSelectorVersion,
              loadedBuild.executionEngineVersion || '',
              loadedBuild.evidenceContractVersion || '',
              loadedBuild.buildCommit || '',
              loadedBuild.buildFingerprint || '',
              reservationToken,
              expiresAt,
              `selector_recovery_${recovery.trigger}`,
            )
        : db
            .prepare(
              `INSERT INTO central_execution_commands
                (command_uid,organization_id,social_account_id,publication_job_id,
                 authorized_instance_id,authorized_session_id,authorized_user_id,
                 policy_revision,autonomy_mode,auto_publish,command_purpose,selector_config_version,
                 trigger_source,reservation_token,delivery_state,ack_state,delivery_attempts,
                 expires_at,delivered_at,decision_reason)
               VALUES (?,?,?,?,?,?,?,?,?,0,'draft_validation',?,'orchestrator',?,'delivered','pending',1,?,CURRENT_TIMESTAMP,?)`,
            )
            .run(
              commandUid,
              auth.organizationId,
              accountId,
              recovery.jobId,
              instanceId,
              auth.sessionId!,
              auth.userId,
              policy.revision,
              activeMode,
              recovery.loadedSelectorVersion,
              reservationToken,
              expiresAt,
              `selector_recovery_${recovery.trigger}`,
            )
      const createdRow = db
        .prepare(`SELECT ${commandSelectColumns} FROM central_execution_commands WHERE id=?`)
        .get(Number(inserted.lastInsertRowid)) as CommandRow
      const candidateRow = db
        .prepare(
          `SELECT recovery_state recoveryState FROM publication_jobs WHERE id=? AND organization_id=?`,
        )
        .get(recovery.jobId, auth.organizationId) as { recoveryState?: string | null } | undefined
      recordDraftValidationStartedInTx(db, {
        organizationId: auth.organizationId,
        accountId,
        jobId: recovery.jobId,
        commandUid,
        previousSelectorVersion: recovery.previousSelectorVersion,
        loadedSelectorVersion: recovery.loadedSelectorVersion,
        extensionVersion: loadedExtensionVersion,
        executionEngineVersion: loadedBuild.executionEngineVersion || '',
        evidenceContractVersion: loadedBuild.evidenceContractVersion || '',
        buildFingerprint: recovery.loadedBuildFingerprint || loadedBuild.buildFingerprint || '',
        budgetKey: recovery.budgetKey || '',
        failureDomain: recovery.failureDomain || '',
        allowRelevantBuildUpgrade: Boolean(recovery.allowRelevantBuildUpgrade),
        priorRecoveryState: String(candidateRow?.recoveryState || ''),
        instanceId,
        policyRevision: policy.revision,
      })
      recordOrchestratorDecision(db, {
        organizationId: auth.organizationId,
        accountId,
        jobId: recovery.jobId,
        commandUid,
        decision: 'selector_recovery_dispatched',
        reason: recovery.reason,
        policyRevision: policy.revision,
        autonomyMode: activeMode,
        details: {
          commandPurpose: 'draft_validation',
          autoPublish: false,
          trigger: recovery.trigger,
          previousSelectorVersion: recovery.previousSelectorVersion,
          loadedSelectorVersion: recovery.loadedSelectorVersion,
          expiresAt,
        },
      })
      recordJobEventInline(
        db,
        auth.organizationId,
        recovery.jobId,
        'selector_recovery_started',
        null,
        {
          commandUid,
          accountId,
          trigger: recovery.trigger,
          previousSelectorVersion: recovery.previousSelectorVersion,
          loadedSelectorVersion: recovery.loadedSelectorVersion,
          autoPublish: false,
        },
      )
      db.exec('COMMIT')
      inTx = false
      return {
        managed: true,
        protocol: CENTRAL_PROTOCOL_VERSION,
        centralPolicy: refreshedPolicy,
        policySync: buildPolicySync(refreshedPolicy.revision),
        capacity,
        nextAllowedAt: capacity.nextAllowedAt,
        nextScheduledAt,
        decision: 'selector_recovery_dispatched',
        reason: recovery.reason,
        command: serializeCommandForDelivery(db, createdRow),
        ...(autonomyRelease ? { autonomyRelease } : {}),
      }
    }

    // Check existing active command on this profile first (so an active draft_validation
    // on a circuit-breaker paused profile is redelivered/tracked cleanly).
    const existingForAccount = db
      .prepare(
        `SELECT ${commandSelectColumns} FROM central_execution_commands
         WHERE organization_id=? AND social_account_id=?
           AND delivery_state IN ('issued','delivered','acknowledged','started')
         LIMIT 1`,
      )
      .get(auth.organizationId, accountId) as CommandRow | undefined

    const activeDraftValidationOnPausedProfile =
      account.paused !== 0 &&
      existingForAccount?.commandPurpose === 'draft_validation' &&
      isSelectorCircuitBreakerPause(account)

    if (account.paused !== 0 && !activeDraftValidationOnPausedProfile) {
      if (
        isSelectorCircuitBreakerPause(account) &&
        (!account.pauseSource || !account.pauseSelectorVersion)
      ) {
        backfillLegacySelectorPauseMetadata(
          db,
          auth.organizationId,
          accountId,
          latestSelectorFailureVersionForAccount(
            db,
            auth.organizationId,
            accountId,
            account.pauseSelectorVersion,
          ),
        )
      }
      if (
        ['supervised', 'full'].includes(account.mode) &&
        localPause === 'none' &&
        !hasPendingWork &&
        !hasUnresolvedResults &&
        !existingForAccount &&
        facebookReady !== false
      ) {
        const instanceBusy = db
          .prepare(
            `SELECT id FROM central_execution_commands
             WHERE organization_id=? AND authorized_instance_id=?
               AND delivery_state IN ('issued','delivered','acknowledged','started')
             LIMIT 1`,
          )
          .get(auth.organizationId, instanceId)
        if (!instanceBusy) {
          const recovery = evaluateSelectorRecoveryCandidate(
            db,
            auth.organizationId,
            {
              id: accountId,
              paused: account.paused,
              pauseSource: account.pauseSource,
              pauseReason: account.pauseReason,
              pauseSelectorVersion: account.pauseSelectorVersion,
              mode: account.mode,
            },
            loadedSelectorVersion,
            {
              quarantinedJobIds,
              publicationDuplicateRisk: deps.publicationDuplicateRisk,
              now,
              loadedBuild,
            },
          )
          if (recovery.eligible) {
            if (receivedRevision !== policy.revision) {
              return finishNoCommand(
                'awaiting_policy_confirmation',
                'Aguardando confirmação da política central antes de iniciar validação controlada dos seletores.',
                account.mode,
                { sentRevision: policy.revision, receivedRevision },
              )
            }
            return issueDraftValidationCommand(recovery)
          }
          if (recovery.state !== 'manual_pause' && recovery.state !== 'idle') {
            return finishNoCommand('blocked_pause', recovery.reason, account.mode, {
              blockingJobId: recovery.blockingJobId,
              recoveryState: recovery.state,
              recoveryBlockCode: recovery.recoveryBlockCode,
              conflictingJobId: recovery.conflictingJobId,
              failureDomain: recovery.failureDomain,
              buildRelevance: recovery.buildRelevance,
              previousSelectorVersion: recovery.previousSelectorVersion,
              loadedSelectorVersion: recovery.loadedSelectorVersion,
              nextEligibleAt: recovery.nextEligibleAt,
            })
          }
        }
      }
      return finishNoCommand(
        'blocked_pause',
        account.pauseReason || 'Automação deste perfil pausada no servidor.',
        account.mode,
      )
    }
    if (account.mode === 'disabled') {
      return finishNoCommand(
        'blocked_policy',
        'Perfil configurado como desativado na Central de Autonomia.',
        'disabled',
      )
    }
    if (localPause !== 'none') {
      return finishNoCommand(
        'blocked_local_pause',
        `Executor com pausa local ativa (${localPause}).`,
        account.mode,
        { localPause },
      )
    }
    if (hasPendingWork || hasUnresolvedResults) {
      return finishNoCommand(
        'blocked_executor_busy',
        'Executor reportou trabalho ativo ou evidência local pendente de entrega.',
        account.mode,
        { hasPendingWork, hasUnresolvedResults },
      )
    }

    if (existingForAccount) {
      if (existingForAccount.deliveryState === 'started') {
        if (
          existingForAccount.instanceId === instanceId &&
          existingForAccount.sessionId === auth.sessionId &&
          !hasPendingWork &&
          !hasUnresolvedResults &&
          openMarketplaceTabIds !== null &&
          existingForAccount.tabId !== null
        ) {
          const startedJob = db
            .prepare(
              `SELECT j.id,j.status,j.lease_token leaseToken,j.lease_expires_at leaseExpiresAt,
               j.execution_document_id executionDocumentId,j.publish_attempt_at publishAttemptAt,
               j.fill_report fillReport,j.recovery_state recoveryState,j.retry_count retryCount,
               COALESCE(j.max_retries,s.max_retries,3) maxRetries,
               v.status vehicleStatus,v.sold_at soldAt
               FROM publication_jobs j
               JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
               LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
               WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
            )
            .get(existingForAccount.jobId, auth.organizationId, accountId) as
            | {
                id: number
                status: string
                leaseToken: string | null
                leaseExpiresAt: string | null
                executionDocumentId: string | null
                publishAttemptAt: string | null
                fillReport: string | null
                recoveryState: string | null
                retryCount: number
                maxRetries: number
                vehicleStatus: string
                soldAt: string | null
              }
            | undefined
          const leaseValid =
            startedJob?.leaseExpiresAt != null &&
            (parseSqliteTimestamp(startedJob.leaseExpiresAt) ?? 0) > now
          const unboundAndSafe =
            startedJob &&
            startedJob.status === 'filling' &&
            startedJob.leaseToken === existingForAccount.reservationToken &&
            leaseValid &&
            !startedJob.executionDocumentId &&
            !existingForAccount.documentId &&
            !publicationMayExist(startedJob) &&
            !openResultConflict(db, auth.organizationId, startedJob.id)

          if (unboundAndSafe) {
            if (
              openMarketplaceTabIds.has(existingForAccount.tabId) &&
              existingForAccount.policyRevision === policy.revision &&
              account.mode === existingForAccount.autonomyMode &&
              startedJob.vehicleStatus !== 'Vendido' &&
              startedJob.soldAt === null
            ) {
              return finishNoCommand(
                'execution_recovery_required',
                `Execução do trabalho #${existingForAccount.jobId} já iniciada na aba ${existingForAccount.tabId}; recupere a identidade local via /start.`,
                account.mode,
                {
                  activeCommand: serializeCommandForDelivery(db, existingForAccount),
                  recoveryCommand: serializeCommandForDelivery(db, existingForAccount, true),
                },
              )
            }
            if (!openMarketplaceTabIds.has(existingForAccount.tabId)) {
              // Tab is confirmed gone before any content script bound a document and with zero publish evidence.
              if (startedJob.vehicleStatus === 'Vendido' || startedJob.soldAt !== null) {
                db.prepare(
                  `UPDATE publication_jobs
                   SET status='awaiting_confirmation',paused=1,extension_visible=0,
                       error_code='Veículo marcado como vendido durante a execução.',
                       last_lease_token=COALESCE(lease_token,last_lease_token),
                       lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?`,
                ).run(startedJob.id, auth.organizationId, existingForAccount.reservationToken)
                db.prepare(
                  `UPDATE central_execution_commands
                   SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
                       decision_reason='start_response_lost_vehicle_sold',updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND delivery_state='started'`,
                ).run(existingForAccount.id)
                recordJobEventInline(
                  db,
                  auth.organizationId,
                  startedJob.id,
                  'stalled_vehicle_sold',
                  null,
                  { commandUid: existingForAccount.commandUid, recoveredBy: 'lost_start_poll' },
                )
                return finishNoCommand(
                  'fenced_uncertain',
                  `Veículo vendido durante perda de resposta de /start do trabalho #${startedJob.id}; trabalho bloqueado.`,
                  account.mode,
                )
              }
              if (existingForAccount.commandPurpose === 'draft_validation') {
                const restoreStatus =
                  startedJob.recoveryState === 'validating_pending'
                    ? 'pending'
                    : 'awaiting_confirmation'
                const priorRecoveryState = readPriorRecoveryStateForCommand(
                  db,
                  auth.organizationId,
                  existingForAccount.commandUid,
                )
                const restoredRecoveryState =
                  priorRecoveryState === 'isolated_exhausted' &&
                  restoreStatus === 'awaiting_confirmation'
                    ? 'isolated_exhausted'
                    : 'validation_failed'
                db.prepare(
                  `UPDATE publication_jobs
                   SET status=?,started_at=NULL,
                       last_lease_token=COALESCE(lease_token,last_lease_token),
                       lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
                       execution_stage='',execution_stage_updated_at=NULL,
                       recovery_state=?,recovery_attempts=COALESCE(recovery_attempts,0)+1,
                       last_recovery_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
                     AND publish_attempt_at IS NULL`,
                ).run(
                  restoreStatus,
                  restoredRecoveryState,
                  startedJob.id,
                  auth.organizationId,
                  existingForAccount.reservationToken,
                )
                db.prepare(
                  `UPDATE central_execution_commands
                   SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
                       decision_reason='start_response_lost_tab_closed',updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND delivery_state='started'`,
                ).run(existingForAccount.id)
                abortDraftValidationInTx(
                  db,
                  auth.organizationId,
                  accountId,
                  existingForAccount.commandUid,
                  'start_response_lost_tab_closed',
                  {
                    executionIdentity: {
                      commandUid: existingForAccount.commandUid,
                      jobId: startedJob.id,
                      accountId,
                      commandPurpose: 'draft_validation',
                    },
                    reservationState: {
                      tabId: existingForAccount.tabId,
                      restoredStatus: restoreStatus,
                      priorRecoveryState,
                    },
                  },
                )
                return finishNoCommand(
                  'selector_recovery_aborted',
                  `Aba ${existingForAccount.tabId} encerrada durante validação em rascunho do trabalho #${startedJob.id}; estado original (${restoreStatus}) preservado.`,
                  account.mode,
                  { jobId: startedJob.id, restoreStatus },
                )
              }
              const exhausted = startedJob.retryCount >= Math.max(1, startedJob.maxRetries)
              if (exhausted) {
                db.prepare(
                  `UPDATE publication_jobs
                   SET status='error',error_code='Aba de execução fechou após perda de resposta de /start sem tentativas restantes.',
                       last_lease_token=NULL,publish_attempt_at=NULL,lease_token=NULL,
                       lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
                     AND publish_attempt_at IS NULL`,
                ).run(startedJob.id, auth.organizationId, existingForAccount.reservationToken)
              } else {
                const delayMs = calculateBackoff(startedJob.retryCount + 1, 60000, 600000, true)
                const nextAt = new Date(now + delayMs).toISOString()
                db.prepare(
                  `UPDATE publication_jobs
                   SET status='pending',error_code=NULL,scheduled_at=?,fill_report='',
                       started_at=NULL,filled_at=NULL,last_lease_token=NULL,publish_attempt_at=NULL,
                       retry_count=retry_count+1,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
                       updated_at=CURRENT_TIMESTAMP
                   WHERE id=? AND organization_id=? AND status='filling' AND lease_token=?
                     AND publish_attempt_at IS NULL`,
                ).run(
                  nextAt,
                  startedJob.id,
                  auth.organizationId,
                  existingForAccount.reservationToken,
                )
              }
              db.prepare(
                `UPDATE central_execution_commands
                 SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
                     decision_reason='start_response_lost_tab_closed',updated_at=CURRENT_TIMESTAMP
                 WHERE id=? AND delivery_state='started'`,
              ).run(existingForAccount.id)
              recordJobEventInline(
                db,
                auth.organizationId,
                startedJob.id,
                'start_response_lost_recovered',
                null,
                {
                  commandUid: existingForAccount.commandUid,
                  accountId,
                  tabId: existingForAccount.tabId,
                  exhausted,
                },
              )
              return finishNoCommand(
                'recovered_lost_start',
                `Aba ${existingForAccount.tabId} encerrada após perda de resposta de /start sem vínculo de documento; trabalho #${startedJob.id} reconciliado.`,
                account.mode,
                { jobId: startedJob.id, exhausted },
              )
            }
          }
        }
        return finishNoCommand(
          'execution_in_progress',
          `Execução do trabalho #${existingForAccount.jobId} já está em andamento.`,
          account.mode,
          { activeCommand: serializeCommandForDelivery(db, existingForAccount) },
        )
      }
      if (receivedRevision !== policy.revision) {
        return finishNoCommand(
          'awaiting_policy_confirmation',
          'Aguardando confirmação pelo executor da revisão vigente da política central.',
          account.mode,
          { sentRevision: policy.revision, receivedRevision },
        )
      }
      if (
        existingForAccount.instanceId !== instanceId ||
        existingForAccount.sessionId !== auth.sessionId
      ) {
        return finishNoCommand(
          'blocked_other_instance',
          'Outra instância ou sessão já detém o comando ativo deste perfil.',
          account.mode,
        )
      }
      // Prevent infinite redelivery loops when a command was acknowledged but never reached /start.
      if (
        existingForAccount.deliveryState === 'acknowledged' &&
        existingForAccount.deliveryAttempts >= MAX_COMMAND_REDELIVERIES
      ) {
        db.prepare(
          `UPDATE central_execution_commands
           SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
               decision_reason='acknowledged_never_started',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state='acknowledged'`,
        ).run(existingForAccount.id)
        if (existingForAccount.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            existingForAccount.commandUid,
            'pre_start_command_expired',
          )
        }
        recordJobEventInline(
          db,
          auth.organizationId,
          existingForAccount.jobId,
          'central_command_revoked',
          null,
          {
            commandUid: existingForAccount.commandUid,
            accountId,
            reason: 'acknowledged_never_started',
            deliveryAttempts: existingForAccount.deliveryAttempts,
          },
        )
        return finishNoCommand(
          'recovered_unstarted_command',
          `Comando do trabalho #${existingForAccount.jobId} foi reconhecido (${existingForAccount.deliveryAttempts}x) sem iniciar execução; revogado para evitar loop.`,
          account.mode,
          {
            commandUid: existingForAccount.commandUid,
            jobId: existingForAccount.jobId,
            deliveryAttempts: existingForAccount.deliveryAttempts,
          },
        )
      }
      // Idempotent redelivery of the exact active command for this instance.
      db.prepare(
        `UPDATE central_execution_commands
         SET delivery_state=CASE WHEN delivery_state='issued' THEN 'delivered' ELSE delivery_state END,
             delivered_at=COALESCE(delivered_at,CURRENT_TIMESTAMP),
             delivery_attempts=delivery_attempts+1,
             updated_at=CURRENT_TIMESTAMP
         WHERE id=?`,
      ).run(existingForAccount.id)
      const redeliveredRow = db
        .prepare(`SELECT ${commandSelectColumns} FROM central_execution_commands WHERE id=?`)
        .get(existingForAccount.id) as CommandRow
      db.exec('COMMIT')
      inTx = false
      return {
        managed: true,
        protocol: CENTRAL_PROTOCOL_VERSION,
        centralPolicy: refreshedPolicy,
        policySync: buildPolicySync(refreshedPolicy.revision),
        capacity,
        nextAllowedAt: capacity.nextAllowedAt,
        nextScheduledAt,
        decision: 'command_redelivered',
        reason: `Reenvio idempotente do comando para o trabalho #${redeliveredRow.jobId}.`,
        command: serializeCommandForDelivery(db, redeliveredRow, true),
        ...(autonomyRelease ? { autonomyRelease } : {}),
      }
    }

    if (receivedRevision !== policy.revision) {
      return finishNoCommand(
        'awaiting_policy_confirmation',
        'Aguardando confirmação pelo executor da revisão vigente da política central.',
        account.mode,
        { sentRevision: policy.revision, receivedRevision },
      )
    }

    const existingForInstance = db
      .prepare(
        `SELECT id,social_account_id accountId,publication_job_id jobId FROM central_execution_commands
         WHERE organization_id=? AND authorized_instance_id=?
           AND delivery_state IN ('issued','delivered','acknowledged','started')
         LIMIT 1`,
      )
      .get(auth.organizationId, instanceId) as
      { id: number; accountId: number; jobId: number } | undefined
    if (existingForInstance) {
      return finishNoCommand(
        'blocked_instance_busy',
        `Instância já possui comando ativo para o trabalho #${existingForInstance.jobId}.`,
        account.mode,
      )
    }

    // Manual mode never auto-dispatches on poll; only operator-issued commands are delivered above.
    if (account.mode === 'manual') {
      return finishNoCommand(
        'manual_waiting',
        'Perfil em modo manual: aguardando disparo explícito pelo operador no painel.',
        'manual',
      )
    }

    // Check unresolved work on the profile. Distinguish:
    // - Active filling / uncertain publication / open conflict / account restriction -> block ENTIRE profile.
    // - Proven pre-publish recoverable job -> dispatch controlled draft validation when a relevant build fix is loaded.
    // - Definitively exhausted pre-publish job (e.g. 3/3 retries or validation_exhausted, zero publish evidence) ->
    //   isolate that specific job/vehicle without blocking other independent eligible vehicles on the profile.
    const unresolvedRows = db
      .prepare(
        `SELECT j.id, j.vehicle_id vehicleId, j.status, j.retry_count retryCount,
           COALESCE(j.max_retries, s.max_retries, 3) maxRetries,
           COALESCE(j.recovery_state, '') recoveryState,
           CASE WHEN j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END hasActiveLease
         FROM publication_jobs j
         LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=?
           AND (j.status IN ('filling','awaiting_confirmation') OR (j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP))
         ORDER BY CASE j.status WHEN 'filling' THEN 0 ELSE 1 END, j.id ASC`,
      )
      .all(auth.organizationId, accountId) as Array<{
      id: number
      vehicleId: number
      status: string
      retryCount: number
      maxRetries: number
      recoveryState: string
      hasActiveLease: number
    }>
    const isolatedVehicleIds = new Set<number>()
    let recoveryResult: ReturnType<typeof evaluateSelectorRecoveryCandidate> | null = null
    let deferredAudienceRecoveryVehicleId: number | null = null
    const pendingAudienceValidation = db
      .prepare(
        "SELECT 1 FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND status='pending' AND recovery_state IN ('validation_failed','validation_aborted','isolated_exhausted') AND paused=0 AND extension_visible=1 LIMIT 1",
      )
      .get(auth.organizationId, accountId)
    if (unresolvedRows.length > 0 || pendingAudienceValidation) {
      const activeOrLeased = unresolvedRows.find(
        (row) => row.status === 'filling' || row.hasActiveLease === 1,
      )
      if (activeOrLeased) {
        return finishNoCommand(
          'blocked_unresolved_work',
          `Trabalho #${activeOrLeased.id} (${activeOrLeased.status}) impede novo despacho neste perfil.`,
          account.mode,
          { blockingJobId: activeOrLeased.id, blockingStatus: activeOrLeased.status },
        )
      }

      if (facebookReady !== false) {
        recoveryResult = evaluateSelectorRecoveryCandidate(
          db,
          auth.organizationId,
          {
            id: accountId,
            paused: account.paused,
            pauseSource: account.pauseSource,
            pauseReason: account.pauseReason,
            pauseSelectorVersion: account.pauseSelectorVersion,
            mode: account.mode,
          },
          loadedSelectorVersion,
          {
            quarantinedJobIds,
            publicationDuplicateRisk: deps.publicationDuplicateRisk,
            now,
            loadedBuild,
          },
        )
        if (recoveryResult.eligible) {
          // A pending audience-only failure does not require a profile-wide
          // recovery before an independent, explicitly authorized new job.
          // Never defer an unresolved review, active lease or selector pause.
          if (
            unresolvedRows.length === 0 &&
            recoveryResult.candidateStatus === 'pending' &&
            recoveryResult.failureDomain === 'audience_availability' &&
            account.mode === 'full' &&
            account.paused === 0 &&
            (hasImmediateCampaignJob ||
              (!capacity.blockedByDailyLimit && capacity.retryAfterSeconds <= 0))
          ) {
            const recoveryVehicle = db
              .prepare(
                'SELECT vehicle_id vehicleId FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND id=?',
              )
              .get(auth.organizationId, accountId, recoveryResult.jobId) as
              { vehicleId: number } | undefined
            deferredAudienceRecoveryVehicleId = recoveryVehicle?.vehicleId ?? null
          }
          if (deferredAudienceRecoveryVehicleId === null)
            return issueDraftValidationCommand(recoveryResult)
        }
      }

      const recoveryFor = (jobId: number) => recoveryResult?.jobDecisions?.get(jobId)
      const decisions = unresolvedRows.map((row) => {
        const recovery = recoveryFor(row.id)
        return classifyUnresolvedJobBlocking(
          db,
          auth.organizationId,
          {
            id: row.id,
            vehicleId: row.vehicleId,
            status: row.status,
            retryCount: row.retryCount,
            maxRetries: row.maxRetries,
            recoveryState: row.recoveryState,
            hasActiveLease: row.hasActiveLease === 1,
          },
          {
            selectorRecoveryEligible: false,
            validationExhaustedOnCurrentBuild:
              recovery?.eligible === false && recovery.state === 'validation_exhausted',
            audienceBlocked:
              recovery?.eligible === false &&
              recovery.failureDomain === 'audience_availability' &&
              (recovery.state === 'audience_blocked' || recovery.state === 'validation_backoff'),
          },
        )
      })

      // P1.3: Autonomous bounded recovery for proven pre-click technical failures on the
      // same build (e.g. future Job #10 equivalents with publishAttempted=false, published=false,
      // publish_attempt_at IS NULL). Respects auto_retry, max_retries, full autonomy mode and
      // progressive backoff; NEVER releases uncertain publications, open conflicts or platform restrictions.
      if (account.mode === 'full' && account.paused === 0) {
        const orgRetryRow = db
          .prepare('SELECT auto_retry autoRetry FROM organization_settings WHERE organization_id=?')
          .get(auth.organizationId) as { autoRetry?: number } | undefined
        if (orgRetryRow?.autoRetry === 1) {
          for (let i = 0; i < decisions.length; i++) {
            const item = decisions[i]
            const recovery = recoveryFor(item.jobId)
            if (
              recovery?.eligible !== false ||
              recovery.state !== 'outdated_extension' ||
              recovery.buildRelevance !== 'same_build' ||
              recovery.failureDomain === 'audience_availability' ||
              recovery.failureDomain === 'audience_identity' ||
              jobHasUnresolvedAudienceValidation(db, auth.organizationId, accountId, item.jobId) ||
              !item.blocksOtherVehicles ||
              item.status !== 'awaiting_confirmation' ||
              !item.assessment ||
              !item.assessment.safeForSelectorRecovery ||
              item.assessment.publicationMayExist ||
              item.assessment.evidence.openConflict ||
              item.assessment.evidence.vehicleSold ||
              item.assessment.classification === 'platform_restriction' ||
              item.retryCount >= Math.max(1, item.maxRetries) ||
              quarantinedJobIds.has(item.jobId) ||
              deps.publicationDuplicateRisk(auth.organizationId, item.vehicleId, item.jobId)
            ) {
              continue
            }
            const jobTiming = db
              .prepare(
                `SELECT updated_at updatedAt, publish_attempt_at publishAttemptAt
                 FROM publication_jobs WHERE id=? AND organization_id=? AND status='awaiting_confirmation'`,
              )
              .get(item.jobId, auth.organizationId) as
              { updatedAt?: string | null; publishAttemptAt?: string | null } | undefined
            if (!jobTiming || jobTiming.publishAttemptAt) continue
            const updatedMs = parseSqliteTimestamp(jobTiming.updatedAt)
            const requiredBackoffMs = Math.min(600_000, 60_000 * 2 ** item.retryCount)
            if (updatedMs === null || now - updatedMs < requiredBackoffMs) continue

            const requeued = db
              .prepare(
                `UPDATE publication_jobs
                 SET status='pending',retry_count=retry_count+1,error_code=NULL,scheduled_at=NULL,
                     extension_visible=1,started_at=NULL,filled_at=NULL,
                     last_lease_token=COALESCE(lease_token,last_lease_token),
                     lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,
                     execution_stage='',execution_stage_updated_at=NULL,
                     updated_at=CURRENT_TIMESTAMP
                 WHERE id=? AND organization_id=? AND status='awaiting_confirmation'
                   AND paused=0 AND extension_visible=1 AND publish_attempt_at IS NULL`,
              )
              .run(item.jobId, auth.organizationId)
            if (requeued.changes === 1) {
              recordJobEventInline(
                db,
                auth.organizationId,
                item.jobId,
                'auto_retry_scheduled',
                null,
                {
                  reason: 'pre_publish_technical_failure_recovery',
                  confirmedNoPublication: true,
                  attempt: item.retryCount + 1,
                  maxRetries: item.maxRetries,
                  classification: item.assessment.classification,
                },
              )
              recordOrchestratorDecision(db, {
                organizationId: auth.organizationId,
                accountId,
                jobId: item.jobId,
                decision: 'pre_publish_auto_requeued',
                reason: `Trabalho #${item.jobId} re-enfileirado automaticamente após falha técnica pré-clique comprovada (${item.retryCount + 1}/${item.maxRetries}).`,
                policyRevision: policy.revision,
                autonomyMode: account.mode,
              })
              decisions[i] = {
                ...item,
                status: 'pending',
                retryCount: item.retryCount + 1,
                blocksOtherVehicles: false,
                reason: `Re-enfileirado automaticamente (${item.retryCount + 1}/${item.maxRetries}).`,
              }
            }
          }
        }
      }

      const blockingDecision = decisions.find((item) => item.blocksOtherVehicles)
      if (blockingDecision) {
        const recovery =
          recoveryFor(blockingDecision.jobId) ||
          (recoveryResult?.eligible === false &&
          recoveryResult.blockingJobId === blockingDecision.jobId
            ? recoveryResult
            : null)
        const useRecoveryReason =
          recovery?.eligible === false && blockingDecision.blocking === 'recoverable_via_validation'
        return finishNoCommand(
          'blocked_unresolved_work',
          useRecoveryReason ? recovery.reason : blockingDecision.reason,
          account.mode,
          {
            blockingJobId: blockingDecision.jobId,
            blockingStatus: blockingDecision.status,
            blockingKind: blockingDecision.blocking,
            recoveryState: recovery?.eligible === false ? recovery.state : null,
            recoveryBlockCode: recovery?.eligible === false ? recovery.recoveryBlockCode : null,
            conflictingJobId: recovery?.eligible === false ? recovery.conflictingJobId : null,
            failureDomain: recovery?.failureDomain ?? null,
            buildRelevance: recovery?.eligible === false ? (recovery.buildRelevance ?? null) : null,
            classification: blockingDecision.assessment?.classification ?? null,
            previousSelectorVersion: recovery?.previousSelectorVersion ?? null,
            loadedSelectorVersion: recovery?.loadedSelectorVersion ?? null,
            nextEligibleAt: recovery?.eligible === false ? recovery.nextEligibleAt : null,
          },
        )
      }

      // Every unresolved awaiting_confirmation job on this profile is a definitively exhausted
      // pre-publish failure (zero publish evidence, zero conflict, zero account restriction).
      // Mark them isolated_exhausted so their specific vehicles stay fenced while other
      // independent pending vehicles on the profile can continue operating autonomously.
      for (const item of decisions) {
        if (item.status === 'pending') continue
        isolatedVehicleIds.add(item.vehicleId)
        if (item.blocking === 'waiting_vehicle') continue
        const marked = markJobIsolatedExhaustedInTx(
          db,
          auth.organizationId,
          item.jobId,
          item.reason,
          (orgId, jId, evtType, createdBy, details) => {
            recordJobEventInline(db, orgId, jId, evtType, createdBy ?? null, details ?? {})
            recordOperationalSignal(db, orgId, jId, evtType, {
              ...(details ?? {}),
              buildFingerprint: loadedBuild.buildFingerprint || '',
            })
          },
        )
        if (marked) {
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId,
            jobId: item.jobId,
            decision: 'isolated_exhausted_job',
            reason: item.reason,
            policyRevision: policy.revision,
            autonomyMode: account.mode,
            details: {
              isolatedJobId: item.jobId,
              vehicleId: item.vehicleId,
              retryCount: item.retryCount,
              maxRetries: item.maxRetries,
            },
          })
        }
      }
    }

    if (!hasImmediateCampaignJob && capacity.blockedByDailyLimit) {
      return finishNoCommand(
        'blocked_capacity',
        `Limite diário do perfil atingido (${capacity.used}/${capacity.dailyLimit}).`,
        account.mode,
      )
    }
    if (!hasImmediateCampaignJob && capacity.retryAfterSeconds > 0) {
      return finishNoCommand(
        'blocked_interval',
        `Aguardando intervalo operacional (${capacity.retryAfterSeconds}s restantes).`,
        account.mode,
        { retryAfterSeconds: capacity.retryAfterSeconds, nextAllowedAt: capacity.nextAllowedAt },
      )
    }

    // Select next eligible pending job centrally, ordered by priority -> schedule -> creation.
    const candidates = db
      .prepare(
        `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible visible,
         j.scheduled_at scheduledAt,j.publish_attempt_at publishAttemptAt,j.fill_report fillReport,
         j.queue_priority queuePriority,j.recovery_state recoveryState,v.status vehicleStatus,v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
           AND j.paused=0 AND j.extension_visible=1
           AND (j.scheduled_at IS NULL OR datetime(j.scheduled_at)<=CURRENT_TIMESTAMP)
           AND j.publish_attempt_at IS NULL
           AND (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at)<=CURRENT_TIMESTAMP)
           AND (?=0 OR EXISTS (
             SELECT 1 FROM campaign_jobs cj
             JOIN campaigns c ON c.id=cj.campaign_id AND c.organization_id=cj.organization_id
             WHERE cj.organization_id=j.organization_id AND cj.publication_job_id=j.id
               AND cj.social_account_id=j.social_account_id
               AND c.trigger_source='immediate_publish' AND c.unmetered_immediate=1
               AND c.status IN ('active','partial') AND cj.disposition IN ('created','expedited')
           ))
         ORDER BY j.queue_priority ASC, COALESCE(j.scheduled_at, j.created_at) ASC, j.id ASC`,
      )
      .all(auth.organizationId, accountId, hasImmediateCampaignJob ? 1 : 0) as Array<{
      id: number
      vehicleId: number
      status: string
      paused: number
      visible: number
      scheduledAt: string | null
      publishAttemptAt: string | null
      fillReport: string | null
      queuePriority: number
      recoveryState: string
      vehicleStatus: string
      soldAt: string | null
    }>

    let selected: (typeof candidates)[number] | null = null
    let lastSkipReason = ''
    let blockedAudienceJob: number | null = null
    let blockedAudienceReason = ''
    for (const candidate of candidates) {
      if (
        deferredAudienceRecoveryVehicleId !== null &&
        (candidate.vehicleId === deferredAudienceRecoveryVehicleId || candidate.recoveryState)
      )
        continue
      if (
        vehicleRecoveryConflict(db, auth.organizationId, candidate.vehicleId, candidate.id, false)
      ) {
        lastSkipReason = `Outro trabalho do veículo #${candidate.vehicleId} está em execução ou tem resultado incerto.`
        continue
      }
      if (isolatedVehicleIds.has(candidate.vehicleId)) {
        lastSkipReason = `Veículo do trabalho #${candidate.id} possui falha pré-publicação isolada aguardando revisão ou correção de build.`
        continue
      }
      if (candidate.vehicleStatus === 'Vendido' || candidate.soldAt !== null) {
        lastSkipReason = `Veículo do trabalho #${candidate.id} está marcado como vendido.`
        continue
      }
      if (quarantinedJobIds.has(candidate.id)) {
        lastSkipReason = `Trabalho #${candidate.id} possui resultado local em quarentena.`
        continue
      }
      if (openResultConflict(db, auth.organizationId, candidate.id)) {
        lastSkipReason = `Trabalho #${candidate.id} possui conflito de resultado aberto.`
        continue
      }
      if (fullHistoryPublicationMayExist(db, auth.organizationId, candidate.id, candidate)) {
        lastSkipReason = `Trabalho #${candidate.id} possui evidência de publicação incerta.`
        continue
      }
      const duplicate = deps.publicationDuplicateRisk(
        auth.organizationId,
        candidate.vehicleId,
        candidate.id,
      )
      if (duplicate) {
        lastSkipReason = duplicate.message
        continue
      }
      if (
        account.mode === 'full' &&
        hasConflictingListing(db, auth.organizationId, candidate.vehicleId, candidate.id, accountId)
      ) {
        lastSkipReason = `O veículo #${candidate.vehicleId} já possui anúncio ativo.`
        continue
      }
      const activeForJob = db
        .prepare(
          `SELECT id FROM central_execution_commands
           WHERE publication_job_id=? AND delivery_state IN ('issued','delivered','acknowledged','started')
           LIMIT 1`,
        )
        .get(candidate.id)
      if (activeForJob) {
        lastSkipReason = `Trabalho #${candidate.id} já possui comando ativo.`
        continue
      }
      const audience = readJobAudiencePlan(db, auth.organizationId, accountId, candidate.id, now)
      if (
        audience.restriction ||
        jobHasUnresolvedAudienceValidation(db, auth.organizationId, accountId, candidate.id)
      ) {
        blockedAudienceJob = candidate.id
        blockedAudienceReason =
          audience.ambiguityReason ||
          'Destinos obrigatórios indisponíveis ou ainda sem validação para o trabalho #' +
            candidate.id +
            '.'
        lastSkipReason = blockedAudienceReason
        continue
      }
      if (
        deferredAudienceRecoveryVehicleId !== null &&
        (audience.source !== 'marketplace_only' ||
          !marketplaceOnlyRequested(db, auth.organizationId, candidate.id))
      )
        continue
      if (candidate.recoveryState === 'validation_failed') {
        lastSkipReason = `Trabalho #${candidate.id} ainda precisa passar na validação em rascunho.`
        continue
      }
      selected = candidate
      break
    }

    if (!selected) {
      if (deferredAudienceRecoveryVehicleId !== null && recoveryResult?.eligible)
        return issueDraftValidationCommand(recoveryResult)
      if (candidates.length > 0 && lastSkipReason) {
        return finishNoCommand(
          blockedAudienceJob ? 'blocked_audience' : 'no_eligible_job',
          blockedAudienceJob ? blockedAudienceReason : lastSkipReason,
          account.mode,
          blockedAudienceJob
            ? { blockingJobId: blockedAudienceJob, failureDomain: 'audience_availability' }
            : undefined,
        )
      }
      if (nextScheduledAt) {
        return finishNoCommand(
          'scheduled_wait',
          `Próximo trabalho agendado para ${nextScheduledAt}.`,
          account.mode,
          { nextScheduledAt },
        )
      }
      if (
        recoveryResult?.eligible === false &&
        recoveryResult.blockingJobId &&
        [
          'waiting_vehicle',
          'audience_blocked',
          'validation_exhausted',
          'validation_backoff',
        ].includes(recoveryResult.state)
      ) {
        return finishNoCommand('blocked_unresolved_work', recoveryResult.reason, account.mode, {
          blockingJobId: recoveryResult.blockingJobId,
          recoveryState: recoveryResult.state,
          recoveryBlockCode: recoveryResult.recoveryBlockCode,
          conflictingJobId: recoveryResult.conflictingJobId,
          failureDomain: recoveryResult.failureDomain,
          nextEligibleAt: recoveryResult.nextEligibleAt,
        })
      }
      return finishNoCommand(
        'queue_empty',
        'Nenhum trabalho pendente elegível na fila.',
        account.mode,
      )
    }

    const activeMode: ActiveAutonomyMode = account.mode === 'full' ? 'full' : 'supervised'
    const autoPublish = activeMode === 'full'
    const commandUid = randomUUID().replace(/-/g, '')
    const reservationToken = randomBytes(24).toString('hex')
    const expiresAt = new Date(now + COMMAND_TTL_MS).toISOString()

    const inserted = hasCommandBuildCols
      ? db
          .prepare(
            `INSERT INTO central_execution_commands
              (command_uid,organization_id,social_account_id,publication_job_id,
               authorized_instance_id,authorized_session_id,authorized_user_id,
               policy_revision,autonomy_mode,auto_publish,command_purpose,selector_config_version,
               execution_engine_version,evidence_contract_version,build_commit,build_fingerprint,
               trigger_source,reservation_token,delivery_state,ack_state,delivery_attempts,
               expires_at,delivered_at,decision_reason)
             VALUES (?,?,?,?,?,?,?,?,?,?,'publish',?,?,?,?,?,'orchestrator',?,'delivered','pending',1,?,CURRENT_TIMESTAMP,?)`,
          )
          .run(
            commandUid,
            auth.organizationId,
            accountId,
            selected.id,
            instanceId,
            auth.sessionId,
            auth.userId,
            policy.revision,
            activeMode,
            Number(autoPublish),
            loadedSelectorVersion,
            loadedBuild.executionEngineVersion || '',
            loadedBuild.evidenceContractVersion || '',
            loadedBuild.buildCommit || '',
            loadedBuild.buildFingerprint || '',
            reservationToken,
            expiresAt,
            `orchestrator_selected_priority_${selected.queuePriority}`,
          )
      : db
          .prepare(
            `INSERT INTO central_execution_commands
              (command_uid,organization_id,social_account_id,publication_job_id,
               authorized_instance_id,authorized_session_id,authorized_user_id,
               policy_revision,autonomy_mode,auto_publish,command_purpose,trigger_source,
               reservation_token,delivery_state,ack_state,delivery_attempts,
               expires_at,delivered_at,decision_reason)
             VALUES (?,?,?,?,?,?,?,?,?,?,'publish','orchestrator',?,'delivered','pending',1,?,CURRENT_TIMESTAMP,?)`,
          )
          .run(
            commandUid,
            auth.organizationId,
            accountId,
            selected.id,
            instanceId,
            auth.sessionId,
            auth.userId,
            policy.revision,
            activeMode,
            Number(autoPublish),
            reservationToken,
            expiresAt,
            `orchestrator_selected_priority_${selected.queuePriority}`,
          )

    const createdRow = db
      .prepare(`SELECT ${commandSelectColumns} FROM central_execution_commands WHERE id=?`)
      .get(Number(inserted.lastInsertRowid)) as CommandRow

    recordOrchestratorDecision(db, {
      organizationId: auth.organizationId,
      accountId,
      jobId: selected.id,
      commandUid,
      decision: 'dispatched',
      reason: `Orquestrador selecionou o trabalho #${selected.id} (prioridade ${selected.queuePriority}, modo ${activeMode}).`,
      policyRevision: policy.revision,
      autonomyMode: activeMode,
      details: {
        commandPurpose: 'publish',
        autoPublish,
        queuePriority: selected.queuePriority,
        expiresAt,
      },
    })
    recordJobEventInline(db, auth.organizationId, selected.id, 'central_command_issued', null, {
      commandUid,
      accountId,
      policyRevision: policy.revision,
      mode: activeMode,
      commandPurpose: 'publish',
      autoPublish,
      triggerSource: 'orchestrator',
      expiresAt,
    })

    db.exec('COMMIT')
    inTx = false
    return {
      managed: true,
      protocol: CENTRAL_PROTOCOL_VERSION,
      centralPolicy: refreshedPolicy,
      policySync: buildPolicySync(refreshedPolicy.revision),
      capacity,
      nextAllowedAt: capacity.nextAllowedAt,
      nextScheduledAt,
      decision: 'dispatched',
      reason: `Comando emitido para o trabalho #${selected.id} em modo ${activeMode}.`,
      command: serializeCommandForDelivery(db, createdRow),
      ...(autonomyRelease ? { autonomyRelease } : {}),
    }
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

export function acknowledgeExecutionCommand(
  db: DatabaseSync,
  auth: OrchestratorAuth,
  commandUid: string,
  raw: unknown,
  deps: Pick<OrchestratorDeps, 'allowedExtensionAccount'>,
  now = Date.now(),
) {
  if (!COMMAND_UID_PATTERN.test(commandUid))
    throw new CentralCommandError(400, 'Identificador de comando inválido.', 'command_invalid')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new CentralCommandError(400, 'Confirmação de comando inválida.', 'invalid_payload')
  const body = raw as Record<string, unknown>
  const accountId = Number(body.accountId)
  const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
  const status = body.status
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 160) : ''

  if (
    !Number.isSafeInteger(accountId) ||
    accountId <= 0 ||
    !deps.allowedExtensionAccount(accountId, auth)
  )
    throw new CentralCommandError(403, 'Perfil do Brave não autorizado.', 'account_forbidden')
  if (!INSTANCE_ID_PATTERN.test(instanceId))
    throw new CentralCommandError(400, 'Identificação da instância inválida.', 'invalid_instance')
  if (status !== 'accepted' && status !== 'rejected')
    throw new CentralCommandError(400, 'Estado de confirmação inválido.', 'invalid_ack_status')
  if (!auth.sessionId || !isSessionActive(db, auth.organizationId, auth.userId, auth.sessionId))
    throw new CentralCommandError(
      401,
      'Sessão da extensão inválida ou revogada.',
      'session_invalid',
    )

  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    const cmd = db
      .prepare(
        `SELECT ${commandSelectColumns} FROM central_execution_commands
         WHERE command_uid=? AND organization_id=? AND social_account_id=?`,
      )
      .get(commandUid, auth.organizationId, accountId) as CommandRow | undefined
    if (!cmd)
      throw new CentralCommandError(404, 'Comando de execução não encontrado.', 'command_not_found')
    if (cmd.instanceId !== instanceId || cmd.sessionId !== auth.sessionId)
      throw new CentralCommandError(
        409,
        'Este comando pertence a outra instância ou sessão autenticada.',
        'instance_mismatch',
      )

    const expiresAtMs = parseSqliteTimestamp(cmd.expiresAt)
    if (expiresAtMs === null || expiresAtMs <= now) {
      if (['issued', 'delivered', 'acknowledged'].includes(cmd.deliveryState)) {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
             decision_reason='pre_start_command_expired',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'pre_start_command_expired',
          )
        }
        recordOrchestratorDecision(db, {
          organizationId: auth.organizationId,
          accountId,
          jobId: cmd.jobId,
          commandUid,
          decision: 'recovered_expired_command',
          reason: 'Confirmação recusada porque o comando já expirou.',
          policyRevision: cmd.policyRevision,
          autonomyMode: cmd.autonomyMode,
        })
      }
      db.exec('COMMIT')
      inTx = false
      throw new CentralCommandError(409, 'Comando de execução expirado.', 'command_expired', {
        commandExpired: true,
      })
    }

    if (status === 'accepted') {
      if (cmd.deliveryState === 'acknowledged') {
        db.exec('COMMIT')
        inTx = false
        return {
          ok: true,
          commandUid,
          deliveryState: 'acknowledged',
          ackState: 'acknowledged',
          idempotent: true,
        }
      }
      if (!['issued', 'delivered'].includes(cmd.deliveryState)) {
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          `Comando no estado ${cmd.deliveryState} não pode ser confirmado.`,
          'command_not_active',
        )
      }
      if (
        body.policyRevision !== undefined &&
        (typeof body.policyRevision !== 'number' ||
          !Number.isSafeInteger(body.policyRevision) ||
          body.policyRevision !== cmd.policyRevision)
      ) {
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          'Revisão de política divergente na confirmação do comando.',
          'revision_required',
          { centralBlock: 'revision_required' },
        )
      }
      const policy = db
        .prepare(
          'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
        )
        .get(auth.organizationId) as
        { managed: number; enabled: number; revision: number } | undefined
      if (
        !policy ||
        policy.managed !== 1 ||
        (policy.enabled !== 1 &&
          !hasUnmeteredImmediateCampaignJob(db, auth.organizationId, accountId, cmd.jobId)) ||
        policy.revision !== cmd.policyRevision
      ) {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='revoked',decision_reason='policy_changed_before_ack',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
        if (cmd.commandPurpose === 'draft_validation') {
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'policy_changed_before_ack',
          )
        }
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          'Política central alterada antes da confirmação do comando.',
          'revision_required',
          { centralBlock: 'revision_required' },
        )
      }
      const isDraftValidation = cmd.commandPurpose === 'draft_validation'
      if (isDraftValidation && body.selectorConfigVersion !== undefined) {
        const reportedAckVer = sanitizeVersionToken(body.selectorConfigVersion)
        if (!reportedAckVer || reportedAckVer !== cmd.selectorConfigVersion) {
          db.prepare(
            `UPDATE central_execution_commands SET delivery_state='revoked',decision_reason='selector_version_mismatch_before_ack',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          ).run(cmd.id)
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'selector_version_mismatch_before_ack',
          )
          db.exec('COMMIT')
          inTx = false
          throw new CentralCommandError(
            409,
            'Versão dos seletores reportada na confirmação diverge da versão autorizada para validação.',
            'selector_version_mismatch',
            { centralBlock: 'selector_version_mismatch' },
          )
        }
      }
      const account = db
        .prepare(
          `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
           a.automation_pause_reason pauseReason,a.status,a.platform,a.browser_profile profile,
           COALESCE(ap.mode,'disabled') mode,u.active ownerActive
           FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
           LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
             AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
           WHERE a.id=? AND a.organization_id=?`,
        )
        .get(accountId, auth.organizationId) as
        | {
            paused: number
            pauseSource: string | null
            pauseReason: string | null
            status: string
            platform: string
            profile: string | null
            mode: AutonomyMode
            ownerActive: number
          }
        | undefined
      const allowedPausedValidation =
        isDraftValidation && Boolean(account && isSelectorCircuitBreakerPause(account))
      if (
        !account ||
        account.platform !== 'facebook' ||
        account.ownerActive !== 1 ||
        !account.profile?.trim() ||
        (account.paused !== 0 && !allowedPausedValidation) ||
        account.status !== 'connected' ||
        account.mode !== cmd.autonomyMode
      ) {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='revoked',decision_reason='profile_changed_before_ack',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
        if (isDraftValidation)
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'profile_changed_before_ack',
          )
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          'Perfil indisponível ou modo alterado antes da confirmação do comando.',
          'profile_unavailable',
          { centralBlock: 'profile_unavailable' },
        )
      }
      const pendingJob = db
        .prepare(
          `SELECT j.status,j.paused,j.extension_visible visible,j.publish_attempt_at publishAttemptAt,
           j.fill_report fillReport,v.status vehicleStatus,v.sold_at soldAt
           FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
           WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
        )
        .get(cmd.jobId, auth.organizationId, accountId) as
        | {
            status: string
            paused: number
            visible: number
            publishAttemptAt: string | null
            fillReport: string | null
            vehicleStatus: string
            soldAt: string | null
          }
        | undefined
      const jobStatusAllowed = isDraftValidation
        ? Boolean(pendingJob && ['pending', 'awaiting_confirmation'].includes(pendingJob.status))
        : Boolean(pendingJob && pendingJob.status === 'pending')
      if (
        !pendingJob ||
        !jobStatusAllowed ||
        pendingJob.paused !== 0 ||
        pendingJob.visible !== 1 ||
        pendingJob.vehicleStatus === 'Vendido' ||
        pendingJob.soldAt !== null ||
        fullHistoryPublicationMayExist(db, auth.organizationId, cmd.jobId, pendingJob) ||
        openResultConflict(db, auth.organizationId, cmd.jobId)
      ) {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='revoked',decision_reason='job_changed_before_ack',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
        if (isDraftValidation)
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'job_changed_before_ack',
          )
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          'Trabalho não está mais elegível antes da confirmação do comando.',
          'job_unavailable',
          { centralBlock: 'job_unavailable' },
        )
      }
      db.prepare(
        `UPDATE central_execution_commands
         SET delivery_state='acknowledged',ack_state='acknowledged',acknowledged_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
         WHERE id=?`,
      ).run(cmd.id)
      recordOrchestratorDecision(db, {
        organizationId: auth.organizationId,
        accountId,
        jobId: cmd.jobId,
        commandUid,
        decision: 'command_acknowledged',
        reason: `Executor confirmou recebimento do trabalho #${cmd.jobId}.`,
        policyRevision: cmd.policyRevision,
        autonomyMode: cmd.autonomyMode,
      })
      db.exec('COMMIT')
      inTx = false
      return {
        ok: true,
        commandUid,
        deliveryState: 'acknowledged',
        ackState: 'acknowledged',
        idempotent: false,
      }
    }

    // status === 'rejected'
    if (cmd.deliveryState === 'rejected') {
      db.exec('COMMIT')
      inTx = false
      return {
        ok: true,
        commandUid,
        deliveryState: 'rejected',
        ackState: 'rejected',
        idempotent: true,
      }
    }
    if (!['issued', 'delivered', 'acknowledged'].includes(cmd.deliveryState)) {
      db.exec('COMMIT')
      inTx = false
      throw new CentralCommandError(
        409,
        'Comando já iniciado ou encerrado não pode ser rejeitado.',
        'command_not_active',
      )
    }
    const cleanReason = reason || 'executor_rejected'
    db.prepare(
      `UPDATE central_execution_commands
       SET delivery_state='rejected',ack_state='rejected',decision_reason=?,updated_at=CURRENT_TIMESTAMP
       WHERE id=?`,
    ).run(cleanReason, cmd.id)
    if (cmd.commandPurpose === 'draft_validation') {
      abortDraftValidationInTx(db, auth.organizationId, accountId, commandUid, cleanReason)
    }
    recordOrchestratorDecision(db, {
      organizationId: auth.organizationId,
      accountId,
      jobId: cmd.jobId,
      commandUid,
      decision: 'command_rejected',
      reason: `Executor recusou o comando do trabalho #${cmd.jobId} (${cleanReason}).`,
      policyRevision: cmd.policyRevision,
      autonomyMode: cmd.autonomyMode,
      details: { rejectReason: cleanReason },
    })
    recordJobEventInline(db, auth.organizationId, cmd.jobId, 'central_command_rejected', null, {
      commandUid,
      accountId,
      reason: cleanReason,
    })
    if (
      [
        'facebook_not_ready',
        'facebook_auth_required',
        'facebook_checkpoint_required',
        'marketplace_form_timeout',
      ].includes(cleanReason)
    ) {
      updateExecutorFeedback(db, auth.organizationId, accountId, {
        facebookReady: false,
        facebookReason: cleanReason,
        lastError: cleanReason,
      })
    } else {
      updateExecutorFeedback(db, auth.organizationId, accountId, { lastError: cleanReason })
    }
    db.exec('COMMIT')
    inTx = false
    return {
      ok: true,
      commandUid,
      deliveryState: 'rejected',
      ackState: 'rejected',
      idempotent: false,
    }
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

export function startExecutionCommand(
  db: DatabaseSync,
  auth: OrchestratorAuth,
  commandUid: string,
  raw: unknown,
  deps: OrchestratorDeps,
  now = Date.now(),
) {
  if (!COMMAND_UID_PATTERN.test(commandUid))
    throw new CentralCommandError(400, 'Identificador de comando inválido.', 'command_invalid')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new CentralCommandError(400, 'Solicitação de início inválida.', 'invalid_payload')
  const body = raw as Record<string, unknown>
  const accountId = Number(body.accountId)
  const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : ''
  const tabId = Number(body.tabId)
  const document = String(body.document || '')
    .trim()
    .slice(0, 200)
  const reservationToken =
    typeof body.reservationToken === 'string' ? body.reservationToken.trim() : ''
  const policyRevision = Number(body.policyRevision)

  if (!INSTANCE_ID_PATTERN.test(instanceId))
    throw new CentralCommandError(
      400,
      'A extensão precisa atualizar sua identificação local antes de iniciar.',
      'invalid_instance',
    )
  if (
    !Number.isInteger(tabId) ||
    tabId < 1 ||
    !/^\/marketplace\/create\/vehicle\/?$/.test(document)
  )
    throw new CentralCommandError(
      400,
      'A aba de execução precisa estar no formulário de veículo do Marketplace.',
      'invalid_tab',
    )
  if (!TOKEN_PATTERN.test(reservationToken))
    throw new CentralCommandError(400, 'Token de reserva inválido.', 'invalid_token')
  if (!Number.isSafeInteger(policyRevision) || policyRevision < 0)
    throw new CentralCommandError(400, 'Revisão da política inválida.', 'invalid_revision')
  if (!auth.sessionId || !isSessionActive(db, auth.organizationId, auth.userId, auth.sessionId))
    throw new CentralCommandError(
      401,
      'Sessão da extensão inválida ou revogada.',
      'session_invalid',
    )

  const extensionAccount = deps.allowedExtensionAccount(accountId, auth) as
    | {
        automationPaused?: number
        automationPauseReason?: string
        automationPausedAt?: string
      }
    | undefined
  if (!extensionAccount)
    throw new CentralCommandError(
      403,
      'Este perfil do Brave não está disponível para o usuário conectado.',
      'account_forbidden',
    )

  const cmd = db
    .prepare(
      `SELECT ${commandSelectColumns} FROM central_execution_commands
       WHERE command_uid=? AND organization_id=? AND social_account_id=?`,
    )
    .get(commandUid, auth.organizationId, accountId) as CommandRow | undefined
  if (!cmd)
    throw new CentralCommandError(404, 'Comando de execução não encontrado.', 'command_not_found')

  const isDraftValidation = cmd.commandPurpose === 'draft_validation'
  if (isDraftValidation && body.selectorConfigVersion !== undefined) {
    const reportedStartVer = sanitizeVersionToken(body.selectorConfigVersion)
    if (!reportedStartVer || reportedStartVer !== cmd.selectorConfigVersion) {
      throw new CentralCommandError(
        409,
        'Versão dos seletores reportada ao iniciar diverge da versão autorizada para validação.',
        'selector_version_mismatch',
        { centralBlock: 'selector_version_mismatch' },
      )
    }
  }
  if (extensionAccount.automationPaused) {
    const pauseRow = db
      .prepare(
        `SELECT automation_paused paused, automation_pause_source pauseSource,
          automation_pause_reason pauseReason
         FROM social_accounts WHERE id=? AND organization_id=?`,
      )
      .get(accountId, auth.organizationId) as
      { paused: number; pauseSource?: string | null; pauseReason?: string | null } | undefined
    const allowedPausedValidation =
      isDraftValidation && Boolean(pauseRow && isSelectorCircuitBreakerPause(pauseRow))
    if (!allowedPausedValidation) {
      throw new CentralCommandError(
        423,
        extensionAccount.automationPauseReason ||
          'A automação deste perfil foi pausada após falhas de seletores.',
        'account_paused',
        { accountPaused: true, pausedAt: extensionAccount.automationPausedAt || null },
      )
    }
  }

  const isStartRecovery = cmd.deliveryState === 'started'
  if (isStartRecovery) {
    // Idempotent recovery when the server committed /start but the response was lost on the wire
    // before the extension could persist pendingJob. Strict identity & safety validation applies.
    if (cmd.reservationToken !== reservationToken)
      throw new CentralCommandError(409, 'Token de reserva divergente.', 'command_invalid', {
        centralBlock: 'command_invalid',
      })
    if (cmd.instanceId !== instanceId)
      throw new CentralCommandError(
        409,
        'Comando pertence a outra instância da extensão.',
        'instance_mismatch',
        { centralBlock: 'instance_mismatch' },
      )
    if (cmd.sessionId !== auth.sessionId)
      throw new CentralCommandError(
        409,
        'Comando pertence a outra sessão autenticada.',
        'session_mismatch',
        { centralBlock: 'session_mismatch' },
      )
    if (cmd.tabId !== tabId || cmd.document !== document)
      throw new CentralCommandError(
        409,
        'A aba ou documento não corresponde à execução já iniciada.',
        'tab_mismatch',
        { centralBlock: 'tab_mismatch' },
      )
    if (cmd.documentId)
      throw new CentralCommandError(
        409,
        'A execução já foi vinculada a um documento ativo no Marketplace.',
        'command_not_active',
        { centralBlock: 'command_not_active' },
      )
    const livePolicy = db
      .prepare(
        'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
      )
      .get(auth.organizationId) as
      { managed: number; enabled: number; revision: number } | undefined
    if (
      !livePolicy ||
      livePolicy.managed !== 1 ||
      (livePolicy.enabled !== 1 &&
        !hasUnmeteredImmediateCampaignJob(db, auth.organizationId, accountId, cmd.jobId))
    )
      throw new CentralCommandError(
        409,
        'Autorização global da Central de Autonomia desligada.',
        'central_disabled',
        { centralBlock: 'central_disabled' },
      )
    if (livePolicy.revision !== policyRevision || cmd.policyRevision !== policyRevision)
      throw new CentralCommandError(
        409,
        'Política central alterada; recupere o estado antes de continuar.',
        'policy_changed',
        { centralBlock: 'policy_changed' },
      )
  } else {
    const preflight = centralReservationGuard(
      db,
      auth.organizationId,
      accountId,
      cmd.jobId,
      {
        protocol: CENTRAL_PROTOCOL_VERSION,
        revision: policyRevision,
        commandUid,
        reservationToken,
      },
      { instanceId, sessionId: auth.sessionId, now },
    )
    if (!preflight.allowed) {
      const terminalPreflightReasons = new Set([
        'unresolved_work',
        'same_vehicle_recovery_conflict',
        'pending_only',
        'profile_unavailable',
        'profile_disabled',
        'policy_mode_changed',
        'revision_required',
        'publication_uncertain',
        'central_disabled',
        'manual_trigger_required',
        'draft_validation_no_publish',
      ])
      let commandRevoked = false
      if (preflight.reason === 'command_expired') {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='expired',completed_at=CURRENT_TIMESTAMP,
             decision_reason='pre_start_command_expired',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
        ).run(cmd.id)
        if (isDraftValidation) {
          abortDraftValidationInTx(
            db,
            auth.organizationId,
            accountId,
            commandUid,
            'pre_start_command_expired',
          )
        }
        commandRevoked = true
      } else if (terminalPreflightReasons.has(preflight.reason)) {
        // Never leave a command stranded in 'acknowledged' after a terminal /start guard
        // rejection; revoking it breaks redelivery/navigation loops immediately.
        const rev = db
          .prepare(
            `UPDATE central_execution_commands
             SET delivery_state='revoked',completed_at=CURRENT_TIMESTAMP,
                 decision_reason=?,updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
          )
          .run(preflight.reason, cmd.id)
        if (rev.changes === 1) {
          commandRevoked = true
          if (isDraftValidation) {
            abortDraftValidationInTx(
              db,
              auth.organizationId,
              accountId,
              commandUid,
              preflight.reason,
            )
          }
          recordOrchestratorDecision(db, {
            organizationId: auth.organizationId,
            accountId,
            jobId: cmd.jobId,
            commandUid,
            decision: 'start_preflight_rejected',
            reason: `Início do comando para trabalho #${cmd.jobId} bloqueado no preflight (${preflight.reason}); comando revogado.`,
            policyRevision: cmd.policyRevision,
            autonomyMode: cmd.autonomyMode,
            details: { preflightReason: preflight.reason, tabId },
          })
          recordJobEventInline(
            db,
            auth.organizationId,
            cmd.jobId,
            'central_command_revoked',
            null,
            {
              commandUid,
              accountId,
              reason: preflight.reason,
              stage: 'start_preflight',
            },
          )
        }
      }
      throw new CentralCommandError(
        409,
        'Reserva bloqueada pela política central de autonomia.',
        preflight.reason,
        { centralBlock: preflight.reason, commandRevoked },
      )
    }
  }

  const job = db
    .prepare(
      `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible extensionVisible,
       j.scheduled_at scheduledAt,j.lease_token leaseToken,j.lease_owner leaseOwner,
       j.lease_expires_at leaseExpiresAt,j.execution_tab_id executionTabId,
       j.execution_document executionDocument,j.execution_document_id executionDocumentId,
       j.fill_report fillReport,j.publish_attempt_at publishAttemptAt,j.variant_seed variantSeed
       FROM publication_jobs j WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
    )
    .get(cmd.jobId, auth.organizationId, accountId) as
    | {
        id: number
        vehicleId: number
        status: string
        paused: number
        extensionVisible: number
        scheduledAt?: string
        leaseToken?: string | null
        leaseOwner?: string | null
        leaseExpiresAt?: string
        executionTabId?: number | null
        executionDocument?: string | null
        executionDocumentId?: string | null
        fillReport?: string
        publishAttemptAt?: string
        variantSeed?: number | null
      }
    | undefined
  if (!job)
    throw new CentralCommandError(404, 'Trabalho não encontrado para este perfil.', 'job_not_found')
  if (isStartRecovery) {
    const leaseExpiresMs = parseSqliteTimestamp(job.leaseExpiresAt)
    if (
      job.status !== 'filling' ||
      job.paused !== 0 ||
      job.extensionVisible !== 1 ||
      job.leaseToken !== reservationToken ||
      job.leaseOwner !== instanceId ||
      job.executionTabId !== tabId ||
      job.executionDocument !== document ||
      Boolean(job.executionDocumentId) ||
      leaseExpiresMs === null ||
      leaseExpiresMs <= now
    ) {
      throw new CentralCommandError(
        409,
        'A reserva original não está mais elegível para recuperação idempotente.',
        leaseExpiresMs !== null && leaseExpiresMs <= now ? 'lease_expired' : 'command_not_active',
        { centralBlock: 'command_not_active' },
      )
    }
  }
  if (deps.jobsIncludeSoldVehicle([job.id], auth.organizationId))
    throw new CentralCommandError(
      409,
      'Veículos vendidos não podem ser publicados.',
      'vehicle_sold',
    )
  if (openResultConflict(db, auth.organizationId, job.id))
    throw new CentralCommandError(
      409,
      'Resultado em conflito. Resolva a ocorrência antes de nova execução.',
      'result_conflict',
    )
  if (fullHistoryPublicationMayExist(db, auth.organizationId, job.id, job))
    throw new CentralCommandError(
      409,
      'Esta execução pode já ter publicado o anúncio. Reconcilie o resultado antes de iniciar outra tentativa.',
      'publication_uncertain',
    )
  const duplicateRisk = deps.publicationDuplicateRisk(auth.organizationId, job.vehicleId, job.id)
  if (duplicateRisk) {
    deps.recordJobEvent(auth.organizationId, job.id, 'duplicate_blocked', null, duplicateRisk)
    throw new CentralCommandError(409, duplicateRisk.message, 'duplicate_blocked', {
      duplicate: duplicateRisk,
    })
  }

  const vehicle = db
    .prepare(
      `SELECT v.id,v.year,v.make,v.model,v.trim,v.price,v.km,v.status,
      v.vehicle_type vehicleType,v.location,v.transmission,v.fuel_type fuelType,v.body_type bodyType,
      v.exterior_color exteriorColor,v.interior_color interiorColor,v.vehicle_condition condition,
      printf('%d %s %s %s',v.year,v.make,v.model,v.trim) title,
      CASE WHEN length(v.description)>0 THEN v.description ELSE printf('%d %s %s %s com %d km. Entre em contato para consultar disponibilidade e condições.',v.year,v.make,v.model,v.trim,v.km) END description
      FROM vehicles v WHERE v.id=? AND v.organization_id=?`,
    )
    .get(job.vehicleId, auth.organizationId) as Record<string, unknown> | undefined
  if (!vehicle) throw new CentralCommandError(404, 'Veículo não encontrado.', 'vehicle_not_found')

  const imageBaseUrl = deps.imageBaseUrl || ''
  const imageVariantSecret = deps.imageVariantSecret || ''
  let images: ReturnType<typeof publicationPhotoPayload>
  let preparedListingHash: string
  let preparedTitle: string
  let preparedDescription: string
  try {
    images = publicationPhotoPayload(db, auth.organizationId, job.vehicleId, imageBaseUrl)
    const prepared = prepareListingForPublication(
      db,
      auth.organizationId,
      job.id,
      job.vehicleId,
      imageBaseUrl,
      images,
      imageVariantSecret,
    )
    preparedListingHash = prepared.listingHash
    preparedTitle = prepared.content.title
    preparedDescription = prepared.content.description
    images = prepared.images
  } catch (error) {
    if (error instanceof PhotoCurationConflict)
      throw new CentralCommandError(409, error.message, 'photo_curation_conflict', {
        photoCurationNeedsReview: true,
      })
    if (error instanceof DuplicateListingHashError)
      throw new CentralCommandError(409, error.message, 'duplicate_listing_hash', {
        duplicate: { type: 'listing_hash' },
      })
    if (error instanceof Error && /dados do anúncio foram alterados/.test(error.message))
      throw new CentralCommandError(409, error.message, 'listing_changed')
    throw error
  }

  const settings = db
    .prepare('SELECT auto_advance autoAdvance FROM organization_settings WHERE organization_id=?')
    .get(auth.organizationId) as { autoAdvance: number } | undefined

  const leaseSeconds = 120
  const leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString()
  const prepareAudience = (draft: boolean, recovering: boolean) => {
    const plan = readJobAudiencePlan(db, auth.organizationId, accountId, job.id, now)
    const budgetKey = draft
      ? readPendingValidationRecord(db, auth.organizationId, commandUid)?.budgetKey
      : ''
    if (
      plan.restriction ||
      (budgetKey?.startsWith('audience:') && budgetKey !== 'audience:' + plan.targetKey)
    ) {
      throw new CentralCommandError(
        409,
        plan.ambiguityReason || 'O plano de destinos obrigatórios mudou ou está indisponível.',
        'audience_plan_unavailable',
      )
    }
    let reservedGroupCount = 0
    if (recovering) {
      const snapshot = readCommandAudienceSnapshot(db, auth.organizationId, job.id, commandUid)
      if (
        typeof snapshot.audienceTargetKey === 'string' &&
        snapshot.audienceTargetKey !== plan.targetKey
      ) {
        throw new CentralCommandError(
          409,
          'O plano mudou depois do início da execução.',
          'audience_plan_changed',
        )
      }
    }
    if (!draft && plan.campaignId !== null) {
      if (recovering) {
        const targets = readCampaignReservationTargets(
          db,
          auth.organizationId,
          accountId,
          job.id,
          reservationToken,
          plan.campaignId,
        )
        if (audienceTargetKey(targets) === plan.targetKey) reservedGroupCount = targets.length
        if (reservedGroupCount === plan.requiredTargets.length) {
          extendCampaignReservationsInTx(
            db,
            auth.organizationId,
            job.id,
            reservationToken,
            leaseExpiresAt,
          )
        }
      } else {
        const reserved = reserveCampaignGroupsForJobInTx(
          db,
          auth.organizationId,
          job.id,
          accountId,
          reservationToken,
          leaseExpiresAt,
          { groupTarget: deps.groupTarget, now, keepAssignedTargets: true },
        )
        if (audienceTargetKey(reserved.targetGroups) === plan.targetKey) {
          reservedGroupCount = reserved.reservedGroupIds.length
        }
      }
      if (reservedGroupCount !== plan.requiredTargets.length) {
        throw new CentralCommandError(
          409,
          'As reservas de todos os destinos obrigatórios não estão disponíveis.',
          'audience_reservation_conflict',
        )
      }
    }
    return {
      plan,
      reservedGroupCount,
      targetGroups: plan.requiredTargets,
      fillGroups: plan.source !== 'marketplace_only',
    }
  }
  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  let guardResult: Extract<
    ReturnType<typeof centralReservationGuard>,
    { managed: true; allowed: true }
  >
  try {
    if (isStartRecovery) {
      const livePolicy = db
        .prepare(
          'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
        )
        .get(auth.organizationId) as
        { managed: number; enabled: number; revision: number } | undefined
      if (
        !livePolicy ||
        livePolicy.managed !== 1 ||
        (livePolicy.enabled !== 1 &&
          !hasUnmeteredImmediateCampaignJob(db, auth.organizationId, accountId, cmd.jobId))
      )
        throw new CentralCommandError(
          409,
          'Autorização global da Central de Autonomia desligada.',
          'central_disabled',
          { centralBlock: 'central_disabled' },
        )
      if (livePolicy.revision !== policyRevision || cmd.policyRevision !== policyRevision)
        throw new CentralCommandError(
          409,
          'Política central alterada durante a recuperação.',
          'policy_changed',
          { centralBlock: 'policy_changed' },
        )
      const liveCmd = db
        .prepare(
          `SELECT ${commandSelectColumns} FROM central_execution_commands
           WHERE id=? AND organization_id=? AND social_account_id=? AND reservation_token=?
             AND delivery_state='started'`,
        )
        .get(cmd.id, auth.organizationId, accountId, reservationToken) as CommandRow | undefined
      if (
        !liveCmd ||
        liveCmd.instanceId !== instanceId ||
        liveCmd.sessionId !== auth.sessionId ||
        liveCmd.tabId !== tabId ||
        liveCmd.document !== document ||
        Boolean(liveCmd.documentId)
      )
        throw new CentralCommandError(
          409,
          'Execução já alterada ou encerrada; não é possível recuperar /start.',
          'command_not_active',
          { centralBlock: 'command_not_active' },
        )
      if (!isSessionActive(db, auth.organizationId, liveCmd.userId, liveCmd.sessionId))
        throw new CentralCommandError(401, 'Sessão da extensão revogada.', 'session_invalid')
      const liveAcc = db
        .prepare(
          `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
           a.automation_pause_reason pauseReason,a.status,a.platform,a.browser_profile profile,
           COALESCE(ap.mode,'disabled') mode,u.active ownerActive
           FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
           LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
             AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
           WHERE a.id=? AND a.organization_id=?`,
        )
        .get(accountId, auth.organizationId) as
        | {
            paused: number
            pauseSource: string | null
            pauseReason: string | null
            status: string
            platform: string
            profile: string | null
            mode: AutonomyMode
            ownerActive: number
          }
        | undefined
      const allowedPausedRecovery =
        liveCmd.commandPurpose === 'draft_validation' &&
        Boolean(liveAcc && isSelectorCircuitBreakerPause(liveAcc))
      if (
        !liveAcc ||
        liveAcc.platform !== 'facebook' ||
        liveAcc.ownerActive !== 1 ||
        !liveAcc.profile?.trim() ||
        (liveAcc.paused !== 0 && !allowedPausedRecovery) ||
        liveAcc.status !== 'connected' ||
        liveAcc.mode !== liveCmd.autonomyMode
      )
        throw new CentralCommandError(
          409,
          'Perfil indisponível ou modo alterado durante a recuperação.',
          'profile_unavailable',
          { centralBlock: 'profile_unavailable' },
        )
      if (!deps.allowedExtensionAccount(accountId, auth))
        throw new CentralCommandError(403, 'Perfil não autorizado.', 'account_forbidden')
      if (deps.jobsIncludeSoldVehicle([job.id], auth.organizationId))
        throw new CentralCommandError(
          409,
          'Veículos vendidos não podem ser publicados.',
          'vehicle_sold',
        )
      if (openResultConflict(db, auth.organizationId, job.id))
        throw new CentralCommandError(
          409,
          'Resultado em conflito. Resolva a ocorrência antes de continuar.',
          'result_conflict',
        )

      const refreshed = db
        .prepare(
          `UPDATE publication_jobs
           SET lease_expires_at=datetime('now',?),updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND social_account_id=? AND status='filling'
             AND paused=0 AND extension_visible=1 AND publish_attempt_at IS NULL
             AND lease_token=? AND lease_owner=? AND execution_tab_id=? AND execution_document=?
             AND execution_document_id IS NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP`,
        )
        .run(
          `+${leaseSeconds} seconds`,
          job.id,
          auth.organizationId,
          accountId,
          reservationToken,
          instanceId,
          tabId,
          document,
        )
      if (refreshed.changes !== 1)
        throw new CentralCommandError(
          409,
          'A reserva original expirou ou foi alterada durante a recuperação.',
          'lease_conflict',
        )

      const isRecoveryValidation = liveCmd.commandPurpose === 'draft_validation'
      if (isRecoveryValidation) {
        updateDraftValidationExpectedPhotosInTx(db, auth.organizationId, commandUid, images.length)
      }
      const {
        plan,
        targetGroups: effectiveTargetGroups,
        fillGroups,
      } = prepareAudience(isRecoveryValidation, true)
      const autoPublish =
        !isRecoveryValidation && liveCmd.autonomyMode === 'full' && liveCmd.autoPublish === 1
      const autoAdvance = isRecoveryValidation || Boolean(settings?.autoAdvance) || autoPublish
      deps.recordJobEvent(auth.organizationId, job.id, 'execution_start_recovered', null, {
        accountId,
        instanceId,
        commandUid,
        tabId,
        centralProtocol: CENTRAL_PROTOCOL_VERSION,
        centralRevision: livePolicy.revision,
        centralMode: liveCmd.autonomyMode,
        ...(isRecoveryValidation ? { commandPurpose: 'draft_validation' } : {}),
        ...(plan.campaignId ? { campaignId: plan.campaignId } : {}),
        authorizedGroupTargets: effectiveTargetGroups,
        audienceTargetKey: plan.targetKey,
        audiencePlanSource: plan.source,
      })
      recordOrchestratorDecision(db, {
        organizationId: auth.organizationId,
        accountId,
        jobId: job.id,
        commandUid,
        decision: 'execution_start_recovered',
        reason: `Resposta perdida de /start recuperada de forma idempotente para o trabalho #${job.id} na aba ${tabId}.`,
        policyRevision: livePolicy.revision,
        autonomyMode: liveCmd.autonomyMode,
        details: { tabId, autoPublish, recovered: true, commandPurpose: liveCmd.commandPurpose },
      })
      db.exec('COMMIT')
      inTx = false

      return {
        jobId: job.id,
        accountId,
        commandUid,
        leaseToken: reservationToken,
        leaseSeconds,
        tabId,
        document,
        recovered: true,
        centralReservation: {
          protocol: CENTRAL_PROTOCOL_VERSION,
          commandUid,
          revision: livePolicy.revision,
          mode: liveCmd.autonomyMode,
          autoPublish,
          commandPurpose: liveCmd.commandPurpose,
          triggerSource: liveCmd.triggerSource,
        },
        vehicle: { ...vehicle, title: preparedTitle, description: preparedDescription, images },
        automation: {
          autoAdvance,
          fillGroups,
          targetGroups: effectiveTargetGroups,
          autoPublish,
          ...(plan.source === 'marketplace_only' ? { marketplaceOnlyAuthorized: true } : {}),
          ...(isRecoveryValidation ? { validationOnly: true } : {}),
        },
      }
    }

    const guard = centralReservationGuard(
      db,
      auth.organizationId,
      accountId,
      job.id,
      {
        protocol: CENTRAL_PROTOCOL_VERSION,
        revision: policyRevision,
        commandUid,
        reservationToken,
      },
      { instanceId, sessionId: auth.sessionId, now },
    )
    if (!guard.allowed || !guard.managed) {
      const reason = guard.allowed ? 'managed_policy_unavailable' : guard.reason
      throw new CentralCommandError(
        409,
        'Reserva bloqueada pela política central de autonomia.',
        reason,
        { centralBlock: reason },
      )
    }
    guardResult = guard
    if (!deps.allowedExtensionAccount(accountId, auth)) {
      throw new CentralCommandError(403, 'Perfil não autorizado.', 'account_forbidden')
    }
    if (deps.jobsIncludeSoldVehicle([job.id], auth.organizationId)) {
      throw new CentralCommandError(
        409,
        'Veículos vendidos não podem ser publicados.',
        'vehicle_sold',
      )
    }
    if (openResultConflict(db, auth.organizationId, job.id)) {
      throw new CentralCommandError(
        409,
        'Resultado em conflito. Resolva a ocorrência antes de nova execução.',
        'result_conflict',
      )
    }
    const startIsDraftValidation = guardResult.commandPurpose === 'draft_validation'
    if (!startIsDraftValidation) {
      const currentCapacity = profileCapacity(db, auth.organizationId, accountId, now)
      if (currentCapacity.blockedByDailyLimit || currentCapacity.retryAfterSeconds > 0) {
        throw new CentralCommandError(
          409,
          currentCapacity.blockedByDailyLimit
            ? 'O perfil atingiu o limite diário de execuções.'
            : 'O intervalo operacional deste perfil ainda não terminou.',
          'capacity_blocked',
          { capacity: currentCapacity },
        )
      }
      const latestListing = listingSnapshotForVehicle(
        db,
        auth.organizationId,
        job.vehicleId,
        job.variantSeed ?? undefined,
      )
      if (!latestListing || calculateListingHash(latestListing) !== preparedListingHash) {
        throw new CentralCommandError(
          409,
          'Os dados do anúncio mudaram enquanto a fila era preparada.',
          'listing_changed',
        )
      }
      reserveListingHash(db, auth.organizationId, job.vehicleId, job.id, preparedListingHash)
    }

    const timeoutRow = db
      .prepare(
        'SELECT COALESCE(stuck_timeout_minutes, 15) timeoutMinutes FROM organization_settings WHERE organization_id=?',
      )
      .get(auth.organizationId) as { timeoutMinutes?: number } | undefined
    const maxTimeoutMinutes = Math.max(1, Number(timeoutRow?.timeoutMinutes) || 15)
    const maxExecutionDeadlineAt = new Date(now + maxTimeoutMinutes * 60_000).toISOString()

    const updatedCmd = db
      .prepare(
        `UPDATE central_execution_commands
         SET delivery_state='started',ack_state='acknowledged',
             acknowledged_at=COALESCE(acknowledged_at,CURRENT_TIMESTAMP),
             started_at=CURRENT_TIMESTAMP,execution_tab_id=?,execution_document=?,
             execution_document_id='',stage='initializing',stage_updated_at=CURRENT_TIMESTAMP,
             max_execution_deadline_at=?,last_heartbeat_at=CURRENT_TIMESTAMP,
             updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=? AND reservation_token=?
           AND delivery_state IN ('issued','delivered','acknowledged')`,
      )
      .run(tabId, document, maxExecutionDeadlineAt, cmd.id, auth.organizationId, reservationToken)
    if (updatedCmd.changes !== 1) {
      throw new CentralCommandError(
        409,
        'Este comando já foi iniciado, revogado ou expirado.',
        'command_not_active',
      )
    }

    const startBuild = sanitizeBuildIdentity(body)
    setRequestCorrelation({
      jobId: job.id,
      accountId,
      commandUid: cmd.commandUid,
      stage: 'initializing',
      buildFingerprint: startBuild.buildFingerprint || cmd.buildFingerprint || undefined,
    })
    const validationRecoveryState =
      job.status === 'pending' ? 'validating_pending' : 'validating_review'
    const startSelectorVer = startBuild.selectorConfigVersion || cmd.selectorConfigVersion || ''
    const startEngineVer = startBuild.executionEngineVersion || cmd.executionEngineVersion || ''
    const startContractVer = startBuild.evidenceContractVersion || cmd.evidenceContractVersion || ''
    const startFingerprint = startBuild.buildFingerprint || cmd.buildFingerprint || ''
    const acquired = startIsDraftValidation
      ? db
          .prepare(
            `UPDATE publication_jobs
             SET status='filling',error_code=NULL,started_at=CURRENT_TIMESTAMP,
                 lease_token=?,lease_owner=?,execution_tab_id=?,execution_document=?,execution_document_id=NULL,
                 lease_expires_at=datetime('now',?),
                 execution_stage='initializing',execution_stage_updated_at=CURRENT_TIMESTAMP,
                 last_heartbeat_at=CURRENT_TIMESTAMP,
                 recovery_state=?,updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=? AND social_account_id=? AND paused=0 AND extension_visible=1
               AND publish_attempt_at IS NULL AND status IN ('pending','awaiting_confirmation')
               AND (lease_expires_at IS NULL OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP)
               AND NOT EXISTS (
                 SELECT 1 FROM publication_jobs active
                 WHERE active.organization_id=? AND active.id<>? AND active.status='filling'
                   AND datetime(active.lease_expires_at)>CURRENT_TIMESTAMP
                   AND (active.social_account_id=? OR active.lease_owner=?)
               )`,
          )
          .run(
            reservationToken,
            instanceId,
            tabId,
            document,
            `+${leaseSeconds} seconds`,
            validationRecoveryState,
            job.id,
            auth.organizationId,
            accountId,
            auth.organizationId,
            job.id,
            accountId,
            instanceId,
          )
      : db
          .prepare(
            `UPDATE publication_jobs
             SET status='filling',attempt_count=attempt_count+1,error_code=NULL,started_at=CURRENT_TIMESTAMP,
                 lease_token=?,lease_owner=?,execution_tab_id=?,execution_document=?,execution_document_id=NULL,
                 lease_expires_at=datetime('now',?),
                 selector_config_version=CASE WHEN ?!='' THEN ? ELSE selector_config_version END,
                 execution_engine_version=CASE WHEN ?!='' THEN ? ELSE execution_engine_version END,
                 evidence_contract_version=CASE WHEN ?!='' THEN ? ELSE evidence_contract_version END,
                 build_fingerprint=CASE WHEN ?!='' THEN ? ELSE build_fingerprint END,
                 execution_stage='initializing',execution_stage_updated_at=CURRENT_TIMESTAMP,
                 last_heartbeat_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=? AND social_account_id=? AND paused=0 AND extension_visible=1
               AND publish_attempt_at IS NULL AND status='pending'
               AND (scheduled_at IS NULL OR datetime(scheduled_at)<=CURRENT_TIMESTAMP)
               AND (lease_expires_at IS NULL OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP)
               AND NOT EXISTS (
                 SELECT 1 FROM publication_jobs active
                 WHERE active.organization_id=? AND active.id<>? AND active.status='filling'
                   AND datetime(active.lease_expires_at)>CURRENT_TIMESTAMP
                   AND (active.social_account_id=? OR active.lease_owner=?)
               )`,
          )
          .run(
            reservationToken,
            instanceId,
            tabId,
            document,
            `+${leaseSeconds} seconds`,
            startSelectorVer,
            startSelectorVer,
            startEngineVer,
            startEngineVer,
            startContractVer,
            startContractVer,
            startFingerprint,
            startFingerprint,
            job.id,
            auth.organizationId,
            accountId,
            auth.organizationId,
            job.id,
            accountId,
            instanceId,
          )
    if (acquired.changes !== 1) {
      throw new CentralCommandError(
        409,
        'Este trabalho acabou de ser reservado por outra aba ou instância.',
        'lease_conflict',
      )
    }

    const {
      plan,
      reservedGroupCount,
      targetGroups: effectiveTargetGroups,
      fillGroups,
    } = prepareAudience(startIsDraftValidation, false)
    const autoAdvance =
      startIsDraftValidation || Boolean(settings?.autoAdvance) || guardResult.autoPublish
    if (startIsDraftValidation) {
      updateDraftValidationExpectedPhotosInTx(db, auth.organizationId, commandUid, images.length)
    }
    deps.recordJobEvent(
      auth.organizationId,
      job.id,
      startIsDraftValidation ? 'draft_validation_started' : 'filling_started',
      null,
      {
        accountId,
        instanceId,
        commandUid,
        centralProtocol: CENTRAL_PROTOCOL_VERSION,
        workflowVersion: WORKFLOW_VERSION,
        centralRevision: guardResult.revision,
        centralMode: guardResult.mode,
        triggerSource: guardResult.triggerSource,
        ...(startIsDraftValidation
          ? {
              commandPurpose: 'draft_validation',
              selectorConfigVersion: cmd.selectorConfigVersion,
              expectedPhotoCount: images.length,
            }
          : {}),
        ...(plan.campaignId
          ? {
              campaignId: plan.campaignId,
              reservedGroupCount,
            }
          : {}),
        authorizedGroupTargets: effectiveTargetGroups,
        audienceTargetKey: plan.targetKey,
        audiencePlanSource: plan.source,
        automation: {
          autoAdvance,
          fillGroups,
          autoPublish: guardResult.autoPublish,
          ...(startIsDraftValidation ? { validationOnly: true } : {}),
          configuredGroupCount: Math.min(effectiveTargetGroups.length, 20),
        },
      },
    )
    recordOrchestratorDecision(db, {
      organizationId: auth.organizationId,
      accountId,
      jobId: job.id,
      commandUid,
      decision: 'execution_started',
      reason: startIsDraftValidation
        ? `Validação controlada em rascunho iniciada na aba ${tabId} (seletores ${cmd.selectorConfigVersion || 'novos'}, autoPublish=false).`
        : `Execução iniciada na aba ${tabId} (modo ${guardResult.mode}, autoPublish=${guardResult.autoPublish}).`,
      policyRevision: guardResult.revision,
      autonomyMode: guardResult.mode,
      details: {
        tabId,
        autoPublish: guardResult.autoPublish,
        commandPurpose: guardResult.commandPurpose,
        maxExecutionDeadlineAt,
        triggerSource: guardResult.triggerSource,
        ...(plan.campaignId
          ? {
              campaignId: plan.campaignId,
              reservedGroupCount,
            }
          : {}),
      },
    })
    updateExecutorFeedback(db, auth.organizationId, accountId, {
      facebookReady: true,
      facebookReason: '',
      lastError: '',
    })
    db.exec('COMMIT')
    inTx = false

    return {
      jobId: job.id,
      accountId,
      commandUid,
      leaseToken: reservationToken,
      leaseSeconds,
      tabId,
      document,
      maxExecutionDeadlineAt,
      centralReservation: {
        protocol: CENTRAL_PROTOCOL_VERSION,
        commandUid,
        revision: guardResult.revision,
        mode: guardResult.mode,
        autoPublish: guardResult.autoPublish,
        commandPurpose: guardResult.commandPurpose,
        triggerSource: guardResult.triggerSource,
      },
      vehicle: { ...vehicle, title: preparedTitle, description: preparedDescription, images },
      automation: {
        autoAdvance,
        fillGroups,
        targetGroups: effectiveTargetGroups,
        autoPublish: guardResult.autoPublish,
        ...(plan.source === 'marketplace_only' ? { marketplaceOnlyAuthorized: true } : {}),
        ...(startIsDraftValidation ? { validationOnly: true } : {}),
      },
    }
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    if (error instanceof DuplicateListingHashError)
      throw new CentralCommandError(409, error.message, 'duplicate_listing_hash', {
        duplicate: { type: 'listing_hash' },
      })
    throw error
  }
}

export function issueManualExecutionCommand(
  db: DatabaseSync,
  org: number,
  actorUserId: number,
  actorSessionId: string | undefined,
  raw: unknown,
  authorize: () => boolean,
  deps: Pick<OrchestratorDeps, 'jobsIncludeSoldVehicle' | 'publicationDuplicateRisk'>,
  now = Date.now(),
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new AutonomyPolicyError(400, 'Solicitação de disparo manual inválida.')
  const body = raw as Record<string, unknown>
  const expectedRevision = Number(body.expectedRevision)
  const accountId = Number(body.accountId)
  const jobId = Number(body.jobId)
  if (
    Object.keys(body).length !== 4 ||
    body.confirm !== 'dispatch_manual_execution' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    !Number.isSafeInteger(accountId) ||
    accountId <= 0 ||
    !Number.isSafeInteger(jobId) ||
    jobId <= 0
  )
    throw new AutonomyPolicyError(400, 'Parâmetros inválidos para disparo manual.')

  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    if (
      !actorSessionId ||
      !authorize() ||
      !db
        .prepare(
          "SELECT id FROM users WHERE id=? AND organization_id=? AND active=1 AND role='admin'",
        )
        .get(actorUserId, org)
    )
      throw new AutonomyPolicyError(
        403,
        'Somente administradores ativos podem disparar execuções manualmente pela Central.',
      )

    expireStaleExecutionCommandsInTx(db, org, now)

    const policy = db
      .prepare(
        'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
      )
      .get(org) as { managed: number; enabled: number; revision: number } | undefined
    if (!policy || policy.managed !== 1)
      throw new AutonomyPolicyError(409, 'Controle central não está ativado nesta organização.')
    if (policy.revision !== expectedRevision)
      throw new AutonomyPolicyError(409, 'Política alterada. Atualize a Central antes de disparar.')
    if (policy.enabled !== 1)
      throw new AutonomyPolicyError(
        409,
        'Autorização global da Central de Autonomia está desligada.',
      )

    const account = db
      .prepare(
        `SELECT a.id,a.automation_paused paused,a.status,a.platform,a.browser_profile profile,
         COALESCE(ap.mode,'disabled') mode,u.active ownerActive
         FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(accountId, org) as
      | {
          id: number
          paused: number
          status: string
          platform: string
          profile: string | null
          mode: AutonomyMode
          ownerActive: number
        }
      | undefined
    if (
      !account ||
      account.platform !== 'facebook' ||
      account.ownerActive !== 1 ||
      !account.profile?.trim() ||
      account.paused !== 0 ||
      account.status !== 'connected'
    )
      throw new AutonomyPolicyError(
        409,
        'Perfil indisponível, desconectado ou pausado no servidor.',
      )
    if (account.mode !== 'manual')
      throw new AutonomyPolicyError(
        409,
        'Disparo manual explícito exige que o perfil esteja configurado no modo manual.',
      )

    const presence = readLiveExecutorPresence(db, org, accountId, now)
    if (
      !presence ||
      presence.protocol < CENTRAL_PROTOCOL_VERSION ||
      !presence.sessionId ||
      presence.userId === null ||
      !isSessionActive(db, org, presence.userId, presence.sessionId)
    )
      throw new AutonomyPolicyError(
        409,
        'Nenhuma extensão compatível (protocolo 3) com sessão ativa está conectada neste perfil.',
      )
    if (presence.localPause !== 'none')
      throw new AutonomyPolicyError(
        409,
        `Executor deste perfil está com pausa local (${presence.localPause}).`,
      )

    const job = db
      .prepare(
        `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible visible,
         j.publish_attempt_at publishAttemptAt,j.fill_report fillReport
         FROM publication_jobs j WHERE j.id=? AND j.organization_id=? AND j.social_account_id=?`,
      )
      .get(jobId, org, accountId) as
      | {
          id: number
          vehicleId: number
          status: string
          paused: number
          visible: number
          publishAttemptAt: string | null
          fillReport: string | null
        }
      | undefined
    if (!job) throw new AutonomyPolicyError(404, 'Trabalho não encontrado para este perfil.')
    if (job.status !== 'pending' || job.paused !== 0 || job.visible !== 1)
      throw new AutonomyPolicyError(
        409,
        'Somente trabalhos pendentes e visíveis podem ser disparados.',
      )
    if (deps.jobsIncludeSoldVehicle([job.id], org))
      throw new AutonomyPolicyError(409, 'Veículos vendidos não podem ser publicados.')
    if (openResultConflict(db, org, job.id))
      throw new AutonomyPolicyError(409, 'Trabalho com conflito de resultado aberto.')
    if (publicationMayExist(job))
      throw new AutonomyPolicyError(409, 'Trabalho com publicação incerta exige reconciliação.')
    const duplicate = deps.publicationDuplicateRisk(org, job.vehicleId, job.id)
    if (duplicate) throw new AutonomyPolicyError(409, duplicate.message)

    const unresolvedManual = db
      .prepare(
        `SELECT id, vehicle_id vehicleId, status, COALESCE(recovery_state,'') recoveryState,
           CASE WHEN lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END hasLease
         FROM publication_jobs
         WHERE organization_id=? AND social_account_id=?
           AND (status IN ('filling','awaiting_confirmation') OR (lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP))`,
      )
      .all(org, accountId) as Array<{
      id: number
      vehicleId: number
      status: string
      recoveryState: string
      hasLease: number
    }>
    for (const item of unresolvedManual) {
      if (
        item.status === 'filling' ||
        item.hasLease === 1 ||
        item.recoveryState !== 'isolated_exhausted' ||
        item.vehicleId === job.vehicleId
      ) {
        throw new AutonomyPolicyError(409, 'Há trabalho ativo ou aguardando revisão neste perfil.')
      }
      const assessment = classifyJobReconciliation(db, org, item.id)
      if (
        !assessment ||
        assessment.publicationMayExist ||
        assessment.evidence.openConflict ||
        (assessment.classification === 'platform_restriction' && !assessment.evidence.vehicleSold)
      ) {
        throw new AutonomyPolicyError(409, 'Há trabalho ativo ou aguardando revisão neste perfil.')
      }
    }

    const capacity = profileCapacity(db, org, accountId, now)
    if (capacity.blockedByDailyLimit || capacity.retryAfterSeconds > 0)
      throw new AutonomyPolicyError(
        409,
        capacity.blockedByDailyLimit
          ? 'Limite diário do perfil atingido.'
          : 'Aguarde o intervalo operacional deste perfil.',
      )

    const existingActive = db
      .prepare(
        `SELECT id FROM central_execution_commands
         WHERE delivery_state IN ('issued','delivered','acknowledged','started')
           AND (publication_job_id=? OR (organization_id=? AND social_account_id=?) OR (organization_id=? AND authorized_instance_id=?))
         LIMIT 1`,
      )
      .get(job.id, org, accountId, org, presence.instanceId)
    if (existingActive)
      throw new AutonomyPolicyError(
        409,
        'Já existe um comando de execução ativo para este perfil ou trabalho.',
      )

    const commandUid = randomUUID().replace(/-/g, '')
    const reservationToken = randomBytes(24).toString('hex')
    const expiresAt = new Date(now + MANUAL_COMMAND_TTL_MS).toISOString()

    const inserted = hasCommandBuildColumns(db)
      ? db
          .prepare(
            `INSERT INTO central_execution_commands
              (command_uid,organization_id,social_account_id,publication_job_id,
               authorized_instance_id,authorized_session_id,authorized_user_id,
               policy_revision,autonomy_mode,auto_publish,trigger_source,
               selector_config_version,execution_engine_version,evidence_contract_version,
               build_commit,build_fingerprint,
               reservation_token,delivery_state,ack_state,delivery_attempts,
               expires_at,decision_reason)
             VALUES (?,?,?,?,?,?,?,?,'manual',0,'manual_operator',?,?,?,?,?,?,'issued','pending',0,?,?)`,
          )
          .run(
            commandUid,
            org,
            accountId,
            job.id,
            presence.instanceId,
            presence.sessionId,
            presence.userId,
            policy.revision,
            presence.selectorConfigVersion || '',
            presence.executionEngineVersion || '',
            presence.evidenceContractVersion || '',
            presence.buildCommit || '',
            presence.buildFingerprint || '',
            reservationToken,
            expiresAt,
            `manual_dispatch_by_user_${actorUserId}`,
          )
      : db
          .prepare(
            `INSERT INTO central_execution_commands
              (command_uid,organization_id,social_account_id,publication_job_id,
               authorized_instance_id,authorized_session_id,authorized_user_id,
               policy_revision,autonomy_mode,auto_publish,trigger_source,
               reservation_token,delivery_state,ack_state,delivery_attempts,
               expires_at,decision_reason)
             VALUES (?,?,?,?,?,?,?,?,'manual',0,'manual_operator',?,'issued','pending',0,?,?)`,
          )
          .run(
            commandUid,
            org,
            accountId,
            job.id,
            presence.instanceId,
            presence.sessionId,
            presence.userId,
            policy.revision,
            reservationToken,
            expiresAt,
            `manual_dispatch_by_user_${actorUserId}`,
          )

    const createdRow = db
      .prepare(`SELECT ${commandSelectColumns} FROM central_execution_commands WHERE id=?`)
      .get(Number(inserted.lastInsertRowid)) as CommandRow

    recordOrchestratorDecision(db, {
      organizationId: org,
      accountId,
      jobId: job.id,
      commandUid,
      decision: 'manual_dispatched',
      reason: `Operador #${actorUserId} autorizou execução manual do trabalho #${job.id}.`,
      policyRevision: policy.revision,
      autonomyMode: 'manual',
      details: { actorUserId, expiresAt },
    })
    recordJobEventInline(db, org, job.id, 'central_manual_command_issued', actorUserId, {
      commandUid,
      accountId,
      policyRevision: policy.revision,
      expiresAt,
    })
    db.exec('COMMIT')
    inTx = false
    return { ok: true, command: serializeCommandForDelivery(db, createdRow) }
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

export function bindCommandDocument(
  db: DatabaseSync,
  org: number,
  jobId: number,
  leaseToken: string,
  tabId: number,
  document: string,
  documentId: string,
  options?: { requireMatch?: boolean },
): boolean {
  if (!hasCentralCommandsTable(db)) return false
  const updated = db
    .prepare(
      `UPDATE central_execution_commands
       SET execution_document_id=?,updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND reservation_token=?
         AND execution_tab_id=? AND execution_document=? AND delivery_state='started'`,
    )
    .run(documentId, org, jobId, leaseToken, tabId, document)
  if (options?.requireMatch && updated.changes !== 1) {
    throw new CentralCommandError(
      409,
      'Não foi possível vincular o documento ao comando central ativo.',
      'command_bind_failed',
    )
  }
  return updated.changes === 1
}

export function completeExecutionCommand(
  db: DatabaseSync,
  org: number,
  jobId: number,
  leaseToken: string,
  outcome:
    'completed' | 'awaiting_confirmation' | 'retry_scheduled' | 'error' | 'fenced' | 'expired',
  reason = '',
  finalStage = '',
): { updated: boolean; commandUid: string | null } {
  if (!leaseToken || !hasCentralCommandsTable(db)) return { updated: false, commandUid: null }
  const row = db
    .prepare(
      `SELECT id,command_uid commandUid,social_account_id accountId,policy_revision policyRevision,autonomy_mode autonomyMode
       FROM central_execution_commands
       WHERE organization_id=? AND publication_job_id=? AND reservation_token=?
         AND delivery_state IN ('issued','delivered','acknowledged','started')`,
    )
    .get(org, jobId, leaseToken) as
    | {
        id: number
        commandUid: string
        accountId: number
        policyRevision: number
        autonomyMode: string
      }
    | undefined
  if (!row) return { updated: false, commandUid: null }
  const nextState =
    outcome === 'fenced' ? 'revoked' : outcome === 'expired' ? 'expired' : 'completed'
  const cleanReason = reason.slice(0, 200)
  const cleanFinalStage = /^[a-z0-9_-]{1,40}$/.test(finalStage.trim()) ? finalStage.trim() : ''
  const result = db
    .prepare(
      `UPDATE central_execution_commands
       SET delivery_state=?,completed_at=CURRENT_TIMESTAMP,
           decision_reason=CASE WHEN ?!='' THEN ? ELSE decision_reason END,
           stage=CASE WHEN ?!='' THEN ? ELSE stage END,
           stage_updated_at=CASE WHEN ?!='' THEN CURRENT_TIMESTAMP ELSE stage_updated_at END,
           updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged','started')`,
    )
    .run(
      nextState,
      cleanReason,
      cleanReason,
      cleanFinalStage,
      cleanFinalStage,
      cleanFinalStage,
      row.id,
    )
  if (result.changes !== 1) {
    throw new Error(
      `Falha ao finalizar comando central ${row.commandUid} do trabalho #${jobId} (changes=${result.changes}).`,
    )
  }
  recordOrchestratorDecision(db, {
    organizationId: org,
    accountId: row.accountId,
    jobId,
    commandUid: row.commandUid,
    decision: outcome === 'fenced' ? 'fenced_uncertain' : 'execution_completed',
    reason: reason || `Execução do trabalho #${jobId} finalizada (${outcome}).`,
    policyRevision: row.policyRevision,
    autonomyMode: row.autonomyMode,
    details: { outcome },
  })
  return { updated: true, commandUid: row.commandUid }
}

export function activeCommandForAccount(db: DatabaseSync, org: number, accountId: number) {
  try {
    const row = db
      .prepare(
        `SELECT ${commandSelectColumns} FROM central_execution_commands
         WHERE organization_id=? AND social_account_id=?
           AND delivery_state IN ('issued','delivered','acknowledged','started')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(org, accountId) as CommandRow | undefined
    if (!row) return null
    return {
      commandUid: row.commandUid,
      jobId: row.jobId,
      mode: row.autonomyMode,
      autoPublish: row.autonomyMode === 'full' && row.autoPublish === 1,
      triggerSource: row.triggerSource,
      deliveryState: row.deliveryState,
      ackState: row.ackState,
      policyRevision: row.policyRevision,
      expiresAt: row.expiresAt,
      tabId: row.tabId,
    }
  } catch {
    return null
  }
}

export function latestDecisionForAccount(db: DatabaseSync, org: number, accountId: number) {
  try {
    const row = db
      .prepare(
        `SELECT decision,reason,policy_revision policyRevision,autonomy_mode autonomyMode,
         publication_job_id jobId,created_at createdAt
         FROM central_orchestrator_decisions
         WHERE organization_id=? AND social_account_id=?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(org, accountId) as
      | {
          decision: string
          reason: string
          policyRevision: number | null
          autonomyMode: string
          jobId: number | null
          createdAt: string
        }
      | undefined
    return row ?? null
  } catch {
    return null
  }
}

export function listCentralOrchestratorHistory(db: DatabaseSync, org: number, limit = 40) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  try {
    const decisions = db
      .prepare(
        `SELECT d.id,d.social_account_id accountId,a.label accountLabel,d.publication_job_id jobId,
         d.command_uid commandUid,d.decision,d.reason,d.policy_revision policyRevision,
         d.autonomy_mode autonomyMode,d.created_at createdAt
         FROM central_orchestrator_decisions d
         LEFT JOIN social_accounts a ON a.id=d.social_account_id AND a.organization_id=d.organization_id
         WHERE d.organization_id=? ORDER BY d.id DESC LIMIT ?`,
      )
      .all(org, safeLimit)
    const commands = db
      .prepare(
        `SELECT c.id,c.command_uid commandUid,c.social_account_id accountId,a.label accountLabel,
         c.publication_job_id jobId,c.policy_revision policyRevision,c.autonomy_mode autonomyMode,
         c.auto_publish autoPublish,c.trigger_source triggerSource,c.delivery_state deliveryState,
         c.ack_state ackState,c.delivery_attempts deliveryAttempts,c.expires_at expiresAt,
         c.started_at startedAt,c.completed_at completedAt,c.decision_reason decisionReason,
         c.created_at createdAt,j.status jobStatus
         FROM central_execution_commands c
         LEFT JOIN social_accounts a ON a.id=c.social_account_id AND a.organization_id=c.organization_id
         LEFT JOIN publication_jobs j ON j.id=c.publication_job_id AND j.organization_id=c.organization_id
         WHERE c.organization_id=? ORDER BY c.id DESC LIMIT ?`,
      )
      .all(org, safeLimit)
    const recoveries = db
      .prepare(
        `SELECT e.id,e.publication_job_id jobId,e.event_type eventType,e.details,e.created_at createdAt,
         j.social_account_id accountId,a.label accountLabel
         FROM publication_job_events e
         LEFT JOIN publication_jobs j ON j.id=e.publication_job_id AND j.organization_id=e.organization_id
         LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=e.organization_id
         WHERE e.organization_id=?
           AND e.event_type IN ('stalled_recovered','stalled_exhausted','stalled_publish_ambiguous',
             'auto_retry_scheduled','late_publish_confirmed','central_command_expired','central_command_revoked',
             'start_response_lost_recovered','central_command_orphan_reconciled','reassigned')
         ORDER BY e.id DESC LIMIT ?`,
      )
      .all(org, safeLimit)
    return { decisions, commands, recoveries }
  } catch {
    return { decisions: [], commands: [], recoveries: [] }
  }
}

export function isCommandExpired(expiresAt: string, now = Date.now()): boolean {
  const ts = parseSqliteTimestamp(expiresAt)
  return ts === null || ts <= now
}

export function recordPresenceSupervisionDecision(
  db: DatabaseSync,
  input: {
    organizationId: number
    accountId: number
    policyRevision: number | null
    autonomyMode: string
    localPause: string
    serverPaused: boolean
    pauseReason?: string | null
    now?: number
  },
) {
  const now = input.now ?? Date.now()
  if (!input.serverPaused && (!input.localPause || input.localPause === 'none')) return
  const decision = input.serverPaused ? 'blocked_pause' : 'blocked_local_pause'
  const reason = input.serverPaused
    ? input.pauseReason || 'Automação deste perfil pausada no servidor.'
    : `Executor com pausa local ativa (${input.localPause}).`
  try {
    const latest = latestDecisionForAccount(db, input.organizationId, input.accountId)
    if (latest && latest.decision === decision && latest.reason === reason) {
      const ts = parseSqliteTimestamp(latest.createdAt)
      if (ts !== null && now - ts < 15 * 60_000) return
    }
    recordOrchestratorDecision(db, {
      organizationId: input.organizationId,
      accountId: input.accountId,
      decision,
      reason,
      policyRevision: input.policyRevision,
      autonomyMode: input.autonomyMode,
      details: {
        source: 'presence_supervision',
        localPause: input.localPause,
        serverPaused: input.serverPaused,
      },
    })
  } catch {
    // Supervision decision is advisory observability only.
  }
}
