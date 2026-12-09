export function inspectPublicationReport(value: unknown): {
  report: Record<string, unknown>
  evidenceValid: boolean
  rawLength: number
} {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return { report: {}, evidenceValid: true, rawLength: 0 }
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          report: parsed as Record<string, unknown>,
          evidenceValid: true,
          rawLength: value.length,
        }
      }
      return { report: {}, evidenceValid: false, rawLength: value.length }
    } catch {
      return { report: {}, evidenceValid: false, rawLength: value.length }
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { report: value as Record<string, unknown>, evidenceValid: true, rawLength: 0 }
    : { report: {}, evidenceValid: value == null, rawLength: 0 }
}

export function readPublicationReport(value: unknown): Record<string, unknown> {
  return inspectPublicationReport(value).report
}

export function publicationMayExist(job: { publishAttemptAt?: unknown; fillReport?: unknown }) {
  const report = readPublicationReport(job.fillReport)
  return Boolean(
    job.publishAttemptAt ||
    report.published === true ||
    (report.publishAttempted === true && report.publishNotClicked !== true),
  )
}

export function ambiguousPublicationReport(value: unknown) {
  const report = readPublicationReport(value)
  return {
    filledCount: 0,
    totalCount: 0,
    imageCount: 0,
    fields: [],
    ...report,
    missing: Array.isArray(report.missing) ? report.missing : [],
    selectedGroups: Array.isArray(report.selectedGroups) ? report.selectedGroups : [],
    missingGroups: Array.isArray(report.missingGroups) ? report.missingGroups : [],
    flowIssues: Array.isArray(report.flowIssues) ? report.flowIssues : [],
    publishAttempted: true,
    published: false,
    staleRecovery: true,
    publishPhase: 'result_unknown',
    reason: 'lease_lost_after_publish_attempt',
  }
}

const RECOVERABLE_GROUP_FAILURES = new Set([
  'identity_ambiguous',
  'ambiguous_identity',
  'identity_unobservable',
  'identity_mismatch',
  'confirmation_unknown',
  'not_confirmed',
  'not_found',
  'selection_unverified',
])

const NON_RECOVERABLE_GROUP_FAILURES = new Set([
  'limit_reached',
  'permission_denied',
  'platform_restricted',
  'restricted',
  'unavailable',
])

export function groupSelectionReview(
  report: Record<string, unknown>,
): 'recoverable' | 'blocked' | null {
  const missingGroups = Array.isArray(report.missingGroups) ? report.missingGroups : []
  const expected = Number(report.groupsExpected)
  const confirmed = Number(report.groupsConfirmed)
  const selectedGroups = Array.isArray(report.selectedGroups) ? report.selectedGroups : []
  const groupOutcomes = Array.isArray(report.groupOutcomes) ? report.groupOutcomes : []
  const statuses = groupOutcomes
    .map((item) =>
      item && typeof item === 'object'
        ? String((item as Record<string, unknown>).status || '')
        : '',
    )
    .filter(Boolean)

  if (statuses.some((status) => NON_RECOVERABLE_GROUP_FAILURES.has(status))) return 'blocked'
  if (
    missingGroups.length > 0 ||
    (report.groupOutcomesMissing === true && (selectedGroups.length > 0 || expected > 0)) ||
    (Number.isSafeInteger(expected) &&
      expected > 0 &&
      Number.isSafeInteger(confirmed) &&
      confirmed < expected) ||
    statuses.some((status) => RECOVERABLE_GROUP_FAILURES.has(status)) ||
    statuses.some((status) => status !== 'confirmed')
  )
    return 'recoverable'
  return null
}

// This classification describes extension evidence only. A human may have
// published the draft after the extension stopped; reconciliation is required.
export function publicationReviewKind(job: {
  status: string
  publishAttemptAt?: unknown
  fillReport?: unknown
}) {
  if (job.status !== 'awaiting_confirmation') return null
  if (publicationMayExist(job)) return 'publication_uncertain'
  const report = readPublicationReport(job.fillReport)
  if (report.publishAttempted !== false || report.published !== false) return 'review_unknown'
  if (Number(report.totalCount) > 0 && Number(report.filledCount) < Number(report.totalCount))
    return 'fill_incomplete'
  const groupReview = groupSelectionReview(report)
  if (groupReview === 'recoverable') return 'fill_incomplete'
  if (groupReview === 'blocked') return 'manual_review'
  return 'manual_review'
}

export type OperationalPublicationPhaseCode =
  | 'filling'
  | 'draft_validating'
  | 'validation_completed'
  | 'blocked_before_publish'
  | 'publish_authorized'
  | 'publishing'
  | 'awaiting_external_confirmation'
  | 'published_confirmed'
  | 'result_uncertain'
  | 'reconciliation_required'

export type PublicationOutcomeOrigin =
  | 'automatic_confirmed'
  | 'reconciled_confirmed'
  | 'manual_confirmed'
  | 'external_uncertain'
  | 'not_published'

