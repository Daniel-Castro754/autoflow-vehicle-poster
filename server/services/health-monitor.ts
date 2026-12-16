import type { DatabaseSync } from 'node:sqlite'
import { inspectPublicationWorkflows } from './publication-workflow.ts'
import { sendCriticalAlert } from './alerting.ts'
import { getAlertCredentials } from './credential-vault.ts'
import { publicationMayExist, ambiguousPublicationReport } from './publication-evidence.ts'
import { openResultConflict } from './result-conflicts.ts'
import { logger } from '../lib/logger.ts'
import { warnSlowExecutions } from './proactive-alerts.ts'
import { recordOperationalSignal } from './operational-incidents.ts'
import { pruneCommanderPermissions } from './commander-permissions.ts'
import { pruneCommanderMemory } from './commander-memory.ts'
import { pruneConsumerHistory } from './consumer-history.ts'
import { runTelegramMonitor } from './telegram-monitor.ts'
import { runCommanderIncidentDiagnostics } from './commander-incident-diagnostics.ts'
import {
  completeExecutionCommand,
  expireStaleExecutionCommands,
  HARD_DEADLINE_GRACE_SECONDS,
  recordOrchestratorDecision,
  STAGE_TIMEOUT_MAX_SECONDS,
} from './central-orchestrator.ts'
import { fullHistoryPublicationMayExist } from './execution-reconciliation.ts'
import { abortDraftValidationInTx, readPriorRecoveryStateForCommand } from './selector-recovery.ts'
import { centralManagedIfConfigured } from './autonomy-guard.ts'
import { calculateBackoff } from '../lib/retry.ts'
import {
  reconcileCampaignReservations,
  releaseCampaignReservationsForJobInTx,
} from './campaign-distribution.ts'

function isVehicleSoldForJob(db: DatabaseSync, organizationId: number, jobId: number): boolean {
  try {
    const row = db
      .prepare(
        `SELECT v.status, v.sold_at soldAt
         FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id
         WHERE j.id=? AND j.organization_id=?`,
      )
      .get(jobId, organizationId) as { status?: string; soldAt?: string | null } | undefined
    return Boolean(row && (row.status === 'Vendido' || row.soldAt != null))
  } catch {
    return false
  }
}

export interface HealthStatusReport {
  timestamp: string
  healthy: boolean
  stuckJobsCount: number
  expiredLeasesCount: number
  recentErrorsCount: number
  recoveredCount: number
}

let monitorTimer: NodeJS.Timeout | null = null
const stageColumnsCache = new WeakMap<DatabaseSync, boolean>()
const recoveryStateColumnCache = new WeakMap<DatabaseSync, boolean>()

function hasStageColumns(db: DatabaseSync): boolean {
  const cached = stageColumnsCache.get(db)
  if (cached !== undefined) return cached
  try {
    const cols = db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>
    const ok =
      cols.some((c) => c.name === 'execution_stage') &&
      cols.some((c) => c.name === 'execution_stage_updated_at')
    stageColumnsCache.set(db, ok)
    return ok
  } catch {
    return false
  }
}

function hasRecoveryStateColumn(db: DatabaseSync): boolean {
  const cached = recoveryStateColumnCache.get(db)
  if (cached !== undefined) return cached
  try {
    const cols = db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>
    const ok = cols.some((c) => c.name === 'recovery_state')
    recoveryStateColumnCache.set(db, ok)
    return ok
  } catch {
    return false
  }
}

