import type { DatabaseSync } from 'node:sqlite'
import { WORKFLOW_VERSION, executionVersion } from './publication-workflow.ts'
import { readLiveExecutorPresence } from './autonomy-sync.ts'
import { openResultConflict } from './result-conflicts.ts'
import { activeListingEvidence } from './publication-ledger.ts'
import { parseSqliteTimestamp } from './profile-capacity.ts'
import { isSelectorCircuitBreakerPause } from './selector-health.ts'
import {
  classifyJobReconciliation,
  competingVehicleExecution,
  fullHistoryPublicationMayExist,
  vehicleRecoveryConflict,
} from './execution-reconciliation.ts'

export function hasConflictingListing(
  db: DatabaseSync,
  org: number,
  vehicleId: number,
  jobId: number,
  accountId: number,
) {
  let authorizedMultiProfileCampaign: boolean
  try {
    authorizedMultiProfileCampaign = Boolean(
      db
        .prepare(
          `SELECT 1 ok FROM campaign_jobs
           WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
             AND disposition IN ('created','expedited')
           LIMIT 1`,
        )
        .get(org, jobId, accountId),
    )
  } catch {
    authorizedMultiProfileCampaign = false
  }
  return Boolean(
    activeListingEvidence(
      db,
      org,
      vehicleId,
      jobId,
      authorizedMultiProfileCampaign ? accountId : undefined,
    ),
  )
}

export type AutonomyMode = 'disabled' | 'manual' | 'supervised' | 'full'
export type ActiveAutonomyMode = 'manual' | 'supervised' | 'full'
export type CommandPurpose = 'publish' | 'draft_validation'

export type GuardResult =
  | { managed: false; allowed: true }
  | {
      managed: true
      allowed: true
      revision: number
      mode: ActiveAutonomyMode
      autoPublish: boolean
      commandUid: string
      triggerSource: 'orchestrator' | 'manual_operator'
      commandPurpose: CommandPurpose
    }
  | { managed: true; allowed: false; reason: string }

export type PublishGuardResult =
  | { managed: false; allowed: true }
  | { managed: true; allowed: true; revision: number; mode: 'full'; commandUid: string }
  | { managed: true; allowed: false; reason: string }

type Policy = { centralManaged: number; enabled: number; revision: number }

function hasAutonomyPoliciesTable(db: DatabaseSync): boolean {
  try {
    return Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomy_policies'")
        .get(),
    )
  } catch {
    return false
  }
}

export function centralManaged(db: DatabaseSync, org: number) {
  const row = db
    .prepare('SELECT central_managed centralManaged FROM autonomy_policies WHERE organization_id=?')
    .get(org) as { centralManaged: number } | undefined
  // Missing policy is unexpected, not a permission to fall back.
  return row?.centralManaged !== 0
}

/** Checks central management only when the schema includes autonomy_policies (safe for minimal unit fixtures). */
export function centralManagedIfConfigured(db: DatabaseSync, org: number) {
  if (!hasAutonomyPoliciesTable(db)) return false
  return centralManaged(db, org)
}

