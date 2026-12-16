import type { DatabaseSync } from 'node:sqlite'
import {
  groupSelectionReview,
  publicationMayExist,
  readPublicationReport,
} from './publication-evidence.ts'
import { canonicalMarketplaceListing } from './publication-ledger.ts'
import { openResultConflict } from './result-conflicts.ts'
import { parseSelectorVersion, sanitizeVersionToken } from './selector-health.ts'

export type ReconciliationClassification =
  | 'publication_confirmed'
  | 'publication_uncertain'
  | 'platform_restriction'
  | 'communication_failure'
  | 'audience_failure'
  | 'selector_or_form_failure'
  | 'pre_publish_fill_failure'
  | 'manual_review_required'

// This is a transient, vehicle-scoped wait. Never consume a recovery attempt for it.
export function competingVehicleExecution(
  db: DatabaseSync,
  org: number,
  vehicleId: number,
  jobId: number,
) {
  return db
    .prepare(
      `SELECT id FROM publication_jobs WHERE organization_id=? AND vehicle_id=? AND id<>?
       AND (status='filling' OR (lease_token IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP))
       ORDER BY id LIMIT 1`,
    )
    .get(org, vehicleId, jobId) as { id: number } | undefined
}

// Recovery cannot compete with an active execution for the same vehicle.
export function conflictingVehicleRecoveryJob(
  db: DatabaseSync,
  org: number,
  vehicleId: number,
  jobId: number,
  draft = true,
) {
  const competing = competingVehicleExecution(db, org, vehicleId, jobId)
  if (competing) {
    if (draft) return competing.id
    // Campaign publishes on distinct profiles reserve disjoint groups in /start.
    // A draft, unrelated job or dangling lease never qualifies for that exception.
    const blocked = db
      .prepare(
        `SELECT j.id FROM publication_jobs j WHERE j.organization_id=? AND j.vehicle_id=? AND j.id<>?
        AND (j.status='filling' OR (j.lease_token IS NOT NULL AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP))
        AND NOT EXISTS (
          SELECT 1 FROM campaign_jobs mine JOIN campaign_jobs sibling
            ON sibling.organization_id=mine.organization_id AND sibling.campaign_id=mine.campaign_id
          JOIN central_execution_commands c ON c.organization_id=j.organization_id
            AND c.publication_job_id=j.id AND c.reservation_token=j.lease_token
          WHERE mine.organization_id=j.organization_id AND mine.publication_job_id=?
            AND mine.disposition IN ('created','expedited') AND sibling.disposition IN ('created','expedited')
            AND sibling.publication_job_id=j.id AND sibling.social_account_id=j.social_account_id
            AND mine.social_account_id<>j.social_account_id AND c.command_purpose='publish'
            AND c.delivery_state='started' AND datetime(j.lease_expires_at)>CURRENT_TIMESTAMP
        ) LIMIT 1`,
      )
      .get(org, vehicleId, jobId, jobId) as { id: number } | undefined
    if (blocked) return blocked.id
  }
  const reviews = db
    .prepare(
      `SELECT id FROM publication_jobs WHERE organization_id=? AND vehicle_id=? AND id<>?
       AND status='awaiting_confirmation'`,
    )
    .all(org, vehicleId, jobId) as Array<{ id: number }>
  return (
    reviews.find(
      (other) =>
        openResultConflict(db, org, other.id) || fullHistoryPublicationMayExist(db, org, other.id),
    )?.id ?? null
  )
}

export function vehicleRecoveryConflict(
  db: DatabaseSync,
  org: number,
  vehicleId: number,
  jobId: number,
  draft = true,
) {
  return conflictingVehicleRecoveryJob(db, org, vehicleId, jobId, draft) !== null
}

export type JobReconciliationAssessment = {
  jobId: number
  status: string
  classification: ReconciliationClassification
  publicationMayExist: boolean
  safeForSelectorRecovery: boolean
  failedSelectorVersion: string | null
  missingFields: string[]
  notFoundFields: string[]
  filledCount: number
  totalCount: number
  advanced: boolean
  published: boolean
  publishAttempted: boolean
  reason: string
  evidence: {
    eventsChecked: number
    commandsChecked: number
    selectorEventsChecked: number
    ledgerActive: boolean
    openConflict: boolean
    publishAttemptObserved: boolean
    publishNotClickedCleared: boolean
    resultUrlObserved: boolean
    manualConfirmationObserved: boolean
    contradictoryEvidence: boolean
    vehicleSold: boolean
    errorCode: string | null
    failedSelectorVersion: string | null
  }
}

