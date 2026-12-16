import type { DatabaseSync } from 'node:sqlite'
import { autonomyPolicyReport } from './autonomy-policy.ts'
import {
  getExpectedExtensionBuildIdentity,
  getServerBuildCommit,
  verifyExtensionDistributionSync,
} from './build-identity.ts'
import { classifyJobReconciliation } from './execution-reconciliation.ts'
import { advisoryConsumerRunSamples } from './execution-diagnostics.ts'
import { classifyUnresolvedJobBlocking } from './job-lifecycle.ts'
import { inferIncidentTaxonomy } from './operational-incidents.ts'
import { operationalHealth } from './operational-health.ts'
import { classifyOperationalPublicationPhase } from './publication-evidence.ts'
import { parseSqliteTimestamp } from './profile-capacity.ts'
import {
  draftAbortFailureDomain,
  inspectValidationEvidenceIntegrity,
  readJobFailureBuild,
  readValidationPlanningDomain,
} from './selector-recovery.ts'

// Consolidated, strictly read-only operational diagnostics.
// Never mutates database state, leases, policies, pauses, or incidents.
// Strictly sanitized: never exposes cookies, tokens, credentials, API keys,
// auth headers, or secret reservation/lease tokens.
export function consolidatedOperationalDiagnostics(db: DatabaseSync, organizationId: number) {
  const nowMs = Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const serverCommit = getServerBuildCommit()
  const expectedExtensionBuild = getExpectedExtensionBuildIdentity()
  const extensionDistributionSync = verifyExtensionDistributionSync()
  const autonomy = autonomyPolicyReport(db, organizationId)
  const opHealth = operationalHealth(db, organizationId)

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

  const effectiveConfig = (() => {
    try {
      const row = db
        .prepare(
          `SELECT autopilot_enabled autopilotEnabled, auto_publish autoPublish,
                  auto_retry autoRetry, max_retries maxRetries,
                  stuck_timeout_minutes stuckTimeoutMinutes,
                  execution_interval_minutes executionIntervalMinutes,
                  daily_limit dailyLimit
           FROM organization_settings WHERE organization_id=?`,
        )
        .get(organizationId) as Record<string, unknown> | undefined
      return {
        autopilotEnabled: Boolean(row?.autopilotEnabled),
        autoPublish: Boolean(row?.autoPublish),
        autoRetry: Boolean(row?.autoRetry),
        maxRetries: Number(row?.maxRetries ?? 3),
        stuckTimeoutMinutes: Number(row?.stuckTimeoutMinutes ?? 15),
        executionIntervalMinutes: Number(row?.executionIntervalMinutes ?? 25),
        dailyLimit: Number(row?.dailyLimit ?? 10),
        centralManaged: autonomy.orchestrationMode === 'server_dispatched',
        policyEnabled: autonomy.enabled,
        policyRevision: autonomy.revision,
        draftValidationCanPublish: false,
      }
    } catch {
      return null
    }
  })()

  const jobCountsRaw = db
    .prepare(
      `SELECT status, COUNT(*) count FROM publication_jobs WHERE organization_id=? GROUP BY status`,
    )
    .all(organizationId) as Array<{ status: string; count: number }>
  const jobCounts = Object.fromEntries(jobCountsRaw.map((row) => [row.status, row.count]))

  const jobCols = (() => {
    try {
      return new Set(
        (db.prepare('PRAGMA table_info(publication_jobs)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      )
    } catch {
      return new Set<string>()
    }
  })()
  const hasJobBuildCols = jobCols.has('build_fingerprint')
  const hasJobStageCols = jobCols.has('execution_stage')

  const unresolvedJobs = db
    .prepare(
      `SELECT j.id, j.social_account_id accountId, a.label accountLabel, j.vehicle_id vehicleId,
        j.status, j.attempt_count attemptCount, j.retry_count retryCount,
        COALESCE(j.max_retries, s.max_retries, 3) maxRetries,
        COALESCE(j.recovery_state,'') recoveryState, COALESCE(j.recovery_attempts,0) recoveryAttempts,
        j.error_code errorCode, j.selector_config_version selectorConfigVersion,
        ${hasJobBuildCols ? "COALESCE(j.execution_engine_version,'') executionEngineVersion, COALESCE(j.evidence_contract_version,'') evidenceContractVersion, COALESCE(j.build_fingerprint,'') buildFingerprint," : "'' executionEngineVersion, '' evidenceContractVersion, '' buildFingerprint,"}
        ${hasJobStageCols ? "COALESCE(j.execution_stage,'') executionStage, j.execution_stage_updated_at executionStageUpdatedAt, j.last_heartbeat_at lastHeartbeatAt," : "'' executionStage, NULL executionStageUpdatedAt, NULL lastHeartbeatAt,"}
        j.started_at startedAt, j.updated_at updatedAt,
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
    attemptCount: number
    retryCount: number
    maxRetries: number
    recoveryState: string
    recoveryAttempts: number
    errorCode: string | null
    selectorConfigVersion: string | null
    executionEngineVersion: string
    evidenceContractVersion: string
    buildFingerprint: string
    executionStage: string
    executionStageUpdatedAt: string | null
    lastHeartbeatAt: string | null
    startedAt: string | null
    updatedAt: string
    hasActiveLease: number
  }>

  const blockingJobs: Array<Record<string, unknown>> = []
  const isolatedJobs: Array<Record<string, unknown>> = []
  const uncertainJobs: Array<Record<string, unknown>> = []
  const recoverableFailures: Array<Record<string, unknown>> = []
  const definitiveFailures: Array<Record<string, unknown>> = []

  for (const job of unresolvedJobs) {
    const stageUpdatedMs = parseSqliteTimestamp(job.executionStageUpdatedAt)
    const timeWithoutProgressSeconds =
      job.status === 'filling' && stageUpdatedMs !== null
        ? Math.max(0, Math.floor((nowMs - stageUpdatedMs) / 1000))
        : null
    const buildMeta = {
      selectorConfigVersion: job.selectorConfigVersion || null,
      executionEngineVersion: job.executionEngineVersion || null,
      evidenceContractVersion: job.evidenceContractVersion || null,
      buildFingerprint: job.buildFingerprint || null,
      failureBuild: readJobFailureBuild(db, organizationId, job.id),
    }
    if (job.status === 'error') {
      const exhausted = job.retryCount >= Math.max(1, job.maxRetries)
      const entry = {
        jobId: job.id,
        accountId: job.accountId,
        accountLabel: job.accountLabel,
        vehicleId: job.vehicleId,
        status: job.status,
        attemptCount: job.attemptCount,
        retryCount: job.retryCount,
        maxRetries: job.maxRetries,
        recoveryAttempts: job.recoveryAttempts,
        errorCode: job.errorCode,
        ...buildMeta,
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
      attemptCount: job.attemptCount,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      recoveryState: job.recoveryState || null,
      recoveryAttempts: job.recoveryAttempts,
      executionStage: job.executionStage || null,
      lastHeartbeatAt: job.lastHeartbeatAt || null,
      timeWithoutProgressSeconds,
      hasActiveLease: job.hasActiveLease === 1,
      blockingKind: decision.blocking,
      blocksOtherVehicles: decision.blocksOtherVehicles,
      classification: reconciliation?.classification ?? null,
      publicationMayExist: reconciliation?.publicationMayExist ?? false,
      ...buildMeta,
      reason: decision.reason,
      lastRecoveryDecision:
        db
          .prepare(
            `SELECT decision,reason,created_at evaluatedAt,
                json_extract(details,'$.recoveryBlockCode') recoveryBlockCode,
                json_extract(details,'$.conflictingJobId') conflictingJobId
         FROM central_orchestrator_decisions
         WHERE organization_id=? AND publication_job_id=? AND json_valid(details)=1
           AND (json_type(details,'$.recoveryState')='text' OR decision='selector_recovery_dispatched')
         ORDER BY id DESC LIMIT 1`,
          )
          .get(organizationId, job.id) ?? null,
      updatedAt: job.updatedAt,
    }
    if (decision.blocking === 'blocks_profile_uncertain' || entry.publicationMayExist) {
      uncertainJobs.push(entry)
      blockingJobs.push(entry)
    } else if (decision.blocking === 'waiting_vehicle') {
      isolatedJobs.push(entry)
      recoverableFailures.push(entry)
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
      const rows = db
        .prepare(
          hasBuildCols
            ? `SELECT c.command_uid commandUid, c.social_account_id accountId, a.label accountLabel,
                c.publication_job_id jobId, c.command_purpose commandPurpose, c.autonomy_mode autonomyMode,
                c.auto_publish autoPublish, c.delivery_state deliveryState, c.ack_state ackState,
                c.stage, c.stage_updated_at stageUpdatedAt, c.last_heartbeat_at lastHeartbeatAt,
                c.max_execution_deadline_at maxExecutionDeadlineAt,
                c.selector_config_version selectorConfigVersion, c.execution_engine_version executionEngineVersion,
                c.evidence_contract_version evidenceContractVersion, c.build_commit buildCommit,
                c.build_fingerprint buildFingerprint, c.decision_reason decisionReason,
                c.created_at createdAt, c.started_at startedAt, c.completed_at completedAt,
                j.status jobStatus, j.fill_report jobFillReport, j.publish_attempt_at jobPublishAttemptAt,
                j.result_url jobResultUrl, j.execution_stage jobExecutionStage
               FROM central_execution_commands c
               LEFT JOIN social_accounts a ON a.id=c.social_account_id AND a.organization_id=c.organization_id
               LEFT JOIN publication_jobs j ON j.id=c.publication_job_id AND j.organization_id=c.organization_id
               WHERE c.organization_id=?
               ORDER BY c.id DESC LIMIT 20`
            : `SELECT c.command_uid commandUid, c.social_account_id accountId, a.label accountLabel,
                c.publication_job_id jobId, c.command_purpose commandPurpose, c.autonomy_mode autonomyMode,
                c.auto_publish autoPublish, c.delivery_state deliveryState, c.ack_state ackState,
                c.stage, c.stage_updated_at stageUpdatedAt, c.last_heartbeat_at lastHeartbeatAt,
                c.max_execution_deadline_at maxExecutionDeadlineAt,
                c.selector_config_version selectorConfigVersion, c.decision_reason decisionReason,
                c.created_at createdAt, c.started_at startedAt, c.completed_at completedAt,
                j.status jobStatus, j.fill_report jobFillReport, j.publish_attempt_at jobPublishAttemptAt,
                j.result_url jobResultUrl
               FROM central_execution_commands c
               LEFT JOIN social_accounts a ON a.id=c.social_account_id AND a.organization_id=c.organization_id
               LEFT JOIN publication_jobs j ON j.id=c.publication_job_id AND j.organization_id=c.organization_id
               WHERE c.organization_id=?
               ORDER BY c.id DESC LIMIT 20`,
        )
        .all(organizationId) as Array<Record<string, unknown>>
      return rows.map((row): Record<string, unknown> => {
        const phase = classifyOperationalPublicationPhase({
          jobStatus: typeof row.jobStatus === 'string' ? row.jobStatus : null,
          commandPurpose: typeof row.commandPurpose === 'string' ? row.commandPurpose : null,
          deliveryState: typeof row.deliveryState === 'string' ? row.deliveryState : null,
          decisionReason: typeof row.decisionReason === 'string' ? row.decisionReason : null,
          commandStage: typeof row.stage === 'string' ? row.stage : null,
          executionStage: typeof row.jobExecutionStage === 'string' ? row.jobExecutionStage : null,
          publishAttemptAt: row.jobPublishAttemptAt,
          resultUrl: typeof row.jobResultUrl === 'string' ? row.jobResultUrl : null,
          fillReport: row.jobFillReport,
        })
        const rest = { ...row }
        delete rest.jobFillReport
        delete rest.jobPublishAttemptAt
        delete rest.jobResultUrl
        delete rest.jobExecutionStage
        return {
          ...rest,
          publicationPhase: phase,
        }
      })
    } catch {
      return []
    }
  })()

  const lastRejectedCommand =
    recentCommands.find((cmd) =>
      ['rejected', 'revoked', 'expired', 'error', 'fenced'].includes(
        String(cmd.deliveryState || ''),
      ),
    ) || null

  const evidenceIntegritySummary = (() => {
    try {
      const row = db
        .prepare(
          `SELECT COUNT(*) totalClosed,
            COALESCE(SUM(json_valid(evidence_json)=1),0) validJsonCount,
            COALESCE(SUM(json_valid(evidence_json)=0),0) invalidJsonCount,
            COALESCE(SUM(CASE WHEN json_valid(evidence_json)=1 AND json_extract(evidence_json,'$.compaction.compacted')=1 THEN 1 ELSE 0 END),0) compactedCount
           FROM selector_recovery_validations
           WHERE organization_id=? AND status IN ('passed','failed','aborted')`,
        )
        .get(organizationId) as
        | {
            totalClosed?: number
            validJsonCount?: number
            invalidJsonCount?: number
            compactedCount?: number
          }
        | undefined
      return {
        totalClosedValidations: Number(row?.totalClosed) || 0,
        validJsonCount: Number(row?.validJsonCount) || 0,
        invalidJsonCount: Number(row?.invalidJsonCount) || 0,
        compactedCount: Number(row?.compactedCount) || 0,
      }
    } catch {
      return {
        totalClosedValidations: 0,
        validJsonCount: 0,
        invalidJsonCount: 0,
        compactedCount: 0,
      }
    }
  })()

  const recentValidations = (() => {
    try {
      const cols = db.prepare('PRAGMA table_info(selector_recovery_validations)').all() as Array<{
        name: string
      }>
      const hasBuildCols = cols.some((c) => c.name === 'budget_key')
      const rows = db
        .prepare(
          hasBuildCols
            ? `SELECT id, social_account_id accountId, publication_job_id jobId, command_uid commandUid,
                previous_selector_version previousSelectorVersion, loaded_selector_version loadedSelectorVersion,
                extension_version extensionVersion, execution_engine_version executionEngineVersion,
                evidence_contract_version evidenceContractVersion, build_fingerprint buildFingerprint,
                budget_key budgetKey, failure_domain failureDomain, status,
                fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
                location_ok locationOk, options_ok optionsOk, dependencies_ok dependenciesOk,
                photos_ok photosOk, native_form_valid nativeFormValid,
                groups_stage_recognized groupsStageRecognized, missing_fields missingFields,
                failure_reason failureReason, evidence_json evidenceJson,
                started_at startedAt, completed_at completedAt, created_at createdAt
               FROM selector_recovery_validations
               WHERE organization_id=?
               ORDER BY id DESC LIMIT 20`
            : `SELECT id, social_account_id accountId, publication_job_id jobId, command_uid commandUid,
                previous_selector_version previousSelectorVersion, loaded_selector_version loadedSelectorVersion,
                extension_version extensionVersion, status,
                fields_confirmed fieldsConfirmed, fields_total fieldsTotal,
                location_ok locationOk, options_ok optionsOk, dependencies_ok dependenciesOk,
                photos_ok photosOk, native_form_valid nativeFormValid,
                groups_stage_recognized groupsStageRecognized, missing_fields missingFields,
                failure_reason failureReason, evidence_json evidenceJson,
                started_at startedAt, completed_at completedAt, created_at createdAt
               FROM selector_recovery_validations
               WHERE organization_id=?
               ORDER BY id DESC LIMIT 20`,
        )
        .all(organizationId) as Array<Record<string, unknown>>

      return rows.map((row): Record<string, unknown> => {
        const integrity = inspectValidationEvidenceIntegrity(db, organizationId, {
          id: Number(row.id),
          socialAccountId: Number(row.accountId),
          publicationJobId: Number(row.jobId),
          commandUid: String(row.commandUid || ''),
          evidenceJson: String(row.evidenceJson || ''),
          startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
          completedAt: typeof row.completedAt === 'string' ? row.completedAt : null,
          createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
        })
        const rest = { ...row }
        delete rest.evidenceJson
        return {
          ...rest,
          planningFailureDomain:
            readValidationPlanningDomain(row.status, row.failureDomain, row.evidenceJson) ?? null,
          failureDomain:
            row.status === 'aborted'
              ? draftAbortFailureDomain(String(row.failureReason || ''))
              : row.status === 'failed'
                ? row.failureDomain || null
                : null,
          evidenceIntegrity: {
            evidenceValid: integrity.evidenceValid,
            evidenceBytes: integrity.evidenceBytes,
            evidenceLength: integrity.evidenceLength,
            compacted: integrity.compacted,
            compactionLevel: integrity.compactionLevel,
            omittedFields: integrity.omittedFields,
            omittedCounts: integrity.omittedCounts,
            missingEssentialKeys: integrity.missingEssentialKeys,
            unrecoverableFields: integrity.unrecoverableFields,
            correlatedEventsCount: integrity.reconciledFromEvents.correlatedEvents.length,
            commandFound: integrity.reconciledFromEvents.commandFound,
          },
        }
      })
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
      const rows = db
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
        .all(organizationId) as Array<Record<string, unknown>>
      return rows.map((row): Record<string, unknown> => {
        const inferred = inferIncidentTaxonomy(String(row.kind || ''))
        const hasCat = typeof row.category === 'string' && row.category.trim().length > 0
        const hasComp = typeof row.component === 'string' && row.component.trim().length > 0
        return {
          ...row,
          category: hasCat ? row.category : inferred.category,
          component: hasComp ? row.component : inferred.component,
          legacyUnclassified: !hasCat || !hasComp,
        }
      })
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
    executorReady: p.executor.authConfirmed && p.executor.protocolCompatible,
    executionState: p.executor.executionState,
    automationPaused:
      p.serverPaused ||
      Boolean(p.synchronization.localPause && p.synchronization.localPause !== 'none'),
    automationBlocked: p.executor.profileBlocked,
    consumerTelemetry: {
      source:
        autonomy.orchestrationMode === 'server_dispatched'
          ? 'central_policy_application'
          : 'legacy_consumer',
      appliedRunning: p.application?.running ?? null,
      appliedRevision: p.application?.revision ?? null,
      advisorySamples: advisoryConsumerRunSamples(db, organizationId, p.accountId, nowMs),
    },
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

  // Safe non-sensitive execution correlation index for matching future operational recordings
  // to the exact job, command, validation, profile, build and UTC timestamp.
  const executionCorrelation = recentCommands.slice(0, 10).map((cmd) => {
    const val = recentValidations.find((v) => v.commandUid === cmd.commandUid) || null
    return {
      commandUid: cmd.commandUid,
      jobId: cmd.jobId,
      validationId: val ? val.id : null,
      accountId: cmd.accountId,
      profileLabel: cmd.accountLabel || null,
      commandPurpose: cmd.commandPurpose || 'publish',
      buildFingerprint: cmd.buildFingerprint || null,
      stage: cmd.stage || null,
      deliveryState: cmd.deliveryState || null,
      startedAt: cmd.startedAt || null,
      completedAt: cmd.completedAt || null,
    }
  })

  return {
    readOnly: true,
    sanitizedExport: true,
    generatedAt,
    serverCommit,
    expectedExtensionBuild,
    extensionDistributionSync,
    database: {
      schemaVersion,
      integrityOk: quickCheck,
      journalMode,
    },
    effectiveConfig,
    healthDomains: opHealth.healthDomains,
    evidenceIntegrity: evidenceIntegritySummary,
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
    lastRejectedCommand,
    recentCommands,
    recentValidations,
    openIncidents,
    executionCorrelation,
  }
}
