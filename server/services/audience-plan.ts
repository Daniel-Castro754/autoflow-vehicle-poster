import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { parseSqliteTimestamp } from './profile-capacity.ts'

const MAX_TARGETS = 20
const OBSERVATION_TTL_MS = 24 * 60 * 60 * 1000

export function canonicalGroupTarget(value: unknown): string {
  if (typeof value !== 'string') return ''
  const parts = value
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean)
  const url = parts.find((part) => /^https?:\/\/(?:www\.|m\.)?facebook\.com\/groups\//i.test(part))
  if (url) {
    const id = url.match(/\/groups\/([a-z0-9._-]+)(?=[/?#]|$)/i)?.[1]
    return id ? 'id:' + id.toLowerCase() : ''
  }
  const name = parts[0]
    ?.normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  return name && !/^https?:/i.test(parts[0]) ? 'name:' + name : ''
}

export function audienceTargetKey(values: readonly string[]) {
  const keys = [...new Set(values.map(canonicalGroupTarget).filter(Boolean))].sort()
  return createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0, 24)
}

export function groupOutcomeIdentityMethod(item: unknown): 'id' | 'exact_name' | '' {
  if (!item || typeof item !== 'object') return ''
  const outcome = item as Record<string, unknown>
  if (outcome.identityMatched !== true) return ''
  const target = canonicalGroupTarget(outcome.expected)
  if (target.startsWith('id:')) {
    const expected = String(outcome.expectedGroupId || '')
      .trim()
      .toLowerCase()
    const observed = String(outcome.observedGroupId || '')
      .trim()
      .toLowerCase()
    return expected === target.slice(3) && observed === expected ? 'id' : ''
  }
  return target && target === canonicalGroupTarget(outcome.observedName) ? 'exact_name' : ''
}

export function verifiedGroupOutcomeTargets(outcomes: readonly unknown[]) {
  return new Set(
    outcomes.flatMap((item) => {
      if (!groupOutcomeIdentityMethod(item)) return []
      const outcome = item as Record<string, unknown>
      return outcome.status === 'confirmed' &&
        outcome.availability === 'selected' &&
        outcome.permission === 'allowed'
        ? [canonicalGroupTarget(outcome.expected)]
        : []
    }),
  )
}

export function matchesAuthorizedAudience(
  targets: readonly string[],
  report: Record<string, unknown>,
) {
  const selected = Array.isArray(report.selectedGroups) ? report.selectedGroups : []
  const outcomes = Array.isArray(report.groupOutcomes) ? report.groupOutcomes : []
  const verified = verifiedGroupOutcomeTargets(outcomes)
  const authorized = new Set(targets.map(canonicalGroupTarget))
  const observedIds = outcomes
    .map((outcome) =>
      String(outcome?.observedGroupId || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean)
  return (
    selected.length === authorized.size &&
    outcomes.length === authorized.size &&
    verified.size === authorized.size &&
    new Set(observedIds).size === observedIds.length &&
    selected.every((target) => authorized.has(canonicalGroupTarget(target))) &&
    new Set(selected.map(canonicalGroupTarget)).size === authorized.size &&
    [...authorized].every((target) => verified.has(target)) &&
    (!Array.isArray(report.missingGroups) || report.missingGroups.length === 0)
  )
}

export type AudiencePlan = {
  source: 'campaign' | 'historical' | 'configured' | 'marketplace_only'
  campaignId: number | null
  requiredTargets: string[]
  targetKey: string
  restriction:
    | 'groups_disabled'
    | 'targets_not_configured'
    | 'incomplete_historical_targets'
    | 'required_target_unavailable'
    | 'ambiguous_required_targets'
    | null
  ambiguityReason?: string
}

type GroupObservation = {
  name: string
  url: string
  active: number
  profileStatus: string | null
  observedAt: string | null
}

const targetValue = (group: { name: string; url: string }) =>
  group.url ? group.name + ' | ' + group.url : group.name

function targetList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value
    .filter((target): target is string => {
      const key = canonicalGroupTarget(target)
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, MAX_TARGETS)
}

function readObject(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value ?? '{}'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function readCommandAudienceSnapshot(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  commandUid: string,
) {
  const row = db
    .prepare(
      "SELECT details FROM publication_job_events WHERE organization_id=? AND publication_job_id=? AND event_type IN ('draft_validation_started','filling_started') AND json_valid(details)=1 AND json_extract(details,'$.commandUid')=? ORDER BY id DESC LIMIT 1",
    )
    .get(organizationId, jobId, commandUid) as { details: string } | undefined
  return readObject(row?.details)
}

export function readCampaignReservationTargets(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
  lease: string,
  campaignId: number,
) {
  const rows = db
    .prepare(
      `SELECT a.target_value target,a.group_name name,a.group_url url FROM campaign_group_reservations r
     JOIN campaign_job_group_assignments a ON a.organization_id=r.organization_id
       AND a.campaign_id=r.campaign_id AND a.publication_job_id=r.publication_job_id
       AND a.group_id=r.group_id AND a.group_key=r.group_key
     WHERE r.organization_id=? AND r.social_account_id=? AND r.publication_job_id=? AND r.lease_token=?
       AND r.campaign_id=? AND r.status='active' AND datetime(r.expires_at)>CURRENT_TIMESTAMP`,
    )
    .all(org, accountId, jobId, lease, campaignId) as Array<{
    target: string
    name: string
    url: string
  }>
  return rows.map((row) => row.target || targetValue(row))
}

// Only an explicit choice at creation can opt a managed job out of configured groups.
// Retries, campaigns and incomplete historical evidence cannot remove required targets.
export function marketplaceOnlyRequested(db: DatabaseSync, org: number, jobId: number) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM publication_job_events WHERE organization_id=? AND publication_job_id=?
       AND event_type='created' AND json_valid(details)=1
       AND json_extract(details,'$.audienceMode')='marketplace_only' LIMIT 1`,
      )
      .get(org, jobId),
  )
}

function historicalAudience(db: DatabaseSync, org: number, jobId: number) {
  const event = db
    .prepare(
      "SELECT details FROM publication_job_events WHERE organization_id=? AND publication_job_id=? AND event_type IN ('filling_started','retry_requested') AND json_valid(details)=1 AND json_type(details,'$.authorizedGroupTargets')='array' ORDER BY id DESC LIMIT 1",
    )
    .get(org, jobId) as { details: string } | undefined
  if (event) {
    const details = readObject(event.details)
    return {
      targets: targetList(details.authorizedGroupTargets),
      incomplete: details.requiredTargetsIncomplete === true,
    }
  }
  const row = db
    .prepare('SELECT fill_report report FROM publication_jobs WHERE organization_id=? AND id=?')
    .get(org, jobId) as { report: string | null } | undefined
  const report = readObject(row?.report)
  const targets = targetList([
    ...(Array.isArray(report.groupOutcomes)
      ? report.groupOutcomes.map((outcome) => outcome?.expected)
      : []),
    ...(Array.isArray(report.selectedGroups) ? report.selectedGroups : []),
    ...(Array.isArray(report.missingGroups) ? report.missingGroups : []),
  ])
  return { targets, incomplete: Number(report.groupsExpected) > targets.length }
}

function readProfileObservations(db: DatabaseSync, org: number, accountId: number | null) {
  return db
    .prepare(
      'SELECT g.name,g.url,g.active,gp.availability_status profileStatus,gp.last_collected_at observedAt FROM marketplace_groups g LEFT JOIN marketplace_group_profiles gp ON gp.organization_id=g.organization_id AND gp.group_id=g.id AND gp.social_account_id=? WHERE g.organization_id=? ORDER BY g.priority,g.id',
    )
    .all(accountId, org) as GroupObservation[]
}

function isFreshObservation(group: GroupObservation, now: number) {
  const observed = parseSqliteTimestamp(group.observedAt)
  return observed !== null && observed <= now && now - observed <= OBSERVATION_TTL_MS
}

export function readJobAudiencePlan(
  db: DatabaseSync,
  org: number,
  accountId: number | null,
  jobId: number,
  now = Date.now(),
): AudiencePlan {
  const settings = db
    .prepare(
      'SELECT fill_groups enabled,target_groups targets FROM organization_settings WHERE organization_id=?',
    )
    .get(org) as { enabled: number; targets: string } | undefined
  const campaign = db
    .prepare(
      "SELECT campaign_id id,assigned_groups_count assignedCount FROM campaign_jobs WHERE organization_id=? AND publication_job_id=? AND disposition IN ('created','expedited') ORDER BY id DESC LIMIT 1",
    )
    .get(org, jobId) as { id: number; assignedCount: number } | undefined
  const assigned = campaign
    ? (db
        .prepare(
          'SELECT target_value target,group_name name,group_url url FROM campaign_job_group_assignments WHERE organization_id=? AND publication_job_id=? ORDER BY rank_position,id LIMIT 20',
        )
        .all(org, jobId) as Array<{ target: string; name: string; url: string }>)
    : []
  const historical = campaign
    ? { targets: [], incomplete: false }
    : historicalAudience(db, org, jobId)
  if (
    !campaign &&
    !historical.targets.length &&
    !historical.incomplete &&
    (settings?.enabled === 0 || marketplaceOnlyRequested(db, org, jobId))
  ) {
    return {
      source: 'marketplace_only',
      campaignId: null,
      requiredTargets: [],
      targetKey: audienceTargetKey([]),
      restriction: null,
    }
  }
  const groups = readProfileObservations(db, org, accountId)
  let configured: unknown = []
  if (!campaign && !historical.targets.length) {
    try {
      configured = JSON.parse(settings?.targets || '[]')
    } catch {
      /* malformed legacy settings */
    }
  }
  const active = groups.filter((group) => group.active === 1)
  const requiredTargets = targetList(
    campaign
      ? assigned.map((row) => row.target || targetValue(row))
      : historical.targets.length
        ? historical.targets
        : active.length
          ? active.map(targetValue)
          : configured,
  )
  const labelsWithIds = new Set(
    requiredTargets
      .filter((target) => canonicalGroupTarget(target).startsWith('id:'))
      .map((target) =>
        canonicalGroupTarget(
          target.split('|').find((part) => part.trim() && !/^https?:/i.test(part.trim())),
        ),
      ),
  )
  const ambiguousTargets = requiredTargets.filter((target) =>
    labelsWithIds.has(canonicalGroupTarget(target)),
  )
  const byKey = new Map(groups.map((group) => [canonicalGroupTarget(targetValue(group)), group]))
  const hasUnavailable = requiredTargets.some((target) => {
    const observation = byKey.get(canonicalGroupTarget(target))
    return (
      observation &&
      (observation.active !== 1 ||
        (isFreshObservation(observation, now) && observation.profileStatus === 'restricted'))
    )
  })
  return {
    source: campaign
      ? 'campaign'
      : historical.targets.length || historical.incomplete
        ? 'historical'
        : 'configured',
    campaignId: campaign?.id ?? null,
    requiredTargets,
    targetKey: audienceTargetKey(requiredTargets),
    ...(ambiguousTargets.length
      ? {
          ambiguityReason:
            'Identidade ambígua nos destinos obrigatórios ' +
            ambiguousTargets.map((target) => '"' + target.slice(0, 120) + '"').join(', ') +
            '. Confirme o ID de cada grupo.',
        }
      : {}),
    restriction:
      historical.incomplete || (campaign && campaign.assignedCount > requiredTargets.length)
        ? 'incomplete_historical_targets'
        : settings?.enabled !== 1
          ? 'groups_disabled'
          : requiredTargets.length === 0
            ? 'targets_not_configured'
            : ambiguousTargets.length
              ? 'ambiguous_required_targets'
              : hasUnavailable
                ? 'required_target_unavailable'
                : null,
  }
}

export function recordProfileAudienceOutcomes(
  db: DatabaseSync,
  org: number,
  accountId: number,
  targets: readonly string[],
  outcomes: readonly unknown[],
) {
  if (!targets.length) return
  const allowed = new Set(targets.map(canonicalGroupTarget))
  const groups = db
    .prepare('SELECT id,name,url FROM marketplace_groups WHERE organization_id=?')
    .all(org) as Array<{ id: number; name: string; url: string }>
  const verified = verifiedGroupOutcomeTargets(outcomes)
  const upsert = db.prepare(
    `INSERT INTO marketplace_group_profiles
      (organization_id,group_id,social_account_id,availability_status,last_collected_at)
      VALUES (?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(organization_id,group_id,social_account_id) DO UPDATE SET
        availability_status=excluded.availability_status,last_collected_at=excluded.last_collected_at,
        last_seen_at=excluded.last_seen_at,updated_at=CURRENT_TIMESTAMP
      WHERE marketplace_group_profiles.last_collected_at IS NULL
        OR datetime(excluded.last_collected_at)>=datetime(marketplace_group_profiles.last_collected_at)`,
  )
  for (const item of outcomes) {
    if (!groupOutcomeIdentityMethod(item)) continue
    const outcome = item as Record<string, unknown>
    const key = canonicalGroupTarget(outcome.expected)
    if (!allowed.has(key)) continue
    const status = verified.has(key)
      ? 'available'
      : outcome.status === 'platform_restricted' && outcome.permission === 'denied'
        ? 'restricted'
        : ''
    if (!status) continue
    const matching = groups.filter((group) => canonicalGroupTarget(targetValue(group)) === key)
    if (matching.length === 1) upsert.run(org, matching[0].id, accountId, status)
  }
}

export function hasNewAudienceObservation(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  unresolvedKeys: ReadonlySet<string>,
  completedAt: number,
  now: number,
) {
  if (!unresolvedKeys.size) return false
  return readProfileObservations(db, organizationId, accountId).some(
    (group) =>
      group.active === 1 &&
      group.profileStatus === 'available' &&
      isFreshObservation(group, now) &&
      (parseSqliteTimestamp(group.observedAt) ?? 0) > completedAt &&
      unresolvedKeys.has(canonicalGroupTarget(targetValue(group))),
  )
}
