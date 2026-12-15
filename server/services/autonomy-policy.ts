import type { DatabaseSync } from 'node:sqlite'
import { profileSupervisionReport } from './profile-supervision.ts'
import {
  stagedSynchronization,
  reportedApplication,
  currentPauseOffer,
  queuePauseRelease,
  pauseReleaseStatus,
  readLiveExecutorPresence,
  readLastKnownExecutorPresence,
} from './autonomy-sync.ts'
import {
  activeCommandForAccount,
  latestDecisionForAccount,
  listCentralOrchestratorHistory,
} from './central-orchestrator.ts'
import { profileCapacity, parseSqliteTimestamp } from './profile-capacity.ts'
import { classifyJobReconciliation } from './execution-reconciliation.ts'
import {
  getCompiledExtensionVersion,
  getCompiledSelectorConfigVersion,
  isSelectorCircuitBreakerPause,
} from './selector-health.ts'
import { classifyPauseOrigin, summarizeProfileRecoveryState } from './selector-recovery.ts'
import {
  getExpectedExtensionBuildIdentity,
  getServerBuildCommit,
  verifyExtensionDistributionSync,
} from './build-identity.ts'

const modes = ['disabled', 'manual', 'supervised', 'full'] as const
type Mode = (typeof modes)[number]
type Policy = { enabled: number; revision: number; updatedAt: string; centralManaged: number }
type Profile = {
  id: number
  label: string
  browserProfile: string | null
  ownerId: number
  ownerActive: number
  platform: string
  accountStatus: string
  lastSeenAt: string | null
  automationPaused: number
  automationPauseReason: string | null
  automationPauseSource?: string | null
  automationPauseSelectorVersion?: string | null
  mode: Mode
  updatedAt: string | null
}
type Patch = {
  expectedRevision: number
  enabled?: boolean
  profiles: { accountId: number; mode: Mode }[]
}
export class AutonomyPolicyError extends Error {
  constructor(publicStatus: number, message: string) {
    super(message)
    this.status = publicStatus
  }
  status: number
}
function invalid(): never {
  throw new AutonomyPolicyError(400, 'Configuração de autonomia inválida.')
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
export function parseAutonomyPatch(value: unknown): Patch {
  const body = object(value)
  if (
    Object.keys(body).some((key) => !['expectedRevision', 'enabled', 'profiles'].includes(key)) ||
    typeof body.expectedRevision !== 'number' ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 0 ||
    (Object.hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean') ||
    (Object.hasOwn(body, 'profiles') &&
      (!Array.isArray(body.profiles) || body.profiles.length > 250))
  )
    return invalid()
  const profiles: Patch['profiles'] = []
  const ids = new Set<number>()
  for (const raw of (body.profiles ?? []) as unknown[]) {
    const row = object(raw)
    if (
      Object.keys(row).length !== 2 ||
      !validId(row.accountId) ||
      ids.has(row.accountId) ||
      typeof row.mode !== 'string' ||
      !modes.includes(row.mode as Mode)
    )
      return invalid()
    ids.add(row.accountId)
    profiles.push({ accountId: row.accountId, mode: row.mode as Mode })
  }
  if (!Object.hasOwn(body, 'enabled') && profiles.length === 0) return invalid()
  return {
    expectedRevision: body.expectedRevision,
    enabled: body.enabled as boolean | undefined,
    profiles,
  }
}
function policy(db: DatabaseSync, org: number) {
  const row = db
    .prepare(
      'SELECT enabled,revision,updated_at updatedAt,central_managed centralManaged FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (!row) throw new AutonomyPolicyError(404, 'Organização sem política de autonomia.')
  return row
}
const pauseMetaColsCache = new WeakMap<DatabaseSync, boolean>()
function hasPauseMetaColumns(db: DatabaseSync): boolean {
  const cached = pauseMetaColsCache.get(db)
  if (cached !== undefined) return cached
  try {
    const cols = db.prepare('PRAGMA table_info(social_accounts)').all() as Array<{ name: string }>
    const ok =
      cols.some((c) => c.name === 'automation_pause_source') &&
      cols.some((c) => c.name === 'automation_pause_selector_version')
    pauseMetaColsCache.set(db, ok)
    return ok
  } catch {
    return false
  }
}

function profileSelect(db: DatabaseSync) {
  const pauseCols = hasPauseMetaColumns(db)
    ? `a.automation_pause_source automationPauseSource,
  a.automation_pause_selector_version automationPauseSelectorVersion,`
    : `'' automationPauseSource,
  '' automationPauseSelectorVersion,`
  return `SELECT a.id,substr(a.label,1,120) label,a.browser_profile browserProfile,a.user_id ownerId,
  COALESCE(u.active,0) ownerActive,a.platform,
  a.status accountStatus,a.last_seen_at lastSeenAt,COALESCE(a.automation_paused,0) automationPaused,
  a.automation_pause_reason automationPauseReason,
  ${pauseCols}
  COALESCE(p.mode,'disabled') mode,p.updated_at updatedAt
  FROM social_accounts a
  LEFT JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
  LEFT JOIN autonomy_profile_policies p
    ON p.account_id=a.id AND p.organization_id=a.organization_id AND p.owner_user_id=a.user_id
      AND p.browser_profile=a.browser_profile
  WHERE a.organization_id=?`
}
function viewProfile(row: Profile, enabled: boolean) {
  return {
    accountId: row.id,
    label: row.label,
    browserProfile: row.browserProfile,
    platform: row.platform,
    desiredMode: row.mode,
    desiredAutomaticConsumption: enabled && ['supervised', 'full'].includes(row.mode),
    serverPaused: Boolean(row.automationPaused),
    policyUpdatedAt: row.updatedAt,
    acknowledgedRevision: null,
  }
}
function common(p: Policy) {
  return {
    schemaVersion: 1,
    protocolVersion: 3,
    orchestrationMode: p.centralManaged
      ? ('server_dispatched' as const)
      : ('legacy_queue' as const),
    enforcement: p.centralManaged ? ('managed_guard' as const) : ('staged_only' as const),
    enabled: Boolean(p.enabled),
    revision: p.revision,
    updatedAt: p.updatedAt,
    note: p.centralManaged
      ? 'Orquestração central ativa (protocolo 3). O servidor decide o despacho por perfil nos modos manual, supervisionado e autônomo integral (full).'
      : 'Política em preparação; não altera consumo, pausas ou publicação existentes. Nenhuma autorização operacional emitida.',
  }
}
export function managementReadiness(db: DatabaseSync, org: number, p: Policy, rows: Profile[]) {
  const settings = db
    .prepare(
      'SELECT autopilot_enabled autopilot,auto_publish autoPublish FROM organization_settings WHERE organization_id=?',
    )
    .get(org)
  const activeWork = db
    .prepare(
      "SELECT COUNT(*) count FROM publication_jobs WHERE organization_id=? AND (status='filling' OR (lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP))",
    )
    .get(org) as { count: number }
  let activeCommands: number | null
  let commandStateUnavailable = false
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) count FROM central_execution_commands WHERE organization_id=? AND delivery_state IN ('issued','delivered','acknowledged','started')",
      )
      .get(org) as { count?: number } | undefined
    if (
      !row ||
      typeof row.count !== 'number' ||
      !Number.isSafeInteger(row.count) ||
      row.count < 0
    ) {
      activeCommands = null
      commandStateUnavailable = true
    } else {
      activeCommands = row.count
    }
  } catch {
    // Fail closed: never treat a failed query on active commands as zero active work.
    activeCommands = null
    commandStateUnavailable = true
  }
  const compatible = rows
    .slice(0, 250)
    .filter((row) => {
      if (row.platform !== 'facebook' || !row.browserProfile?.trim()) return false
      const sync = stagedSynchronization(db, org, row.id, p.revision)
      return sync.protocol === 3 && sync.state === 'received'
    })
    .map((row) => row.id)
  const blockers: string[] = []
  if (p.centralManaged) blockers.push('already_managed')
  if (commandStateUnavailable) blockers.push('command_state_unavailable')
  if (!settings || settings.autopilot !== 0 || settings.autoPublish !== 0)
    blockers.push('legacy_automation_enabled')
  if (activeWork.count > 0 || (activeCommands !== null && activeCommands > 0))
    blockers.push('active_work')
  if (rows.length > 250) blockers.push('inventory_limit')
  if (!compatible.length) blockers.push('compatible_extension_required')
  return {
    ready: blockers.length === 0,
    blockers,
    activeWork: commandStateUnavailable ? null : activeWork.count + (activeCommands ?? 0),
    activeCommands,
    commandStateUnavailable,
    compatibleAccountIds: compatible,
  }
}
function profileExecutorDiagnostics(
  db: DatabaseSync,
  org: number,
  p: Policy,
  row: Profile,
  sync: ReturnType<typeof stagedSynchronization>,
  observed: ReturnType<typeof profileSupervisionReport>['profiles'][number] | null,
  activeCommand: ReturnType<typeof activeCommandForAccount>,
  lastDecision: ReturnType<typeof latestDecisionForAccount>,
  now: number,
) {
  const livePresence = readLiveExecutorPresence(db, org, row.id, now)
  const lastKnownPresence = livePresence || readLastKnownExecutorPresence(db, org, row.id)
  const loadedExtensionVersion = lastKnownPresence?.extensionVersion || null
  const loadedSelectorVersion = lastKnownPresence?.selectorConfigVersion || null
  const compiledExtensionVersion = getCompiledExtensionVersion() || null
  const compiledSelectorVersion = getCompiledSelectorConfigVersion() || null
  const expectedBuild = getExpectedExtensionBuildIdentity()
  const loadedBuild = lastKnownPresence
    ? {
        extensionVersion: lastKnownPresence.extensionVersion || '',
        selectorConfigVersion: lastKnownPresence.selectorConfigVersion || '',
        executionEngineVersion: lastKnownPresence.executionEngineVersion || '',
        evidenceContractVersion: lastKnownPresence.evidenceContractVersion || '',
        buildCommit: lastKnownPresence.buildCommit || '',
        buildFingerprint: lastKnownPresence.buildFingerprint || '',
        protocolVersion: lastKnownPresence.protocol,
        componentHashes: lastKnownPresence.componentHashes,
      }
    : null
  const buildStatus: 'current' | 'stale' | 'incompatible' | 'unverified' = (() => {
    if (!lastKnownPresence) return 'unverified'
    if (lastKnownPresence.protocol !== 3) return 'incompatible'
    if (!expectedBuild) return 'unverified'
    if (!loadedBuild?.buildFingerprint) {
      if (
        expectedBuild.selectorConfigVersion &&
        loadedSelectorVersion &&
        loadedSelectorVersion !== expectedBuild.selectorConfigVersion
      ) {
        return 'stale'
      }
      return 'unverified'
    }
    if (loadedBuild.buildFingerprint === expectedBuild.buildFingerprint) return 'current'
    return 'stale'
  })()
  const pauseOrigin = classifyPauseOrigin({
    paused: row.automationPaused,
    pauseSource: row.automationPauseSource,
    pauseReason: row.automationPauseReason,
  })
  const seenMs = parseSqliteTimestamp(row.lastSeenAt)
  const extensionConnected =
    row.accountStatus === 'connected' &&
    seenMs !== null &&
    seenMs <= now + 60_000 &&
    now - seenMs <= 300_000
  const capacity = profileCapacity(db, org, row.id, now)

  const isolatedJobsCount = (() => {
    try {
      const r = db
        .prepare(
          `SELECT COUNT(*) count FROM publication_jobs
           WHERE organization_id=? AND social_account_id=?
             AND status='awaiting_confirmation' AND recovery_state='isolated_exhausted'`,
        )
        .get(org, row.id) as { count: number } | undefined
      return r?.count ?? 0
    } catch {
      return 0
    }
  })()

  const currentJobRow = db
    .prepare(
      `SELECT j.id,j.status,j.started_at startedAt,j.execution_stage executionStage,
       j.execution_stage_updated_at executionStageUpdatedAt,j.last_heartbeat_at lastHeartbeatAt,
       j.selector_config_version selectorConfigVersion,j.recovery_state recoveryState,
       printf('%d %s %s',v.year,v.make,v.model) vehicleTitle
       FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.social_account_id=?
         AND (j.status='filling' OR (j.status='awaiting_confirmation' AND COALESCE(j.recovery_state,'')!='isolated_exhausted'))
       ORDER BY CASE j.status WHEN 'filling' THEN 0 ELSE 1 END, j.updated_at DESC
       LIMIT 1`,
    )
    .get(org, row.id) as
    | {
        id: number
        status: string
        startedAt: string | null
        executionStage: string | null
        executionStageUpdatedAt: string | null
        lastHeartbeatAt: string | null
        selectorConfigVersion: string | null
        recoveryState: string | null
        vehicleTitle: string
      }
    | undefined

  const currentJobReconciliation = currentJobRow
    ? classifyJobReconciliation(db, org, currentJobRow.id)
    : null
  const startedMs = parseSqliteTimestamp(currentJobRow?.startedAt)
  const currentJobElapsedSeconds =
    currentJobRow?.status === 'filling' && startedMs !== null
      ? Math.max(0, Math.floor((now - startedMs) / 1000))
      : null
  const recovery = summarizeProfileRecoveryState(
    db,
    org,
    {
      id: row.id,
      paused: row.automationPaused,
      pauseSource: row.automationPauseSource,
      pauseReason: row.automationPauseReason,
      pauseSelectorVersion: row.automationPauseSelectorVersion,
      mode: row.mode,
    },
    loadedSelectorVersion || '',
    now,
    loadedBuild,
  )

  const pendingJobs = db
    .prepare(
      `SELECT j.id,j.scheduled_at scheduledAt,j.queue_priority queuePriority,
       printf('%d %s %s',v.year,v.make,v.model) vehicleTitle
       FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
         AND j.paused=0 AND j.extension_visible=1
         AND v.status!='Vendido' AND v.sold_at IS NULL
       ORDER BY j.queue_priority ASC, COALESCE(j.scheduled_at,j.created_at) ASC, j.id ASC
       LIMIT 10`,
    )
    .all(org, row.id) as Array<{
    id: number
    scheduledAt: string | null
    queuePriority: number
    vehicleTitle: string
  }>

  const pendingCountRow = db
    .prepare(
      `SELECT COUNT(*) count, MIN(CASE WHEN scheduled_at IS NOT NULL AND datetime(scheduled_at)>CURRENT_TIMESTAMP THEN scheduled_at END) nextScheduledAt
       FROM publication_jobs j JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.organization_id=? AND j.social_account_id=? AND j.status='pending'
         AND j.paused=0 AND j.extension_visible=1 AND v.status!='Vendido' AND v.sold_at IS NULL`,
    )
    .get(org, row.id) as { count: number; nextScheduledAt: string | null }

  const lastFailureRow = db
    .prepare(
      `SELECT id jobId,error_code errorCode,updated_at at
       FROM publication_jobs
       WHERE organization_id=? AND social_account_id=?
         AND error_code IS NOT NULL AND TRIM(error_code)!=''
       ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .get(org, row.id) as { jobId: number; errorCode: string; at: string } | undefined

  const recoveringRetryRow = db
    .prepare(
      `SELECT id jobId,scheduled_at scheduledAt
       FROM publication_jobs
       WHERE organization_id=? AND social_account_id=? AND status='pending'
         AND paused=0 AND extension_visible=1 AND retry_count>0
         AND scheduled_at IS NOT NULL AND datetime(scheduled_at)>CURRENT_TIMESTAMP
       ORDER BY datetime(scheduled_at) ASC, id ASC LIMIT 1`,
    )
    .get(org, row.id) as { jobId: number; scheduledAt: string } | undefined

  const recentRecoveryEvent = !recoveringRetryRow
    ? (db
        .prepare(
          `SELECT e.publication_job_id jobId,e.created_at createdAt
           FROM publication_job_events e
           JOIN publication_jobs j ON j.id=e.publication_job_id AND j.organization_id=e.organization_id
           WHERE e.organization_id=? AND j.social_account_id=?
             AND datetime(e.created_at)>=datetime('now','-15 minutes')
             AND e.event_type IN (
               'stalled_recovered','auto_retry_scheduled','central_command_expired',
               'start_response_lost_recovered','central_command_orphan_reconciled'
             )
           ORDER BY e.id DESC LIMIT 1`,
        )
        .get(org, row.id) as { jobId: number; createdAt: string } | undefined)
    : undefined

  const fbReason = livePresence?.facebookReason || ''
  let authState:
    | 'ok'
    | 'extension_auth_required'
    | 'facebook_auth_required'
    | 'security_checkpoint'
    | 'unconfirmed' = 'unconfirmed'
  if (sync.localPause === 'authentication_required' || observed?.state === 'session_check')
    authState = 'extension_auth_required'
  else if (fbReason === 'facebook_checkpoint_required') authState = 'security_checkpoint'
  else if (
    fbReason === 'facebook_auth_required' ||
    sync.localPause === 'facebook_not_ready' ||
    observed?.state === 'facebook_check'
  )
    authState = 'facebook_auth_required'
  else if (livePresence?.facebookReady === true) authState = 'ok'

  let executionState:
    | 'idle'
    | 'command_issued'
    | 'command_acknowledged'
    | 'filling'
    | 'awaiting_confirmation'
    | 'error' = 'idle'
  if (currentJobRow?.status === 'filling' || activeCommand?.deliveryState === 'started')
    executionState = 'filling'
  else if (activeCommand?.deliveryState === 'acknowledged') executionState = 'command_acknowledged'
  else if (activeCommand) executionState = 'command_issued'
  else if (currentJobRow?.status === 'awaiting_confirmation')
    executionState = 'awaiting_confirmation'
  else if (lastFailureRow && !pendingCountRow.count) executionState = 'error'

  let availability:
    | 'available'
    | 'offline'
    | 'server_paused'
    | 'local_paused'
    | 'busy'
    | 'review_blocked'
    | 'auth_required'
    | 'security_check' = 'available'
  let blockReason: string | null = null
  let nextPlannedAction: string

  const blockingReviewJobsCount = Math.max(0, (observed?.reviewJobs ?? 0) - isolatedJobsCount)
  if (!row.browserProfile?.trim()) {
    availability = 'offline'
    blockReason = 'Perfil sem associação com diretório Brave.'
    nextPlannedAction = 'Associar perfil do Brave em Equipe e contas'
  } else if (row.ownerActive !== 1) {
    availability = 'offline'
    blockReason = 'Usuário responsável por este perfil está inativo.'
    nextPlannedAction = 'Reativar ou reatribuir responsável do perfil'
  } else if (row.automationPaused) {
    availability = 'server_paused'
    blockReason = row.automationPauseReason || 'Automação pausada no servidor.'
    nextPlannedAction = 'Revisar pausa no servidor antes de retomar'
  } else if (authState === 'security_checkpoint') {
    availability = 'security_check'
    blockReason = 'Verificação de segurança externa pendente no Facebook.'
    nextPlannedAction = 'Concluir verificação na aba aberta do Brave'
  } else if (authState === 'extension_auth_required' || authState === 'facebook_auth_required') {
    availability = 'auth_required'
    blockReason =
      authState === 'extension_auth_required'
        ? 'Sessão da extensão expirada ou revogada.'
        : 'Login ou formulário do Facebook indisponível.'
    nextPlannedAction = 'Reautenticar perfil no Brave'
  } else if (currentJobRow?.status === 'awaiting_confirmation' || blockingReviewJobsCount > 0) {
    availability = 'review_blocked'
    blockReason = currentJobRow
      ? `Trabalho #${currentJobRow.id} aguardando revisão/confirmação.`
      : 'Há trabalho aguardando revisão neste perfil.'
    nextPlannedAction = 'Revisar resultado em Publicações'
  } else if (currentJobRow?.status === 'filling' || activeCommand) {
    availability = 'busy'
    nextPlannedAction = currentJobRow
      ? `Executando trabalho #${currentJobRow.id}`
      : `Executando comando do trabalho #${activeCommand!.jobId}`
  } else if (!extensionConnected) {
    availability = 'offline'
    blockReason = 'Extensão sem comunicação recente (> 5 min).'
    nextPlannedAction = 'Abrir perfil no Brave ou aguardar reconexão'
  } else if (sync.localPause && sync.localPause !== 'none') {
    availability = 'local_paused'
    blockReason = `Pausa local ativa (${sync.localPause}).`
    nextPlannedAction =
      sync.localPause === 'operator_pause'
        ? 'Solicitar retomada voluntária no painel'
        : 'Revisar pausa local na extensão'
  } else if (p.centralManaged === 1 && p.enabled !== 1) {
    blockReason = 'Autorização global da Central desligada.'
    nextPlannedAction = 'Ligar autorização global para liberar despacho'
  } else if (p.centralManaged === 1 && row.mode === 'disabled') {
    blockReason = 'Perfil desativado na Central de Autonomia.'
    nextPlannedAction = 'Alterar modo para manual, supervisionado ou full'
  } else if (p.centralManaged === 1 && row.mode === 'manual') {
    nextPlannedAction = pendingCountRow.count
      ? `Pronto para disparo manual (${pendingCountRow.count} na fila)`
      : 'Modo manual sem trabalhos pendentes'
  } else if (capacity.blockedByDailyLimit) {
    blockReason = `Limite diário atingido (${capacity.used}/${capacity.dailyLimit}).`
    nextPlannedAction = 'Aguardar virada do limite diário'
  } else if (capacity.retryAfterSeconds > 0) {
    blockReason = `Intervalo operacional ativo (${Math.ceil(capacity.retryAfterSeconds / 60)} min).`
    nextPlannedAction = capacity.nextAllowedAt
      ? `Próxima liberação em ${capacity.nextAllowedAt}`
      : 'Aguardar intervalo operacional'
  } else if (recoveringRetryRow) {
    nextPlannedAction = `Em recuperação (backoff até ${recoveringRetryRow.scheduledAt} para trabalho #${recoveringRetryRow.jobId})`
  } else if (pendingCountRow.count > 0) {
    nextPlannedAction = pendingCountRow.nextScheduledAt
      ? `Próximo agendamento em ${pendingCountRow.nextScheduledAt}`
      : `Despacho imediato disponível (${pendingCountRow.count} na fila)`
  } else {
    nextPlannedAction = 'Fila vazia; aguardando novos veículos prontos'
  }
  if (!blockReason && lastDecision?.decision.startsWith('blocked_')) {
    blockReason = lastDecision.reason
  }
  if (
    row.automationPaused &&
    pauseOrigin === 'selector_circuit_breaker' &&
    recovery.lastValidation?.status === 'failed' &&
    ['audience_availability', 'audience_identity'].includes(
      recovery.lastValidation.failureDomain || '',
    ) &&
    recovery.lastValidation.failureReason
  ) {
    blockReason = recovery.lastValidation.failureReason
  }

  // Distinct evidence-backed operational diagnostics (never inferred solely from desired config).
  const authConfirmed = extensionConnected && authState === 'ok'
  const profileExecuting =
    executionState === 'filling' ||
    executionState === 'command_issued' ||
    executionState === 'command_acknowledged'
  const profileAvailable =
    Boolean(row.browserProfile?.trim()) &&
    row.platform === 'facebook' &&
    row.ownerActive === 1 &&
    extensionConnected &&
    !row.automationPaused &&
    (!sync.localPause || sync.localPause === 'none') &&
    authState !== 'extension_auth_required' &&
    authState !== 'facebook_auth_required' &&
    authState !== 'security_checkpoint' &&
    currentJobRow?.status !== 'awaiting_confirmation' &&
    blockingReviewJobsCount === 0
  const profileAuthorized =
    p.centralManaged === 1 && p.enabled === 1 && ['manual', 'supervised', 'full'].includes(row.mode)
  const profileBlocked =
    !profileExecuting &&
    (blockReason !== null ||
      availability === 'server_paused' ||
      availability === 'local_paused' ||
      availability === 'review_blocked' ||
      availability === 'auth_required' ||
      availability === 'security_check')
  const profileRecovering =
    !profileExecuting &&
    !profileBlocked &&
    Boolean(recoveringRetryRow || (recentRecoveryEvent && extensionConnected))
  const profileEligibleForExecution =
    profileAvailable &&
    profileAuthorized &&
    sync.protocol === 3 &&
    sync.state === 'received' &&
    !profileExecuting &&
    !profileBlocked &&
    !capacity.blockedByDailyLimit &&
    capacity.retryAfterSeconds === 0
  const operationalState:
    'executing' | 'blocked' | 'recovering' | 'eligible' | 'available_standby' | 'offline' =
    profileExecuting
      ? 'executing'
      : profileBlocked
        ? 'blocked'
        : profileRecovering
          ? 'recovering'
          : profileEligibleForExecution
            ? 'eligible'
            : profileAvailable
              ? 'available_standby'
              : 'offline'

  const exactBlockCode = (() => {
    if (!row.browserProfile?.trim()) return 'blocked_missing_browser_profile'
    if (row.ownerActive !== 1) return 'blocked_inactive_owner'
    if (row.automationPaused) {
      if (
        isSelectorCircuitBreakerPause({
          paused: row.automationPaused,
          pauseSource: row.automationPauseSource,
          pauseReason: row.automationPauseReason,
        })
      ) {
        if (recovery.state === 'outdated_extension') return 'blocked_extension_outdated'
        return 'blocked_selector_circuit_breaker'
      }
      return 'blocked_manual_pause'
    }
    if (authState === 'security_checkpoint') return 'blocked_security_checkpoint'
    if (authState === 'extension_auth_required') return 'blocked_extension_auth'
    if (authState === 'facebook_auth_required') return 'blocked_facebook_auth'
    if (currentJobRow?.status === 'awaiting_confirmation' || blockingReviewJobsCount > 0) {
      if (currentJobReconciliation?.classification === 'publication_uncertain')
        return 'blocked_uncertain_publication'
      if (currentJobReconciliation?.classification === 'platform_restriction')
        return 'blocked_platform_restriction'
      if (recovery.state === 'outdated_extension') return 'blocked_extension_outdated'
      if (
        currentJobReconciliation?.classification === 'audience_failure' ||
        currentJobReconciliation?.classification === 'pre_publish_fill_failure' ||
        currentJobReconciliation?.classification === 'selector_or_form_failure'
      )
        return 'blocked_pre_publish_review'
      return 'blocked_unresolved_work'
    }
    if (!extensionConnected) return 'blocked_offline'
    if (sync.localPause && sync.localPause !== 'none') return `blocked_local_${sync.localPause}`
    if (p.centralManaged === 1 && p.enabled !== 1) return 'blocked_policy_disabled'
    if (p.centralManaged === 1 && row.mode === 'disabled') return 'blocked_profile_disabled'
    if (capacity.blockedByDailyLimit) return 'blocked_daily_limit'
    if (capacity.retryAfterSeconds > 0) return 'blocked_interval'
    return null
  })()

  const nextEligibleAt =
    recovery.nextEligibleAt ??
    recoveringRetryRow?.scheduledAt ??
    capacity.nextAllowedAt ??
    pendingCountRow.nextScheduledAt ??
    null

  return {
    executor: {
      availability,
      operationalState,
      extensionConnected,
      authConfirmed,
      profileAvailable,
      profileAuthorized,
      profileEligibleForExecution,
      profileExecuting,
      profileBlocked,
      profileRecovering,
      recoveringJobId: recoveringRetryRow?.jobId ?? recentRecoveryEvent?.jobId ?? null,
      recoveryUntil: recoveringRetryRow?.scheduledAt ?? null,
      lastSeenAt: row.lastSeenAt,
      protocolVersion: sync.protocol,
      protocolCompatible: sync.protocol === 3,
      loadedExtensionVersion,
      loadedSelectorVersion,
      compiledExtensionVersion,
      compiledSelectorVersion,
      loadedBuild,
      expectedBuild,
      buildStatus,
      pauseOrigin,
      isolatedJobsCount,
      selectorVersionOutdated: recovery.selectorVersionOutdated || buildStatus === 'stale',
      exactBlockCode,
      nextEligibleAt,
      recovery,
      authState,
      executionState,
      currentJob: currentJobRow
        ? {
            id: currentJobRow.id,
            vehicleTitle: currentJobRow.vehicleTitle,
            status: currentJobRow.status,
            startedAt: currentJobRow.startedAt,
            elapsedSeconds: currentJobElapsedSeconds,
            stage: currentJobRow.executionStage || null,
            stageUpdatedAt: currentJobRow.executionStageUpdatedAt || null,
            lastHeartbeatAt: currentJobRow.lastHeartbeatAt || null,
            selectorConfigVersion: currentJobRow.selectorConfigVersion || null,
            recoveryState: currentJobRow.recoveryState || null,
            reconciliationClassification: currentJobReconciliation?.classification ?? null,
            reconciliationReason: currentJobReconciliation?.reason ?? null,
            publicationMayExist: currentJobReconciliation?.publicationMayExist ?? false,
            missingFields: currentJobReconciliation?.missingFields ?? [],
            evidence: currentJobReconciliation?.evidence ?? null,
            commandUid: activeCommand?.commandUid ?? null,
          }
        : null,
      queue: {
        pendingCount: pendingCountRow.count,
        nextScheduledAt: pendingCountRow.nextScheduledAt,
        used: capacity.used,
        dailyLimit: capacity.dailyLimit,
        remaining: Math.max(0, capacity.dailyLimit - capacity.used),
        retryAfterSeconds: capacity.retryAfterSeconds,
        nextAllowedAt: capacity.nextAllowedAt,
      },
      lastFailure: lastFailureRow ?? null,
      nextPlannedAction,
      blockReason,
    },
    pendingJobs,
  }
}

