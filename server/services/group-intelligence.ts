import type { DatabaseSync } from 'node:sqlite'

const DAY_MS = 86_400_000
const MIN_HISTORY_INTERVAL_MS = 6 * 3_600_000
export const DEFAULT_STALE_DAYS = 7
export const GROSS_MEMBERS_DISCLAIMER =
  'Soma bruta dos membros dos grupos coletados. Não representa alcance real nem pessoas únicas, pois os mesmos usuários podem participar de vários grupos.'

export type AvailabilityStatus = 'available' | 'unavailable' | 'restricted' | 'unknown'

export type ParsedMemberCount = {
  count: number | null
  raw: string
  approximate: boolean
}

export type GroupObservationInput = {
  name?: unknown
  url?: unknown
  groupKey?: unknown
  memberCount?: unknown
  memberCountRaw?: unknown
  isApproximate?: unknown
  privacy?: unknown
  availabilityStatus?: unknown
  collectedAt?: unknown
  category?: unknown
  city?: unknown
  state?: unknown
}

export type GrowthMetric = {
  delta: number | null
  percent: number | null
  baselineCount: number | null
  baselineAt: string | null
}

export type GroupProfileAssociation = {
  accountId: number
  label: string
  browserProfile: string
  availabilityStatus: AvailabilityStatus
  lastSeenAt: string
  lastCollectedAt: string | null
  lastMemberCount: number | null
}

export type GroupIntelligenceItem = {
  id: number
  name: string
  url: string
  groupKey: string
  active: boolean
  priority: number
  category: string
  city: string
  state: string
  regionLabel: string
  privacy: string
  memberCount: number
  memberCountRaw: string
  memberCountApproximate: boolean
  memberUpdatedAt: string | null
  lastCollectedAt: string | null
  lastFoundAt: string | null
  availabilityStatus: AvailabilityStatus
  stale: boolean
  staleDays: number | null
  successCount: number
  failureCount: number
  confirmedPublications: number
  growth7d: GrowthMetric
  growth30d: GrowthMetric
  growth90d: GrowthMetric
  participatingProfiles: GroupProfileAssociation[]
}

export type ProfileCoverageSummary = {
  accountId: number
  label: string
  browserProfile: string
  totalGroups: number
  availableGroups: number
  restrictedGroups: number
  unavailableGroups: number
  groupsWithData: number
  grossMembersSum: number
  confirmedPublications: number
}

export type GroupsIntelligenceResponse = {
  summary: {
    totalRegistered: number
    totalActive: number
    totalWithData: number
    totalStale: number
    staleThresholdDays: number
    grossMembersSum: number
    grossMembersDisclaimer: string
    hasApproximateValues: boolean
    averageMembersPerGroup: number
    confirmedPublicationsTotal: number
    topGrowingGroups: Array<{
      id: number
      name: string
      groupKey: string
      memberCount: number
      memberCountApproximate: boolean
      windowDays: 7 | 30 | 90
      delta: number
      percent: number | null
    }>
    profileCoverage: ProfileCoverageSummary[]
    availableCategories: string[]
    availableRegions: string[]
  }
  groups: GroupIntelligenceItem[]
}

export type GroupsIntelligenceFilter = {
  search?: string
  category?: string
  region?: string
  profileId?: number | null
  staleOnly?: boolean
  sortBy?:
    | 'members_desc'
    | 'members_asc'
    | 'growth_30d_desc'
    | 'publications_desc'
    | 'updated_desc'
    | 'priority_asc'
    | 'name_asc'
  staleThresholdDays?: number
  nowMs?: number
}

