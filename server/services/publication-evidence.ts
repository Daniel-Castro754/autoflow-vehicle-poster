export function readPublicationReport(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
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
  'identity_mismatch',
  'not_confirmed',
  'not_found',
  'selection_unverified',
])

const NON_RECOVERABLE_GROUP_FAILURES = new Set([
  'limit_reached',
  'permission_denied',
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
    statuses.some((status) => RECOVERABLE_GROUP_FAILURES.has(status))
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