function findActiveDraftValidationCommand(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  leaseToken: string | null,
): { commandUid: string } | undefined {
  if (!leaseToken) return undefined
  try {
    return db
      .prepare(
        `SELECT command_uid commandUid
         FROM central_execution_commands
         WHERE organization_id=? AND publication_job_id=? AND reservation_token=?
           AND command_purpose='draft_validation'
           AND delivery_state IN ('issued','delivered','acknowledged','started')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(organizationId, jobId, leaseToken) as { commandUid: string } | undefined
  } catch {
    return undefined
  }
}

export async function runHealthCheck(
  db: DatabaseSync,
  options: { autoRecover?: boolean } = { autoRecover: true },
): Promise<HealthStatusReport> {
  const timestamp = new Date().toISOString()
  let recoveredCount = 0

  if (options.autoRecover) {
    const activeOrganizations =
      hasStageColumns(db) && hasRecoveryStateColumn(db)
        ? db
            .prepare(
              "SELECT DISTINCT organization_id id FROM publication_jobs WHERE status IN ('pending','filling','awaiting_confirmation','completed')",
            )
            .all()
        : []
    for (const { id } of activeOrganizations) {
      try {
        inspectPublicationWorkflows(db, Number(id))
      } catch (error) {
        logger.warn('HealthMonitor', 'Falha isolada na inspeção de publicações', {
          organizationId: id,
          error,
        })
      }
    }
    try {
      const expired = expireStaleExecutionCommands(db)
      recoveredCount += expired.expiredCount + expired.reconciledOrphansCount
    } catch (error) {
      logger.warn('HealthMonitor', 'Falha ao reconciliar comandos centrais vencidos ou órfãos', {
        error,
      })
    }
    try {
      reconcileCampaignReservations(db)
    } catch (error) {
      logger.warn('HealthMonitor', 'Falha ao reconciliar reservas de grupos de campanhas', {
        error,
      })
    }
  }

  // 1. Identificar trabalhos travados em 'filling':
  //    (a) lease expirado além de stuck_timeout_minutes,
  //    (b) prazo máximo absoluto excedido (mesmo com heartbeats zumbis renovando lease), ou
  //    (c) etapa travada sem progresso além do stage timeout com lease expirado.
  const stageTracking = hasStageColumns(db)
  const recoveryStateTracking = hasRecoveryStateColumn(db)
  const recoveryStateSelect = recoveryStateTracking
    ? "COALESCE(j.recovery_state, '') recoveryState,"
    : "'' recoveryState,"
  const stageClause = stageTracking
    ? `OR (
          (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at) <= CURRENT_TIMESTAMP)
          AND COALESCE(j.execution_stage, '') != ''
          AND j.execution_stage != 'publishing'
          AND j.execution_stage_updated_at IS NOT NULL
          AND (strftime('%s', 'now') - strftime('%s', j.execution_stage_updated_at)) >= MIN(${STAGE_TIMEOUT_MAX_SECONDS}, MAX(60, COALESCE(s.stuck_timeout_minutes, 15) * 60))
        )`
    : ''
  const stuckRows = db
    .prepare(
      `
      SELECT j.id, j.organization_id organizationId, j.social_account_id accountId, j.started_at startedAt,
        j.publish_attempt_at publishAttemptAt, j.fill_report fillReport, j.lease_token leaseToken, j.attempt_count attemptCount, j.retry_count retryCount,
        ${recoveryStateSelect}
        COALESCE(j.max_retries, s.max_retries, 3) maxRetries,
        COALESCE(s.stuck_timeout_minutes, 15) timeoutMinutes,
        COALESCE(a.label, 'Sistema') accountLabel,
        v.year, v.make, v.model
      FROM publication_jobs j
      JOIN vehicles v ON v.id = j.vehicle_id
      LEFT JOIN social_accounts a ON a.id = j.social_account_id
      LEFT JOIN organization_settings s ON s.organization_id = j.organization_id
      WHERE j.status = 'filling'
        AND j.started_at IS NOT NULL
        AND (
          (
            (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at) <= CURRENT_TIMESTAMP)
            AND (strftime('%s', 'now') - strftime('%s', j.started_at)) >= COALESCE(s.stuck_timeout_minutes, 15) * 60
          )
          OR (strftime('%s', 'now') - strftime('%s', j.started_at)) >= (COALESCE(s.stuck_timeout_minutes, 15) * 60 + ${HARD_DEADLINE_GRACE_SECONDS})
          ${stageClause}
        )
    `,
    )
    .all() as Array<{
    id: number
    organizationId: number
    accountId: number
    startedAt: string
    publishAttemptAt: string | null
    leaseToken: string | null
    fillReport: string
    attemptCount: number
    retryCount: number
    recoveryState: string
    maxRetries: number
    timeoutMinutes: number
    accountLabel: string
    year: number
    make: string
    model: string
  }>

  // 2. Identificar leases expirados que ficaram soltos
  const expiredLeases = db
    .prepare(
      `
      SELECT id, organization_id organizationId FROM publication_jobs
      WHERE status = 'filling' AND lease_expires_at IS NOT NULL
        AND datetime(lease_expires_at) <= CURRENT_TIMESTAMP
    `,
    )
    .all() as Array<{ id: number; organizationId: number }>

  // 3. Auto-recuperação (Self-Healing) de jobs travados
  if (options.autoRecover && stuckRows.length > 0) {
    for (const job of stuckRows) {
      try {
        const elapsedMinutes = Math.max(
          1,
          Math.floor(
            (Date.now() - new Date(job.startedAt.replace(' ', 'T') + 'Z').getTime()) / 60000,
          ),
        )

        // O checkpoint de publish-check ou histórico completo indica que o clique em "Publicar" pode já ter
        // acontecido antes de perdermos contato. Não é seguro assumir que nada foi publicado —
        // o job vai para confirmação manual em vez de voltar direto para a fila.
        const possiblePublication =
          publicationMayExist(job) ||
          fullHistoryPublicationMayExist(db, job.organizationId, job.id, job, {
            includeOpenConflict: false,
          })
        const conflictingResult = openResultConflict(db, job.organizationId, job.id)
        const hardDeadlineSeconds =
          Math.max(1, job.timeoutMinutes) * 60 + HARD_DEADLINE_GRACE_SECONDS
        const clearStageSql = stageTracking
          ? ", execution_stage = '', execution_stage_updated_at = NULL"
          : ''
        if (possiblePublication || conflictingResult) {
          db.exec('BEGIN IMMEDIATE')
          try {
            const updated = db
              .prepare(
                `
              UPDATE publication_jobs
              SET status = 'awaiting_confirmation', paused = 1, extension_visible = 0, error_code = NULL,
                fill_report = ?, last_lease_token = COALESCE(lease_token,last_lease_token),
                lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL${clearStageSql}, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND organization_id = ?
                AND status='filling' AND lease_token IS ?
                AND publish_attempt_at IS ? AND fill_report IS ?
                AND (
                  lease_expires_at IS NULL
                  OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                  OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                )
            `,
              )
              .run(
                possiblePublication
                  ? JSON.stringify(ambiguousPublicationReport(job.fillReport))
                  : job.fillReport,
                job.id,
                job.organizationId,
                job.leaseToken,
                job.publishAttemptAt,
                job.fillReport,
                hardDeadlineSeconds,
              )
            if (updated.changes !== 1) {
              db.exec('ROLLBACK')
              continue
            }

            db.prepare(
              `
              INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, created_by, details)
              VALUES (?, ?, 'stalled_publish_ambiguous', NULL, ?)
            `,
            ).run(
              job.organizationId,
              job.id,
              JSON.stringify({
                elapsedMinutes,
                recoveredBy: 'health_monitor',
                reason: conflictingResult ? 'open_result_conflict' : 'publication_uncertain',
              }),
            )
            recordOperationalSignal(db, job.organizationId, job.id, 'stalled_publish_ambiguous')
            if (job.leaseToken) {
              const activeDraftCmd = findActiveDraftValidationCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
              )
              if (activeDraftCmd) {
                abortDraftValidationInTx(
                  db,
                  job.organizationId,
                  job.accountId,
                  activeDraftCmd.commandUid,
                  conflictingResult ? 'open_result_conflict' : 'publication_uncertain',
                )
              }
              completeExecutionCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
                'fenced',
                conflictingResult ? 'open_result_conflict' : 'publication_uncertain',
              )
            }
            recordOrchestratorDecision(db, {
              organizationId: job.organizationId,
              accountId: job.accountId,
              jobId: job.id,
              decision: conflictingResult ? 'fenced_conflict' : 'fenced_uncertain',
              reason: conflictingResult
                ? `Trabalho #${job.id} travado com conflito de resultado aberto; mantido bloqueado para revisão.`
                : `Trabalho #${job.id} travado com publicação incerta; nunca liberado por expiração.`,
            })
            releaseCampaignReservationsForJobInTx(db, job.organizationId, job.id, 'fenced', {
              reason: conflictingResult ? 'open_result_conflict' : 'publication_uncertain',
            })

            db.exec('COMMIT')
            recoveredCount++
          } catch (txErr) {
            db.exec('ROLLBACK')
            logger.warn('HealthMonitor', `Falha ao processar job ambíguo #${job.id}`, {
              error: txErr,
            })
            continue
          }

          void sendCriticalAlert(
            {
              jobId: job.id,
              accountLabel: job.accountLabel,
              type: 'job_stalled_publish_ambiguous',
              message: conflictingResult
                ? `Trabalho #${job.id} travado com conflito de resultado. Revise as evidências e resolva o conflito antes de qualquer nova tentativa.`
                : `Trabalho travado há ${elapsedMinutes} min (${job.year} ${job.make} ${job.model}) pode já ter sido publicado no Facebook antes da falha. Verifique "Seus classificados" antes de liberar uma nova tentativa.`,
              attemptCount: job.attemptCount,
            },
            getAlertCredentials(db, job.organizationId),
          )
          continue
        }

        // Sem sinal de que o clique em Publicar tenha sido tentado: seguro devolver à fila,
        // respeitando o mesmo orçamento de retry automático usado pelo fill-result — retry_count
        // (não attempt_count, que também conta reaberturas manuais e não deve gatilhar esgotamento).
        const exhausted = job.retryCount >= job.maxRetries
        db.exec('BEGIN IMMEDIATE')
        try {
          // A different process may have recorded a conflicting result after
          // the initial read. Keep the job fenced for the next monitor sweep.
          if (openResultConflict(db, job.organizationId, job.id)) {
            db.exec('ROLLBACK')
            continue
          }
          if (isVehicleSoldForJob(db, job.organizationId, job.id)) {
            const soldUpdated = db
              .prepare(
                `
              UPDATE publication_jobs
              SET status = 'awaiting_confirmation', paused = 1, extension_visible = 0,
                error_code = 'Veículo marcado como vendido durante a execução.',
                last_lease_token = COALESCE(lease_token,last_lease_token),
                lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL${clearStageSql}, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND organization_id = ?
                AND status='filling' AND lease_token IS ?
                AND publish_attempt_at IS ? AND fill_report IS ?
                AND (
                  lease_expires_at IS NULL
                  OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                  OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                )
            `,
              )
              .run(
                job.id,
                job.organizationId,
                job.leaseToken,
                job.publishAttemptAt,
                job.fillReport,
                hardDeadlineSeconds,
              )
            if (soldUpdated.changes !== 1) {
              db.exec('ROLLBACK')
              continue
            }
            db.prepare(
              `INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, created_by, details)
               VALUES (?, ?, 'stalled_vehicle_sold', NULL, ?)`,
            ).run(
              job.organizationId,
              job.id,
              JSON.stringify({ elapsedMinutes, recoveredBy: 'health_monitor' }),
            )
            if (job.leaseToken) {
              const activeDraftCmd = findActiveDraftValidationCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
              )
              if (activeDraftCmd) {
                abortDraftValidationInTx(
                  db,
                  job.organizationId,
                  job.accountId,
                  activeDraftCmd.commandUid,
                  'vehicle_sold',
                )
              }
              completeExecutionCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
                'fenced',
                'vehicle_sold',
              )
            }
            recordOrchestratorDecision(db, {
              organizationId: job.organizationId,
              accountId: job.accountId,
              jobId: job.id,
              decision: 'fenced_uncertain',
              reason: `Veículo vendido detectado ao recuperar trabalho #${job.id}; devolução à fila bloqueada.`,
            })
            releaseCampaignReservationsForJobInTx(db, job.organizationId, job.id, 'fenced', {
              reason: 'vehicle_sold',
            })
            db.exec('COMMIT')
            recoveredCount++
            continue
          }
          // Retry budget and the original execution must still match the
          // inspected snapshot under the write lock. A concurrent adjustment
          // must be evaluated afresh rather than spending a stale budget.
          const current = db
            .prepare(
              `SELECT j.retry_count retryCount,COALESCE(j.max_retries,s.max_retries,3) maxRetries,
              j.started_at startedAt,COALESCE(s.stuck_timeout_minutes,15) timeoutMinutes
              FROM publication_jobs j LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
              WHERE j.id=? AND j.organization_id=?`,
            )
            .get(job.id, job.organizationId) as
            | {
                retryCount: number
                maxRetries: number
                startedAt: string | null
                timeoutMinutes: number
              }
            | undefined
          if (
            !current ||
            current.retryCount !== job.retryCount ||
            current.maxRetries !== job.maxRetries ||
            current.startedAt !== job.startedAt ||
            current.timeoutMinutes !== job.timeoutMinutes
          ) {
            db.exec('ROLLBACK')
            continue
          }
          // Controlled draft validations MUST NEVER wipe fill_report or promote an unvalidated
          // awaiting_confirmation job back to pending when stalled/restarted.
          const activeDraftCmd = findActiveDraftValidationCommand(
            db,
            job.organizationId,
            job.id,
            job.leaseToken,
          )
          const isDraftValidationJob =
            Boolean(activeDraftCmd) ||
            job.recoveryState === 'validating_review' ||
            job.recoveryState === 'validating_pending'
          if (isDraftValidationJob) {
            const restoreStatus =
              job.recoveryState === 'validating_pending' ? 'pending' : 'awaiting_confirmation'
            const priorRecoveryState = activeDraftCmd?.commandUid
              ? readPriorRecoveryStateForCommand(db, job.organizationId, activeDraftCmd.commandUid)
              : ''
            const restoredRecoveryState =
              priorRecoveryState === 'isolated_exhausted' &&
              restoreStatus === 'awaiting_confirmation'
                ? 'isolated_exhausted'
                : 'validation_failed'
            const recoverySql = recoveryStateTracking
              ? `, recovery_state = '${restoredRecoveryState}', recovery_attempts = COALESCE(recovery_attempts, 0) + 1, last_recovery_at = CURRENT_TIMESTAMP`
              : ''
            const draftUpdated = db
              .prepare(
                `
              UPDATE publication_jobs
              SET status = ?, started_at = NULL,
                last_lease_token = COALESCE(lease_token, last_lease_token),
                lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL${clearStageSql}${recoverySql},
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND organization_id = ?
                AND status='filling' AND lease_token IS ?
                AND publish_attempt_at IS ? AND fill_report IS ?
                AND (
                  lease_expires_at IS NULL
                  OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                  OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                )
            `,
              )
              .run(
                restoreStatus,
                job.id,
                job.organizationId,
                job.leaseToken,
                job.publishAttemptAt,
                job.fillReport,
                hardDeadlineSeconds,
              )
            if (draftUpdated.changes !== 1) {
              db.exec('ROLLBACK')
              continue
            }
            db.prepare(
              `INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, created_by, details)
               VALUES (?, ?, 'selector_recovery_aborted', NULL, ?)`,
            ).run(
              job.organizationId,
              job.id,
              JSON.stringify({
                elapsedMinutes,
                recoveredBy: 'health_monitor',
                reason: 'stalled_draft_validation_expired',
                restoredStatus: restoreStatus,
                commandUid: activeDraftCmd?.commandUid || null,
              }),
            )
            if (activeDraftCmd) {
              abortDraftValidationInTx(
                db,
                job.organizationId,
                job.accountId,
                activeDraftCmd.commandUid,
                'stalled_draft_validation_expired',
              )
            }
            if (job.leaseToken) {
              completeExecutionCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
                'expired',
                'stalled_draft_validation_expired',
              )
            }
            recordOrchestratorDecision(db, {
              organizationId: job.organizationId,
              accountId: job.accountId,
              jobId: job.id,
              commandUid: activeDraftCmd?.commandUid || undefined,
              decision: 'selector_recovery_aborted',
              reason: `Validação em rascunho do trabalho #${job.id} expirou sem conclusão; estado anterior (${restoreStatus}) e evidências preservados.`,
            })
            db.exec('COMMIT')
            recoveredCount++
            continue
          }
          if (exhausted) {
            const updated = db
              .prepare(
                `
              UPDATE publication_jobs
              SET status = 'error', error_code = 'Travado repetidamente sem confirmação da extensão.',
                last_lease_token = NULL, publish_attempt_at = NULL, lease_token = NULL,
                lease_owner = NULL, lease_expires_at = NULL${clearStageSql}, updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND organization_id = ?
                AND status='filling' AND lease_token IS ?
                AND publish_attempt_at IS ? AND fill_report IS ?
                AND (
                  lease_expires_at IS NULL
                  OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                  OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                )
            `,
              )
              .run(
                job.id,
                job.organizationId,
                job.leaseToken,
                job.publishAttemptAt,
                job.fillReport,
                hardDeadlineSeconds,
              )
            if (updated.changes !== 1) {
              db.exec('ROLLBACK')
              continue
            }

            db.prepare(
              `
              INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, created_by, details)
              VALUES (?, ?, 'stalled_exhausted', NULL, ?)
            `,
            ).run(
              job.organizationId,
              job.id,
              JSON.stringify({
                elapsedMinutes,
                retryCount: job.retryCount,
                previousRetryCount: job.retryCount,
                maxRetries: job.maxRetries,
                remainingRetries: 0,
                recoveredBy: 'health_monitor',
              }),
            )
            recordOperationalSignal(db, job.organizationId, job.id, 'stalled_exhausted')
            if (job.leaseToken)
              completeExecutionCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
                'error',
                'stalled_exhausted',
              )
            releaseCampaignReservationsForJobInTx(db, job.organizationId, job.id, 'error', {
              reason: 'stalled_exhausted',
            })
          } else {
            const managed = centralManagedIfConfigured(db, job.organizationId)
            const delayMs = managed ? calculateBackoff(job.retryCount + 1, 60000, 600000, true) : 0
            const nextScheduledAt = managed ? new Date(Date.now() + delayMs).toISOString() : null
            const updated = managed
              ? db
                  .prepare(
                    `
                  UPDATE publication_jobs
                  SET status = 'pending', error_code = NULL, scheduled_at = ?,
                    fill_report = '', started_at = NULL, filled_at = NULL, last_lease_token = NULL,
                    publish_attempt_at = NULL, retry_count = retry_count + 1, lease_token = NULL,
                    lease_owner = NULL, lease_expires_at = NULL${clearStageSql}, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ? AND organization_id = ?
                    AND status='filling' AND lease_token IS ?
                    AND publish_attempt_at IS ? AND fill_report IS ?
                    AND (
                      lease_expires_at IS NULL
                      OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                      OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                    )
                `,
                  )
                  .run(
                    nextScheduledAt,
                    job.id,
                    job.organizationId,
                    job.leaseToken,
                    job.publishAttemptAt,
                    job.fillReport,
                    hardDeadlineSeconds,
                  )
              : db
                  .prepare(
                    `
                  UPDATE publication_jobs
                  SET status = 'pending', error_code = NULL,
                    fill_report = '', started_at = NULL, filled_at = NULL, last_lease_token = NULL,
                    publish_attempt_at = NULL, retry_count = retry_count + 1, lease_token = NULL,
                    lease_owner = NULL, lease_expires_at = NULL${clearStageSql}, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ? AND organization_id = ?
                    AND status='filling' AND lease_token IS ?
                    AND publish_attempt_at IS ? AND fill_report IS ?
                    AND (
                      lease_expires_at IS NULL
                      OR datetime(lease_expires_at)<=CURRENT_TIMESTAMP
                      OR (started_at IS NOT NULL AND (strftime('%s','now') - strftime('%s',started_at)) >= ?)
                    )
                `,
                  )
                  .run(
                    job.id,
                    job.organizationId,
                    job.leaseToken,
                    job.publishAttemptAt,
                    job.fillReport,
                    hardDeadlineSeconds,
                  )
            if (updated.changes !== 1) {
              db.exec('ROLLBACK')
              continue
            }

            db.prepare(
              `
              INSERT INTO publication_job_events (organization_id, publication_job_id, event_type, created_by, details)
              VALUES (?, ?, 'stalled_recovered', NULL, ?)
            `,
            ).run(
              job.organizationId,
              job.id,
              JSON.stringify({
                elapsedMinutes,
                recoveredBy: 'health_monitor',
                failureCategory: 'transient',
                previousRetryCount: job.retryCount,
                retryCount: job.retryCount + 1,
                maxRetries: job.maxRetries,
                remainingRetries: Math.max(0, job.maxRetries - job.retryCount - 1),
                ...(managed
                  ? { delaySeconds: Math.round(delayMs / 1000), scheduledAt: nextScheduledAt }
                  : {}),
              }),
            )
            recordOperationalSignal(db, job.organizationId, job.id, 'stalled_recovered')
            if (job.leaseToken)
              completeExecutionCommand(
                db,
                job.organizationId,
                job.id,
                job.leaseToken,
                'retry_scheduled',
                'stalled_recovered',
              )
            releaseCampaignReservationsForJobInTx(
              db,
              job.organizationId,
              job.id,
              'retry_scheduled',
              { reason: 'stalled_recovered' },
            )
            if (managed)
              recordOrchestratorDecision(db, {
                organizationId: job.organizationId,
                accountId: job.accountId,
                jobId: job.id,
                decision: 'recovered_transient',
                reason: `Trabalho #${job.id} travado sem evidência de publicação reagendado com backoff (${Math.round(delayMs / 1000)}s).`,
                details: {
                  retryCount: job.retryCount + 1,
                  maxRetries: job.maxRetries,
                  nextScheduledAt,
                },
              })
          }

          db.exec('COMMIT')
          recoveredCount++
        } catch (txErr) {
          db.exec('ROLLBACK')
          logger.warn('HealthMonitor', `Falha ao recuperar job #${job.id}`, { error: txErr })
          continue
        }

        // Notifica via alerta caso o travamento tenha sido excessivo (> 30 min) ou as tentativas se esgotaram
        if (elapsedMinutes >= 30 || exhausted) {
          void sendCriticalAlert(
            {
              jobId: job.id,
              accountLabel: job.accountLabel,
              type: exhausted ? 'job_stalled_exhausted' : 'job_stalled_auto_recovered',
              message: exhausted
                ? `Trabalho travado (${job.year} ${job.make} ${job.model}) esgotou as tentativas de retry (${job.retryCount}/${job.maxRetries}) e foi marcado como erro pelo Health Monitor.`
                : `Trabalho travado há ${elapsedMinutes} min (${job.year} ${job.make} ${job.model}) foi recuperado automaticamente pelo Health Monitor.`,
              attemptCount: job.attemptCount,
            },
            getAlertCredentials(db, job.organizationId),
          )
        }
      } catch (err) {
        logger.warn('HealthMonitor', `Erro no processamento de job travado #${job.id}`, {
          error: err,
        })
      }
    }
  }

  // 4. Contar erros recentes nas últimas 2 horas
  const recentErrors = db
    .prepare(
      `
      SELECT COUNT(*) count FROM publication_jobs
      WHERE status = 'error' AND datetime(updated_at) >= datetime('now', '-2 hours')
    `,
    )
    .get() as { count?: number } | undefined

  const recentErrorsCount = Number(recentErrors?.count || 0)
  const healthy = stuckRows.length === 0 && recentErrorsCount < 5

  if (options.autoRecover) await warnSlowExecutions(db)
  return {
    timestamp,
    healthy,
    stuckJobsCount: stuckRows.length,
    expiredLeasesCount: expiredLeases.length,
    recentErrorsCount,
    recoveredCount,
  }
}