export interface OperationalPublicationPhase {
  code: OperationalPublicationPhaseCode
  label: string
  publicationOrigin: PublicationOutcomeOrigin
  clickDispatched: boolean
  reason: string
  observedStage: string
  confirmedStage: string
  terminalStage: string
}

export function classifyPublicationOutcomeOrigin(input: {
  jobStatus?: string | null
  fillReport?: unknown
  publishAttemptAt?: unknown
  manualConfirmationObserved?: boolean
  eventTypes?: string[]
}): PublicationOutcomeOrigin {
  const report = readPublicationReport(input.fillReport)
  const events = Array.isArray(input.eventTypes) ? input.eventTypes : []
  const hasAutoEvent = events.includes('auto_published')
  const hasLateEvent = events.includes('late_publish_confirmed')
  const hasManualEvent =
    input.manualConfirmationObserved === true || events.includes('confirmed_published')

  if (hasLateEvent || (report.published === true && report.lateConfirmation === true)) {
    return 'reconciled_confirmed'
  }
  if (hasAutoEvent || report.published === true) {
    return 'automatic_confirmed'
  }
  if (hasManualEvent || input.jobStatus === 'completed' || input.jobStatus === 'removed') {
    return 'manual_confirmed'
  }
  if (publicationMayExist({ publishAttemptAt: input.publishAttemptAt, fillReport: report })) {
    return 'external_uncertain'
  }
  return 'not_published'
}

const PHASE_LABELS: Record<OperationalPublicationPhaseCode, string> = {
  filling: 'Preenchendo',
  draft_validating: 'Rascunho em validação',
  validation_completed: 'Validação concluída',
  blocked_before_publish: 'Bloqueado antes da publicação',
  publish_authorized: 'Publicação autorizada',
  publishing: 'Publicando',
  awaiting_external_confirmation: 'Aguardando confirmação externa',
  published_confirmed: 'Publicado e confirmado',
  result_uncertain: 'Resultado incerto',
  reconciliation_required: 'Reconciliação necessária',
}

export function extractLastObservedStage(diagnostics: unknown, fallbackStage = ''): string {
  let last = ''
  if (Array.isArray(diagnostics)) {
    for (const entry of diagnostics) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      if (typeof item.stage === 'string' && /^[a-z0-9_-]{1,40}$/.test(item.stage.trim())) {
        last = item.stage.trim()
      } else if (item.code === 'publication_confirmed') {
        last = 'published'
      } else if (item.code === 'publication_uncertain') {
        last = 'publication_uncertain'
      } else if (item.code === 'publish_click_dispatched') {
        last = 'confirming_publication'
      } else if (
        item.code === 'publish_intent_persisted' ||
        item.code === 'publish_authorization_granted'
      ) {
        last = 'publishing'
      } else if (item.code === 'groups_checked') {
        last = 'selecting_groups'
      } else if (item.code === 'advanced') {
        last = 'audience_ready'
      } else if (item.code === 'photos_started') {
        last = 'uploading_photos'
      }
    }
  }
  return last || fallbackStage
}

