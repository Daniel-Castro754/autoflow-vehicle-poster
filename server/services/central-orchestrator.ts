import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { logger } from '../lib/logger.ts'
import { autonomyProfilePolicy, AutonomyPolicyError } from './autonomy-policy.ts'
import {
  centralManaged,
  centralReservationGuard,
  type ActiveAutonomyMode,
  type AutonomyMode,
} from './autonomy-guard.ts'
import {
  readLiveExecutorPresence,
  recordApplication,
  recordPauseOffer,
  recordStagedObservation,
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
import { publicationMayExist } from './publication-evidence.ts'
import { profileCapacity, parseSqliteTimestamp } from './profile-capacity.ts'
import { PhotoCurationConflict, publicationPhotoPayload } from './photo-curation.ts'
import { prepareListingForPublication } from './publication-service.ts'
import {
  calculateListingHash,
  DuplicateListingHashError,
  listingSnapshotForVehicle,
  reserveListingHash,
} from './duplicate-checker.ts'

export const CENTRAL_PROTOCOL_VERSION = 3
export const COMMAND_TTL_MS = 120_000
export const MANUAL_COMMAND_TTL_MS = 180_000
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
}

const commandSelectColumns = `id,command_uid commandUid,organization_id organizationId,social_account_id accountId,
  publication_job_id jobId,authorized_instance_id instanceId,authorized_session_id sessionId,
  authorized_user_id userId,policy_revision policyRevision,autonomy_mode autonomyMode,
  auto_publish autoPublish,trigger_source triggerSource,reservation_token reservationToken,
  delivery_state deliveryState,ack_state ackState,delivery_attempts deliveryAttempts,
  expires_at expiresAt,execution_tab_id tabId,execution_document document,
  execution_document_id documentId,decision_reason decisionReason`