export function autonomyPolicyReport(db: DatabaseSync, org: number) {
  const now = Date.now()
  const p = policy(db, org)
  const rows = db.prepare(profileSelect(db) + ' ORDER BY a.id LIMIT 251').all(org) as Profile[]
  const observed = new Map(
    profileSupervisionReport(db, org, now).profiles.map((row) => [row.id, row]),
  )
  const existing = db
    .prepare(
      `SELECT autopilot_enabled autopilotEnabled,auto_advance autoAdvance,
    auto_publish autoPublish,require_confirmation requireConfirmation FROM organization_settings WHERE organization_id=?`,
    )
    .get(org)

  const profiles = rows.slice(0, 250).map((row) => {
    const application = reportedApplication(db, org, row.id, p.revision, now)
    const sync = stagedSynchronization(db, org, row.id, p.revision, now)
    const obs = observed.get(row.id) ?? null
    const activeCommand = activeCommandForAccount(db, org, row.id)
    const lastDecision = latestDecisionForAccount(db, org, row.id)
    const diag = profileExecutorDiagnostics(
      db,
      org,
      p,
      row,
      sync,
      obs,
      activeCommand,
      lastDecision,
      now,
    )
    const policySync = {
      sentRevision: p.revision,
      receivedRevision: sync.receivedRevision,
      appliedRevision: application?.revision ?? null,
      state:
        application?.revision === p.revision
          ? ('applied' as const)
          : sync.state === 'received'
            ? ('received_not_applied' as const)
            : sync.state === 'awaiting_revision'
              ? ('sent_awaiting_receipt' as const)
              : ('not_reported' as const),
    }
    return {
      ...viewProfile(row, Boolean(p.enabled)),
      observed: obs,
      synchronization: {
        ...sync,
        applied: application !== null,
      },
      policySync,
      application,
      acknowledgedRevision: application?.revision ?? null,
      pauseRelease: pauseReleaseStatus(db, org, row.id, p.revision, now),
      activeCommand,
      lastDecision,
      executor: diag.executor,
      pendingJobs: diag.pendingJobs,
    }
  })

  const jobCounts = db
    .prepare(
      `SELECT status,COUNT(*) count FROM publication_jobs WHERE organization_id=? GROUP BY status`,
    )
    .all(org) as Array<{ status: string; count: number }>
  const countStatus = (s: string) => jobCounts.find((r) => r.status === s)?.count ?? 0
  const recoveries24h = (
    db
      .prepare(
        `SELECT COUNT(*) count FROM publication_job_events
         WHERE organization_id=? AND datetime(created_at)>=datetime('now','-24 hours')
           AND event_type IN ('stalled_recovered','auto_retry_scheduled','late_publish_confirmed','central_command_expired','start_response_lost_recovered','central_command_orphan_reconciled','reassigned')`,
      )
      .get(org) as { count: number }
  ).count
  let openConflictsCount: number
  try {
    openConflictsCount = (
      db
        .prepare(
          `SELECT COUNT(*) count FROM publication_result_conflicts
           WHERE organization_id=? AND resolved_at IS NULL`,
        )
        .get(org) as { count: number }
    ).count
  } catch {
    openConflictsCount = 0
  }
  let alerts24h: number
  try {
    alerts24h = (
      db
        .prepare(
          `SELECT COUNT(*) count FROM operational_incidents
           WHERE organization_id=? AND status='open'`,
        )
        .get(org) as { count: number }
    ).count
  } catch {
    alerts24h = 0
  }
  const history = listCentralOrchestratorHistory(db, org, 15)
  const modesCount = { disabled: 0, manual: 0, supervised: 0, full: 0 }
  for (const profile of profiles) modesCount[profile.desiredMode]++

  const expectedBuild = getExpectedExtensionBuildIdentity()
  const extensionSync = verifyExtensionDistributionSync()
  return {
    ...common(p),
    serverCommit: getServerBuildCommit(),
    expectedBuild,
    extensionSync,
    truncated: rows.length > 250,
    existingAutomation: existing ?? null,
    activationReadiness: managementReadiness(db, org, p, rows),
    summary: {
      onlineProfiles: profiles.filter((x) => x.executor.extensionConnected).length,
      offlineProfiles: profiles.filter((x) => !x.executor.extensionConnected).length,
      compatibleProfiles: profiles.filter((x) => x.executor.protocolCompatible).length,
      pendingJobsCount: countStatus('pending'),
      activeJobsCount: countStatus('filling'),
      reviewJobsCount: countStatus('awaiting_confirmation'),
      errorJobsCount: countStatus('error'),
      recoveries24h,
      openConflictsCount,
      alerts24h,
      modesCount,
    },
    recentDecisions: history.decisions.slice(0, 15),
    recentRecoveries: history.recoveries.slice(0, 10),
    profiles,
  }
}
export function autonomyProfilePolicy(db: DatabaseSync, org: number, accountId: number) {
  const row = db.prepare(profileSelect(db) + ' AND a.id=?').get(org, accountId) as
    Profile | undefined
  if (!row) throw new AutonomyPolicyError(404, 'Perfil não encontrado.')
  const p = policy(db, org)
  return { ...common(p), profile: viewProfile(row, Boolean(p.enabled)) }
}
// A one-way cutover deliberately starts stopped. A separate PATCH is required
// to authorize consumption. Compatibility reports are advisory, not proof of
// session validity. Offline or legacy profiles remain fenced by the server.
export function activateCentralManagement(
  db: DatabaseSync,
  org: number,
  actor: number,
  raw: unknown,
  authorize: () => boolean,
) {
  const body = object(raw)
  if (
    Object.keys(body).length !== 2 ||
    body.confirm !== 'activate_managed_stopped' ||
    typeof body.expectedRevision !== 'number' ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 0
  )
    return invalid()
  db.exec('BEGIN IMMEDIATE')
  try {
    if (
      !authorize() ||
      !db
        .prepare(
          "SELECT id FROM users WHERE id=? AND organization_id=? AND active=1 AND role='admin'",
        )
        .get(actor, org)
    )
      throw new AutonomyPolicyError(
        403,
        'Somente administradores ativos desta organização podem ativar o controle central.',
      )
    const before = policy(db, org)
    if (before.revision !== body.expectedRevision)
      throw new AutonomyPolicyError(409, 'Configuração alterada. Consulte a revisão atual.')
    if (before.centralManaged)
      throw new AutonomyPolicyError(
        409,
        'Controle central já ativado; não é possível retornar ao modo legado.',
      )
    const inventory = db
      .prepare(profileSelect(db) + ' ORDER BY a.id LIMIT 251')
      .all(org) as Profile[]
    const readiness = managementReadiness(db, org, before, inventory)
    const messages: Record<string, string> = {
      command_state_unavailable:
        'Não foi possível verificar comandos ativos no orquestrador central. Corrija a integridade do banco antes de ativar.',
      legacy_automation_enabled:
        'Desative o piloto recorrente e a publicação automática legada antes da migração.',
      active_work: 'Há execução ou reserva ativa. Aguarde a conclusão e preserve as evidências.',
      inventory_limit: 'Inventário de perfis excede o limite de migração.',
      compatible_extension_required:
        'Nenhum perfil informou compatibilidade recente com a revisão atual. Atualize e conecte ao menos uma extensão.',
    }
    if (!readiness.ready)
      throw new AutonomyPolicyError(
        409,
        messages[readiness.blockers[0]] ?? 'Migração indisponível.',
      )
    // Retain chosen modes, but start globally disabled. Migration trigger
    // increments the revision once; no other flags, jobs or evidence change.
    db.prepare(
      'UPDATE autonomy_policies SET enabled=0,central_managed=1 WHERE organization_id=?',
    ).run(org)
    const after = policy(db, org)
    db.prepare(
      `INSERT INTO autonomy_policy_audit(organization_id,actor_user_id,revision,before_enabled,after_enabled,changes)
      VALUES(?,?,?,?,?,?)`,
    ).run(
      org,
      actor,
      after.revision,
      before.enabled,
      0,
      JSON.stringify([
        { kind: 'management_activated', before: 'staged_only', after: 'managed_guard' },
      ]),
    )
    const report = autonomyPolicyReport(db, org)
    db.exec('COMMIT')
    return { ...report, changed: true }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function requestVoluntaryPauseRelease(
  db: DatabaseSync,
  org: number,
  actor: number,
  actorSessionId: string | undefined,
  raw: unknown,
  authorize: () => boolean,
) {
  const body = object(raw)
  if (
    Object.keys(body).length !== 3 ||
    body.confirm !== 'release_voluntary_pauses' ||
    typeof body.expectedRevision !== 'number' ||
    !Number.isSafeInteger(body.expectedRevision) ||
    body.expectedRevision < 0 ||
    !Array.isArray(body.profiles) ||
    body.profiles.length < 1 ||
    body.profiles.length > 250
  )
    return invalid()
  const ids = new Set<number>()
  const requested = body.profiles.map((value) => {
    const row = object(value)
    if (
      Object.keys(row).length !== 2 ||
      !validId(row.accountId) ||
      ids.has(row.accountId) ||
      typeof row.pauseId !== 'string' ||
      !/^[a-zA-Z0-9_-]{12,100}$/.test(row.pauseId)
    )
      return invalid()
    ids.add(row.accountId)
    return { accountId: row.accountId, pauseId: row.pauseId }
  })
  db.exec('BEGIN IMMEDIATE')
  let commands: Parameters<typeof queuePauseRelease>[2][]
  try {
    if (
      !actorSessionId ||
      !authorize() ||
      !db
        .prepare(
          "SELECT id FROM users WHERE id=? AND organization_id=? AND active=1 AND role='admin'",
        )
        .get(actor, org)
    )
      throw new AutonomyPolicyError(
        403,
        'Somente administradores ativos podem solicitar a retomada.',
      )
    const before = policy(db, org)
    if (
      before.revision !== body.expectedRevision ||
      before.centralManaged !== 1 ||
      before.enabled !== 1
    )
      throw new AutonomyPolicyError(409, 'Política alterada ou consumo central desautorizado.')
    const now = Date.now()
    commands = requested.map((item) => {
      const offer = currentPauseOffer(db, org, item.accountId, before.revision, now)
      if (
        !offer ||
        offer.pauseId !== item.pauseId ||
        !pauseReleaseStatus(db, org, item.accountId, before.revision, now).eligible
      )
        throw new AutonomyPolicyError(
          409,
          'Pausa voluntária não confirmada, alterada ou bloqueada. Atualize e revise os perfis.',
        )
      return {
        ...offer,
        accountId: item.accountId,
        actorId: actor,
        actorSessionId,
        revision: before.revision + 1,
        expiresAt: now + 180000,
      }
    })
    db.prepare(
      'UPDATE autonomy_policies SET revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?',
    ).run(org)
    db.prepare(
      `INSERT INTO autonomy_policy_audit(organization_id,actor_user_id,revision,before_enabled,after_enabled,changes)
      VALUES(?,?,?,?,?,?)`,
    ).run(
      org,
      actor,
      before.revision + 1,
      before.enabled,
      before.enabled,
      JSON.stringify(
        requested.map((item) => ({
          kind: 'voluntary_pause_release_requested',
          accountId: item.accountId,
        })),
      ),
    )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  for (const command of commands) queuePauseRelease(db, org, command)
  return { ...autonomyPolicyReport(db, org), changed: true }
}

export function autonomyAudit(db: DatabaseSync, org: number) {
  const rows = db
    .prepare(
      `SELECT id,actor_user_id actorUserId,revision,before_enabled beforeEnabled,
    after_enabled afterEnabled,changes,created_at createdAt
    FROM autonomy_policy_audit WHERE organization_id=? ORDER BY id DESC LIMIT 50`,
    )
    .all(org)
  return { events: rows.map((row) => ({ ...row, changes: JSON.parse(String(row.changes)) })) }
}
export function updateAutonomyPolicy(
  db: DatabaseSync,
  org: number,
  actor: number,
  raw: unknown,
  authorize: () => boolean,
) {
  const patch = parseAutonomyPatch(raw)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (
      !authorize() ||
      !db
        .prepare(
          "SELECT id FROM users WHERE id=? AND organization_id=? AND active=1 AND role='admin'",
        )
        .get(actor, org)
    )
      throw new AutonomyPolicyError(
        403,
        'Somente administradores ativos desta organização podem alterar a política.',
      )
    const before = policy(db, org)
    if (before.revision !== patch.expectedRevision)
      throw new AutonomyPolicyError(
        409,
        'Configuração alterada. Consulte a revisão atual antes de salvar.',
      )
    const enabled = patch.enabled === undefined ? before.enabled : Number(patch.enabled)
    const changes: { accountId: number; before: Mode; after: Mode }[] = []
    // A foreign or missing ID rolls back the entire transaction, including previous batch items.
    for (const item of patch.profiles) {
      const row = db.prepare(profileSelect(db) + ' AND a.id=?').get(org, item.accountId) as
        Profile | undefined
      if (!row || row.platform !== 'facebook')
        throw new AutonomyPolicyError(404, 'Perfil não encontrado nesta organização.')
      if (item.mode !== 'disabled' && !row.browserProfile?.trim())
        throw new AutonomyPolicyError(409, 'Perfil sem associação Brave válida.')
      if (row.mode === item.mode) continue
      if (item.mode === 'disabled')
        db.prepare(
          'DELETE FROM autonomy_profile_policies WHERE organization_id=? AND account_id=?',
        ).run(org, row.id)
      else
        db.prepare(
          `INSERT INTO autonomy_profile_policies(account_id,organization_id,owner_user_id,browser_profile,mode)
        VALUES(?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET organization_id=excluded.organization_id,
        owner_user_id=excluded.owner_user_id,browser_profile=excluded.browser_profile,mode=excluded.mode,updated_at=CURRENT_TIMESTAMP`,
        ).run(row.id, org, row.ownerId, row.browserProfile!, item.mode)
      changes.push({ accountId: row.id, before: row.mode, after: item.mode })
    }
    const changed = enabled !== before.enabled || changes.length > 0
    if (changed) {
      db.prepare(
        'UPDATE autonomy_policies SET enabled=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?',
      ).run(enabled, org)
      db.prepare(
        `INSERT INTO autonomy_policy_audit(organization_id,actor_user_id,revision,before_enabled,after_enabled,changes)
        VALUES(?,?,?,?,?,?)`,
      ).run(org, actor, before.revision + 1, before.enabled, enabled, JSON.stringify(changes))
    }
    const report = autonomyPolicyReport(db, org)
    db.exec('COMMIT')
    return { ...report, changed }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