const PLATFORM_RESTRICTION_CODES = new Set([
  'facebook_auth_required',
  'facebook_checkpoint_required',
  'facebook_account_restricted',
  'facebook_publish_limit',
  'facebook_blocked',
  'vehicle_sold',
  'duplicate_listing',
  'photo_curation_conflict',
  'policy_violation',
])

const COMMUNICATION_FAILURE_CODES = new Set([
  'network_error',
  'api_unavailable',
  'request_timeout',
  'tab_closed',
  'lease_expired',
  'execution_stage_timeout',
  'execution_deadline_exceeded',
  'marketplace_form_timeout',
])

const AMBIGUOUS_COMMAND_REASONS = new Set([
  'publish_result_unknown',
  'orphan_fenced_uncertain',
  'orphan_fenced_conflict',
  'unexpected_publish_during_draft_validation',
  'unexpected_publish_signal_during_validation',
])

const AMBIGUOUS_PUBLISH_PHASES = new Set(['click_pending', 'result_unknown', 'publishing'])

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 ok FROM sqlite_master WHERE type='table' AND name=?")
      .get(tableName) as { ok?: number } | undefined
    return row?.ok === 1
  } catch {
    return false
  }
}

function hasColumn(db: DatabaseSync, tableName: string, colName: string): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>
    return cols.some((c) => c.name === colName)
  } catch {
    return false
  }
}

function extractVersionFromUnknown(value: unknown): string | null {
  const token = sanitizeVersionToken(value)
  return parseSelectorVersion(token) ? token : null
}

export function isPublicationResultUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const raw = value.trim().slice(0, 1000)
  if (!raw) return false
  if (canonicalMarketplaceListing(raw).externalListingId) return true
  try {
    const parsed = new URL(raw)
    const normalizedPath = parsed.pathname.replace(/\/+$/, '').toLowerCase()
    if (
      normalizedPath === '/marketplace/create/vehicle' ||
      normalizedPath === '/marketplace/create'
    )
      return false
    return true
  } catch {
    if (/^\/marketplace\/create(?:\/vehicle)?\/?(?:\?.*)?$/i.test(raw)) return false
    return true
  }
}

function hasRestrictionSignal(text: string): boolean {
  const normalized = text.toLocaleLowerCase('pt-BR')
  return (
    normalized.includes('checkpoint') ||
    normalized.includes('sessão do facebook') ||
    normalized.includes('sessao do facebook') ||
    normalized.includes('login') ||
    normalized.includes('autenticação') ||
    normalized.includes('conta restrita') ||
    normalized.includes('bloqueio do facebook') ||
    normalized.includes('limite do marketplace') ||
    normalized.includes('duplicad')
  )
}

function extractExecutionCorrelationKeys(details: Record<string, unknown>): string[] {
  const keys: string[] = []
  const commandUid = typeof details.commandUid === 'string' ? details.commandUid.trim() : ''
  if (commandUid) keys.push(`cmd:${commandUid}`)
  const leaseToken = typeof details.leaseToken === 'string' ? details.leaseToken.trim() : ''
  if (leaseToken) keys.push(`lease:${leaseToken}`)
  const documentId = typeof details.documentId === 'string' ? details.documentId.trim() : ''
  if (documentId) keys.push(`doc:${documentId}`)
  return keys
}

type HistoricalEventRow = {
  id: number
  eventType: string
  details: string
  createdAt?: string
}

type EventHistoryAnalysis = {
  confirmedEvent: boolean
  manualConfirmationObserved: boolean
  ambiguousEvent: boolean
  publishAttemptObserved: boolean
  openAttemptCount: number
  clearedKeys: Set<string>
  resultUrlObserved: boolean
  platformRestrictionObserved: boolean
  communicationFailureObserved: boolean
  selectorFailureEventObserved: boolean
  advancedEventObserved: boolean
  failedSelectorVersion: string | null
}