export function startHealthMonitor(db: DatabaseSync, intervalMs = 60000): void {
  if (monitorTimer) return

  let running = false
  let telegramRunning = false
  let diagnosticsRunning = false
  monitorTimer = setInterval(async () => {
    if (running) return
    running = true
    try {
      await runHealthCheck(db, { autoRecover: true })
      pruneConsumerHistory(db)
      pruneCommanderMemory(db)
      pruneCommanderPermissions(db)
      if (!diagnosticsRunning) {
        diagnosticsRunning = true
        void runCommanderIncidentDiagnostics(db)
          .catch(() => {
            logger.warn('CommanderDiagnostics', 'Falha na verificação periódica.')
          })
          .finally(() => {
            diagnosticsRunning = false
          })
      }
      if (!telegramRunning) {
        telegramRunning = true
        void runTelegramMonitor(db)
          .catch(() => {
            logger.warn('TelegramMonitor', 'Falha na verificação periódica.')
          })
          .finally(() => {
            telegramRunning = false
          })
      }
    } catch (err) {
      logger.warn('HealthMonitor', 'Erro na verificação periódica de saúde', { error: err })
    } finally {
      running = false
    }
  }, intervalMs)

  // Evitar manter o processo do Node aberto apenas pelo monitor se em teste
  if (monitorTimer && typeof monitorTimer === 'object' && 'unref' in monitorTimer) {
    monitorTimer.unref()
  }
}

export function stopHealthMonitor(): void {
  if (monitorTimer) {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
}