export function classifyOperationalPublicationPhase(input: {
  jobStatus?: string | null
  commandPurpose?: string | null
  deliveryState?: string | null
  decisionReason?: string | null
  commandStage?: string | null
  executionStage?: string | null
  publishAttemptAt?: unknown
  resultUrl?: string | null
  fillReport?: unknown
  openConflict?: boolean
}): OperationalPublicationPhase {
  const report = readPublicationReport(input.fillReport)
  const isDraftValidation = input.commandPurpose === 'draft_validation'
  const confirmedStage = String(input.commandStage || input.executionStage || '').trim()
  const observedStage = extractLastObservedStage(
    report.diagnostics,
    String(report.terminalStage || report.executionStage || confirmedStage || '').trim(),
  )
  const terminalStage = String(
    report.terminalStage ||
      (report.published === true
        ? 'published'
        : report.publishAttempted === true && report.publishNotClicked !== true
          ? 'publication_uncertain'
          : observedStage || confirmedStage),
  ).trim()

  const publishGate =
    report.publishGate && typeof report.publishGate === 'object'
      ? (report.publishGate as Record<string, unknown>)
      : null
  const gateBlockedReasons = Array.isArray(publishGate?.blockedReasons)
    ? publishGate.blockedReasons.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  const flowIssues = Array.isArray(report.flowIssues)
    ? report.flowIssues.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  const clickDispatched = Boolean(
    report.published === true ||
    (report.publishAttempted === true && report.publishNotClicked !== true) ||
    (Boolean(input.publishAttemptAt) && report.publishNotClicked !== true),
  )

  const publicationOrigin = classifyPublicationOutcomeOrigin({
    jobStatus: input.jobStatus,
    fillReport: report,
    publishAttemptAt: input.publishAttemptAt,
  })

  const build = (
    code: OperationalPublicationPhaseCode,
    reason: string,
    overrideClick?: boolean,
    overrideOrigin?: PublicationOutcomeOrigin,
  ): OperationalPublicationPhase => ({
    code,
    label: PHASE_LABELS[code],
    publicationOrigin: overrideOrigin ?? publicationOrigin,
    clickDispatched: overrideClick ?? clickDispatched,
    reason,
    observedStage,
    confirmedStage,
    terminalStage,
  })

  if (input.openConflict) {
    return build(
      'reconciliation_required',
      'Conflito de resultado em aberto exige reconciliação antes de novas ações.',
      undefined,
      'external_uncertain',
    )
  }

  if (isDraftValidation) {
    if (
      input.deliveryState === 'issued' ||
      input.deliveryState === 'delivered' ||
      input.deliveryState === 'acknowledged' ||
      input.deliveryState === 'started' ||
      input.jobStatus === 'filling'
    ) {
      return build(
        'draft_validating',
        'Execução em modo draft_validation (publicação externa proibida).',
        false,
        'not_published',
      )
    }
    if (clickDispatched) {
      return build(
        'reconciliation_required',
        'Sinal inesperado de publicação detectado durante draft_validation; reconciliação obrigatória.',
        true,
        'external_uncertain',
      )
    }
    return build(
      'validation_completed',
      input.decisionReason ||
        flowIssues[0] ||
        'Validação controlada em rascunho encerrada sem envio de clique em Publicar.',
      false,
      'not_published',
    )
  }

  if (input.jobStatus === 'completed' || report.published === true) {
    if (publicationOrigin === 'reconciled_confirmed') {
      return build(
        'published_confirmed',
        input.resultUrl
          ? `Confirmação após reconciliação (${input.resultUrl}).`
          : 'Publicação confirmada após reconciliação tardia.',
        true,
        'reconciled_confirmed',
      )
    }
    if (publicationOrigin === 'manual_confirmed') {
      return build(
        'published_confirmed',
        'Confirmação administrativa/manual (não comprova clique ou publicação automática).',
        Boolean(report.publishAttempted === true && report.publishNotClicked !== true),
        'manual_confirmed',
      )
    }
    return build(
      'published_confirmed',
      input.resultUrl
        ? `Publicação automática confirmada externamente (${input.resultUrl}).`
        : 'Publicação automática confirmada externamente e persistida.',
      true,
      'automatic_confirmed',
    )
  }

  if (input.jobStatus === 'filling' || input.deliveryState === 'started') {
    if (
      confirmedStage === 'confirming_publication' ||
      observedStage === 'confirming_publication' ||
      (Boolean(input.publishAttemptAt) && report.publishPhase === 'click_dispatched')
    ) {
      return build(
        'awaiting_external_confirmation',
        'Clique em Publicar enviado; aguardando confirmação externa do Marketplace.',
        true,
      )
    }
    if (
      confirmedStage === 'publishing' ||
      observedStage === 'publishing' ||
      Boolean(input.publishAttemptAt)
    ) {
      return build(
        'publishing',
        'Publicação autorizada e em andamento na etapa final.',
        Boolean(input.publishAttemptAt),
      )
    }
    return build(
      'filling',
      'Preenchendo formulário, fotos ou audiência antes do gate de publicação.',
      false,
    )
  }

  if (
    input.deliveryState === 'issued' ||
    input.deliveryState === 'delivered' ||
    input.deliveryState === 'acknowledged'
  ) {
    return build(
      'publish_authorized',
      'Comando de publicação autorizado e aguardando início efetivo no executor.',
      false,
    )
  }

  if (publicationMayExist({ publishAttemptAt: input.publishAttemptAt, fillReport: report })) {
    const phase = String(report.publishPhase || '')
    if (phase === 'result_unknown' || input.decisionReason === 'publication_uncertain') {
      return build(
        'result_uncertain',
        flowIssues[0] ||
          'Clique em Publicar pode ter ocorrido, mas sem confirmação externa definitiva; repetição bloqueada.',
        true,
      )
    }
    return build(
      'reconciliation_required',
      flowIssues[0] ||
        'Tentativa de publicação sem confirmação final exige reconciliação manual antes de repetir.',
      true,
    )
  }

  if (input.jobStatus === 'awaiting_confirmation') {
    if (
      report.publishAttempted === false &&
      report.published === false &&
      (gateBlockedReasons.length > 0 ||
        flowIssues.length > 0 ||
        report.publishNotClicked === true ||
        input.decisionReason === 'fill_incomplete')
    ) {
      return build(
        'blocked_before_publish',
        flowIssues[0] ||
          (gateBlockedReasons.length
            ? `Gate de publicação bloqueado: ${gateBlockedReasons.join(', ')}.`
            : 'Fluxo interrompido antes do clique em Publicar.'),
        false,
      )
    }
    return build(
      'reconciliation_required',
      flowIssues[0] || 'Trabalho em awaiting_confirmation aguardando confirmação ou reconciliação.',
      false,
    )
  }

  if (gateBlockedReasons.length > 0 || report.publishNotClicked === true) {
    return build(
      'blocked_before_publish',
      flowIssues[0] || `Gate de publicação bloqueado: ${gateBlockedReasons.join(', ')}.`,
      false,
    )
  }

  return build(
    'blocked_before_publish',
    input.decisionReason || flowIssues[0] || 'Nenhum clique em Publicar foi enviado.',
    false,
  )
}