/** Unified scheduler eligibility across legacy and central-managed organizations. */
export function centralAutomationActive(db: DatabaseSync, org: number): boolean {
  if (hasAutonomyPoliciesTable(db)) {
    const policy = db
      .prepare(
        'SELECT central_managed centralManaged,enabled FROM autonomy_policies WHERE organization_id=?',
      )
      .get(org) as { centralManaged: number; enabled: number } | undefined
    if (policy?.centralManaged === 1) {
      if (policy.enabled !== 1) return false
      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM autonomy_profile_policies ap
             JOIN social_accounts a ON a.id=ap.account_id AND a.organization_id=ap.organization_id
               AND a.user_id=ap.owner_user_id AND a.browser_profile=ap.browser_profile
             JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id AND u.active=1
             WHERE ap.organization_id=? AND ap.mode IN ('supervised','full')
               AND a.platform='facebook' AND COALESCE(a.automation_paused,0)=0
             LIMIT 1`,
          )
          .get(org),
      )
    }
  }
  const settings = db
    .prepare('SELECT autopilot_enabled enabled FROM organization_settings WHERE organization_id=?')
    .get(org) as { enabled: number } | undefined
  return settings?.enabled === 1
}

export function centralProfileEligibleForRouting(
  db: DatabaseSync,
  org: number,
  accountId: number,
  now = Date.now(),
): { eligible: boolean; mode: AutonomyMode; reason: string } {
  const policy = db
    .prepare(
      'SELECT central_managed centralManaged,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (!policy || policy.centralManaged !== 1)
    return { eligible: false, mode: 'disabled', reason: 'not_managed' }
  if (policy.enabled !== 1 && !hasUnmeteredImmediateCampaignJob(db, org, accountId))
    return { eligible: false, mode: 'disabled', reason: 'central_disabled' }
  const account = db
    .prepare(
      `SELECT a.automation_paused paused,a.status,a.platform,a.browser_profile profile,
       COALESCE(ap.mode,'disabled') mode,u.active ownerActive
       FROM social_accounts a
       JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
       LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
         AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
       WHERE a.id=? AND a.organization_id=?`,
    )
    .get(accountId, org) as
    | {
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
  ) {
    return { eligible: false, mode: account?.mode || 'disabled', reason: 'profile_unavailable' }
  }
  if (!['supervised', 'full'].includes(account.mode))
    return { eligible: false, mode: account.mode, reason: 'profile_mode_not_automatic' }
  const presence = readLiveExecutorPresence(db, org, accountId, now)
  if (!presence || presence.protocol < 3)
    return { eligible: false, mode: account.mode, reason: 'executor_incompatible_or_offline' }
  if (presence.localPause !== 'none')
    return { eligible: false, mode: account.mode, reason: 'executor_local_pause' }
  return { eligible: true, mode: account.mode, reason: 'ok' }
}

/** Explicit admin launches through “Publicar veículos disponíveis agora” get a
 * campaign-scoped authorization. It applies only to new immediate campaigns,
 * only while their linked jobs are unresolved, and never to scheduled/API work.
 * Missing campaign schema fails closed for legacy/minimal test databases.
 */
export function hasUnmeteredImmediateCampaignJob(
  db: DatabaseSync,
  org: number,
  accountId: number | undefined,
  jobId?: number,
): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 ok
         FROM campaign_jobs cj
         JOIN campaigns c ON c.id=cj.campaign_id AND c.organization_id=cj.organization_id
         JOIN publication_jobs j ON j.id=cj.publication_job_id AND j.organization_id=cj.organization_id
         WHERE cj.organization_id=? AND (? IS NULL OR cj.social_account_id=?)
           AND c.trigger_source='immediate_publish' AND c.unmetered_immediate=1
           AND c.status IN ('active','partial') AND cj.disposition IN ('created','expedited')
           AND j.paused=0 AND j.extension_visible=1
           AND j.status IN ('pending','filling','awaiting_confirmation')
           AND (? IS NULL OR j.id=?)
           AND (? IS NOT NULL OR j.status='pending')
         LIMIT 1`,
      )
      .get(
        org,
        accountId ?? null,
        accountId ?? null,
        jobId ?? null,
        jobId ?? null,
        jobId ?? null,
      ) as { ok?: number } | undefined
    return row?.ok === 1
  } catch {
    return false
  }
}

/** Server policy is authoritative. In central-managed organizations, extensions
 * cannot self-select jobs via legacy or protocol 2 payloads; a server-issued
 * protocol 3 execution command bound to org, profile, instance, job, revision
 * and reservation token is mandatory. Must run inside BEGIN IMMEDIATE.
 */