function analyzeHistoricalEvents(events: HistoricalEventRow[]): EventHistoryAnalysis {
  let confirmedEvent = false
  let manualConfirmationObserved = false
  let ambiguousEvent = false
  let publishAttemptObserved = false
  let resultUrlObserved = false
  let platformRestrictionObserved = false
  let communicationFailureObserved = false
  let selectorFailureEventObserved = false
  let advancedEventObserved = false
  let failedSelectorVersion: string | null = null

  // Index conflict resolutions so we know whether historical fill_result_conflict entries
  // were resolved as completed/removed vs left ambiguous.
  const conflictResolutions = new Map<number, string>()
  for (const evt of events) {
    if (evt.eventType === 'fill_result_conflict_resolved') {
      const d = safeJsonParse(evt.details)
      const conflictId = Number(d.conflictId)
      const outcome = typeof d.outcome === 'string' ? d.outcome : ''
      if (Number.isSafeInteger(conflictId) && conflictId > 0) {
        conflictResolutions.set(conflictId, outcome)
      }
      if (outcome === 'completed' || outcome === 'removed') {
        confirmedEvent = true
        manualConfirmationObserved = true
      }
    }
  }

  // Correlate publish_attempted and publish_not_clicked strictly per execution so a
  // cancellation/not-clicked event from execution B can NEVER erase uncertainty from execution A.
  let executionEpoch = 0
  let currentEpochKey = 'epoch:0'
  const openAttempts = new Map<string, { keys: string[]; explicit: boolean; epochKey: string }>()
  const clearedKeys = new Set<string>()

  for (const evt of events) {
    const d = safeJsonParse(evt.details)

    if (
      evt.eventType === 'filling_started' ||
      evt.eventType === 'draft_validation_started' ||
      evt.eventType === 'central_command_issued' ||
      evt.eventType === 'execution_start_recovered'
    ) {
      executionEpoch++
      currentEpochKey = `epoch:${executionEpoch}`
    }

    if (
      !failedSelectorVersion &&
      evt.eventType !== 'selector_recovery_started' &&
      evt.eventType !== 'draft_validation_started' &&
      evt.eventType !== 'selector_recovery_validated' &&
      evt.eventType !== 'selector_recovery_failed'
    ) {
      failedSelectorVersion =
        extractVersionFromUnknown(d.selectorConfigVersion) ||
        extractVersionFromUnknown(d.configVersion)
    }

    if (
      isPublicationResultUrl(d.resultUrl) ||
      isPublicationResultUrl(d.canonicalUrl) ||
      (typeof d.externalListingId === 'string' && d.externalListingId.trim().length > 0)
    ) {
      resultUrlObserved = true
    }

    if (
      evt.eventType === 'auto_published' ||
      evt.eventType === 'late_publish_confirmed' ||
      evt.eventType === 'confirmed_published' ||
      evt.eventType === 'marked_removed'
    ) {
      confirmedEvent = true
      if (evt.eventType === 'confirmed_published' || evt.eventType === 'marked_removed') {
        manualConfirmationObserved = true
      }
    } else if (
      evt.eventType === 'stalled_publish_ambiguous' ||
      evt.eventType === 'publish_result_unknown' ||
      evt.eventType === 'result_conflict_recorded' ||
      evt.eventType === 'unexpected_publish_during_draft_validation'
    ) {
      ambiguousEvent = true
      publishAttemptObserved = true
    } else if (evt.eventType === 'fill_result_conflict') {
      const outcome = conflictResolutions.get(evt.id)
      const reportedPub = d.reportedPublished === true || d.reportedPublished === 1
      const reportedAtt = d.reportedPublishAttempted === true || d.reportedPublishAttempted === 1
      if (outcome === 'completed' || outcome === 'removed') {
        confirmedEvent = true
        manualConfirmationObserved = true
      } else if (reportedPub || reportedAtt) {
        // A conflicting result that reported a publication or a publish attempt keeps the
        // possible publication open (resolved or not) unless confirmed as non-publication.
        // An open conflict that reported neither is still fenced through openResultConflict(),
        // but it is not evidence that the listing was published.
        ambiguousEvent = true
        publishAttemptObserved = true
      }
    } else if (evt.eventType === 'publish_attempted') {
      publishAttemptObserved = true
      const explicitKeys = extractExecutionCorrelationKeys(d)
      const primaryKey = explicitKeys[0] || `${currentEpochKey}:evt:${evt.id}`
      openAttempts.set(primaryKey, {
        keys: explicitKeys.length ? explicitKeys : [currentEpochKey],
        explicit: explicitKeys.length > 0,
        epochKey: currentEpochKey,
      })
    } else if (evt.eventType === 'publish_not_clicked') {
      if (d.confirmedNotClicked === false) continue
      const explicitKeys = extractExecutionCorrelationKeys(d)
      for (const k of explicitKeys) clearedKeys.add(k)
      if (explicitKeys.length > 0) {
        // Explicit correlation: ONLY clear attempts matching at least one explicit execution key.
        for (const [attemptKey, attempt] of openAttempts.entries()) {
          if (attempt.explicit && attempt.keys.some((k) => explicitKeys.includes(k))) {
            openAttempts.delete(attemptKey)
          }
        }
      } else {
        // Legacy event without correlation metadata: ONLY clear unkeyed attempts from the
        // exact same execution epoch (no intervening filling_started/command boundary).
        for (const [attemptKey, attempt] of openAttempts.entries()) {
          if (!attempt.explicit && attempt.epochKey === currentEpochKey) {
            openAttempts.delete(attemptKey)
          }
        }
      }
    } else if (evt.eventType === 'stalled_vehicle_sold') {
      platformRestrictionObserved = true
    } else if (evt.eventType === 'selector_circuit_breaker_opened') {
      selectorFailureEventObserved = true
    } else if (evt.eventType === 'fill_error') {
      const code = String(d.failureCode || d.errorCode || '')
      if (PLATFORM_RESTRICTION_CODES.has(code)) platformRestrictionObserved = true
      if (COMMUNICATION_FAILURE_CODES.has(code)) communicationFailureObserved = true
      if (hasRestrictionSignal(String(d.error || ''))) platformRestrictionObserved = true
    } else if (evt.eventType === 'filled_waiting_confirmation') {
      if (d.advanced === true) advancedEventObserved = true
      if (
        (d.publishAttempted === true && d.publishNotClicked !== true) ||
        d.reviewKind === 'publication_uncertain' ||
        d.reviewKind === 'review_unknown'
      ) {
        publishAttemptObserved = true
        ambiguousEvent = true
      }
    }
  }

  return {
    confirmedEvent,
    manualConfirmationObserved,
    ambiguousEvent,
    publishAttemptObserved,
    openAttemptCount: openAttempts.size,
    clearedKeys,
    resultUrlObserved,
    platformRestrictionObserved,
    communicationFailureObserved,
    selectorFailureEventObserved,
    advancedEventObserved,
    failedSelectorVersion,
  }
}