function normalizeText(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function normalizeNameKey(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractStableGroupIdentity(urlInput: unknown, keyInput: unknown) {
  const rawUrl = String(urlInput || '').trim()
  const urlMatch = rawUrl.match(
    /^https?:\/\/(?:www\.|m\.)?facebook\.com\/groups\/([A-Za-z0-9._-]+)/i,
  )
  const rawKey = String(keyInput || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
  const validKey = (urlMatch?.[1] || (/^[A-Za-z0-9._-]{2,140}$/.test(rawKey) ? rawKey : '')).slice(
    0,
    140,
  )
  const canonicalUrl = validKey ? `https://www.facebook.com/groups/${validKey}` : ''
  return { groupKey: validKey, url: canonicalUrl }
}

export function parseMemberCountText(rawInput: unknown): ParsedMemberCount {
  const text = String(rawInput || '')
    .replace(/\u00a0/g, ' ')
    .trim()
  if (!text) return { count: null, raw: '', approximate: false }

  const abbrWithUnit = text.match(
    /(\d+(?:[.,]\d+)?)\s*(milh[oõ]es|milh[aã]o|millones|mill[oó]n|millions?|mi|mil|m|k)\b(?:\s*(?:de\s+)?(?:membros|members|miembros))?/i,
  )
  if (abbrWithUnit) {
    const numStr = abbrWithUnit[1]
    const unit = normalizeText(abbrWithUnit[2])
    let factor = 1
    if (unit === 'mil' || unit === 'k') factor = 1_000
    else if (
      ['mi', 'm', 'milhao', 'milhoes', 'million', 'millions', 'millon', 'millones'].includes(unit)
    )
      factor = 1_000_000
    const numeric = Number(numStr.replace(',', '.'))
    if (Number.isFinite(numeric) && numeric > 0) {
      const count = Math.round(numeric * factor)
      if (count > 0 && count <= 500_000_000) {
        return {
          count,
          raw: abbrWithUnit[0].replace(/\s+/g, ' ').trim().slice(0, 80),
          approximate: true,
        }
      }
    }
  }

  const exactWithLabel = text.match(
    /(\d{1,3}(?:[.,\s]\d{3})+|\d+)\s*(?:membros|members|miembros)\b/i,
  )
  if (exactWithLabel) {
    const digits = exactWithLabel[1].replace(/[.,\s]/g, '')
    const count = Number(digits)
    if (Number.isSafeInteger(count) && count > 0 && count <= 500_000_000) {
      return {
        count,
        raw: exactWithLabel[0].replace(/\s+/g, ' ').trim().slice(0, 80),
        approximate: false,
      }
    }
  }

  // Standalone integer string (e.g. "850" or "1.250")
  if (/^\d{1,3}(?:[.,\s]\d{3})+$/.test(text) || /^\d+$/.test(text)) {
    const digits = text.replace(/[.,\s]/g, '')
    const count = Number(digits)
    if (Number.isSafeInteger(count) && count > 0 && count <= 500_000_000) {
      return { count, raw: text.slice(0, 80), approximate: false }
    }
  }

  return { count: null, raw: '', approximate: false }
}

export function normalizeGroupPrivacy(input: unknown): string {
  const norm = normalizeText(input)
  if (!norm) return ''
  if (/\b(?:privado|private)\b/.test(norm)) return 'Privado'
  if (/\b(?:publico|public)\b/.test(norm)) return 'Público'
  return ''
}

export function normalizeAvailability(input: unknown): AvailabilityStatus {
  const value = String(input || '')
    .trim()
    .toLowerCase()
  if (value === 'available' || value === 'unavailable' || value === 'restricted') return value
  return 'unknown'
}

export function inferGroupCategory(name: string, explicitCategory = ''): string {
  const clean = String(explicitCategory || '')
    .trim()
    .slice(0, 60)
  if (clean) return clean
  const norm = normalizeText(name)
  if (/\b(?:moto|motos|motocicleta|motocicletas|duas rodas)\b/.test(norm)) return 'Motos'
  if (
    /\b(?:carro|carros|veiculo|veiculos|automovel|automoveis|seminovo|seminovos|auto|autos|feirao|repasse|picape|caminhao|caminhoes|utilitario)\b/.test(
      norm,
    )
  )
    return 'Veículos'
  if (
    /\b(?:classificado|classificados|bazar|compra e venda|vendas|olx|desapego|anuncio)\b/.test(norm)
  )
    return 'Classificados'
  if (/\b(?:regiao|regional|cidade|sul|norte|leste|oeste|vale|serra|litoral|estado)\b/.test(norm))
    return 'Regional'
  return 'Geral'
}

function parseIsoTimestamp(value: unknown, fallbackIso: string): string {
  const raw = String(value || '').trim()
  if (!raw) return fallbackIso
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw
  const ms = Date.parse(normalized)
  if (!Number.isFinite(ms)) return fallbackIso
  // Reject wildly future timestamps (> 10 minutes ahead of now).
  if (ms > Date.now() + 10 * 60_000) return fallbackIso
  return new Date(ms).toISOString()
}

function toMs(value: string | null | undefined): number | null {
  if (!value) return null
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

function regionLabelFor(city: string, state: string): string {
  const c = city.trim()
  const s = state.trim().toUpperCase()
  if (c && s) return `${c} - ${s}`
  if (s) return s
  if (c) return c
  return ''
}

export function ingestGroupObservations(
  db: DatabaseSync,
  organizationId: number,
  accountId: number | null,
  rawObservations: unknown[],
  options: { defaultCollectedAt?: string; allowCreateDiscovered?: boolean } = {},
) {
  const nowIso = parseIsoTimestamp(options.defaultCollectedAt, new Date().toISOString())
  const allowCreate = options.allowCreateDiscovered !== false
  const items = Array.isArray(rawObservations) ? rawObservations.slice(0, 250) : []
  const result = {
    received: items.length,
    updated: 0,
    created: 0,
    historyRecorded: 0,
    skippedAmbiguous: 0,
    failedCountPreserved: 0,
  }
  if (!items.length) return result

  // Pre-scan incoming name-only entries to detect homonymous groups in the same batch.
  const nameOnlyOccurrences = new Map<string, number>()
  const parsedBatch = items.map((raw) => {
    const record =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as GroupObservationInput) : {}
    const identity = extractStableGroupIdentity(record.url, record.groupKey)
    const name = String(record.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180)
    const nameKey = normalizeNameKey(name)
    if (!identity.groupKey && nameKey) {
      nameOnlyOccurrences.set(nameKey, (nameOnlyOccurrences.get(nameKey) || 0) + 1)
    }
    const parsedFromRaw = parseMemberCountText(record.memberCountRaw)
    let memberCount: number | null = parsedFromRaw.count
    let memberCountRaw = parsedFromRaw.raw
    let isApproximate = parsedFromRaw.approximate
    if (memberCount === null && typeof record.memberCount === 'number') {
      if (
        Number.isSafeInteger(record.memberCount) &&
        record.memberCount > 0 &&
        record.memberCount <= 500_000_000
      ) {
        memberCount = record.memberCount
        isApproximate = Boolean(record.isApproximate)
        memberCountRaw = String(record.memberCountRaw || '')
          .trim()
          .slice(0, 80)
      }
    } else if (memberCount !== null && typeof record.isApproximate === 'boolean') {
      isApproximate = isApproximate || record.isApproximate
    }
    const privacy = normalizeGroupPrivacy(record.privacy)
    const availabilityStatus = normalizeAvailability(record.availabilityStatus)
    const collectedAt = parseIsoTimestamp(record.collectedAt, nowIso)
    const category = String(record.category || '')
      .trim()
      .slice(0, 60)
    const city = String(record.city || '')
      .trim()
      .slice(0, 80)
    const state = String(record.state || '')
      .trim()
      .slice(0, 20)
    return {
      name,
      nameKey,
      groupKey: identity.groupKey,
      url: identity.url,
      memberCount,
      memberCountRaw,
      isApproximate,
      privacy,
      availabilityStatus,
      collectedAt,
      category,
      city,
      state,
    }
  })

  type ExistingGroupRow = {
    id: number
    name: string
    url: string
    groupKey: string
    memberCount: number
    memberCountRaw: string
    memberCountApproximate: number
    privacy: string
    category: string
    city: string
    state: string
    availabilityStatus: string
  }

  const loadExisting = () =>
    db
      .prepare(
        `SELECT id,name,url,group_key groupKey,member_count memberCount,
          member_count_raw memberCountRaw,member_count_approximate memberCountApproximate,
          privacy,category,city,state,availability_status availabilityStatus
         FROM marketplace_groups WHERE organization_id=? ORDER BY id`,
      )
      .all(organizationId) as ExistingGroupRow[]

  const existing = loadExisting()
  const byKey = new Map<string, ExistingGroupRow>()
  const byName = new Map<string, ExistingGroupRow[]>()
  const registerRow = (row: ExistingGroupRow) => {
    if (row.groupKey) byKey.set(row.groupKey.toLowerCase(), row)
    const nk = normalizeNameKey(row.name)
    if (nk) {
      const list = byName.get(nk) || []
      list.push(row)
      byName.set(nk, list)
    }
  }
  for (const row of existing) registerRow(row)

  let maxPriority =
    Number(
      (
        db
          .prepare(
            'SELECT COALESCE(MAX(priority),0) value FROM marketplace_groups WHERE organization_id=?',
          )
          .get(organizationId) as { value?: number } | undefined
      )?.value || 0,
    ) || 0

  const selectLastHistory = db.prepare(
    `SELECT member_count memberCount,member_count_raw memberCountRaw,collected_at collectedAt
     FROM marketplace_group_member_history
     WHERE organization_id=? AND group_id=?
     ORDER BY collected_at DESC, id DESC LIMIT 1`,
  )
  const insertHistory = db.prepare(
    `INSERT INTO marketplace_group_member_history
      (organization_id,group_id,social_account_id,member_count,member_count_raw,is_approximate,privacy,availability_status,collected_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  )
  const upsertProfile = db.prepare(
    `INSERT INTO marketplace_group_profiles
      (organization_id,group_id,social_account_id,availability_status,last_seen_at,last_collected_at,last_member_count,last_member_count_raw,last_is_approximate,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(organization_id,group_id,social_account_id) DO UPDATE SET
      availability_status=CASE WHEN excluded.availability_status!='unknown'
        AND (marketplace_group_profiles.last_collected_at IS NULL
          OR datetime(excluded.last_collected_at)>=datetime(marketplace_group_profiles.last_collected_at))
        THEN excluded.availability_status ELSE marketplace_group_profiles.availability_status END,
      last_seen_at=MAX(excluded.last_seen_at,marketplace_group_profiles.last_seen_at),
      last_collected_at=CASE WHEN excluded.availability_status!='unknown'
        AND (marketplace_group_profiles.last_collected_at IS NULL
          OR datetime(excluded.last_collected_at)>=datetime(marketplace_group_profiles.last_collected_at))
        THEN excluded.last_collected_at ELSE marketplace_group_profiles.last_collected_at END,
      last_member_count=CASE WHEN excluded.last_member_count IS NOT NULL AND excluded.last_member_count>0 THEN excluded.last_member_count ELSE marketplace_group_profiles.last_member_count END,
      last_member_count_raw=CASE WHEN excluded.last_member_count IS NOT NULL AND excluded.last_member_count>0 THEN excluded.last_member_count_raw ELSE marketplace_group_profiles.last_member_count_raw END,
      last_is_approximate=CASE WHEN excluded.last_member_count IS NOT NULL AND excluded.last_member_count>0 THEN excluded.last_is_approximate ELSE marketplace_group_profiles.last_is_approximate END,
      updated_at=CURRENT_TIMESTAMP`,
  )

  const inExistingTx = (() => {
    try {
      db.exec('SAVEPOINT autoflow_group_ingest')
      return true
    } catch {
      return false
    }
  })()

  try {
    for (const obs of parsedBatch) {
      if (!obs.name && !obs.groupKey) continue

      let target: ExistingGroupRow | null = null
      if (obs.groupKey) {
        target = byKey.get(obs.groupKey.toLowerCase()) || null
        if (!target && obs.nameKey) {
          // Bind to a legacy group ONLY when uniquely 1 same-named row exists with NO group_key/url.
          const homonyms = byName.get(obs.nameKey) || []
          const legacyUnbound = homonyms.filter((row) => !row.groupKey && !row.url)
          if (homonyms.length === 1 && legacyUnbound.length === 1) {
            target = legacyUnbound[0]
          }
        }
      } else {
        // Without a stable identifier, never assume homonymous groups are the same group.
        if (!obs.nameKey || (nameOnlyOccurrences.get(obs.nameKey) || 0) > 1) {
          result.skippedAmbiguous++
          continue
        }
        const homonyms = byName.get(obs.nameKey) || []
        if (homonyms.length > 1) {
          result.skippedAmbiguous++
          continue
        }
        if (homonyms.length === 1) target = homonyms[0]
      }

      if (!target) {
        if (!allowCreate) continue
        maxPriority += 1
        const inferredCategory = inferGroupCategory(obs.name || obs.groupKey, obs.category)
        const insertInfo = db
          .prepare(
            `INSERT INTO marketplace_groups
              (organization_id,name,url,group_key,active,priority,city,state,member_count,member_count_raw,member_count_approximate,member_updated_at,privacy,category,availability_status,last_collected_at,last_found_at)
             VALUES (?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            organizationId,
            obs.name || obs.groupKey,
            obs.url,
            obs.groupKey,
            maxPriority,
            obs.city,
            obs.state,
            obs.memberCount ?? 0,
            obs.memberCount ? obs.memberCountRaw : '',
            obs.memberCount && obs.isApproximate ? 1 : 0,
            obs.memberCount ? obs.collectedAt : null,
            obs.privacy,
            inferredCategory,
            obs.availabilityStatus,
            obs.collectedAt,
            obs.collectedAt,
          )
        target = {
          id: Number(insertInfo.lastInsertRowid),
          name: obs.name || obs.groupKey,
          url: obs.url,
          groupKey: obs.groupKey,
          memberCount: obs.memberCount ?? 0,
          memberCountRaw: obs.memberCount ? obs.memberCountRaw : '',
          memberCountApproximate: obs.memberCount && obs.isApproximate ? 1 : 0,
          privacy: obs.privacy,
          category: inferredCategory,
          city: obs.city,
          state: obs.state,
          availabilityStatus: obs.availabilityStatus,
        }
        registerRow(target)
        result.created++
      } else {
        // Never replace a known member_count > 0 with 0 when collection fails or omits count.
        const hasValidCount = obs.memberCount !== null && obs.memberCount > 0
        if (!hasValidCount && target.memberCount > 0) {
          result.failedCountPreserved++
        }
        const nextName = obs.name || target.name
        const nextUrl = target.url || obs.url
        const nextGroupKey = target.groupKey || obs.groupKey
        const nextMemberCount = hasValidCount ? obs.memberCount! : target.memberCount
        const nextMemberRaw = hasValidCount ? obs.memberCountRaw : target.memberCountRaw
        const nextMemberApprox = hasValidCount
          ? obs.isApproximate
            ? 1
            : 0
          : target.memberCountApproximate
        const nextPrivacy = obs.privacy || target.privacy
        const nextCategory = target.category || inferGroupCategory(nextName, obs.category)
        const nextCity = target.city || obs.city
        const nextState = target.state || obs.state
        const nextAvailability =
          obs.availabilityStatus !== 'unknown'
            ? obs.availabilityStatus
            : (target.availabilityStatus as AvailabilityStatus)

        db.prepare(
          `UPDATE marketplace_groups SET
            name=?,url=?,group_key=?,
            member_count=?,member_count_raw=?,member_count_approximate=?,
            member_updated_at=CASE WHEN ? THEN ? ELSE member_updated_at END,
            privacy=?,category=?,city=?,state=?,availability_status=?,
            last_collected_at=?,last_found_at=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=?`,
        ).run(
          nextName,
          nextUrl,
          nextGroupKey,
          nextMemberCount,
          nextMemberRaw,
          nextMemberApprox,
          hasValidCount ? 1 : 0,
          obs.collectedAt,
          nextPrivacy,
          nextCategory,
          nextCity,
          nextState,
          nextAvailability,
          obs.collectedAt,
          obs.collectedAt,
          target.id,
          organizationId,
        )
        target.name = nextName
        target.url = nextUrl
        target.groupKey = nextGroupKey
        target.memberCount = nextMemberCount
        target.memberCountRaw = nextMemberRaw
        target.memberCountApproximate = nextMemberApprox
        target.privacy = nextPrivacy
        target.category = nextCategory
        target.city = nextCity
        target.state = nextState
        target.availabilityStatus = nextAvailability
        if (target.groupKey) byKey.set(target.groupKey.toLowerCase(), target)
        result.updated++
      }

      if (accountId && Number.isSafeInteger(accountId) && accountId > 0) {
        upsertProfile.run(
          organizationId,
          target.id,
          accountId,
          obs.availabilityStatus,
          obs.collectedAt,
          obs.collectedAt,
          obs.memberCount && obs.memberCount > 0 ? obs.memberCount : null,
          obs.memberCount && obs.memberCount > 0 ? obs.memberCountRaw : '',
          obs.memberCount && obs.memberCount > 0 && obs.isApproximate ? 1 : 0,
        )
      }

      if (obs.memberCount !== null && obs.memberCount > 0) {
        const last = selectLastHistory.get(organizationId, target.id) as
          { memberCount: number; memberCountRaw: string; collectedAt: string } | undefined
        const lastMs = toMs(last?.collectedAt)
        const obsMs = toMs(obs.collectedAt) ?? Date.now()
        const changed =
          !last ||
          last.memberCount !== obs.memberCount ||
          (obs.memberCountRaw && last.memberCountRaw !== obs.memberCountRaw)
        const intervalPassed =
          lastMs === null || Math.abs(obsMs - lastMs) >= MIN_HISTORY_INTERVAL_MS
        if (changed || intervalPassed) {
          insertHistory.run(
            organizationId,
            target.id,
            accountId && accountId > 0 ? accountId : null,
            obs.memberCount,
            obs.memberCountRaw,
            obs.isApproximate ? 1 : 0,
            obs.privacy || target.privacy,
            obs.availabilityStatus,
            obs.collectedAt,
          )
          result.historyRecorded++
        }
      }
    }

    if (inExistingTx) db.exec('RELEASE SAVEPOINT autoflow_group_ingest')
    return result
  } catch (error) {
    if (inExistingTx) {
      try {
        db.exec('ROLLBACK TO SAVEPOINT autoflow_group_ingest')
        db.exec('RELEASE SAVEPOINT autoflow_group_ingest')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

export function recordGroupConfirmedPublications(
  db: DatabaseSync,
  organizationId: number,
  publicationJobId: number,
  vehicleId: number,
  socialAccountId: number | null,
  selectedTargets: string[],
  confirmedAt?: string,
) {
  if (!Array.isArray(selectedTargets) || !selectedTargets.length) return 0
  const groups = db
    .prepare(
      'SELECT id,name,url,group_key groupKey FROM marketplace_groups WHERE organization_id=?',
    )
    .all(organizationId) as Array<{ id: number; name: string; url: string; groupKey: string }>
  const byKey = new Map(groups.filter((g) => g.groupKey).map((g) => [g.groupKey.toLowerCase(), g]))
  const byName = new Map<string, typeof groups>()
  for (const g of groups) {
    const nk = normalizeNameKey(g.name)
    if (!nk) continue
    const list = byName.get(nk) || []
    list.push(g)
    byName.set(nk, list)
  }

  const timestamp = parseIsoTimestamp(confirmedAt, new Date().toISOString())
  const insertPub = db.prepare(
    `INSERT OR IGNORE INTO marketplace_group_publications
      (organization_id,group_id,publication_job_id,vehicle_id,social_account_id,confirmed_at)
     VALUES (?,?,?,?,?,?)`,
  )
  const syncCount = db.prepare(
    `UPDATE marketplace_groups
     SET confirmed_publications_count=(
       SELECT COUNT(*) FROM marketplace_group_publications
       WHERE organization_id=marketplace_groups.organization_id AND group_id=marketplace_groups.id
     ), updated_at=CURRENT_TIMESTAMP
     WHERE id=? AND organization_id=?`,
  )

  let recorded = 0
  const touched = new Set<number>()
  for (const raw of selectedTargets.slice(0, 20)) {
    const parts = String(raw || '')
      .split('|')
      .map((part) => part.trim())
      .filter(Boolean)
    const urlPart =
      parts.find((part) => /^https?:\/\/(?:www\.|m\.)?facebook\.com\/groups\//i.test(part)) || ''
    const namePart =
      parts.find((part) => part !== urlPart) || (!urlPart ? String(raw || '').trim() : '')
    const { groupKey } = extractStableGroupIdentity(urlPart, '')
    let matched: { id: number } | null = null
    if (groupKey) {
      matched = byKey.get(groupKey.toLowerCase()) || null
    } else if (namePart) {
      const homonyms = byName.get(normalizeNameKey(namePart)) || []
      if (homonyms.length === 1) matched = homonyms[0]
    }
    if (!matched || touched.has(matched.id)) continue
    touched.add(matched.id)
    const changes = insertPub.run(
      organizationId,
      matched.id,
      publicationJobId,
      vehicleId,
      socialAccountId && socialAccountId > 0 ? socialAccountId : null,
      timestamp,
    ).changes
    if (Number(changes) > 0) recorded++
    syncCount.run(matched.id, organizationId)
  }
  return recorded
}

export function computeGrowthWindow(
  pointsAsc: Array<{ memberCount: number; collectedAt: string; ts: number }>,
  windowDays: 7 | 30 | 90,
): GrowthMetric {
  if (pointsAsc.length < 2) {
    return { delta: null, percent: null, baselineCount: null, baselineAt: null }
  }
  const latest = pointsAsc[pointsAsc.length - 1]
  const cutoff = latest.ts - windowDays * DAY_MS
  const earlier = pointsAsc.slice(0, -1).filter((p) => p.ts < latest.ts)
  if (!earlier.length) {
    return { delta: null, percent: null, baselineCount: null, baselineAt: null }
  }

  // Latest point at or before cutoff covers the full window.
  let atOrBefore: (typeof earlier)[number] | null = null
  for (const point of earlier) {
    if (point.ts <= cutoff) atOrBefore = point
    else break
  }

  // Earliest point inside the window that still spans at least half the window (or 12h for 7d).
  const minSpanMs = windowDays === 7 ? 12 * 3_600_000 : windowDays * 0.5 * DAY_MS
  const inside =
    earlier.find((point) => point.ts > cutoff && latest.ts - point.ts >= minSpanMs) || null

  const baseline =
    atOrBefore && inside
      ? cutoff - atOrBefore.ts <= inside.ts - cutoff
        ? atOrBefore
        : inside
      : atOrBefore || inside

  if (!baseline) {
    return { delta: null, percent: null, baselineCount: null, baselineAt: null }
  }
  const delta = latest.memberCount - baseline.memberCount
  const percent =
    baseline.memberCount > 0 ? Math.round((delta / baseline.memberCount) * 1000) / 10 : null
  return {
    delta,
    percent,
    baselineCount: baseline.memberCount,
    baselineAt: baseline.collectedAt,
  }
}

export function getGroupsIntelligence(
  db: DatabaseSync,
  organizationId: number,
  filters: GroupsIntelligenceFilter = {},
): GroupsIntelligenceResponse {
  const nowMs = filters.nowMs ?? Date.now()
  const staleThresholdDays = Math.max(1, Number(filters.staleThresholdDays) || DEFAULT_STALE_DAYS)

  const groupRows = db
    .prepare(
      `SELECT id,name,url,group_key groupKey,active,priority,
        success_count successCount,failure_count failureCount,last_found_at lastFoundAt,
        city,state,member_count memberCount,member_count_raw memberCountRaw,
        member_count_approximate memberCountApproximate,member_updated_at memberUpdatedAt,
        privacy,category,availability_status availabilityStatus,
        last_collected_at lastCollectedAt,confirmed_publications_count confirmedPublicationsCount
       FROM marketplace_groups WHERE organization_id=? ORDER BY priority,id`,
    )
    .all(organizationId) as Array<{
    id: number
    name: string
    url: string
    groupKey: string
    active: number
    priority: number
    successCount: number
    failureCount: number
    lastFoundAt: string | null
    city: string
    state: string
    memberCount: number
    memberCountRaw: string
    memberCountApproximate: number
    memberUpdatedAt: string | null
    privacy: string
    category: string
    availabilityStatus: string
    lastCollectedAt: string | null
    confirmedPublicationsCount: number
  }>

  const historyRows = db
    .prepare(
      `SELECT group_id groupId,member_count memberCount,collected_at collectedAt
       FROM marketplace_group_member_history
       WHERE organization_id=?
       ORDER BY group_id, collected_at ASC, id ASC`,
    )
    .all(organizationId) as Array<{ groupId: number; memberCount: number; collectedAt: string }>

  const historyByGroup = new Map<
    number,
    Array<{ memberCount: number; collectedAt: string; ts: number }>
  >()
  for (const row of historyRows) {
    const ts = toMs(row.collectedAt)
    if (ts === null) continue
    const list = historyByGroup.get(row.groupId) || []
    list.push({ memberCount: row.memberCount, collectedAt: row.collectedAt, ts })
    historyByGroup.set(row.groupId, list)
  }

  const profileRows = db
    .prepare(
      `SELECT gp.group_id groupId,gp.social_account_id accountId,gp.availability_status availabilityStatus,
        gp.last_seen_at lastSeenAt,gp.last_collected_at lastCollectedAt,gp.last_member_count lastMemberCount,
        a.label,COALESCE(a.browser_profile,'') browserProfile
       FROM marketplace_group_profiles gp
       JOIN social_accounts a ON a.id=gp.social_account_id AND a.organization_id=gp.organization_id
       WHERE gp.organization_id=?
       ORDER BY a.label, gp.social_account_id`,
    )
    .all(organizationId) as Array<{
    groupId: number
    accountId: number
    availabilityStatus: string
    lastSeenAt: string
    lastCollectedAt: string | null
    lastMemberCount: number | null
    label: string
    browserProfile: string
  }>

  const profilesByGroup = new Map<number, GroupProfileAssociation[]>()
  for (const row of profileRows) {
    const list = profilesByGroup.get(row.groupId) || []
    list.push({
      accountId: row.accountId,
      label: row.label,
      browserProfile: row.browserProfile,
      availabilityStatus: normalizeAvailability(row.availabilityStatus),
      lastSeenAt: row.lastSeenAt,
      lastCollectedAt: row.lastCollectedAt,
      lastMemberCount: row.lastMemberCount,
    })
    profilesByGroup.set(row.groupId, list)
  }

  const pubCountsByGroup = new Map<number, number>()
  const pubRows = db
    .prepare(
      `SELECT group_id groupId, COUNT(*) total
       FROM marketplace_group_publications
       WHERE organization_id=?
       GROUP BY group_id`,
    )
    .all(organizationId) as Array<{ groupId: number; total: number }>
  for (const row of pubRows) pubCountsByGroup.set(row.groupId, Number(row.total) || 0)

  const pubCountsByAccount = new Map<number, number>()
  const pubByAccountRows = db
    .prepare(
      `SELECT social_account_id accountId, COUNT(*) total
       FROM marketplace_group_publications
       WHERE organization_id=? AND social_account_id IS NOT NULL
       GROUP BY social_account_id`,
    )
    .all(organizationId) as Array<{ accountId: number; total: number }>
  for (const row of pubByAccountRows) pubCountsByAccount.set(row.accountId, Number(row.total) || 0)

  const allAccounts = db
    .prepare(
      `SELECT id accountId,label,COALESCE(browser_profile,'') browserProfile
       FROM social_accounts WHERE organization_id=? ORDER BY label,id`,
    )
    .all(organizationId) as Array<{ accountId: number; label: string; browserProfile: string }>

  const enriched: GroupIntelligenceItem[] = groupRows.map((row) => {
    const points = historyByGroup.get(row.id) || []
    const lastCollected = row.lastCollectedAt || row.memberUpdatedAt || null
    const lastMs = toMs(lastCollected)
    const staleDays = lastMs !== null ? Math.max(0, Math.floor((nowMs - lastMs) / DAY_MS)) : null
    const stale = lastMs === null || (staleDays !== null && staleDays >= staleThresholdDays)
    const confirmedPublications = Math.max(
      pubCountsByGroup.get(row.id) || 0,
      Number(row.confirmedPublicationsCount) || 0,
    )
    const category = inferGroupCategory(row.name, row.category)
    const regionLabel = regionLabelFor(row.city || '', row.state || '')
    return {
      id: row.id,
      name: row.name,
      url: row.url || '',
      groupKey: row.groupKey || '',
      active: Boolean(row.active),
      priority: row.priority,
      category,
      city: row.city || '',
      state: (row.state || '').toUpperCase(),
      regionLabel,
      privacy: row.privacy || '',
      memberCount: Number(row.memberCount) || 0,
      memberCountRaw: row.memberCountRaw || '',
      memberCountApproximate: Boolean(row.memberCountApproximate),
      memberUpdatedAt: row.memberUpdatedAt || null,
      lastCollectedAt: lastCollected,
      lastFoundAt: row.lastFoundAt || null,
      availabilityStatus: normalizeAvailability(row.availabilityStatus),
      stale,
      staleDays,
      successCount: Number(row.successCount) || 0,
      failureCount: Number(row.failureCount) || 0,
      confirmedPublications,
      growth7d: computeGrowthWindow(points, 7),
      growth30d: computeGrowthWindow(points, 30),
      growth90d: computeGrowthWindow(points, 90),
      participatingProfiles: profilesByGroup.get(row.id) || [],
    }
  })

  // Consolidated indicators computed across the organization's entire catalog.
  const groupsWithData = enriched.filter((g) => g.memberCount > 0 || g.lastCollectedAt !== null)
  const groupsWithMemberCount = enriched.filter((g) => g.memberCount > 0)
  const grossMembersSum = groupsWithMemberCount.reduce((sum, g) => sum + g.memberCount, 0)
  const averageMembersPerGroup = groupsWithMemberCount.length
    ? Math.round(grossMembersSum / groupsWithMemberCount.length)
    : 0
  const hasApproximateValues = groupsWithMemberCount.some((g) => g.memberCountApproximate)
  const confirmedPublicationsTotal = enriched.reduce((sum, g) => sum + g.confirmedPublications, 0)

  const topGrowingGroups = enriched
    .map((g) => {
      if (g.growth30d.delta !== null && g.growth30d.delta > 0) {
        return {
          id: g.id,
          name: g.name,
          groupKey: g.groupKey,
          memberCount: g.memberCount,
          memberCountApproximate: g.memberCountApproximate,
          windowDays: 30 as const,
          delta: g.growth30d.delta,
          percent: g.growth30d.percent,
        }
      }
      if (g.growth7d.delta !== null && g.growth7d.delta > 0) {
        return {
          id: g.id,
          name: g.name,
          groupKey: g.groupKey,
          memberCount: g.memberCount,
          memberCountApproximate: g.memberCountApproximate,
          windowDays: 7 as const,
          delta: g.growth7d.delta,
          percent: g.growth7d.percent,
        }
      }
      if (g.growth90d.delta !== null && g.growth90d.delta > 0) {
        return {
          id: g.id,
          name: g.name,
          groupKey: g.groupKey,
          memberCount: g.memberCount,
          memberCountApproximate: g.memberCountApproximate,
          windowDays: 90 as const,
          delta: g.growth90d.delta,
          percent: g.growth90d.percent,
        }
      }
      return null
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => b.delta - a.delta)
    .slice(0, 5)

  const groupById = new Map(enriched.map((g) => [g.id, g]))
  const profileCoverage: ProfileCoverageSummary[] = allAccounts.map((acc) => {
    const linked = profileRows.filter((row) => row.accountId === acc.accountId)
    let availableGroups = 0
    let restrictedGroups = 0
    let unavailableGroups = 0
    let withData = 0
    let grossMembers = 0
    for (const assoc of linked) {
      const status = normalizeAvailability(assoc.availabilityStatus)
      if (status === 'available') availableGroups++
      else if (status === 'restricted') restrictedGroups++
      else if (status === 'unavailable') unavailableGroups++
      const g = groupById.get(assoc.groupId)
      const count = g?.memberCount || assoc.lastMemberCount || 0
      if (count > 0 || assoc.lastCollectedAt) withData++
      if (count > 0) grossMembers += count
    }
    return {
      accountId: acc.accountId,
      label: acc.label,
      browserProfile: acc.browserProfile,
      totalGroups: linked.length,
      availableGroups,
      restrictedGroups,
      unavailableGroups,
      groupsWithData: withData,
      grossMembersSum: grossMembers,
      confirmedPublications: pubCountsByAccount.get(acc.accountId) || 0,
    }
  })

  const availableCategories = [...new Set(enriched.map((g) => g.category).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b, 'pt-BR'),
  )
  const availableRegions = [...new Set(enriched.map((g) => g.regionLabel).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b, 'pt-BR'),
  )

  // Apply interactive filters.
  const searchKey = normalizeText(filters.search || '')
  const categoryFilter = String(filters.category || '').trim()
  const regionFilter = String(filters.region || '').trim()
  const profileId =
    filters.profileId && Number.isSafeInteger(filters.profileId) ? filters.profileId : null

  let filtered = enriched.filter((group) => {
    if (searchKey) {
      const hay = normalizeText(
        `${group.name} ${group.groupKey} ${group.city} ${group.state} ${group.category}`,
      )
      if (!hay.includes(searchKey)) return false
    }
    if (categoryFilter && categoryFilter !== 'all' && group.category !== categoryFilter) {
      return false
    }
    if (
      regionFilter &&
      regionFilter !== 'all' &&
      group.regionLabel !== regionFilter &&
      group.state !== regionFilter.toUpperCase()
    ) {
      return false
    }
    if (profileId !== null) {
      if (!group.participatingProfiles.some((p) => p.accountId === profileId)) return false
    }
    if (filters.staleOnly && !group.stale) return false
    return true
  })

  const sortBy = filters.sortBy || 'members_desc'
  filtered = [...filtered].sort((a, b) => {
    switch (sortBy) {
      case 'members_asc':
        return a.memberCount - b.memberCount || a.priority - b.priority
      case 'growth_30d_desc':
        return (
          (b.growth30d.delta ?? Number.NEGATIVE_INFINITY) -
            (a.growth30d.delta ?? Number.NEGATIVE_INFINITY) || b.memberCount - a.memberCount
        )
      case 'publications_desc':
        return b.confirmedPublications - a.confirmedPublications || b.memberCount - a.memberCount
      case 'updated_desc':
        return (toMs(b.lastCollectedAt) ?? 0) - (toMs(a.lastCollectedAt) ?? 0)
      case 'priority_asc':
        return a.priority - b.priority || a.id - b.id
      case 'name_asc':
        return a.name.localeCompare(b.name, 'pt-BR')
      case 'members_desc':
      default:
        return b.memberCount - a.memberCount || a.priority - b.priority
    }
  })

  return {
    summary: {
      totalRegistered: enriched.length,
      totalActive: enriched.filter((g) => g.active).length,
      totalWithData: groupsWithData.length,
      totalStale: enriched.filter((g) => g.stale).length,
      staleThresholdDays,
      grossMembersSum,
      grossMembersDisclaimer: GROSS_MEMBERS_DISCLAIMER,
      hasApproximateValues,
      averageMembersPerGroup,
      confirmedPublicationsTotal,
      topGrowingGroups,
      profileCoverage,
      availableCategories,
      availableRegions,
    },
    groups: filtered,
  }
}

export function getGroupHistory(
  db: DatabaseSync,
  organizationId: number,
  groupId: number,
  days = 90,
) {
  const group = db
    .prepare(
      `SELECT id,name,url,group_key groupKey,active,category,city,state,privacy,
        member_count memberCount,member_count_raw memberCountRaw,
        member_count_approximate memberCountApproximate,
        availability_status availabilityStatus,last_collected_at lastCollectedAt,
        confirmed_publications_count confirmedPublicationsCount
       FROM marketplace_groups WHERE id=? AND organization_id=?`,
    )
    .get(groupId, organizationId) as Record<string, unknown> | undefined
  if (!group) return null

  const boundedDays = Math.max(7, Math.min(365, Number(days) || 90))
  const cutoffIso = new Date(Date.now() - boundedDays * DAY_MS).toISOString()

  const allHistory = db
    .prepare(
      `SELECT h.id,h.member_count memberCount,h.member_count_raw memberCountRaw,
        h.is_approximate isApproximate,h.privacy,h.availability_status availabilityStatus,
        h.collected_at collectedAt,COALESCE(a.label,'') accountLabel
       FROM marketplace_group_member_history h
       LEFT JOIN social_accounts a ON a.id=h.social_account_id
       WHERE h.organization_id=? AND h.group_id=?
       ORDER BY h.collected_at ASC, h.id ASC`,
    )
    .all(organizationId, groupId) as Array<{
    id: number
    memberCount: number
    memberCountRaw: string
    isApproximate: number
    privacy: string
    availabilityStatus: string
    collectedAt: string
    accountLabel: string
  }>

  const pointsAll = allHistory
    .map((row) => ({
      ...row,
      isApproximate: Boolean(row.isApproximate),
      ts: toMs(row.collectedAt) ?? 0,
    }))
    .filter((row) => row.ts > 0)

  const windowPoints = pointsAll
    .filter((p) => p.collectedAt >= cutoffIso)
    .slice(-180)
    .map(
      ({
        id,
        memberCount,
        memberCountRaw,
        isApproximate,
        privacy,
        availabilityStatus,
        collectedAt,
        accountLabel,
      }) => ({
        id,
        memberCount,
        memberCountRaw,
        isApproximate,
        privacy,
        availabilityStatus,
        collectedAt,
        accountLabel,
      }),
    )

  const publications = db
    .prepare(
      `SELECT p.id,p.publication_job_id jobId,p.vehicle_id vehicleId,p.confirmed_at confirmedAt,
        COALESCE(a.label,'Perfil removido') accountLabel,
        COALESCE(printf('%d %s %s',v.year,v.make,v.model),'Veículo') vehicleTitle
       FROM marketplace_group_publications p
       LEFT JOIN social_accounts a ON a.id=p.social_account_id
       LEFT JOIN vehicles v ON v.id=p.vehicle_id
       WHERE p.organization_id=? AND p.group_id=?
       ORDER BY p.confirmed_at DESC, p.id DESC LIMIT 20`,
    )
    .all(organizationId, groupId) as Array<{
    id: number
    jobId: number
    vehicleId: number
    confirmedAt: string
    accountLabel: string
    vehicleTitle: string
  }>

  return {
    group: {
      ...group,
      active: Boolean(group.active),
      memberCountApproximate: Boolean(group.memberCountApproximate),
      category: inferGroupCategory(String(group.name || ''), String(group.category || '')),
    },
    growth: {
      d7: computeGrowthWindow(pointsAll, 7),
      d30: computeGrowthWindow(pointsAll, 30),
      d90: computeGrowthWindow(pointsAll, 90),
    },
    points: windowPoints.length
      ? windowPoints
      : pointsAll.slice(-180).map((point) => ({
          id: point.id,
          memberCount: point.memberCount,
          memberCountRaw: point.memberCountRaw,
          isApproximate: point.isApproximate,
          privacy: point.privacy,
          availabilityStatus: point.availabilityStatus,
          collectedAt: point.collectedAt,
          accountLabel: point.accountLabel,
        })),
    publications,
  }
}

export function updateGroupMetadata(
  db: DatabaseSync,
  organizationId: number,
  groupId: number,
  patch: { category?: unknown; city?: unknown; state?: unknown; active?: unknown },
) {
  const existing = db
    .prepare(
      'SELECT id,category,city,state,active FROM marketplace_groups WHERE id=? AND organization_id=?',
    )
    .get(groupId, organizationId) as
    { id: number; category: string; city: string; state: string; active: number } | undefined
  if (!existing) return null

  const category =
    patch.category !== undefined
      ? String(patch.category || '')
          .trim()
          .slice(0, 60)
      : existing.category
  const city =
    patch.city !== undefined
      ? String(patch.city || '')
          .trim()
          .slice(0, 80)
      : existing.city
  const state =
    patch.state !== undefined
      ? String(patch.state || '')
          .trim()
          .toUpperCase()
          .slice(0, 20)
      : existing.state
  const active =
    patch.active !== undefined
      ? patch.active === true || patch.active === 1
        ? 1
        : 0
      : existing.active

  db.prepare(
    'UPDATE marketplace_groups SET category=?,city=?,state=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
  ).run(category, city, state, active, groupId, organizationId)

  // Keep organization_settings.target_groups synchronized with active groups.
  const activeRows = db
    .prepare(
      'SELECT name,url FROM marketplace_groups WHERE organization_id=? AND active=1 ORDER BY priority,id LIMIT 20',
    )
    .all(organizationId) as Array<{ name: string; url: string }>
  const targets = activeRows.map((row) => (row.url ? `${row.name} | ${row.url}` : row.name))
  db.prepare(
    'UPDATE organization_settings SET target_groups=?,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?',
  ).run(JSON.stringify(targets), organizationId)

  return { id: groupId, category, city, state, active: Boolean(active) }
}

function escapeCsvCell(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  let raw = String(value ?? '')
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) on text cells.
  if (/^[=+\-@\t\r]/.test(raw)) raw = `'${raw}`
  if (/[;"\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`
  return raw
}

export function exportGroupsIntelligenceCsv(data: GroupsIntelligenceResponse): string {
  const header = [
    'Nome',
    'ID Estável',
    'URL',
    'Categoria',
    'Cidade',
    'UF',
    'Privacidade',
    'Membros',
    'Texto Original Membros',
    'Valor Aproximado',
    'Crescimento 7d',
    'Crescimento 30d',
    'Crescimento 90d',
    'Perfis Participantes',
    'Publicações Confirmadas',
    'Disponibilidade',
    'Última Coleta',
    'Dados Desatualizados',
    'Ativo',
  ]
  const availabilityPt: Record<AvailabilityStatus, string> = {
    available: 'Disponível',
    unavailable: 'Indisponível',
    restricted: 'Restrito',
    unknown: 'Não verificado',
  }
  const formatGrowthCell = (g: GrowthMetric) => (g.delta === null ? '' : g.delta)

  const rows = data.groups.map((group) => [
    group.name,
    group.groupKey,
    group.url,
    group.category,
    group.city,
    group.state,
    group.privacy,
    group.memberCount > 0 ? group.memberCount : '',
    group.memberCountRaw,
    group.memberCount > 0 ? (group.memberCountApproximate ? 'Sim' : 'Não') : '',
    formatGrowthCell(group.growth7d),
    formatGrowthCell(group.growth30d),
    formatGrowthCell(group.growth90d),
    group.participatingProfiles.map((p) => p.label).join(', '),
    group.confirmedPublications,
    availabilityPt[group.availabilityStatus],
    group.lastCollectedAt || '',
    group.stale ? 'Sim' : 'Não',
    group.active ? 'Sim' : 'Não',
  ])

  const lines = [header, ...rows].map((row) => row.map(escapeCsvCell).join(';'))
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
