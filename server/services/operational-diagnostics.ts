import type { DatabaseSync } from 'node:sqlite'
import { autonomyPolicyReport } from './autonomy-policy.ts'
import {
  getExpectedExtensionBuildIdentity,
  getServerBuildCommit,
  verifyExtensionDistributionSync,
} from './build-identity.ts'
import { classifyJobReconciliation } from './execution-reconciliation.ts'
import { classifyUnresolvedJobBlocking } from './job-lifecycle.ts'

// Consolidated, strictly read-only operational diagnostics.
// Never mutates database state, leases, policies, pauses, or incidents.
export function consolidatedOperationalDiagnostics(db: DatabaseSync, organizationId: number) {
  const generatedAt = new Date().toISOString()
  const serverCommit = getServerBuildCommit()
  const expectedExtensionBuild = getExpectedExtensionBuildIdentity()
  const extensionDistributionSync = verifyExtensionDistributionSync()
  const autonomy = autonomyPolicyReport(db, organizationId)

  const schemaVersion = (() => {
    try {
      const row = db.prepare('SELECT MAX(version) version FROM schema_migrations').get() as
        { version?: number } | undefined
      return Number(row?.version || 0)
    } catch {
      return 0
    }
  })()

  const quickCheck = (() => {
    try {
      const row = db.prepare('PRAGMA quick_check(1)').get() as { quick_check?: string } | undefined
      return String(row?.quick_check || '').toLowerCase() === 'ok'
    } catch {
      return false
    }
  })()

  const journalMode = (() => {
    try {
      const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      return String(row?.journal_mode || 'unknown')
    } catch {
      return 'unknown'
    }
  })()

  const jobCountsRaw = db
    .prepare(
      `SELECT status, COUNT(*) count FROM publication_jobs WHERE organization_id=? GROUP BY status`,
    )
    .all(organizationId) as Array<{ status: string; count: number }>
  const jobCounts = Object.fromEntries(jobCountsRaw.map((row) => [row.status, row.count]))

  const unresolvedJobs = db
    .prepare(
      `SELECT j.id, j.social_account_id accountId, a.label accountLabel, j.vehicle_id vehicleId,
        j.status, j.retry_count retryCount, COALESCE(j.max_retries, s.max_retries, 3) maxRetries,
        COALESCE(j.recovery_state,'') recoveryState, j.error_code errorCode,
        j.selector_config_version selectorConfigVersion, j.updated_at updatedAt,
        CASE WHEN j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP THEN 1 ELSE 0 END hasActiveLease
       FROM publication_jobs j
       LEFT JOIN social_accounts a ON a.id=j.social_account_id AND a.organization_id=j.organization_id
       LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
       WHERE j.organization_id=?
         AND (j.status IN ('filling','awaiting_confirmation','error')
           OR (j.lease_expires_at IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP))
       ORDER BY j.updated_at DESC, j.id DESC
       LIMIT 60`,
    )
    .all(organizationId) as Array<{
    id: number
    accountId: number
    accountLabel: string | null
    vehicleId: number
    status: string
    retryCount: number
    maxRetries: number
    recoveryState: string
    errorCode: string | null
    selectorConfigVersion: string | null
    updatedAt: string
    hasActiveLease: number
  }>

  const blockingJobs: Array<Record<string, unknown>> = []
  const isolatedJobs: Array<Record<string, unknown>> = []
  const uncertainJobs: Array<Record<string, unknown>> = []
  const recoverableFailures: Array<Record<string, unknown>> = []
  const definitiveFailures: Array<Record<string, unknown>> = []

  for (const job of unresolvedJobs) {
    if (job.status === 'error') {
      const exhausted = job.retryCount >= Math.max(1, job.maxRetries)
      const entry = {
        jobId: job.id,
        accountId: job.accountId,
        accountLabel: job.accountLabel,
        vehicleId: job.vehicleId,
        status: job.status,
        retryCount: job.retryCount,
        maxRetries: job.maxRetries,
        errorCode: job.errorCode,
        updatedAt: job.updatedAt,
      }
      if (exhausted) definitiveFailures.push(entry)
      else recoverableFailures.push(entry)
      continue
    }

    const decision = classifyUnresolvedJobBlocking(db, organizationId, {
      id: job.id,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState: job.recoveryState,
      hasActiveLease: job.hasActiveLease === 1,
    })
    const reconciliation = classifyJobReconciliation(db, organizationId, job.id)
    const entry = {
      jobId: job.id,
      accountId: job.accountId,
      accountLabel: job.accountLabel,
      vehicleId: job.vehicleId,
      status: job.status,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState: job.recoveryState || null,
      blockingKind: decision.blocking,
      blocksOtherVehicles: decision.blocksOtherVehicles,
      classification: reconciliation?.classification ?? null,
      publicationMayExist: reconciliation?.publicationMayExist ?? false,
      selectorConfigVersion: job.selectorConfigVersion || null,
      reason: decision.reason,
      updatedAt: job.updatedAt,
    }
    if (decision.blocking === 'blocks_profile_uncertain' || entry.publicationMayExist) {
      uncertainJobs.push(entry)
      blockingJobs.push(entry)
    } else if (decision.blocking === 'isolatable_exhausted') {
      isolatedJobs.push(entry)
      definitiveFailures.push(entry)
    } else {
      blockingJobs.push(entry)
      if (reconciliation?.safeForSelectorRecovery) recoverableFailures.push(entry)
      else definitiveFailures.push(entry)
    }
  }

  const recentCommands = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(central_execution_commands)').all() as Array<{
        name: string
      }>
      const hasBuildCols = cols.some((c) => c.name === 'build_fingerprint')
      return db
        .prepare(
          hasBuildCols
            ? `SELECT c.command_uid commandUid, c.social_account_id accountId, a.label accountLabel,
                c.publication_job_id jobId, c.command_purpose commandPurpose, c.autonomy_mode autonomyMode,
                c.auto_publish autoPublish, c.delivery_state deliveryState, c.ack_state ackState,
                c.selector_config_version selectorConfigVersion, c.execution_engine_version executionEngineVersion,
                c.build_fingerprint buildFingerprint, c.decision_reason decisionReason,
                c.created_at createdAt, c.started_at startedAt, c.completed_at completedAt
               FROM central_execution_commands c
               LEFT JOIN social_accounts a ON a.id=c.social_account_id AND a.organization_id=c.organization_id
               WHERE c.organization_id=?
               ORDER BY c.id DESC LIMIT 20`
            : `SELECT c.command_uid commandUid, c.social_account_id accountId, a.label accountLabel,
                c.publication_job_id jobId, c.command_purpose commandPurpose, c.autonomy_mode autonomyMode,
                c.auto_publish autoPublish, c.delivery_state deliveryState, c.ack_state ackState,
                c.selector_config_version selectorConfigVersion, c.decision_reason decisionReason,
                c.created_at createdAt, c.started_at startedAt, c.completed_at completedAt
               FROM central_execution_commands c
               LEFT JOIN social_accounts a ON a.id=c.social_account_id AND a.organization_id=c.organization_id
               WHERE c.organization_id=?
               ORDER BY c.id DESC LIMIT 20`,
        )
        .all(organizationId)
    } catch {
      return []
    }
  })()

  const recentValidations = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(selector_recovery_validations)').all() as Array<{
        name: string
      }>
      const hasBuildCols = cols.some((c) => c.name === 'budget_key')
      return db
        .prepare(
          hasBuildCols
            ? `SELECT id, social_account_id accountId, publication_job_id jobId, command_uid commandUid,
                previous_selector_version previousSelectorVersion, loaded_selector_version loadedSelectorVersion,
                extension_version extensionVersion, execution_engine_version executionEngineVersion,
                evidence_contract_version evidenceContractVersion, build_fingerprint buildFingerprint,
                budget_key budgetKey, failure_domain failureDomain, status,
                fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
                location_ok locationOk, photos_ok photosOk, groups_stage_recognized groupsStageRecognized,
                failure_reason failureReason, started_at startedAt, completed_at completedAt
               FROM selector_recovery_validations
               WHERE organization_id=?
               ORDER BY id DESC LIMIT 20`
            : `SELECT id, social_account_id accountId, publication_job_id jobId, command_uid commandUid,
                previous_selector_version previousSelectorVersion, loaded_selector_version loadedSelectorVersion,
                extension_version extensionVersion, status,
                fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
                location_ok locationOk, photos_ok photosOk, groups_stage_recognized groupsStageRecognized,
                failure_reason failureReason, started_at startedAt, completed_at completedAt
               FROM selector_recovery_validations
               WHERE organization_id=?
               ORDER BY id DESC LIMIT 20`,
        )
        .all(organizationId)
    } catch {
      return []
    }
  })()

  const openIncidents = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(operational_incidents)').all() as Array<{
        name: string
      }>
      const hasMeta = cols.some((c) => c.name === 'category')
      return db
        .prepare(
          hasMeta
            ? `SELECT id, publication_job_id jobId, kind, severity, status, summary,
                category, component, build_fingerprint buildFingerprint, recoverable,
                correlation_key correlationKey, occurrence_count occurrenceCount,
                first_seen_at firstSeenAt, last_seen_at lastSeenAt
               FROM operational_incidents
               WHERE organization_id=? AND status!='resolved'
               ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, last_seen_at DESC
               LIMIT 50`
            : `SELECT id, publication_job_id jobId, kind, severity, status, summary,
                occurrence_count occurrenceCount, first_seen_at firstSeenAt, last_seen_at lastSeenAt
               FROM operational_incidents
               WHERE organization_id=? AND status!='resolved'
               ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, last_seen_at DESC
               LIMIT 50`,
        )
        .all(organizationId)
    } catch {
      return []
    }
  })()

  const profiles = autonomy.profiles.map((p) => ({
    accountId: p.accountId,
    label: p.label,
    browserProfile: p.browserProfile,
    desiredMode: p.desiredMode,
    serverPaused: p.serverPaused,
    pauseOrigin: p.executor.pauseOrigin,
    extensionConnected: p.executor.extensionConnected,
    operationalState: p.executor.operationalState,
    availability: p.executor.availability,
    buildStatus: p.executor.buildStatus,
    loadedBuild: p.executor.loadedBuild,
    policySync: p.policySync,
    exactBlockCode: p.executor.exactBlockCode,
    blockReason: p.executor.blockReason,
    nextPlannedAction: p.executor.nextPlannedAction,
    isolatedJobsCount: p.executor.isolatedJobsCount,
    recovery: p.executor.recovery,
    lastDecision: p.lastDecision,
    activeCommand: p.activeCommand,
    queue: p.executor.queue,
  }))

  return {
    readOnly: true,
    generatedAt,
    serverCommit,
    expectedExtensionBuild,
    extensionDistributionSync,
    database: {
      schemaVersion,
      integrityOk: quickCheck,
      journalMode,
    },
    autonomy: {
      orchestrationMode: autonomy.orchestrationMode,
      enforcement: autonomy.enforcement,
      enabled: autonomy.enabled,
      revision: autonomy.revision,
      summary: autonomy.summary,
    },
    profiles,
    jobs: {
      countsByStatus: jobCounts,
      blockingCount: blockingJobs.length,
      isolatedCount: isolatedJobs.length,
      uncertainCount: uncertainJobs.length,
      recoverableFailuresCount: recoverableFailures.length,
      definitiveFailuresCount: definitiveFailures.length,
      blockingJobs,
      isolatedJobs,
      uncertainJobs,
      recoverableFailures,
      definitiveFailures,
    },
    recentCommands,
    recentValidations,
    openIncidents,
  }
}