type CommandHistoryRow = {
  id: number
  commandUid: string
  reservationToken: string
  deliveryState: string
  decisionReason: string
  commandPurpose: string
  stage: string
  selectorConfigVersion: string
}

function readJobCommands(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
): CommandHistoryRow[] {
  if (!tableExists(db, 'central_execution_commands')) return []
  const hasPurpose = hasColumn(db, 'central_execution_commands', 'command_purpose')
  const hasStage = hasColumn(db, 'central_execution_commands', 'stage')
  const hasSelVer = hasColumn(db, 'central_execution_commands', 'selector_config_version')
  try {
    return db
      .prepare(
        `SELECT id,
           command_uid commandUid,
           reservation_token reservationToken,
           delivery_state deliveryState,
           decision_reason decisionReason,
           ${hasPurpose ? "COALESCE(command_purpose,'publish')" : "'publish'"} commandPurpose,
           ${hasStage ? "COALESCE(stage,'')" : "''"} stage,
           ${hasSelVer ? "COALESCE(selector_config_version,'')" : "''"} selectorConfigVersion
         FROM central_execution_commands
         WHERE organization_id=? AND publication_job_id=?
         ORDER BY id ASC`,
      )
      .all(organizationId, jobId) as CommandHistoryRow[]
  } catch {
    return []
  }
}

function analyzeCommandHistory(
  commands: CommandHistoryRow[],
  clearedKeys: Set<string>,
): {
  confirmedCommand: boolean
  ambiguousCommand: boolean
  failedSelectorVersion: string | null
} {
  let confirmedCommand = false
  let ambiguousCommand = false
  let failedSelectorVersion: string | null = null

  for (const cmd of commands) {
    if (
      !failedSelectorVersion &&
      cmd.commandPurpose !== 'draft_validation' &&
      cmd.selectorConfigVersion
    ) {
      failedSelectorVersion = extractVersionFromUnknown(cmd.selectorConfigVersion)
    }
    if (
      cmd.commandPurpose === 'publish' &&
      cmd.deliveryState === 'completed' &&
      (cmd.decisionReason === 'published' || cmd.decisionReason === 'late_publish_confirmed')
    ) {
      confirmedCommand = true
    }
    if (AMBIGUOUS_COMMAND_REASONS.has(cmd.decisionReason)) {
      ambiguousCommand = true
    }
    if (cmd.stage === 'publishing') {
      const cmdCleared =
        (cmd.commandUid && clearedKeys.has(`cmd:${cmd.commandUid}`)) ||
        (cmd.reservationToken && clearedKeys.has(`lease:${cmd.reservationToken}`))
      if (!cmdCleared) {
        ambiguousCommand = true
      }
    }
  }

  return { confirmedCommand, ambiguousCommand, failedSelectorVersion }
}