function serializeCommand(row: CommandRow, redelivered = false): SerializedExecutionCommand {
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
    autoPublish: row.autonomyMode === 'full' && row.autoPublish === 1,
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

const alwaysRecordDecisions = new Set([
  'dispatched',
  'manual_dispatched',
  'command_acknowledged',
  'command_rejected',
  'execution_started',
  'execution_completed',
  'recovered_expired_command',
  'command_revoked',
  'recovered_transient',
  'fenced_uncertain',
  'fenced_conflict',
  'reconciled_confirmed',
])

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
    let serialized = '{}'
    try {
      serialized = JSON.stringify(input.details ?? {}).slice(0, 4000)
    } catch {
      serialized = '{}'
    }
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
  db.prepare(
    `INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,created_by,details)
     VALUES (?,?,?,?,?)`,
  ).run(organizationId, jobId, eventType, createdBy, JSON.stringify(details).slice(0, 8000))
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

/** Expires or revokes stale unstarted commands inside an active write transaction.
 * Never alters started jobs or releases publication evidence.
 */
export function expireStaleExecutionCommandsInTx(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { expiredCount: number; revokedCount: number } {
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
           SET delivery_state='expired',updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
        )
        .run(cmd.id)
      if (updated.changes === 1) {
        expiredCount++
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
        `SELECT a.automation_paused paused,a.status,a.platform,a.browser_profile profile,
         COALESCE(ap.mode,'disabled') mode,u.active ownerActive
         FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(cmd.accountId, cmd.organizationId) as
      | {
          paused: number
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

    let revokeReason = ''
    if (!policy || policy.managed !== 1 || policy.enabled !== 1) revokeReason = 'central_disabled'
    else if (policy.revision !== cmd.policyRevision) revokeReason = 'policy_revision_changed'
    else if (
      !account ||
      account.platform !== 'facebook' ||
      account.ownerActive !== 1 ||
      !account.profile?.trim() ||
      account.paused !== 0 ||
      account.status !== 'connected'
    )
      revokeReason = 'profile_unavailable'
    else if (account.mode !== cmd.autonomyMode) revokeReason = 'profile_mode_changed'
    else if (!isSessionActive(db, cmd.organizationId, cmd.userId, cmd.sessionId))
      revokeReason = 'executor_session_revoked'
    else if (!job || job.status !== 'pending' || job.paused !== 0 || job.visible !== 1)
      revokeReason = 'job_no_longer_pending'
    else if (job.vehicleStatus === 'Vendido' || job.soldAt !== null) revokeReason = 'vehicle_sold'
    else if (publicationMayExist(job) || openResultConflict(db, cmd.organizationId, cmd.jobId))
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
  return { expiredCount, revokedCount }
}

export function expireStaleExecutionCommands(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { expiredCount: number; revokedCount: number } {
  const hasTable = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='central_execution_commands'",
      )
      .get(),
  )
  if (!hasTable) return { expiredCount: 0, revokedCount: 0 }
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

  const receivedRevision =
    body.receivedRevision === null || body.receivedRevision === undefined
      ? null
      : typeof body.receivedRevision === 'number' &&
          Number.isSafeInteger(body.receivedRevision) &&
          body.receivedRevision >= 0
        ? body.receivedRevision
        : null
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
  const hasPendingWork = body.hasPendingWork === true
  const hasUnresolvedResults = body.hasUnresolvedResults === true

  // Update liveness and advisory diagnostics (same guarantees as /presence).
  db.prepare(
    'UPDATE social_accounts SET last_seen_at=CURRENT_TIMESTAMP,status=?,last_consumer_auto_run=? WHERE id=? AND organization_id=?',
  ).run(
    'connected',
    typeof body.autoRun === 'boolean' ? Number(body.autoRun) : null,
    accountId,
    auth.organizationId,
  )
  recordConsumerState(db, auth.organizationId, accountId, body.autoRun, now)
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
      ...diagnostic,
    })
  }

  const currentPolicy = autonomyProfilePolicy(db, auth.organizationId, accountId)
  const syncPayload = {
    protocol: CENTRAL_PROTOCOL_VERSION,
    instanceId,
    receivedRevision:
      receivedRevision !== null && receivedRevision <= currentPolicy.revision
        ? receivedRevision
        : currentPolicy.revision,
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

  if (!centralManaged(db, auth.organizationId)) {
    return {
      managed: false,
      protocol: CENTRAL_PROTOCOL_VERSION,
      centralPolicy: currentPolicy,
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
        capacity,
        nextAllowedAt: capacity.nextAllowedAt,
        nextScheduledAt,
        decision,
        reason,
        command: null,
        ...(autonomyRelease ? { autonomyRelease } : {}),
        ...(extra?.activeCommand ? { activeCommand: extra.activeCommand } : {}),
      }
    }

    if (!policy || policy.managed !== 1 || policy.enabled !== 1) {
      return finishNoCommand(
        'blocked_policy',
        'Autorização global da Central de Autonomia desligada.',
        refreshedPolicy.profile.desiredMode,
      )
    }

    const account = db
      .prepare(
        `SELECT a.automation_paused paused,a.automation_pause_reason pauseReason,a.status,a.platform,
         a.browser_profile profile,COALESCE(ap.mode,'disabled') mode,u.active ownerActive
         FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
         LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
           AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
         WHERE a.id=? AND a.organization_id=?`,
      )
      .get(accountId, auth.organizationId) as
      | {
          paused: number
          pauseReason: string | null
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
    if (account.paused !== 0) {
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

    // Check existing active command on this profile or executor instance.
    const existingForAccount = db
      .prepare(
        `SELECT ${commandSelectColumns} FROM central_execution_commands
         WHERE organization_id=? AND social_account_id=?
           AND delivery_state IN ('issued','delivered','acknowledged','started')
         LIMIT 1`,
      )
      .get(auth.organizationId, accountId) as CommandRow | undefined

    if (existingForAccount) {
      if (existingForAccount.deliveryState === 'started') {
        return finishNoCommand(
          'execution_in_progress',
          `Execução do trabalho #${existingForAccount.jobId} já está em andamento.`,
          account.mode,
          { activeCommand: serializeCommand(existingForAccount) },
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
        capacity,
        nextAllowedAt: capacity.nextAllowedAt,
        nextScheduledAt,
        decision: 'command_redelivered',
        reason: `Reenvio idempotente do comando para o trabalho #${redeliveredRow.jobId}.`,
        command: serializeCommand(redeliveredRow, true),
        ...(autonomyRelease ? { autonomyRelease } : {}),
      }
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

    // Check unresolved work on the profile.
    const unresolved = db
      .prepare(
        `SELECT id,status FROM publication_jobs
         WHERE organization_id=? AND social_account_id=?
           AND (status IN ('filling','awaiting_confirmation') OR (lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP))
         LIMIT 1`,
      )
      .get(auth.organizationId, accountId) as { id: number; status: string } | undefined
    if (unresolved) {
      return finishNoCommand(
        'blocked_unresolved_work',
        `Trabalho #${unresolved.id} (${unresolved.status}) impede novo despacho neste perfil.`,
        account.mode,
        { blockingJobId: unresolved.id, blockingStatus: unresolved.status },
      )
    }

    if (capacity.blockedByDailyLimit) {
      return finishNoCommand(
        'blocked_capacity',
        `Limite diário do perfil atingido (${capacity.used}/${capacity.dailyLimit}).`,
        account.mode,
      )
    }
    if (capacity.retryAfterSeconds > 0) {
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
         j.queue_priority queuePriority,v.status vehicleStatus,v.sold_at soldAt
         FROM publication_jobs j
         JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
         WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
           AND j.paused=0 AND j.extension_visible=1
           AND (j.scheduled_at IS NULL OR datetime(j.scheduled_at)<=CURRENT_TIMESTAMP)
           AND j.publish_attempt_at IS NULL
           AND (j.lease_expires_at IS NULL OR datetime(j.lease_expires_at)<=CURRENT_TIMESTAMP)
         ORDER BY j.queue_priority ASC, COALESCE(j.scheduled_at, j.created_at) ASC, j.id ASC
         LIMIT 25`,
      )
      .all(auth.organizationId, accountId) as Array<{
      id: number
      vehicleId: number
      status: string
      paused: number
      visible: number
      scheduledAt: string | null
      publishAttemptAt: string | null
      fillReport: string | null
      queuePriority: number
      vehicleStatus: string
      soldAt: string | null
    }>

    let selected: (typeof candidates)[number] | null = null
    let lastSkipReason = ''
    for (const candidate of candidates) {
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
      if (publicationMayExist(candidate)) {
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
      selected = candidate
      break
    }

    if (!selected) {
      if (candidates.length > 0 && lastSkipReason) {
        return finishNoCommand('no_eligible_job', lastSkipReason, account.mode)
      }
      if (nextScheduledAt) {
        return finishNoCommand(
          'scheduled_wait',
          `Próximo trabalho agendado para ${nextScheduledAt}.`,
          account.mode,
          { nextScheduledAt },
        )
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

    const inserted = db
      .prepare(
        `INSERT INTO central_execution_commands
          (command_uid,organization_id,social_account_id,publication_job_id,
           authorized_instance_id,authorized_session_id,authorized_user_id,
           policy_revision,autonomy_mode,auto_publish,trigger_source,
           reservation_token,delivery_state,ack_state,delivery_attempts,
           expires_at,delivered_at,decision_reason)
         VALUES (?,?,?,?,?,?,?,?,?,?,'orchestrator',?,'delivered','pending',1,?,CURRENT_TIMESTAMP,?)`,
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
      details: { autoPublish, queuePriority: selected.queuePriority, expiresAt },
    })
    recordJobEventInline(db, auth.organizationId, selected.id, 'central_command_issued', null, {
      commandUid,
      accountId,
      policyRevision: policy.revision,
      mode: activeMode,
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
      capacity,
      nextAllowedAt: capacity.nextAllowedAt,
      nextScheduledAt,
      decision: 'dispatched',
      reason: `Comando emitido para o trabalho #${selected.id} em modo ${activeMode}.`,
      command: serializeCommand(createdRow),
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
          `UPDATE central_execution_commands SET delivery_state='expired',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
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
      const policy = db
        .prepare(
          'SELECT central_managed managed,enabled,revision FROM autonomy_policies WHERE organization_id=?',
        )
        .get(auth.organizationId) as
        { managed: number; enabled: number; revision: number } | undefined
      if (
        !policy ||
        policy.managed !== 1 ||
        policy.enabled !== 1 ||
        policy.revision !== cmd.policyRevision
      ) {
        db.prepare(
          `UPDATE central_execution_commands SET delivery_state='revoked',decision_reason='policy_changed_before_ack',updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(cmd.id)
        db.exec('COMMIT')
        inTx = false
        throw new CentralCommandError(
          409,
          'Política central alterada antes da confirmação do comando.',
          'revision_required',
          { centralBlock: 'revision_required' },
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
  if (extensionAccount.automationPaused)
    throw new CentralCommandError(
      423,
      extensionAccount.automationPauseReason ||
        'A automação deste perfil foi pausada após falhas de seletores.',
      'account_paused',
      { accountPaused: true, pausedAt: extensionAccount.automationPausedAt || null },
    )

  const cmd = db
    .prepare(
      `SELECT ${commandSelectColumns} FROM central_execution_commands
       WHERE command_uid=? AND organization_id=? AND social_account_id=?`,
    )
    .get(commandUid, auth.organizationId, accountId) as CommandRow | undefined
  if (!cmd)
    throw new CentralCommandError(404, 'Comando de execução não encontrado.', 'command_not_found')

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
    if (preflight.reason === 'command_expired') {
      db.prepare(
        `UPDATE central_execution_commands SET delivery_state='expired',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND delivery_state IN ('issued','delivered','acknowledged')`,
      ).run(cmd.id)
    }
    throw new CentralCommandError(
      409,
      'Reserva bloqueada pela política central de autonomia.',
      preflight.reason,
      { centralBlock: preflight.reason },
    )
  }

  const job = db
    .prepare(
      `SELECT j.id,j.vehicle_id vehicleId,j.status,j.paused,j.extension_visible extensionVisible,
       j.scheduled_at scheduledAt,j.lease_expires_at leaseExpiresAt,j.fill_report fillReport,
       j.publish_attempt_at publishAttemptAt,j.variant_seed variantSeed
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
        leaseExpiresAt?: string
        fillReport?: string
        publishAttemptAt?: string
        variantSeed?: number | null
      }
    | undefined
  if (!job)
    throw new CentralCommandError(404, 'Trabalho não encontrado para este perfil.', 'job_not_found')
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
  if (publicationMayExist(job))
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
    .prepare(
      'SELECT auto_advance autoAdvance,fill_groups fillGroups,target_groups targetGroups FROM organization_settings WHERE organization_id=?',
    )
    .get(auth.organizationId) as Record<string, unknown> | undefined
  let targetGroups: string[] = []
  try {
    const parsed = JSON.parse(String(settings?.targetGroups || '[]'))
    if (Array.isArray(parsed)) targetGroups = parsed.map(String)
  } catch {
    /* ignore legacy malformed groups */
  }
  if (deps.marketplaceGroups && deps.groupTarget) {
    const configuredGroups = deps.marketplaceGroups(auth.organizationId, true)
    if (configuredGroups.length) targetGroups = configuredGroups.map(deps.groupTarget)
  }

  const leaseSeconds = 120
  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  let guardResult: Extract<
    ReturnType<typeof centralReservationGuard>,
    { managed: true; allowed: true }
  >
  try {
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

    const updatedCmd = db
      .prepare(
        `UPDATE central_execution_commands
         SET delivery_state='started',ack_state='acknowledged',
             acknowledged_at=COALESCE(acknowledged_at,CURRENT_TIMESTAMP),
             started_at=CURRENT_TIMESTAMP,execution_tab_id=?,execution_document=?,
             execution_document_id='',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=? AND reservation_token=?
           AND delivery_state IN ('issued','delivered','acknowledged')`,
      )
      .run(tabId, document, cmd.id, auth.organizationId, reservationToken)
    if (updatedCmd.changes !== 1) {
      throw new CentralCommandError(
        409,
        'Este comando já foi iniciado, revogado ou expirado.',
        'command_not_active',
      )
    }

    const acquired = db
      .prepare(
        `UPDATE publication_jobs
         SET status='filling',attempt_count=attempt_count+1,error_code=NULL,started_at=CURRENT_TIMESTAMP,
             lease_token=?,lease_owner=?,execution_tab_id=?,execution_document=?,execution_document_id=NULL,
             lease_expires_at=datetime('now',?),updated_at=CURRENT_TIMESTAMP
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

    const autoAdvance = Boolean(settings?.autoAdvance) || guardResult.autoPublish
    const fillGroups = Boolean(settings?.fillGroups)
    deps.recordJobEvent(auth.organizationId, job.id, 'filling_started', null, {
      accountId,
      instanceId,
      commandUid,
      centralProtocol: CENTRAL_PROTOCOL_VERSION,
      centralRevision: guardResult.revision,
      centralMode: guardResult.mode,
      triggerSource: guardResult.triggerSource,
      automation: {
        autoAdvance,
        fillGroups,
        autoPublish: guardResult.autoPublish,
        configuredGroupCount: Math.min(targetGroups.length, 20),
      },
    })
    recordOrchestratorDecision(db, {
      organizationId: auth.organizationId,
      accountId,
      jobId: job.id,
      commandUid,
      decision: 'execution_started',
      reason: `Execução iniciada na aba ${tabId} (modo ${guardResult.mode}, autoPublish=${guardResult.autoPublish}).`,
      policyRevision: guardResult.revision,
      autonomyMode: guardResult.mode,
      details: {
        tabId,
        autoPublish: guardResult.autoPublish,
        triggerSource: guardResult.triggerSource,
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
      centralReservation: {
        protocol: CENTRAL_PROTOCOL_VERSION,
        commandUid,
        revision: guardResult.revision,
        mode: guardResult.mode,
        autoPublish: guardResult.autoPublish,
        triggerSource: guardResult.triggerSource,
      },
      vehicle: { ...vehicle, title: preparedTitle, description: preparedDescription, images },
      automation: {
        autoAdvance,
        fillGroups,
        targetGroups,
        autoPublish: guardResult.autoPublish,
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

    const unresolved = db
      .prepare(
        `SELECT id FROM publication_jobs
         WHERE organization_id=? AND social_account_id=?
           AND (status IN ('filling','awaiting_confirmation') OR (lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP))
         LIMIT 1`,
      )
      .get(org, accountId)
    if (unresolved)
      throw new AutonomyPolicyError(409, 'Há trabalho ativo ou aguardando revisão neste perfil.')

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

    const inserted = db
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
    return { ok: true, command: serializeCommand(createdRow) }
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
) {
  try {
    db.prepare(
      `UPDATE central_execution_commands
       SET execution_document_id=?,updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND reservation_token=?
         AND execution_tab_id=? AND execution_document=? AND delivery_state='started'`,
    ).run(documentId, org, jobId, leaseToken, tabId, document)
  } catch {
    // Table may not exist in older fixtures.
  }
}

export function completeExecutionCommand(
  db: DatabaseSync,
  org: number,
  jobId: number,
  leaseToken: string,
  outcome: 'completed' | 'awaiting_confirmation' | 'retry_scheduled' | 'error' | 'fenced',
  reason = '',
) {
  if (!leaseToken) return
  try {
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
    if (!row) return
    const nextState = outcome === 'fenced' ? 'revoked' : 'completed'
    db.prepare(
      `UPDATE central_execution_commands
       SET delivery_state=?,completed_at=CURRENT_TIMESTAMP,
           decision_reason=CASE WHEN ?!='' THEN ? ELSE decision_reason END,
           updated_at=CURRENT_TIMESTAMP
       WHERE id=?`,
    ).run(nextState, reason.slice(0, 200), reason.slice(0, 200), row.id)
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
  } catch {
    // Ignore in bare fixtures without migration 41.
  }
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
             'auto_retry_scheduled','late_publish_confirmed','central_command_expired','central_command_revoked','reassigned')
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
