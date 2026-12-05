import type { DatabaseSync } from 'node:sqlite'
import { publicationMayExist, readPublicationReport } from './publication-evidence.ts'
import { openResultConflict } from './result-conflicts.ts'
import { parseSelectorVersion, sanitizeVersionToken } from './selector-health.ts'

export type ReconciliationClassification =
  | 'publication_confirmed'
  | 'publication_uncertain'
  | 'platform_restriction'
  | 'communication_failure'
  | 'selector_or_form_failure'
  | 'pre_publish_fill_failure'
  | 'manual_review_required'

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

export function fullHistoryPublicationMayExist(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  jobSnapshot?: { publishAttemptAt?: unknown; fillReport?: unknown; status?: string },
  options?: { includeOpenConflict?: boolean },
): boolean {
  if (jobSnapshot && publicationMayExist(jobSnapshot)) return true
  if (jobSnapshot?.status === 'completed' || jobSnapshot?.status === 'removed') return true
  if (options?.includeOpenConflict !== false && openResultConflict(db, organizationId, jobId))
    return true

  if (tableExists(db, 'publication_listing_ledger')) {
    const ledger = db
      .prepare(
        `SELECT 1 ok FROM publication_listing_ledger
         WHERE organization_id=? AND publication_job_id=? AND status IN ('active','removed') LIMIT 1`,
      )
      .get(organizationId, jobId) as { ok?: number } | undefined
    if (ledger?.ok === 1) return true
  }

  if (tableExists(db, 'publication_job_events')) {
    const events = db
      .prepare(
        `SELECT id, event_type eventType, details
         FROM publication_job_events
         WHERE organization_id=? AND publication_job_id=?
         ORDER BY id ASC`,
      )
      .all(organizationId, jobId) as Array<{ id: number; eventType: string; details: string }>
    let uncertainAttemptOpen = false
    for (const evt of events) {
      if (
        evt.eventType === 'auto_published' ||
        evt.eventType === 'late_publish_confirmed' ||
        evt.eventType === 'stalled_publish_ambiguous' ||
        evt.eventType === 'publish_result_unknown' ||
        evt.eventType === 'result_conflict_recorded'
      ) {
        return true
      }
      if (evt.eventType === 'publish_attempted') {
        uncertainAttemptOpen = true
      } else if (evt.eventType === 'publish_not_clicked') {
        uncertainAttemptOpen = false
      } else if (evt.eventType === 'filled_waiting_confirmation') {
        const d = safeJsonParse(evt.details)
        if (d.publishAttempted === true && d.publishNotClicked !== true) return true
      }
    }
    if (uncertainAttemptOpen) return true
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
  const vehicleSold = Boolean(
    job.vehicleStatus === 'Vendido' || job.vehicleSoldAt || report.saleInterrupted === true,
  )
  const openConflict = openResultConflict(db, organizationId, jobId)

  let ledgerActive = false
  if (tableExists(db, 'publication_listing_ledger')) {
    const ledger = db
      .prepare(
        `SELECT status FROM publication_listing_ledger
         WHERE organization_id=? AND publication_job_id=? AND status IN ('active','removed') LIMIT 1`,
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
        .all(organizationId, jobId) as Array<{
        id: number
        eventType: string
        details: string
        createdAt: string
      }>)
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

  const commands = tableExists(db, 'central_execution_commands')
    ? (db
        .prepare(
          `SELECT id, delivery_state deliveryState, decision_reason decisionReason
           FROM central_execution_commands
           WHERE organization_id=? AND publication_job_id=?
           ORDER BY id DESC LIMIT 20`,
        )
        .all(organizationId, jobId) as Array<{
        id: number
        deliveryState: string
        decisionReason: string
      }>)
    : []

  let confirmedEvent = false
  let ambiguousEvent = false
  let publishAttemptObserved = Boolean(
    job.publishAttemptAt || (report.publishAttempted === true && report.publishNotClicked !== true),
  )
  let publishNotClickedCleared = report.publishNotClicked === true && !job.publishAttemptAt
  let platformRestrictionObserved = vehicleSold
  let communicationFailureObserved = false
  let selectorFailureEventObserved = false
  let failedSelectorVersion: string | null =
    extractVersionFromUnknown(job.selectorConfigVersion) ||
    extractVersionFromUnknown(report.selectorConfigVersion) ||
    extractVersionFromUnknown(
      (report.selectorHealth as Record<string, unknown> | undefined)?.configVersion,
    )

  if (job.errorCode) {
    if (PLATFORM_RESTRICTION_CODES.has(job.errorCode)) platformRestrictionObserved = true
    if (COMMUNICATION_FAILURE_CODES.has(job.errorCode)) communicationFailureObserved = true
  }

  let openPublishAttemptInEvents = false
  for (const evt of events) {
    const d = safeJsonParse(evt.details)
    if (!failedSelectorVersion) {
      failedSelectorVersion =
        extractVersionFromUnknown(d.selectorConfigVersion) ||
        extractVersionFromUnknown(d.configVersion)
    }
    if (evt.eventType === 'auto_published' || evt.eventType === 'late_publish_confirmed') {
      confirmedEvent = true
    } else if (
      evt.eventType === 'stalled_publish_ambiguous' ||
      evt.eventType === 'publish_result_unknown' ||
      evt.eventType === 'result_conflict_recorded'
    ) {
      ambiguousEvent = true
      publishAttemptObserved = true
      publishNotClickedCleared = false
    } else if (evt.eventType === 'publish_attempted') {
      publishAttemptObserved = true
      openPublishAttemptInEvents = true
      publishNotClickedCleared = false
    } else if (evt.eventType === 'publish_not_clicked') {
      openPublishAttemptInEvents = false
      if (!ambiguousEvent && !job.publishAttemptAt) publishNotClickedCleared = true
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
      if (d.publishAttempted === true && d.publishNotClicked !== true) {
        publishAttemptObserved = true
        ambiguousEvent = true
        publishNotClickedCleared = false
      }
    }
  }

  if (openPublishAttemptInEvents) {
    publishAttemptObserved = true
    publishNotClickedCleared = false
  }

  for (const se of selectorEvents) {
    if (!failedSelectorVersion) failedSelectorVersion = extractVersionFromUnknown(se.version)
    if (se.severe === 1) selectorFailureEventObserved = true
  }

  const missingFields = Array.isArray(report.missing) ? report.missing.map(String) : []
  const notFoundFields = Array.isArray(report.notFoundFields)
    ? report.notFoundFields.map(String)
    : []
  const flowIssues = Array.isArray(report.flowIssues) ? report.flowIssues.map(String) : []
  if (flowIssues.some(hasRestrictionSignal)) platformRestrictionObserved = true

  const filledCount = Math.max(0, Number(report.filledCount) || 0)
  const totalCount = Math.max(0, Number(report.totalCount) || 0)
  const advanced = report.advanced === true
  const published = report.published === true
  const publishAttempted =
    publishAttemptObserved ||
    openConflict ||
    ambiguousEvent ||
    (report.publishAttempted === true && report.publishNotClicked !== true)

  const mayExist =
    ledgerActive ||
    confirmedEvent ||
    published ||
    job.status === 'completed' ||
    job.status === 'removed' ||
    openConflict ||
    ambiguousEvent ||
    Boolean(job.publishAttemptAt) ||
    openPublishAttemptInEvents ||
    (report.publishAttempted === true && report.publishNotClicked !== true)

  const evidence = {
    eventsChecked: events.length,
    commandsChecked: commands.length,
    selectorEventsChecked: selectorEvents.length,
    ledgerActive,
    openConflict,
    publishAttemptObserved: publishAttempted,
    publishNotClickedCleared,
    vehicleSold,
    errorCode: job.errorCode,
    failedSelectorVersion,
  }

  if (
    ledgerActive ||
    confirmedEvent ||
    job.status === 'completed' ||
    job.status === 'removed' ||
    published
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
      reason: 'Publicação confirmada no histórico ou ledger oficial.',
      evidence,
    }
  }

  if (mayExist) {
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
      reason: openConflict
        ? 'Conflito aberto de resultado exige conciliação antes de qualquer nova tentativa.'
        : 'Histórico indica tentativa de publicação não concluída ou ambígua; recuperação automática bloqueada.',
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

  const explicitPrePublishProof =
    report.published === false &&
    report.publishAttempted === false &&
    report.advanced === false &&
    !mayExist

  const hasSelectorOrFieldFailure =
    notFoundFields.length > 0 ||
    missingFields.length > 0 ||
    flowIssues.length > 0 ||
    selectorFailureEventObserved ||
    report.layoutDriftSuspected === true ||
    (totalCount > 0 && filledCount < totalCount)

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
    reason: advanced
      ? 'Formulário avançou para a etapa final e aguarda revisão ou confirmação.'
      : 'Evidências insuficientes para comprovar falha exclusivamente pré-publicação de seletor.',
    evidence,
  }
}