function hasContradictoryReportSignals(
  job: { status?: string; publishAttemptAt?: unknown; resultUrl?: unknown },
  report: Record<string, unknown>,
  resultUrlObserved: boolean,
  openAttemptCount: number,
): boolean {
  const publishPhase = typeof report.publishPhase === 'string' ? report.publishPhase : ''
  if (AMBIGUOUS_PUBLISH_PHASES.has(publishPhase)) return true
  if (report.staleRecovery === true) return true
  if (report.unexpectedPublishSignal === true || report.unexpectedPublishDuringValidation === true)
    return true
  if (
    report.published === true &&
    (report.publishAttempted === false ||
      report.publishNotClicked === true ||
      report.advanced === false)
  ) {
    return true
  }
  if (
    report.publishNotClicked === true &&
    (Boolean(job.publishAttemptAt) ||
      report.publishAttempted === true ||
      resultUrlObserved ||
      openAttemptCount > 0)
  ) {
    return true
  }
  if (
    resultUrlObserved &&
    (report.published === false ||
      report.publishAttempted === false ||
      (job.status && !['completed', 'removed'].includes(job.status)))
  ) {
    return true
  }
  return false
}

export function fullHistoryPublicationMayExist(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  jobSnapshot?: {
    publishAttemptAt?: unknown
    fillReport?: unknown
    status?: string
    resultUrl?: unknown
  },
  options?: { includeOpenConflict?: boolean },
): boolean {
  if (jobSnapshot && publicationMayExist(jobSnapshot)) return true
  if (jobSnapshot?.status === 'completed' || jobSnapshot?.status === 'removed') return true
  if (jobSnapshot && isPublicationResultUrl(jobSnapshot.resultUrl)) return true

  const jobRow = db
    .prepare(
      `SELECT status, publish_attempt_at publishAttemptAt, fill_report fillReport,
         ${hasColumn(db, 'publication_jobs', 'result_url') ? 'result_url' : 'NULL'} resultUrl
       FROM publication_jobs
       WHERE id=? AND organization_id=?`,
    )
    .get(jobId, organizationId) as
    | {
        status: string
        publishAttemptAt: string | null
        fillReport: string | null
        resultUrl: string | null
      }
    | undefined

  const effectiveStatus = jobSnapshot?.status ?? jobRow?.status
  const effectivePublishAttemptAt = jobSnapshot?.publishAttemptAt ?? jobRow?.publishAttemptAt
  const effectiveFillReport = jobSnapshot?.fillReport ?? jobRow?.fillReport
  const effectiveResultUrl = jobSnapshot?.resultUrl ?? jobRow?.resultUrl

  if (effectiveStatus === 'completed' || effectiveStatus === 'removed') return true
  if (
    publicationMayExist({
      publishAttemptAt: effectivePublishAttemptAt,
      fillReport: effectiveFillReport,
    })
  )
    return true

  const report = readPublicationReport(effectiveFillReport)
  const directResultUrl =
    isPublicationResultUrl(effectiveResultUrl) || isPublicationResultUrl(report.resultUrl)
  if (directResultUrl) return true

  if (options?.includeOpenConflict !== false && openResultConflict(db, organizationId, jobId))
    return true

  if (tableExists(db, 'publication_listing_ledger')) {
    const ledger = db
      .prepare(
        `SELECT 1 ok FROM publication_listing_ledger
         WHERE organization_id=? AND publication_job_id=?
           AND status IN ('active','removed','expired') LIMIT 1`,
      )
      .get(organizationId, jobId) as { ok?: number } | undefined
    if (ledger?.ok === 1) return true
  }

  const events = tableExists(db, 'publication_job_events')
    ? (db
        .prepare(
          `SELECT id, event_type eventType, details
           FROM publication_job_events
           WHERE organization_id=? AND publication_job_id=?
           ORDER BY id ASC`,
        )
        .all(organizationId, jobId) as HistoricalEventRow[])
    : []
  const eventAnalysis = analyzeHistoricalEvents(events)
  if (
    eventAnalysis.confirmedEvent ||
    eventAnalysis.ambiguousEvent ||
    eventAnalysis.resultUrlObserved ||
    eventAnalysis.openAttemptCount > 0
  ) {
    return true
  }

  const commands = readJobCommands(db, organizationId, jobId)
  const commandAnalysis = analyzeCommandHistory(commands, eventAnalysis.clearedKeys)
  if (commandAnalysis.confirmedCommand || commandAnalysis.ambiguousCommand) return true

  if (
    hasContradictoryReportSignals(
      {
        status: effectiveStatus,
        publishAttemptAt: effectivePublishAttemptAt,
        resultUrl: effectiveResultUrl,
      },
      report,
      directResultUrl || eventAnalysis.resultUrlObserved,
      eventAnalysis.openAttemptCount,
    )
  ) {
    return true
  }

  return false
}