export function centralReservationGuard(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
  raw: unknown,
  context?: { instanceId?: string; sessionId?: string; now?: number },
): GuardResult {
  const p = db
    .prepare(
      'SELECT central_managed centralManaged,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (p?.centralManaged === 0)
    return raw === undefined
      ? { managed: false, allowed: true }
      : { managed: true, allowed: false, reason: 'managed_policy_unavailable' }
  const deny = (reason: string): GuardResult => ({ managed: true, allowed: false, reason })
  if (
    !p ||
    p.centralManaged !== 1 ||
    (p.enabled !== 1 && !hasUnmeteredImmediateCampaignJob(db, org, accountId, jobId))
  )
    return deny('central_disabled')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny('protocol_required')
  const input = raw as Record<string, unknown>
  if (input.protocol !== 3) return deny('protocol_upgrade_required')
  if (
    Object.keys(input).some(
      (k) => !['protocol', 'revision', 'commandUid', 'reservationToken'].includes(k),
    ) ||
    typeof input.revision !== 'number' ||
    !Number.isSafeInteger(input.revision) ||
    input.revision !== p.revision ||
    typeof input.commandUid !== 'string' ||
    !/^[a-zA-Z0-9_-]{12,120}$/.test(input.commandUid) ||
    typeof input.reservationToken !== 'string' ||
    !/^[a-f0-9]{24,128}$/.test(input.reservationToken)
  )
    return deny('command_invalid')

  const command = db
    .prepare(
      `SELECT command_uid commandUid,authorized_instance_id instanceId,authorized_session_id sessionId,
       authorized_user_id userId,policy_revision policyRevision,autonomy_mode autonomyMode,
       auto_publish autoPublish,trigger_source triggerSource,reservation_token reservationToken,
       delivery_state deliveryState,expires_at expiresAt,
       COALESCE(command_purpose,'publish') commandPurpose
       FROM central_execution_commands
       WHERE command_uid=? AND organization_id=? AND social_account_id=? AND publication_job_id=?`,
    )
    .get(input.commandUid, org, accountId, jobId) as
    | {
        commandUid: string
        instanceId: string
        sessionId: string
        userId: number
        policyRevision: number
        autonomyMode: ActiveAutonomyMode
        autoPublish: number
        triggerSource: 'orchestrator' | 'manual_operator'
        reservationToken: string
        deliveryState: string
        expiresAt: string
        commandPurpose: CommandPurpose
      }
    | undefined

  if (!command || command.reservationToken !== input.reservationToken)
    return deny('command_invalid')
  if (command.policyRevision !== p.revision) return deny('revision_required')
  if (!['issued', 'delivered', 'acknowledged'].includes(command.deliveryState))
    return deny('command_not_active')
  const now = context?.now ?? Date.now()
  const expiresAtMs = parseSqliteTimestamp(command.expiresAt)
  if (expiresAtMs === null || expiresAtMs <= now) return deny('command_expired')
  if (!context?.instanceId || command.instanceId !== context.instanceId)
    return deny('instance_mismatch')
  if (!context?.sessionId || command.sessionId !== context.sessionId)
    return deny('session_mismatch')
  const sessionActive = db
    .prepare(
      `SELECT 1 ok FROM auth_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.id=? AND s.organization_id=? AND s.user_id=?
         AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
         AND u.organization_id=? AND u.active=1`,
    )
    .get(command.sessionId, org, command.userId, org) as { ok?: number } | undefined
  if (sessionActive?.ok !== 1) return deny('session_invalid')

  const isDraftValidation = command.commandPurpose === 'draft_validation'
  if (isDraftValidation && command.autoPublish !== 0) return deny('draft_validation_no_publish')

  const account = db
    .prepare(
      `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
       a.automation_pause_reason pauseReason,a.status,a.platform,a.browser_profile profile,
       ap.mode,u.active ownerActive
       FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
       LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
         AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
       WHERE a.id=? AND a.organization_id=?`,
    )
    .get(accountId, org) as
    | {
        paused: number
        pauseSource: string | null
        pauseReason: string | null
        status: string
        platform: string
        profile: string | null
        mode: AutonomyMode | null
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
    account.status !== 'connected'
  )
    return deny('profile_unavailable')
  const currentMode = account.mode ?? 'disabled'
  if (currentMode === 'disabled') return deny('profile_disabled')
  if (currentMode !== command.autonomyMode) return deny('policy_mode_changed')
  if (currentMode === 'manual' && command.triggerSource !== 'manual_operator')
    return deny('manual_trigger_required')
  if (command.triggerSource === 'orchestrator' && !['supervised', 'full'].includes(currentMode))
    return deny('profile_disabled')

  const job = db
    .prepare(
      'SELECT vehicle_id vehicleId,status,paused,extension_visible visible FROM publication_jobs WHERE id=? AND organization_id=? AND social_account_id=?',
    )
    .get(jobId, org, accountId) as
    { vehicleId: number; status: string; paused: number; visible: number } | undefined
  if (job && vehicleRecoveryConflict(db, org, job.vehicleId, jobId, isDraftValidation))
    return deny('same_vehicle_recovery_conflict')
  if (isDraftValidation) {
    if (
      !job ||
      !['pending', 'awaiting_confirmation'].includes(job.status) ||
      job.paused !== 0 ||
      job.visible !== 1
    )
      return deny('pending_only')
    if (fullHistoryPublicationMayExist(db, org, jobId) || openResultConflict(db, org, jobId))
      return deny('publication_uncertain')
    if (job.status === 'awaiting_confirmation') {
      const assessment = classifyJobReconciliation(db, org, jobId)
      if (!assessment?.safeForSelectorRecovery) return deny('unresolved_work')
    }
    const fillingOther = db
      .prepare(
        "SELECT id FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND status='filling' LIMIT 1",
      )
      .get(org, accountId)
    if (fillingOther) return deny('unresolved_work')
    const otherReviews = db
      .prepare(
        "SELECT id FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND status='awaiting_confirmation' AND id<>?",
      )
      .all(org, accountId, jobId) as Array<{ id: number }>
    for (const other of otherReviews) {
      const assessment = classifyJobReconciliation(db, org, other.id)
      if (!assessment || assessment.publicationMayExist || assessment.evidence.openConflict)
        return deny('unresolved_work')
    }
  } else {
    if (!job || job.status !== 'pending' || job.paused !== 0 || job.visible !== 1)
      return deny('pending_only')
    if (fullHistoryPublicationMayExist(db, org, jobId) || openResultConflict(db, org, jobId))
      return deny('publication_uncertain')
    const unresolvedOthers = db
      .prepare(
        `SELECT id, vehicle_id vehicleId, status, COALESCE(recovery_state,'') recoveryState
         FROM publication_jobs
         WHERE organization_id=? AND social_account_id=?
           AND status IN ('filling','awaiting_confirmation')`,
      )
      .all(org, accountId) as Array<{
      id: number
      vehicleId: number
      status: string
      recoveryState: string
    }>
    for (const other of unresolvedOthers) {
      // Active execution always blocks the entire profile.
      if (other.status === 'filling') return deny('unresolved_work')
      if (other.vehicleId === job.vehicleId) return deny('unresolved_work')
      const assessment = classifyJobReconciliation(db, org, other.id)
      // A temporary wait must never be persisted as exhausted. Recheck it inside /start.
      if (
        other.recoveryState !== 'isolated_exhausted' &&
        !(
          assessment?.safeForSelectorRecovery &&
          competingVehicleExecution(db, org, other.vehicleId, other.id)
        )
      ) {
        return deny('unresolved_work')
      }
      if (
        !assessment ||
        assessment.publicationMayExist ||
        assessment.evidence.openConflict ||
        (assessment.classification === 'platform_restriction' && !assessment.evidence.vehicleSold)
      ) {
        return deny('unresolved_work')
      }
    }
  }

  const autoPublish = !isDraftValidation && currentMode === 'full' && command.autoPublish === 1
  return {
    managed: true,
    allowed: true,
    revision: p.revision,
    mode: currentMode,
    autoPublish,
    commandUid: command.commandUid,
    triggerSource: command.triggerSource,
    commandPurpose: isDraftValidation ? 'draft_validation' : 'publish',
  }
}

/** Revalidates full publication authorization immediately before external
 * critical actions (publish-check and publish-started). Binds organization,
 * profile, executor instance, authenticated session, job, command, lease token,
 * tab/document/documentId, live policy revision, vehicle status and conflicts.
 */
export function centralPublishGuard(
  db: DatabaseSync,
  org: number,
  jobId: number,
  context: {
    leaseToken: string
    tabId: number
    document: string
    documentId: string
    commandUid?: string
    instanceId?: string
    policyRevision?: number
    sessionId?: string
  },
): PublishGuardResult {
  const p = db
    .prepare(
      'SELECT central_managed centralManaged,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (p?.centralManaged === 0) return { managed: false, allowed: true }
  const deny = (reason: string): PublishGuardResult => ({ managed: true, allowed: false, reason })
  if (
    !p ||
    p.centralManaged !== 1 ||
    (p.enabled !== 1 && !hasUnmeteredImmediateCampaignJob(db, org, undefined, jobId))
  )
    return deny('central_disabled')

  const job = db
    .prepare(
      `SELECT j.id,j.vehicle_id vehicleId,j.social_account_id accountId,j.status,j.paused,
       j.extension_visible visible,j.lease_token leaseToken,j.lease_owner leaseOwner,
       j.lease_expires_at leaseExpiresAt,j.execution_tab_id tabId,
       j.execution_document document,j.execution_document_id documentId,
       v.status vehicleStatus,v.sold_at soldAt
       FROM publication_jobs j
       JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.id=? AND j.organization_id=?`,
    )
    .get(jobId, org) as
    | {
        id: number
        vehicleId: number
        accountId: number | null
        status: string
        paused: number
        visible: number
        leaseToken: string | null
        leaseOwner: string | null
        leaseExpiresAt: string | null
        tabId: number | null
        document: string | null
        documentId: string | null
        vehicleStatus: string
        soldAt: string | null
      }
    | undefined

  if (!job || job.accountId == null) return deny('job_unavailable')
  if (job.vehicleStatus === 'Vendido' || job.soldAt !== null) return deny('vehicle_sold')
  if (
    job.status !== 'filling' ||
    job.paused !== 0 ||
    job.visible !== 1 ||
    !job.leaseToken ||
    job.leaseToken !== context.leaseToken ||
    Number(job.tabId) !== Number(context.tabId) ||
    String(job.document || '') !== String(context.document || '') ||
    !job.documentId ||
    String(job.documentId) !== String(context.documentId || '') ||
    !job.leaseExpiresAt ||
    Date.parse(job.leaseExpiresAt.replace(' ', 'T') + 'Z') <= Date.now()
  )
    return deny('lease_mismatch')

  const command = db
    .prepare(
      `SELECT command_uid commandUid,authorized_instance_id instanceId,authorized_session_id sessionId,
       authorized_user_id userId,policy_revision policyRevision,autonomy_mode autonomyMode,
       auto_publish autoPublish,COALESCE(command_purpose,'publish') commandPurpose,
       delivery_state deliveryState,expires_at expiresAt,
       execution_tab_id tabId,execution_document document,execution_document_id documentId
       FROM central_execution_commands
       WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
         AND reservation_token=? AND delivery_state='started'`,
    )
    .get(org, jobId, job.accountId, context.leaseToken) as
    | {
        commandUid: string
        instanceId: string
        sessionId: string
        userId: number
        policyRevision: number
        autonomyMode: ActiveAutonomyMode
        autoPublish: number
        commandPurpose: CommandPurpose
        deliveryState: string
        expiresAt: string
        tabId: number | null
        document: string
        documentId: string
      }
    | undefined

  if (!command) return deny('command_required')
  const version = executionVersion(db, org, jobId, command.commandUid)
  if (version !== 0 && version !== WORKFLOW_VERSION) return deny('unsupported_workflow_version')
  // Hard invariant: controlled draft validation commands can NEVER publish.
  if (command.commandPurpose === 'draft_validation') return deny('draft_validation_no_publish')
  // Every Protocol 3 critical identity field is mandatory — missing values must reject.
  if (
    typeof context.commandUid !== 'string' ||
    !context.commandUid.trim() ||
    context.commandUid !== command.commandUid
  )
    return deny('command_mismatch')
  if (
    typeof context.instanceId !== 'string' ||
    !context.instanceId.trim() ||
    context.instanceId !== command.instanceId
  )
    return deny('instance_mismatch')
  if (!job.leaseOwner || job.leaseOwner !== command.instanceId) return deny('instance_mismatch')
  if (
    typeof context.sessionId !== 'string' ||
    !context.sessionId.trim() ||
    context.sessionId !== command.sessionId
  )
    return deny('session_mismatch')
  if (
    command.tabId === null ||
    !Number.isInteger(context.tabId) ||
    Number(command.tabId) !== Number(context.tabId)
  )
    return deny('tab_mismatch')
  if (!command.document || !context.document || command.document !== context.document)
    return deny('document_mismatch')
  if (!command.documentId || !context.documentId || command.documentId !== context.documentId)
    return deny('document_mismatch')
  if (parseSqliteTimestamp(command.expiresAt) === null) return deny('command_expired')

  // Reject immediately if policy revision is missing or changed while filling.
  if (
    typeof context.policyRevision !== 'number' ||
    !Number.isSafeInteger(context.policyRevision) ||
    command.policyRevision !== p.revision ||
    context.policyRevision !== p.revision
  )
    return deny('policy_changed')

  if (command.autonomyMode !== 'full' || command.autoPublish !== 1) return deny('supervised_only')

  const account = db
    .prepare(
      `SELECT a.automation_paused paused,a.status,a.platform,a.browser_profile profile,
       COALESCE(ap.mode,'disabled') mode,u.active ownerActive,
       EXISTS(SELECT 1 FROM auth_sessions s JOIN users su ON su.id=s.user_id
         WHERE s.id=? AND s.organization_id=a.organization_id AND s.user_id=?
         AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
         AND su.organization_id=a.organization_id AND su.active=1) sessionActive
       FROM social_accounts a
       JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
       LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
         AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
       WHERE a.id=? AND a.organization_id=?`,
    )
    .get(command.sessionId, command.userId, job.accountId, org) as
    | {
        paused: number
        status: string
        platform: string
        profile: string | null
        mode: AutonomyMode
        ownerActive: number
        sessionActive: number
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
    return deny('profile_unavailable')
  if (account.sessionActive !== 1) return deny('session_invalid')
  if (account.mode !== 'full') return deny('supervised_only')
  if (openResultConflict(db, org, jobId)) return deny('result_conflict')
  if (vehicleRecoveryConflict(db, org, job.vehicleId, jobId, false))
    return deny('same_vehicle_recovery_conflict')
  if (hasConflictingListing(db, org, job.vehicleId, jobId, job.accountId))
    return deny('duplicate_listing')

  return {
    managed: true,
    allowed: true,
    revision: p.revision,
    mode: 'full',
    commandUid: command.commandUid,
  }
}

export type ExecutionStepGuardResult =
  | { managed: false; allowed: true }
  | { managed: true; allowed: true; commandUid: string; revision: number }
  | { managed: true; allowed: false; reason: string }

/** Strict Protocol 3 validation for in-flight execution steps (bind-document,
 * heartbeat, publish-not-clicked). Missing or mismatched mandatory context
 * fields block the operation in central-managed organizations.
 */
export function centralExecutionStepGuard(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
  step: 'bind_document' | 'heartbeat' | 'publish_not_clicked',
  context: {
    leaseToken: string
    tabId: number
    document: string
    documentId?: string
    commandUid?: string
    instanceId?: string
    policyRevision?: number
    sessionId?: string
  },
): ExecutionStepGuardResult {
  const p = db
    .prepare(
      'SELECT central_managed centralManaged,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (p?.centralManaged === 0) return { managed: false, allowed: true }
  const deny = (reason: string): ExecutionStepGuardResult => ({
    managed: true,
    allowed: false,
    reason,
  })
  if (!p || p.centralManaged !== 1) return deny('central_disabled')
  if (
    step !== 'publish_not_clicked' &&
    p.enabled !== 1 &&
    !hasUnmeteredImmediateCampaignJob(db, org, accountId, jobId)
  )
    return deny('central_disabled')
  if (!context.leaseToken) return deny('lease_mismatch')

  const command = db
    .prepare(
      `SELECT command_uid commandUid,authorized_instance_id instanceId,authorized_session_id sessionId,
       authorized_user_id userId,policy_revision policyRevision,autonomy_mode autonomyMode,
       COALESCE(command_purpose,'publish') commandPurpose,
       delivery_state deliveryState,expires_at expiresAt,execution_tab_id tabId,
       execution_document document,execution_document_id documentId
       FROM central_execution_commands
       WHERE organization_id=? AND publication_job_id=? AND social_account_id=?
         AND reservation_token=? AND delivery_state='started'`,
    )
    .get(org, jobId, accountId, context.leaseToken) as
    | {
        commandUid: string
        instanceId: string
        sessionId: string
        userId: number
        policyRevision: number
        autonomyMode: ActiveAutonomyMode
        commandPurpose: CommandPurpose
        deliveryState: string
        expiresAt: string
        tabId: number | null
        document: string
        documentId: string
      }
    | undefined

  if (!command) return deny('command_required')
  if (
    typeof context.commandUid !== 'string' ||
    !context.commandUid.trim() ||
    context.commandUid !== command.commandUid
  )
    return deny('command_mismatch')
  if (
    typeof context.instanceId !== 'string' ||
    !context.instanceId.trim() ||
    context.instanceId !== command.instanceId
  )
    return deny('instance_mismatch')
  if (
    typeof context.sessionId !== 'string' ||
    !context.sessionId.trim() ||
    context.sessionId !== command.sessionId
  )
    return deny('session_mismatch')
  if (
    command.tabId === null ||
    !Number.isInteger(context.tabId) ||
    Number(command.tabId) !== Number(context.tabId)
  )
    return deny('tab_mismatch')
  if (!command.document || !context.document || command.document !== context.document)
    return deny('document_mismatch')
  if (step !== 'bind_document') {
    if (!command.documentId || !context.documentId || command.documentId !== context.documentId)
      return deny('document_mismatch')
  }
  if (parseSqliteTimestamp(command.expiresAt) === null) return deny('command_expired')
  if (typeof context.policyRevision !== 'number' || !Number.isSafeInteger(context.policyRevision))
    return deny('policy_changed')
  if (step === 'publish_not_clicked') {
    if (context.policyRevision !== command.policyRevision) return deny('policy_changed')
  } else if (command.policyRevision !== p.revision || context.policyRevision !== p.revision) {
    return deny('policy_changed')
  }

  const sessionAndAccount = db
    .prepare(
      `SELECT a.automation_paused paused,a.automation_pause_source pauseSource,
       a.automation_pause_reason pauseReason,a.status,a.platform,a.browser_profile profile,
       COALESCE(ap.mode,'disabled') mode,u.active ownerActive,
       EXISTS(SELECT 1 FROM auth_sessions s JOIN users su ON su.id=s.user_id
         WHERE s.id=? AND s.organization_id=a.organization_id AND s.user_id=?
         AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
         AND su.organization_id=a.organization_id AND su.active=1) sessionActive
       FROM social_accounts a
       JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
       LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
         AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
       WHERE a.id=? AND a.organization_id=?`,
    )
    .get(command.sessionId, command.userId, accountId, org) as
    | {
        paused: number
        pauseSource: string | null
        pauseReason: string | null
        status: string
        platform: string
        profile: string | null
        mode: AutonomyMode
        ownerActive: number
        sessionActive: number
      }
    | undefined

  if (!sessionAndAccount || sessionAndAccount.sessionActive !== 1) return deny('session_invalid')
  if (step !== 'publish_not_clicked') {
    const allowedPausedValidation =
      command.commandPurpose === 'draft_validation' &&
      isSelectorCircuitBreakerPause(sessionAndAccount)
    if (
      sessionAndAccount.platform !== 'facebook' ||
      sessionAndAccount.ownerActive !== 1 ||
      !sessionAndAccount.profile?.trim() ||
      (sessionAndAccount.paused !== 0 && !allowedPausedValidation) ||
      sessionAndAccount.status !== 'connected'
    )
      return deny('profile_unavailable')
    if (sessionAndAccount.mode !== command.autonomyMode) return deny('policy_mode_changed')
  }

  return { managed: true, allowed: true, commandUid: command.commandUid, revision: p.revision }
}