export function classifyJobReconciliation(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
): JobReconciliationAssessment | null {
  const hasJobSelectorCol = hasColumn(db, 'publication_jobs', 'selector_config_version')
  const job = db
    .prepare(
      `SELECT j.id, j.status, j.vehicle_id vehicleId, j.social_account_id accountId,
        j.publish_attempt_at publishAttemptAt, j.fill_report fillReport, j.error_code errorCode,
        j.result_url resultUrl, j.extension_version extensionVersion,
        ${hasJobSelectorCol ? 'j.selector_config_version selectorConfigVersion,' : "'' selectorConfigVersion,"}
        v.status vehicleStatus, v.sold_at vehicleSoldAt
       FROM publication_jobs j
       LEFT JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=j.organization_id
       WHERE j.id=? AND j.organization_id=?`,
    )
    .get(jobId, organizationId) as
    | {
        id: number
        status: string
        vehicleId: number
        accountId: number | null
        publishAttemptAt: string | null
        fillReport: string | null
        errorCode: string | null
        resultUrl: string | null
        extensionVersion: string | null
        selectorConfigVersion: string | null
        vehicleStatus: string | null
        vehicleSoldAt: string | null
      }
    | undefined
  if (!job) return null

  const report = readPublicationReport(job.fillReport)
  const hasStructuredReport =
    typeof job.fillReport === 'string' &&
    job.fillReport.trim().length > 2 &&
    Object.keys(report).length > 0
  const vehicleSold = Boolean(
    job.vehicleStatus === 'Vendido' || job.vehicleSoldAt || report.saleInterrupted === true,
  )
  const openConflict = openResultConflict(db, organizationId, jobId)

  let ledgerActive = false
  if (tableExists(db, 'publication_listing_ledger')) {
    const ledger = db
      .prepare(
        `SELECT status FROM publication_listing_ledger
         WHERE organization_id=? AND publication_job_id=?
           AND status IN ('active','removed','expired') LIMIT 1`,
      )
      .get(organizationId, jobId) as { status?: string } | undefined
    ledgerActive = Boolean(ledger?.status)
  }

  const events = tableExists(db, 'publication_job_events')
    ? (db
        .prepare(
          `SELECT id, event_type eventType, details, created_at createdAt
           FROM publication_job_events
           WHERE organization_id=? AND publication_job_id=?
           ORDER BY id ASC`,
        )
        .all(organizationId, jobId) as HistoricalEventRow[])
    : []

  const selectorEvents = tableExists(db, 'selector_health_events')
    ? (db
        .prepare(
          `SELECT id, selector_config_version version, missing_fields missingFields, severe
           FROM selector_health_events
           WHERE organization_id=? AND publication_job_id=?
           ORDER BY id DESC`,
        )
        .all(organizationId, jobId) as Array<{
        id: number
        version: string
        missingFields: string
        severe: number
      }>)
    : []

  const commands = readJobCommands(db, organizationId, jobId)
  const eventAnalysis = analyzeHistoricalEvents(events)
  const commandAnalysis = analyzeCommandHistory(commands, eventAnalysis.clearedKeys)

  const resultUrlObserved =
    isPublicationResultUrl(job.resultUrl) ||
    isPublicationResultUrl(report.resultUrl) ||
    eventAnalysis.resultUrlObserved

  const contradictoryEvidence = hasContradictoryReportSignals(
    job,
    report,
    resultUrlObserved,
    eventAnalysis.openAttemptCount,
  )

  let platformRestrictionObserved = vehicleSold || eventAnalysis.platformRestrictionObserved
  let communicationFailureObserved = eventAnalysis.communicationFailureObserved
  let selectorFailureEventObserved = eventAnalysis.selectorFailureEventObserved
  let failedSelectorVersion: string | null =
    extractVersionFromUnknown(job.selectorConfigVersion) ||
    extractVersionFromUnknown(report.selectorConfigVersion) ||
    extractVersionFromUnknown(
      (report.selectorHealth as Record<string, unknown> | undefined)?.configVersion,
    ) ||
    eventAnalysis.failedSelectorVersion ||
    commandAnalysis.failedSelectorVersion

  if (job.errorCode) {
    if (PLATFORM_RESTRICTION_CODES.has(job.errorCode)) platformRestrictionObserved = true
    if (COMMUNICATION_FAILURE_CODES.has(job.errorCode)) communicationFailureObserved = true
    if (hasRestrictionSignal(job.errorCode)) platformRestrictionObserved = true
  }

  for (const se of selectorEvents) {
    if (!failedSelectorVersion) failedSelectorVersion = extractVersionFromUnknown(se.version)
    if (se.severe === 1) selectorFailureEventObserved = true
  }

  const missingFields = Array.isArray(report.missing) ? report.missing.map(String) : []
  const notFoundFields = Array.isArray(report.notFoundFields)
    ? report.notFoundFields.map(String)
    : []
  const missingGroups = Array.isArray(report.missingGroups) ? report.missingGroups.map(String) : []
  const groupOutcomes = Array.isArray(report.groupOutcomes)
    ? report.groupOutcomes.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
      )
    : []
  const flowIssues = Array.isArray(report.flowIssues) ? report.flowIssues.map(String) : []
  if (flowIssues.some(hasRestrictionSignal)) platformRestrictionObserved = true

  const filledCount = Math.max(0, Number(report.filledCount) || 0)
  const totalCount = Math.max(0, Number(report.totalCount) || 0)
  const advanced = report.advanced === true || eventAnalysis.advancedEventObserved
  const published = report.published === true
  const publishAttempted =
    Boolean(job.publishAttemptAt) ||
    eventAnalysis.publishAttemptObserved ||
    eventAnalysis.openAttemptCount > 0 ||
    commandAnalysis.ambiguousCommand ||
    openConflict ||
    contradictoryEvidence ||
    (report.publishAttempted === true && report.publishNotClicked !== true)

  const publishNotClickedCleared =
    !eventAnalysis.ambiguousEvent &&
    !commandAnalysis.ambiguousCommand &&
    !contradictoryEvidence &&
    !resultUrlObserved &&
    !job.publishAttemptAt &&
    eventAnalysis.openAttemptCount === 0 &&
    (report.publishNotClicked === true || eventAnalysis.clearedKeys.size > 0)

  const confirmedPublication =
    !contradictoryEvidence &&
    (ledgerActive ||
      eventAnalysis.confirmedEvent ||
      commandAnalysis.confirmedCommand ||
      job.status === 'completed' ||
      job.status === 'removed' ||
      published)

  const mayExist =
    confirmedPublication ||
    ledgerActive ||
    eventAnalysis.confirmedEvent ||
    commandAnalysis.confirmedCommand ||
    published ||
    job.status === 'completed' ||
    job.status === 'removed' ||
    openConflict ||
    eventAnalysis.ambiguousEvent ||
    commandAnalysis.ambiguousCommand ||
    resultUrlObserved ||
    contradictoryEvidence ||
    Boolean(job.publishAttemptAt) ||
    eventAnalysis.openAttemptCount > 0 ||
    (report.publishAttempted === true && report.publishNotClicked !== true)

  const evidence = {
    eventsChecked: events.length,
    commandsChecked: commands.length,
    selectorEventsChecked: selectorEvents.length,
    ledgerActive,
    openConflict,
    publishAttemptObserved: publishAttempted,
    publishNotClickedCleared,
    resultUrlObserved,
    manualConfirmationObserved: eventAnalysis.manualConfirmationObserved,
    contradictoryEvidence,
    vehicleSold,
    errorCode: job.errorCode,
    failedSelectorVersion,
  }

  // If contradictory evidence exists (e.g. published=true with publishAttempted=false, or a
  // resultUrl on an awaiting_confirmation job), classify strictly as publication_uncertain
  // unless an official ledger/completed status already confirmed it.
  if (
    confirmedPublication &&
    (ledgerActive ||
      eventAnalysis.confirmedEvent ||
      commandAnalysis.confirmedCommand ||
      job.status === 'completed' ||
      job.status === 'removed')
  ) {
    return {
      jobId: job.id,
      status: job.status,
      classification: 'publication_confirmed',
      publicationMayExist: true,
      safeForSelectorRecovery: false,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced,
      published: true,
      publishAttempted: true,
      reason: eventAnalysis.manualConfirmationObserved
        ? 'Publicação confirmada manualmente ou no histórico/ledger oficial.'
        : 'Publicação confirmada no histórico, comandos anteriores ou ledger oficial.',
      evidence,
    }
  }

  if (mayExist) {
    const reason = openConflict
      ? 'Conflito aberto de resultado exige conciliação antes de qualquer nova tentativa.'
      : contradictoryEvidence
        ? 'Evidências contraditórias no histórico ou relatório impedem recuperação automática.'
        : resultUrlObserved
          ? 'URL ou identificador de anúncio encontrado no histórico; publicação pode existir e exige reconciliação.'
          : 'Histórico indica tentativa de publicação não concluída ou ambígua; recuperação automática bloqueada.'
    return {
      jobId: job.id,
      status: job.status,
      classification: 'publication_uncertain',
      publicationMayExist: true,
      safeForSelectorRecovery: false,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced,
      published: false,
      publishAttempted: true,
      reason,
      evidence,
    }
  }

  if (platformRestrictionObserved) {
    return {
      jobId: job.id,
      status: job.status,
      classification: 'platform_restriction',
      publicationMayExist: false,
      safeForSelectorRecovery: false,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced,
      published: false,
      publishAttempted: false,
      reason: vehicleSold
        ? 'Veículo vendido; trabalho encerrado sem reenvio.'
        : 'Restrição legítima da plataforma (sessão, checkpoint ou limite do Facebook) impede recuperação por seletores.',
      evidence,
    }
  }

  // Absence of evidence is NEVER proof of non-publication: require an explicit structured
  // pre-publish report positively confirming published=false, publishAttempted=false and advanced=false.
  const explicitPrePublishProof =
    hasStructuredReport &&
    report.published === false &&
    report.publishAttempted === false &&
    report.advanced === false &&
    !eventAnalysis.advancedEventObserved &&
    !contradictoryEvidence &&
    !mayExist

  const hasSelectorOrFieldFailure =
    notFoundFields.length > 0 ||
    missingFields.length > 0 ||
    missingGroups.length > 0 ||
    flowIssues.length > 0 ||
    selectorFailureEventObserved ||
    report.layoutDriftSuspected === true ||
    (totalCount > 0 && filledCount < totalCount)

  const groupReview = groupSelectionReview(report)
  const explicitPrePublishGroupProof =
    groupReview !== null &&
    hasStructuredReport &&
    report.published === false &&
    report.publishAttempted === false &&
    !job.publishAttemptAt &&
    !publishAttempted &&
    !resultUrlObserved &&
    !openConflict &&
    !contradictoryEvidence &&
    !mayExist

  if (explicitPrePublishGroupProof) {
    return {
      jobId: job.id,
      status: job.status,
      classification:
        advanced &&
        totalCount > 0 &&
        filledCount === totalCount &&
        !missingFields.length &&
        !notFoundFields.length
          ? 'audience_failure'
          : 'selector_or_form_failure',
      publicationMayExist: false,
      safeForSelectorRecovery: true,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced,
      published: false,
      publishAttempted: false,
      reason: `Seleção de grupos incompleta antes da publicação (${Number(report.groupsConfirmed) || 0}/${Number(report.groupsExpected) || groupOutcomes.length || '?'} grupos confirmados; pendentes: ${missingGroups.join(', ') || 'evidência de seleção incompleta'}).`,
      evidence,
    }
  }

  if (
    (selectorFailureEventObserved ||
      notFoundFields.length > 0 ||
      report.layoutDriftSuspected === true) &&
    explicitPrePublishProof
  ) {
    return {
      jobId: job.id,
      status: job.status,
      classification: 'selector_or_form_failure',
      publicationMayExist: false,
      safeForSelectorRecovery: true,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced: false,
      published: false,
      publishAttempted: false,
      reason: `Falha de seletor/formulário antes do avanço (${filledCount}/${totalCount || '?'} campos; ausentes: ${(notFoundFields.length ? notFoundFields : missingFields).join(', ') || 'não especificado'}).`,
      evidence,
    }
  }

  if (explicitPrePublishProof && hasSelectorOrFieldFailure) {
    return {
      jobId: job.id,
      status: job.status,
      classification: 'pre_publish_fill_failure',
      publicationMayExist: false,
      safeForSelectorRecovery: true,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced: false,
      published: false,
      publishAttempted: false,
      reason: `Falha de preenchimento pré-publicação (${filledCount}/${totalCount} campos; pendentes: ${missingFields.join(', ') || flowIssues[0] || 'validação do formulário'}).`,
      evidence,
    }
  }

  if (communicationFailureObserved && !mayExist) {
    return {
      jobId: job.id,
      status: job.status,
      classification: 'communication_failure',
      publicationMayExist: false,
      safeForSelectorRecovery: false,
      failedSelectorVersion,
      missingFields,
      notFoundFields,
      filledCount,
      totalCount,
      advanced,
      published: false,
      publishAttempted: false,
      reason: `Falha transitória de comunicação/tempo (${job.errorCode || 'timeout'}) sem tentativa de publicação.`,
      evidence,
    }
  }

  return {
    jobId: job.id,
    status: job.status,
    classification: 'manual_review_required',
    publicationMayExist: !hasStructuredReport,
    safeForSelectorRecovery: false,
    failedSelectorVersion,
    missingFields,
    notFoundFields,
    filledCount,
    totalCount,
    advanced,
    published: false,
    publishAttempted: false,
    reason: !hasStructuredReport
      ? 'Ausência de relatório estruturado não comprova ausência de publicação; revisão obrigatória.'
      : advanced
        ? 'Formulário avançou para a etapa final e aguarda revisão ou confirmação.'
        : 'Evidências insuficientes para comprovar falha exclusivamente pré-publicação de seletor.',
    evidence,
  }
}
