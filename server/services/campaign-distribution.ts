import { createHash, randomInt, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { logger } from '../lib/logger.ts'
import { serializeBoundedJsonString } from '../lib/bounded-json.ts'
import { GROSS_MEMBERS_DISCLAIMER, type AvailabilityStatus } from './group-intelligence.ts'
import { profileCapacity, parseSqliteTimestamp } from './profile-capacity.ts'
import { publicationReadinessIssues } from './publication-policy.ts'
import { publicationMayExist } from './publication-evidence.ts'
import { marketplaceOnlyRequested } from './audience-plan.ts'
import { openResultConflict } from './result-conflicts.ts'
import { fullHistoryPublicationMayExist } from './execution-reconciliation.ts'
import {
  calculateListingHash,
  DuplicateListingHashError,
  listingSnapshotForVehicle,
  releaseUnpublishedHash,
  reserveListingHash,
} from './duplicate-checker.ts'
import { getAlertCredentials } from './credential-vault.ts'
import { sendTelegramOperational, telegramMonitorSettings } from './telegram-monitor.ts'

export const CAMPAIGN_MAX_MARKETPLACE_GROUPS = 20
export const CAMPAIGN_GROSS_MEMBERS_DISCLAIMER = GROSS_MEMBERS_DISCLAIMER

export const CAMPAIGN_STRATEGIES = ['balanced_rotation', 'top_ranked', 'round_robin'] as const
export type CampaignStrategy = (typeof CAMPAIGN_STRATEGIES)[number]

export type CampaignWeights = {
  members: number
  relevance: number
  history: number
  freshness: number
}

export const DEFAULT_CAMPAIGN_WEIGHTS: CampaignWeights = {
  members: 60,
  relevance: 20,
  history: 10,
  freshness: 10,
}

export type CampaignSettings = {
  defaultStrategy: CampaignStrategy
  maxGroupsPerJob: number
  weights: CampaignWeights
  rotationCooldownHours: number
  updatedAt: string | null
}

export type CampaignProfileSummary = {
  id: number
  label: string
  browserProfile: string
  status: string
  online: boolean
  autonomyMode: string
  centralManaged: boolean
  centralEnabled: boolean
  automationPaused: boolean
  automationPauseReason: string
  usedToday: number
  queuedToday: number
  dailyLimit: number
  remainingDaily: number
  retryAfterSeconds: number
  eligibleGroupCount: number
  grossEligibleMembers: number
  unknownMemberGroupCount: number
  eligibleForLaunch: boolean
  blockReason: string
  blockMessage: string
}

export type RankedGroupItem = {
  id: number
  name: string
  url: string
  groupKey: string
  targetValue: string
  active: boolean
  priority: number
  category: string
  city: string
  state: string
  regionLabel: string
  privacy: string
  availabilityStatus: AvailabilityStatus
  memberCount: number | null
  memberCountKnown: boolean
  memberCountRaw: string
  memberCountApproximate: boolean
  lastCollectedAt: string | null
  confirmedPublications: number
  successCount: number
  failureCount: number
  score: number
  scoreMembers: number
  scoreRelevance: number
  scoreHistory: number
  scoreFreshness: number
  eligibleAccountIds: number[]
  restrictedAccountIds: number[]
  activeReservation: {
    publicationJobId: number
    accountId: number
    campaignId: number | null
    expiresAt: string
  } | null
}

export type PlannedGroupAssignment = {
  groupId: number
  groupKey: string
  groupName: string
  groupUrl: string
  targetValue: string
  rankPosition: number
  score: number
  scoreMembers: number
  scoreRelevance: number
  scoreHistory: number
  scoreFreshness: number
  memberCount: number | null
  memberCountKnown: boolean
  memberCountApproximate: boolean
  rotationBucket: number
}

export type CampaignLaunchInput = {
  name?: unknown
  accountIds?: unknown
  vehicleIds?: unknown
  strategy?: unknown
  maxGroupsPerJob?: unknown
  weights?: unknown
  idempotencyKey?: unknown
  triggerSource?: unknown
}

export type CampaignLaunchDeps = {
  isAdmin: (auth: { userId: number; organizationId: number }) => boolean
  canWriteVehicle: (vehicleId: number, auth: { userId: number; organizationId: number }) => boolean
  allowedExtensionAccount: (
    accountId: number,
    auth: { userId: number; organizationId: number },
  ) => unknown
  publicationDuplicateRisk: (
    organizationId: number,
    vehicleId: number,
    excludeJobId?: number,
  ) => (Record<string, unknown> & { message: string }) | null
  groupTarget: (group: { name: string; url: string }) => string
  recordJobEvent: (
    organizationId: number,
    jobId: number,
    eventType: string,
    createdBy?: number | null,
    details?: Record<string, unknown>,
    fromAccountId?: number | null,
    toAccountId?: number | null,
  ) => void
}

export class CampaignError extends Error {
  status: number
  code: string
  details?: Record<string, unknown>
  constructor(status: number, message: string, code: string, details?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

const campaignTablesCache = new WeakMap<DatabaseSync, boolean>()

export function hasCampaignTables(db: DatabaseSync): boolean {
  const cached = campaignTablesCache.get(db)
  if (cached === true) return true
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('campaigns','campaign_jobs','campaign_job_group_assignments','campaign_group_reservations')",
      )
      .get() as { n?: number } | undefined
    const ok = row?.n === 4
    if (ok) campaignTablesCache.set(db, true)
    return ok
  } catch {
    return false
  }
}

function normalizeText(value: unknown): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clamp(min: number, max: number, value: number): number {
  return Math.max(min, Math.min(max, value))
}

function parseLocationParts(raw: unknown): { city: string; state: string } {
  const cleaned = String(raw || '')
    .replace(/\s*[·•]\s*.*$/, '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .trim()
  if (!cleaned) return { city: '', state: '' }
  const parts = cleaned
    .split(/\s*,\s*|\s+[-–—/]\s+|\s*\/\s*/)
    .map((p) => p.trim())
    .filter(Boolean)
  while (parts.length > 2 && ['brasil', 'brazil', 'br'].includes(normalizeText(parts.at(-1))))
    parts.pop()
  if (parts.length >= 2) {
    return { city: normalizeText(parts[0]), state: normalizeText(parts[1]) }
  }
  return { city: normalizeText(parts[0] || ''), state: '' }
}

const STATE_NAMES: Record<string, string> = {
  ac: 'acre',
  al: 'alagoas',
  ap: 'amapa',
  am: 'amazonas',
  ba: 'bahia',
  ce: 'ceara',
  df: 'distrito federal',
  es: 'espirito santo',
  go: 'goias',
  ma: 'maranhao',
  mt: 'mato grosso',
  ms: 'mato grosso do sul',
  mg: 'minas gerais',
  pa: 'para',
  pb: 'paraiba',
  pr: 'parana',
  pe: 'pernambuco',
  pi: 'piaui',
  rj: 'rio de janeiro',
  rn: 'rio grande do norte',
  rs: 'rio grande do sul',
  ro: 'rondonia',
  rr: 'roraima',
  sc: 'santa catarina',
  sp: 'sao paulo',
  se: 'sergipe',
  to: 'tocantins',
}

function canonicalStateCode(raw: string): string {
  const norm = normalizeText(raw).replace(/^(?:estado de|state of)\s+/, '')
  if (!norm) return ''
  if (Object.hasOwn(STATE_NAMES, norm)) return norm
  const entry = Object.entries(STATE_NAMES).find(([, name]) => name === norm)
  return entry ? entry[0] : ''
}

export function sanitizeCampaignStrategy(
  value: unknown,
  fallback: CampaignStrategy = 'balanced_rotation',
): CampaignStrategy {
  const str = String(value || '').trim()
  return (CAMPAIGN_STRATEGIES as readonly string[]).includes(str)
    ? (str as CampaignStrategy)
    : fallback
}

export function sanitizeMaxGroupsPerJob(value: unknown, fallback = 20): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return clamp(1, CAMPAIGN_MAX_MARKETPLACE_GROUPS, fallback)
  return clamp(1, CAMPAIGN_MAX_MARKETPLACE_GROUPS, Math.floor(parsed))
}

export function parseAndValidateWeights(
  raw: unknown,
  fallback: CampaignWeights = DEFAULT_CAMPAIGN_WEIGHTS,
): CampaignWeights {
  if (raw === undefined || raw === null) return { ...fallback }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignError(400, 'Pesos do ranking inválidos.', 'invalid_weights')
  }
  const obj = raw as Record<string, unknown>
  const members = Number(obj.members ?? fallback.members)
  const relevance = Number(obj.relevance ?? fallback.relevance)
  const history = Number(obj.history ?? fallback.history)
  const freshness = Number(obj.freshness ?? fallback.freshness)
  for (const val of [members, relevance, history, freshness]) {
    if (!Number.isInteger(val) || val < 0 || val > 100) {
      throw new CampaignError(
        400,
        'Cada peso do ranking deve ser um número inteiro entre 0 e 100.',
        'invalid_weights',
      )
    }
  }
  const sum = members + relevance + history + freshness
  if (sum !== 100) {
    throw new CampaignError(
      400,
      `A soma dos pesos do ranking deve ser exatamente 100% (atual: ${sum}%).`,
      'invalid_weights_sum',
    )
  }
  return { members, relevance, history, freshness }
}

export function getCampaignSettings(db: DatabaseSync, organizationId: number): CampaignSettings {
  if (!hasCampaignTables(db)) {
    return {
      defaultStrategy: 'balanced_rotation',
      maxGroupsPerJob: CAMPAIGN_MAX_MARKETPLACE_GROUPS,
      weights: { ...DEFAULT_CAMPAIGN_WEIGHTS },
      rotationCooldownHours: 24,
      updatedAt: null,
    }
  }
  const row = db
    .prepare(
      `SELECT default_strategy defaultStrategy,max_groups_per_job maxGroupsPerJob,
       weight_members weightMembers,weight_relevance weightRelevance,
       weight_history weightHistory,weight_freshness weightFreshness,
       rotation_cooldown_hours rotationCooldownHours,updated_at updatedAt
       FROM campaign_settings WHERE organization_id=?`,
    )
    .get(organizationId) as
    | {
        defaultStrategy: CampaignStrategy
        maxGroupsPerJob: number
        weightMembers: number
        weightRelevance: number
        weightHistory: number
        weightFreshness: number
        rotationCooldownHours: number
        updatedAt: string | null
      }
    | undefined
  if (!row) {
    return {
      defaultStrategy: 'balanced_rotation',
      maxGroupsPerJob: CAMPAIGN_MAX_MARKETPLACE_GROUPS,
      weights: { ...DEFAULT_CAMPAIGN_WEIGHTS },
      rotationCooldownHours: 24,
      updatedAt: null,
    }
  }
  return {
    defaultStrategy: sanitizeCampaignStrategy(row.defaultStrategy),
    maxGroupsPerJob: sanitizeMaxGroupsPerJob(row.maxGroupsPerJob),
    weights: {
      members: row.weightMembers,
      relevance: row.weightRelevance,
      history: row.weightHistory,
      freshness: row.weightFreshness,
    },
    rotationCooldownHours: clamp(0, 720, Number(row.rotationCooldownHours) || 24),
    updatedAt: row.updatedAt || null,
  }
}

export function saveCampaignSettings(
  db: DatabaseSync,
  organizationId: number,
  userId: number,
  raw: unknown,
): CampaignSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CampaignError(400, 'Configurações de campanha inválidas.', 'invalid_settings')
  }
  const current = getCampaignSettings(db, organizationId)
  const body = raw as Record<string, unknown>
  const defaultStrategy =
    body.defaultStrategy !== undefined
      ? sanitizeCampaignStrategy(body.defaultStrategy, current.defaultStrategy)
      : current.defaultStrategy
  if (
    body.defaultStrategy !== undefined &&
    !(CAMPAIGN_STRATEGIES as readonly string[]).includes(String(body.defaultStrategy))
  ) {
    throw new CampaignError(400, 'Estratégia de distribuição inválida.', 'invalid_strategy')
  }
  const maxGroupsPerJob =
    body.maxGroupsPerJob !== undefined
      ? sanitizeMaxGroupsPerJob(body.maxGroupsPerJob, current.maxGroupsPerJob)
      : current.maxGroupsPerJob
  if (
    body.maxGroupsPerJob !== undefined &&
    (!Number.isInteger(Number(body.maxGroupsPerJob)) ||
      Number(body.maxGroupsPerJob) < 1 ||
      Number(body.maxGroupsPerJob) > CAMPAIGN_MAX_MARKETPLACE_GROUPS)
  ) {
    throw new CampaignError(
      400,
      'A quantidade máxima de grupos por trabalho deve ficar entre 1 e 20.',
      'invalid_max_groups',
    )
  }
  const weights = parseAndValidateWeights(body.weights, current.weights)
  const rotationCooldownHours =
    body.rotationCooldownHours !== undefined
      ? Number(body.rotationCooldownHours)
      : current.rotationCooldownHours
  if (
    !Number.isInteger(rotationCooldownHours) ||
    rotationCooldownHours < 0 ||
    rotationCooldownHours > 720
  ) {
    throw new CampaignError(
      400,
      'O intervalo de rotação deve ficar entre 0 e 720 horas.',
      'invalid_cooldown',
    )
  }

  db.prepare(
    `INSERT INTO campaign_settings
      (organization_id,default_strategy,max_groups_per_job,weight_members,weight_relevance,weight_history,weight_freshness,rotation_cooldown_hours,updated_by,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(organization_id) DO UPDATE SET
       default_strategy=excluded.default_strategy,
       max_groups_per_job=excluded.max_groups_per_job,
       weight_members=excluded.weight_members,
       weight_relevance=excluded.weight_relevance,
       weight_history=excluded.weight_history,
       weight_freshness=excluded.weight_freshness,
       rotation_cooldown_hours=excluded.rotation_cooldown_hours,
       updated_by=excluded.updated_by,
       updated_at=CURRENT_TIMESTAMP`,
  ).run(
    organizationId,
    defaultStrategy,
    maxGroupsPerJob,
    weights.members,
    weights.relevance,
    weights.history,
    weights.freshness,
    rotationCooldownHours,
    userId,
  )
  return getCampaignSettings(db, organizationId)
}

function defaultGroupTarget(group: { name: string; url: string }): string {
  const name = String(group.name || '').trim()
  const url = String(group.url || '').trim()
  return url ? `${name} | ${url}` : name
}

function computeAutomotiveRegionalRelevance(
  group: { name: string; category: string; city: string; state: string },
  targetCity: string,
  targetStateCode: string,
): number {
  const normName = normalizeText(group.name)
  const normCategory = normalizeText(group.category)
  let autoPts = 15
  if (
    ['veiculos', 'motos', 'automoveis', 'carros'].includes(normCategory) ||
    /\b(?:carro|carros|veiculo|veiculos|automovel|automoveis|seminovo|seminovos|auto|autos|feirao|repasse|moto|motos|picape|caminhao|caminhoes|utilitario|revenda|concessionaria|automotivo)\b/.test(
      normName,
    )
  ) {
    autoPts = 60
  } else if (
    ['classificados', 'compra e venda'].includes(normCategory) ||
    /\b(?:classificado|classificados|compra e venda|vendas|bazar|olx|negocios)\b/.test(normName)
  ) {
    autoPts = 35
  } else if (normCategory === 'regional') {
    autoPts = 25
  }

  let regionalPts = 0
  const groupCity = normalizeText(group.city)
  const groupStateCode = canonicalStateCode(group.state)
  const targetStateName = targetStateCode ? STATE_NAMES[targetStateCode] || '' : ''
  const nameMatchesCity = Boolean(targetCity && normName.includes(targetCity))
  const nameMatchesState = Boolean(
    (targetStateCode && new RegExp(`\\b${targetStateCode}\\b`).test(normName)) ||
    (targetStateName && normName.includes(targetStateName)),
  )

  if (targetCity && (groupCity === targetCity || nameMatchesCity)) {
    regionalPts = 40
  } else if (targetStateCode && (groupStateCode === targetStateCode || nameMatchesState)) {
    regionalPts = 25
  } else if (groupCity || groupStateCode) {
    regionalPts = 10
  }

  return clamp(0, 100, autoPts + regionalPts)
}

function computeHistoryScore(
  confirmedPublications: number,
  successCount: number,
  failureCount: number,
): number {
  const successes = Math.max(0, confirmedPublications, successCount)
  const failures = Math.max(0, failureCount)
  if (successes === 0 && failures === 0) return 50
  const smoothedRate = (successes + 1) / (successes + failures + 2)
  const volumeBonus = Math.min(20, Math.log2(successes + 1) * 6)
  return round2(clamp(0, 100, smoothedRate * 80 + volumeBonus))
}

function computeFreshnessScore(
  timestamps: Array<string | null | undefined>,
  nowMs: number,
): number {
  let latestMs: number | null = null
  for (const ts of timestamps) {
    const parsed = parseSqliteTimestamp(ts)
    if (parsed !== null && (latestMs === null || parsed > latestMs)) latestMs = parsed
  }
  if (latestMs === null) return 20
  const ageDays = Math.max(0, (nowMs - latestMs) / 86_400_000)
  if (ageDays <= 1) return 100
  if (ageDays <= 3) return 88
  if (ageDays <= 7) return 75
  if (ageDays <= 14) return 55
  if (ageDays <= 30) return 35
  return 15
}

export function rankGroupsForOrganization(
  db: DatabaseSync,
  organizationId: number,
  options: {
    weights?: CampaignWeights
    targetLocation?: string
    accountIds?: number[]
    nowMs?: number
    groupTarget?: (group: { name: string; url: string }) => string
  } = {},
): RankedGroupItem[] {
  const nowMs = options.nowMs ?? Date.now()
  const settings = getCampaignSettings(db, organizationId)
  const weights = options.weights ?? settings.weights
  const totalWeight = Math.max(
    1,
    weights.members + weights.relevance + weights.history + weights.freshness,
  )
  const targetFn = options.groupTarget ?? defaultGroupTarget

  const orgSettings = db
    .prepare(
      'SELECT default_location defaultLocation FROM organization_settings WHERE organization_id=?',
    )
    .get(organizationId) as { defaultLocation?: string } | undefined
  const locParts = parseLocationParts(options.targetLocation || orgSettings?.defaultLocation || '')
  const targetStateCode = canonicalStateCode(locParts.state)

  const accounts = db
    .prepare(
      "SELECT id FROM social_accounts WHERE organization_id=? AND platform='facebook' ORDER BY id",
    )
    .all(organizationId) as Array<{ id: number }>
  const considerAccounts =
    options.accountIds && options.accountIds.length ? options.accountIds : accounts.map((a) => a.id)

  const groupRows = db
    .prepare(
      `SELECT id,name,url,group_key groupKey,active,priority,
       COALESCE(category,'') category,COALESCE(city,'') city,COALESCE(state,'') state,
       COALESCE(privacy,'') privacy,COALESCE(member_count,0) memberCount,
       COALESCE(member_count_raw,'') memberCountRaw,
       COALESCE(member_count_approximate,0) memberCountApproximate,
       member_updated_at memberUpdatedAt,last_collected_at lastCollectedAt,
       last_found_at lastFoundAt,
       COALESCE(availability_status,'unknown') availabilityStatus,
       COALESCE(success_count,0) successCount,COALESCE(failure_count,0) failureCount,
       COALESCE(confirmed_publications_count,0) confirmedPublicationsCount
       FROM marketplace_groups
       WHERE organization_id=?
       ORDER BY priority ASC, id ASC`,
    )
    .all(organizationId) as Array<{
    id: number
    name: string
    url: string
    groupKey: string
    active: number
    priority: number
    category: string
    city: string
    state: string
    privacy: string
    memberCount: number
    memberCountRaw: string
    memberCountApproximate: number
    memberUpdatedAt: string | null
    lastCollectedAt: string | null
    lastFoundAt: string | null
    availabilityStatus: AvailabilityStatus
    successCount: number
    failureCount: number
    confirmedPublicationsCount: number
  }>

  const profileRows = db
    .prepare(
      `SELECT group_id groupId,social_account_id accountId,availability_status availabilityStatus,
       last_member_count lastMemberCount
       FROM marketplace_group_profiles
       WHERE organization_id=?`,
    )
    .all(organizationId) as Array<{
    groupId: number
    accountId: number
    availabilityStatus: AvailabilityStatus
    lastMemberCount: number | null
  }>

  const pubCounts = new Map<number, number>()
  try {
    const pubRows = db
      .prepare(
        `SELECT group_id groupId,COUNT(*) c FROM marketplace_group_publications
         WHERE organization_id=? GROUP BY group_id`,
      )
      .all(organizationId) as Array<{ groupId: number; c: number }>
    for (const row of pubRows) pubCounts.set(row.groupId, row.c)
  } catch {
    /* ignore if table absent in partial test fixture */
  }

  const activeReservations = new Map<
    number,
    { publicationJobId: number; accountId: number; campaignId: number | null; expiresAt: string }
  >()
  if (hasCampaignTables(db)) {
    const resRows = db
      .prepare(
        `SELECT group_id groupId,publication_job_id publicationJobId,social_account_id accountId,
         campaign_id campaignId,expires_at expiresAt
         FROM campaign_group_reservations
         WHERE organization_id=? AND status='active' AND datetime(expires_at)>CURRENT_TIMESTAMP`,
      )
      .all(organizationId) as Array<{
      groupId: number
      publicationJobId: number
      accountId: number
      campaignId: number | null
      expiresAt: string
    }>
    for (const row of resRows) {
      activeReservations.set(row.groupId, {
        publicationJobId: row.publicationJobId,
        accountId: row.accountId,
        campaignId: row.campaignId,
        expiresAt: row.expiresAt,
      })
    }
  }

  const profilesByGroup = new Map<number, Map<number, AvailabilityStatus>>()
  const accountsWithObservedTelemetry = new Set<number>()
  for (const row of profileRows) {
    accountsWithObservedTelemetry.add(row.accountId)
    let map = profilesByGroup.get(row.groupId)
    if (!map) {
      map = new Map()
      profilesByGroup.set(row.groupId, map)
    }
    map.set(row.accountId, row.availabilityStatus)
  }

  // Never treat unknown member counts as 0: known count requires memberCount > 0.
  let maxKnownMembers = 0
  for (const g of groupRows) {
    if (g.memberCount > 0 && g.memberCount > maxKnownMembers) maxKnownMembers = g.memberCount
  }
  const memberScaleRef = Math.max(maxKnownMembers, 10_000)
  const memberScaleDenom = Math.log10(memberScaleRef + 1)

  const ranked: RankedGroupItem[] = groupRows.map((g) => {
    const memberCount: number | null = g.memberCount > 0 ? g.memberCount : null
    const memberCountKnown = memberCount !== null
    const scoreMembers = memberCountKnown
      ? round2(clamp(0, 100, (Math.log10(memberCount + 1) / memberScaleDenom) * 100))
      : 35 // Neutral midpoint for unknown member count — never penalized as zero!

    const scoreRelevance = computeAutomotiveRegionalRelevance(g, locParts.city, targetStateCode)
    const confirmedPublications = Math.max(g.confirmedPublicationsCount, pubCounts.get(g.id) || 0)
    const scoreHistory = computeHistoryScore(confirmedPublications, g.successCount, g.failureCount)
    const scoreFreshness = computeFreshnessScore(
      [g.lastCollectedAt, g.memberUpdatedAt, g.lastFoundAt],
      nowMs,
    )
    const score = round2(
      (scoreMembers * weights.members +
        scoreRelevance * weights.relevance +
        scoreHistory * weights.history +
        scoreFreshness * weights.freshness) /
        totalWeight,
    )

    const globallyBlocked =
      g.availabilityStatus === 'unavailable' || g.availabilityStatus === 'restricted'

    const assocMap = profilesByGroup.get(g.id)
    const eligibleAccountIds: number[] = []
    const restrictedAccountIds: number[] = []

    for (const accId of considerAccounts) {
      if (g.active !== 1) {
        restrictedAccountIds.push(accId)
        continue
      }
      const perProfile = assocMap?.get(accId)
      if (perProfile === 'unavailable' || perProfile === 'restricted') {
        restrictedAccountIds.push(accId)
      } else if (perProfile === 'available') {
        // Explicit per-profile Stage 2 confirmation overrides another profile's restriction.
        eligibleAccountIds.push(accId)
      } else if (perProfile === 'unknown') {
        if (globallyBlocked) restrictedAccountIds.push(accId)
        else eligibleAccountIds.push(accId)
      } else {
        // No direct association row for (group, accId).
        // Excluded if globally restricted/unavailable OR if this profile already reported
        // its Stage 2 group list while this group is only known on other profiles.
        if (
          globallyBlocked ||
          (assocMap && assocMap.size > 0 && accountsWithObservedTelemetry.has(accId))
        ) {
          restrictedAccountIds.push(accId)
        } else {
          eligibleAccountIds.push(accId)
        }
      }
    }

    const regionLabel =
      g.city && g.state ? `${g.city} - ${g.state.toUpperCase()}` : g.state.toUpperCase() || g.city

    return {
      id: g.id,
      name: g.name,
      url: g.url,
      groupKey: g.groupKey,
      targetValue: targetFn({ name: g.name, url: g.url }),
      active: g.active === 1,
      priority: g.priority,
      category: g.category || 'Geral',
      city: g.city,
      state: g.state,
      regionLabel,
      privacy: g.privacy,
      availabilityStatus: g.availabilityStatus,
      memberCount,
      memberCountKnown,
      memberCountRaw: g.memberCountRaw,
      memberCountApproximate: g.memberCountApproximate === 1,
      lastCollectedAt: g.lastCollectedAt || g.memberUpdatedAt || g.lastFoundAt || null,
      confirmedPublications,
      successCount: g.successCount,
      failureCount: g.failureCount,
      score,
      scoreMembers,
      scoreRelevance,
      scoreHistory,
      scoreFreshness,
      eligibleAccountIds,
      restrictedAccountIds,
      activeReservation: activeReservations.get(g.id) || null,
    }
  })

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.memberCountKnown !== b.memberCountKnown) return a.memberCountKnown ? -1 : 1
    if ((b.memberCount ?? -1) !== (a.memberCount ?? -1))
      return (b.memberCount ?? -1) - (a.memberCount ?? -1)
    if (a.priority !== b.priority) return a.priority - b.priority
    if (a.groupKey !== b.groupKey) return a.groupKey.localeCompare(b.groupKey)
    return a.id - b.id
  })

  return ranked
}

export type GroupUsageHistory = {
  lastUsedRoundByGroup: Map<number, number>
  usageCountByGroup: Map<number, number>
  lastAccountByGroup: Map<number, number>
}

export function loadGroupRotationHistory(
  db: DatabaseSync,
  organizationId: number,
  cooldownHours = 24,
): GroupUsageHistory {
  const lastUsedRoundByGroup = new Map<number, number>()
  const usageCountByGroup = new Map<number, number>()
  const lastAccountByGroup = new Map<number, number>()
  if (!hasCampaignTables(db)) {
    return { lastUsedRoundByGroup, usageCountByGroup, lastAccountByGroup }
  }
  const rows = db
    .prepare(
      `SELECT a.group_id groupId,a.social_account_id accountId,
       COALESCE(r.round_number,c.round_number,1) roundNumber,a.id assignmentId
       FROM campaign_job_group_assignments a
       JOIN campaigns c ON c.id=a.campaign_id AND c.organization_id=a.organization_id
       LEFT JOIN campaign_rounds r ON r.id=a.round_id
       WHERE a.organization_id=?
         AND a.status IN ('assigned','reserved','published','released')
         AND (?<=0 OR datetime(a.created_at)>=datetime('now',?))
       ORDER BY COALESCE(r.round_number,c.round_number,1) DESC, a.id DESC
       LIMIT 2000`,
    )
    .all(organizationId, cooldownHours, `-${Math.max(1, cooldownHours)} hours`) as Array<{
    groupId: number
    accountId: number
    roundNumber: number
    assignmentId: number
  }>

  for (const row of rows) {
    usageCountByGroup.set(row.groupId, (usageCountByGroup.get(row.groupId) || 0) + 1)
    if (!lastUsedRoundByGroup.has(row.groupId)) {
      lastUsedRoundByGroup.set(row.groupId, row.roundNumber)
      lastAccountByGroup.set(row.groupId, row.accountId)
    }
  }
  return { lastUsedRoundByGroup, usageCountByGroup, lastAccountByGroup }
}

export type DistributionJobSlot = {
  key: string
  vehicleId: number
  accountId: number
  waveIndex: number
}

export type DistributedSlotResult = {
  key: string
  vehicleId: number
  accountId: number
  waveIndex: number
  rotationSlot: number
  assignments: PlannedGroupAssignment[]
  grossPotentialMembers: number
  hasApproximateMembers: boolean
  unknownMemberGroupsCount: number
}

/**
 * Pure coordinated multi-profile distribution & rotation planner.
 * Guarantees:
 * - No simultaneous overlap of the same group across profiles in the same wave.
 * - Balanced gross potential members across profiles (snake-draft / LPT balancing).
 * - Respects per-profile eligibility & active reservations.
 * - Rotates group sets & profile offsets across consecutive eligible campaign rounds.
 * - Never fabricates extra jobs to complete a round.
 * - Preserves unknown member counts as null (never 0).
 */
export function distributeGroupsForCampaignJobs(
  slots: DistributionJobSlot[],
  rankedGroups: RankedGroupItem[],
  options: {
    strategy: CampaignStrategy
    maxGroupsPerJob: number
    roundNumber: number
    history: GroupUsageHistory
    activeReservedGroupIds?: Set<number>
  },
): Map<string, DistributedSlotResult> {
  const maxPerJob = clamp(1, CAMPAIGN_MAX_MARKETPLACE_GROUPS, options.maxGroupsPerJob)
  const roundNumber = Math.max(1, options.roundNumber)
  const activeReserved = options.activeReservedGroupIds ?? new Set<number>()
  const results = new Map<string, DistributedSlotResult>()

  if (!slots.length) return results

  // Compute median known member count ONLY as an internal virtual weight for tie-balancing
  // unknown-member groups without ever distorting grossPotentialMembers.
  const knownCounts = rankedGroups
    .map((g) => g.memberCount)
    .filter((n): n is number => n !== null && n > 0)
    .sort((a, b) => a - b)
  const virtualUnknownBalanceWeight =
    knownCounts.length > 0 ? knownCounts[Math.floor(knownCounts.length / 2)] : 1000

  // Group slots by waveIndex (wave 0 runs concurrently across profiles, wave 1 next, etc.)
  const waves = new Map<number, DistributionJobSlot[]>()
  for (const slot of slots) {
    const list = waves.get(slot.waveIndex) || []
    list.push(slot)
    waves.set(slot.waveIndex, list)
  }
  const sortedWaveIndexes = [...waves.keys()].sort((a, b) => a - b)

  // Track intra-campaign usage so wave 1 rotates cleanly relative to wave 0 too.
  const intraCampaignUsage = new Map<number, number>()
  const intraCampaignLastAccount = new Map<number, number>()

  for (const waveIndex of sortedWaveIndexes) {
    const waveSlots = [...(waves.get(waveIndex) || [])].sort((a, b) => a.accountId - b.accountId)
    const count = waveSlots.length
    // Rotate starting profile order each campaign round and wave so no profile monopolizes #1.
    const rotateOffset =
      options.strategy === 'top_ranked' ? 0 : (roundNumber - 1 + waveIndex) % count
    const rotatedSlots = waveSlots.map((_, idx) => waveSlots[(idx + rotateOffset) % count])

    const usedInWave = new Set<number>()
    const stateBySlot = rotatedSlots.map((slot, rotPos) => ({
      slot,
      rotationSlot: rotPos,
      assigned: [] as PlannedGroupAssignment[],
      assignedIds: new Set<number>(),
      balanceWeight: 0,
      grossPotentialMembers: 0,
      hasApproximateMembers: false,
      unknownMemberGroupsCount: 0,
      exhausted: false,
    }))

    // Pre-rank candidates per profile in this wave applying rotation preference.
    const candidatesBySlot = new Map<string, RankedGroupItem[]>()
    for (const st of stateBySlot) {
      const accountId = st.slot.accountId
      const eligible = rankedGroups.filter((g) => {
        if (!g.eligibleAccountIds.includes(accountId)) return false
        // In wave 0 (immediate parallel execution), avoid groups currently locked by another profile.
        if (waveIndex === 0 && activeReserved.has(g.id)) {
          if (!g.activeReservation || g.activeReservation.accountId !== accountId) return false
        }
        return true
      })

      const ordered = [...eligible].sort((a, b) => {
        if (options.strategy === 'top_ranked') {
          if (b.score !== a.score) return b.score - a.score
          return a.id - b.id
        }
        // For balanced_rotation and round_robin, prefer groups least recently used across campaigns,
        // and rotate away from groups used in the immediately preceding campaign round or same profile.
        const aPriorRound = options.history.lastUsedRoundByGroup.get(a.id) ?? 0
        const bPriorRound = options.history.lastUsedRoundByGroup.get(b.id) ?? 0
        const aUsedPrevRound = aPriorRound > 0 && aPriorRound >= roundNumber - 1 ? 1 : 0
        const bUsedPrevRound = bPriorRound > 0 && bPriorRound >= roundNumber - 1 ? 1 : 0
        if (aUsedPrevRound !== bUsedPrevRound) return aUsedPrevRound - bUsedPrevRound

        const aUsage =
          (options.history.usageCountByGroup.get(a.id) || 0) + (intraCampaignUsage.get(a.id) || 0)
        const bUsage =
          (options.history.usageCountByGroup.get(b.id) || 0) + (intraCampaignUsage.get(b.id) || 0)
        if (options.strategy === 'round_robin' && aUsage !== bUsage) return aUsage - bUsage

        const aSameAcc =
          (intraCampaignLastAccount.get(a.id) ?? options.history.lastAccountByGroup.get(a.id)) ===
          accountId
            ? 1
            : 0
        const bSameAcc =
          (intraCampaignLastAccount.get(b.id) ?? options.history.lastAccountByGroup.get(b.id)) ===
          accountId
            ? 1
            : 0
        if (aSameAcc !== bSameAcc) return aSameAcc - bSameAcc

        if (aUsage !== bUsage) return aUsage - bUsage
        if (b.score !== a.score) return b.score - a.score
        return a.id - b.id
      })

      candidatesBySlot.set(st.slot.key, ordered)
    }

    // Balanced LPT / snake-draft loop: always give next pick to the non-exhausted slot with
    // fewest assigned groups (or lowest balanced member weight when balanced_rotation).
    while (true) {
      const eligiblePickers = stateBySlot.filter(
        (st) => !st.exhausted && st.assigned.length < maxPerJob,
      )
      if (!eligiblePickers.length) break

      eligiblePickers.sort((a, b) => {
        if (options.strategy === 'balanced_rotation') {
          // Keep group counts within 1 of each other while balancing gross member load!
          if (a.assigned.length !== b.assigned.length) return a.assigned.length - b.assigned.length
          if (a.balanceWeight !== b.balanceWeight) return a.balanceWeight - b.balanceWeight
          return a.rotationSlot - b.rotationSlot
        }
        if (a.assigned.length !== b.assigned.length) return a.assigned.length - b.assigned.length
        return a.rotationSlot - b.rotationSlot
      })

      let pickedAny = false
      for (const picker of eligiblePickers) {
        const pool = candidatesBySlot.get(picker.slot.key) || []
        const chosen = pool.find((g) => !usedInWave.has(g.id) && !picker.assignedIds.has(g.id))
        if (!chosen) {
          picker.exhausted = true
          continue
        }
        usedInWave.add(chosen.id)
        picker.assignedIds.add(chosen.id)
        picker.assigned.push({
          groupId: chosen.id,
          groupKey: chosen.groupKey,
          groupName: chosen.name,
          groupUrl: chosen.url,
          targetValue: chosen.targetValue,
          rankPosition: picker.assigned.length + 1,
          score: chosen.score,
          scoreMembers: chosen.scoreMembers,
          scoreRelevance: chosen.scoreRelevance,
          scoreHistory: chosen.scoreHistory,
          scoreFreshness: chosen.scoreFreshness,
          memberCount: chosen.memberCount,
          memberCountKnown: chosen.memberCountKnown,
          memberCountApproximate: chosen.memberCountApproximate,
          rotationBucket: (roundNumber - 1 + waveIndex) % Math.max(1, count),
        })
        if (chosen.memberCount !== null) {
          picker.grossPotentialMembers += chosen.memberCount
          picker.balanceWeight += chosen.memberCount
        } else {
          picker.unknownMemberGroupsCount++
          picker.balanceWeight += virtualUnknownBalanceWeight
        }
        if (chosen.memberCountApproximate) picker.hasApproximateMembers = true
        intraCampaignUsage.set(chosen.id, (intraCampaignUsage.get(chosen.id) || 0) + 1)
        intraCampaignLastAccount.set(chosen.id, picker.slot.accountId)
        pickedAny = true
        break
      }
      if (!pickedAny) break
    }

    for (const st of stateBySlot) {
      results.set(st.slot.key, {
        key: st.slot.key,
        vehicleId: st.slot.vehicleId,
        accountId: st.slot.accountId,
        waveIndex: st.slot.waveIndex,
        rotationSlot: st.rotationSlot,
        assignments: st.assigned,
        grossPotentialMembers: st.grossPotentialMembers,
        hasApproximateMembers: st.hasApproximateMembers,
        unknownMemberGroupsCount: st.unknownMemberGroupsCount,
      })
    }
  }

  return results
}

export function refreshCampaignStatusInTx(
  db: DatabaseSync,
  organizationId: number,
  campaignId: number,
) {
  if (!hasCampaignTables(db)) return
  const campaign = db
    .prepare('SELECT id,status FROM campaigns WHERE id=? AND organization_id=?')
    .get(campaignId, organizationId) as { id: number; status: string } | undefined
  if (!campaign || campaign.status === 'canceled') return

  const rows = db
    .prepare(
      `SELECT cj.disposition,j.status jobStatus
       FROM campaign_jobs cj
       LEFT JOIN publication_jobs j ON j.id=cj.publication_job_id AND j.organization_id=cj.organization_id
       WHERE cj.organization_id=? AND cj.campaign_id=?`,
    )
    .all(organizationId, campaignId) as Array<{ disposition: string; jobStatus: string | null }>

  const actionable = rows.filter((r) => r.disposition !== 'skipped' && r.jobStatus)
  if (!actionable.length) {
    db.prepare(
      "UPDATE campaigns SET status='blocked',completed_at=COALESCE(completed_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
    ).run(campaignId, organizationId)
    return
  }

  const stillOpen = actionable.some((r) => r.jobStatus === 'pending' || r.jobStatus === 'filling')
  if (stillOpen) {
    if (campaign.status !== 'active') {
      db.prepare(
        "UPDATE campaigns SET status='active',completed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
      ).run(campaignId, organizationId)
    }
    return
  }

  const allCompleted = actionable.every(
    (r) => r.jobStatus === 'completed' || r.jobStatus === 'removed',
  )
  const anyCompleted = actionable.some(
    (r) => r.jobStatus === 'completed' || r.jobStatus === 'removed',
  )
  const nextStatus = allCompleted ? 'completed' : anyCompleted ? 'partial' : 'blocked'
  db.prepare(
    'UPDATE campaigns SET status=?,completed_at=COALESCE(completed_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?',
  ).run(nextStatus, campaignId, organizationId)
}

/**
 * Reconciles stale, orphaned or post-restart active group reservations inside an active transaction.
 * Never retries or destroys evidence for jobs with uncertain publication outcomes.
 */
export function reconcileCampaignReservationsInTx(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { reconciledCount: number; fencedCount: number } {
  if (!hasCampaignTables(db)) return { reconciledCount: 0, fencedCount: 0 }
  const activeRows = (
    organizationId !== undefined
      ? db
          .prepare(
            `SELECT r.id,r.organization_id organizationId,r.group_id groupId,r.campaign_id campaignId,
             r.publication_job_id jobId,r.social_account_id accountId,r.lease_token leaseToken,
             r.expires_at expiresAt,
             j.status jobStatus,j.lease_token jobLeaseToken,j.lease_expires_at jobLeaseExpiresAt,
             j.publish_attempt_at publishAttemptAt,j.fill_report fillReport,
             v.status vehicleStatus,v.sold_at soldAt
             FROM campaign_group_reservations r
             LEFT JOIN publication_jobs j ON j.id=r.publication_job_id AND j.organization_id=r.organization_id
             LEFT JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=r.organization_id
             WHERE r.organization_id=? AND r.status='active'`,
          )
          .all(organizationId)
      : db
          .prepare(
            `SELECT r.id,r.organization_id organizationId,r.group_id groupId,r.campaign_id campaignId,
             r.publication_job_id jobId,r.social_account_id accountId,r.lease_token leaseToken,
             r.expires_at expiresAt,
             j.status jobStatus,j.lease_token jobLeaseToken,j.lease_expires_at jobLeaseExpiresAt,
             j.publish_attempt_at publishAttemptAt,j.fill_report fillReport,
             v.status vehicleStatus,v.sold_at soldAt
             FROM campaign_group_reservations r
             LEFT JOIN publication_jobs j ON j.id=r.publication_job_id AND j.organization_id=r.organization_id
             LEFT JOIN vehicles v ON v.id=j.vehicle_id AND v.organization_id=r.organization_id
             WHERE r.status='active'`,
          )
          .all()
  ) as Array<{
    id: number
    organizationId: number
    groupId: number
    campaignId: number | null
    jobId: number
    accountId: number
    leaseToken: string
    expiresAt: string
    jobStatus: string | null
    jobLeaseToken: string | null
    jobLeaseExpiresAt: string | null
    publishAttemptAt: string | null
    fillReport: string | null
    vehicleStatus: string | null
    soldAt: string | null
  }>

  let reconciledCount = 0
  let fencedCount = 0
  const touchedCampaigns = new Set<string>()
  const publicationRisk = new Map<number, boolean>()

  for (const row of activeRows) {
    const resExpMs = parseSqliteTimestamp(row.expiresAt)
    const jobExpMs = parseSqliteTimestamp(row.jobLeaseExpiresAt)
    const resExpired = resExpMs === null || resExpMs <= now
    const jobLeaseExpired = jobExpMs === null || jobExpMs <= now
    const leaseMismatch = Boolean(row.leaseToken && row.jobLeaseToken !== row.leaseToken)
    const vehicleSold = row.vehicleStatus === 'Vendido' || row.soldAt !== null
    const jobNotFilling = row.jobStatus !== 'filling'

    if (!resExpired && !jobLeaseExpired && !leaseMismatch && !vehicleSold && !jobNotFilling) {
      continue
    }

    if (!publicationRisk.has(row.jobId)) {
      publicationRisk.set(
        row.jobId,
        row.jobStatus !== null &&
          !['completed', 'removed'].includes(row.jobStatus) &&
          fullHistoryPublicationMayExist(db, row.organizationId, row.jobId, {
            status: row.jobStatus,
            publishAttemptAt: row.publishAttemptAt,
            fillReport: row.fillReport,
          }),
      )
    }
    const uncertain = publicationRisk.get(row.jobId) === true

    let nextResStatus: 'released' | 'completed' | 'expired' | 'fenced'
    let releaseReason: string
    let nextAssignStatus: 'assigned' | 'published' | 'released' | 'canceled' | 'failed' | null =
      null

    if (uncertain) {
      nextResStatus = 'fenced'
      releaseReason = 'reconciled_publication_uncertain'
      fencedCount++
    } else if (row.jobStatus === 'completed' || row.jobStatus === 'removed') {
      nextResStatus = 'completed'
      releaseReason = 'reconciled_completed'
      nextAssignStatus = 'published'
    } else if (vehicleSold || row.jobStatus === 'canceled') {
      nextResStatus = 'released'
      releaseReason = vehicleSold ? 'reconciled_vehicle_sold' : 'reconciled_canceled'
      nextAssignStatus = 'canceled'
    } else if (row.jobStatus === 'pending') {
      nextResStatus = 'expired'
      releaseReason = 'reconciled_returned_to_pending'
      nextAssignStatus = 'assigned'
    } else if (row.jobStatus === 'error') {
      nextResStatus = 'released'
      releaseReason = 'reconciled_job_error'
      nextAssignStatus = 'failed'
    } else {
      nextResStatus = 'expired'
      releaseReason = 'reconciled_expired_lease'
      nextAssignStatus = 'released'
    }

    const updated = db
      .prepare(
        `UPDATE campaign_group_reservations
         SET status=?,released_at=CURRENT_TIMESTAMP,release_reason=?
         WHERE id=? AND status='active'`,
      )
      .run(nextResStatus, releaseReason, row.id)

    if (updated.changes === 1) {
      reconciledCount++
      if (nextAssignStatus) {
        db.prepare(
          `UPDATE campaign_job_group_assignments
           SET status=?,updated_at=CURRENT_TIMESTAMP
           WHERE organization_id=? AND publication_job_id=? AND group_id=? AND status='reserved'`,
        ).run(nextAssignStatus, row.organizationId, row.jobId, row.groupId)
      }
      if (row.campaignId !== null) {
        touchedCampaigns.add(`${row.organizationId}:${row.campaignId}`)
      }
    }
  }

  // Also refresh any active campaigns whose jobs have all settled.
  const openCampaigns = (
    organizationId !== undefined
      ? db
          .prepare(
            "SELECT organization_id org,id FROM campaigns WHERE organization_id=? AND status='active'",
          )
          .all(organizationId)
      : db.prepare("SELECT organization_id org,id FROM campaigns WHERE status='active'").all()
  ) as Array<{ org: number; id: number }>
  for (const c of openCampaigns) touchedCampaigns.add(`${c.org}:${c.id}`)

  for (const pair of touchedCampaigns) {
    const [orgStr, campStr] = pair.split(':')
    refreshCampaignStatusInTx(db, Number(orgStr), Number(campStr))
  }

  return { reconciledCount, fencedCount }
}

export function reconcileCampaignReservations(
  db: DatabaseSync,
  organizationId?: number,
  now = Date.now(),
): { reconciledCount: number; fencedCount: number } {
  if (!hasCampaignTables(db)) return { reconciledCount: 0, fencedCount: 0 }
  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    const res = reconcileCampaignReservationsInTx(db, organizationId, now)
    db.exec('COMMIT')
    inTx = false
    return res
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }
}

/**
 * Transactionally reserves assigned groups for a campaign job when execution starts.
 * Must be called INSIDE BEGIN IMMEDIATE of startExecutionCommand / prepare.
 * Prevents concurrent executors from ever holding an active lock on the same group.
 */
export function reserveCampaignGroupsForJobInTx(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  accountId: number,
  leaseToken: string,
  leaseExpiresIso: string,
  options: {
    groupTarget?: (group: { name: string; url: string }) => string
    now?: number
    keepAssignedTargets?: boolean
  } = {},
): {
  hasCampaignAssignments: boolean
  campaignId: number | null
  targetGroups: string[]
  reservedGroupIds: number[]
  skippedLockedGroupIds: number[]
} {
  if (!hasCampaignTables(db)) {
    return {
      hasCampaignAssignments: false,
      campaignId: null,
      targetGroups: [],
      reservedGroupIds: [],
      skippedLockedGroupIds: [],
    }
  }
  const now = options.now ?? Date.now()
  reconcileCampaignReservationsInTx(db, organizationId, now)

  const campaignJob = db
    .prepare(
      `SELECT cj.campaign_id campaignId,cj.round_id roundId,cj.requested_groups_count requestedMax
       FROM campaign_jobs cj
       WHERE cj.organization_id=? AND cj.publication_job_id=? AND cj.disposition IN ('created','expedited')
       ORDER BY cj.id DESC LIMIT 1`,
    )
    .get(organizationId, jobId) as
    { campaignId: number; roundId: number | null; requestedMax: number } | undefined

  if (!campaignJob) {
    return {
      hasCampaignAssignments: false,
      campaignId: null,
      targetGroups: [],
      reservedGroupIds: [],
      skippedLockedGroupIds: [],
    }
  }

  // Release any previous active reservation owned by this same job (e.g. start recovery or retry).
  db.prepare(
    `UPDATE campaign_group_reservations
     SET status='released',released_at=CURRENT_TIMESTAMP,release_reason='superseded_by_new_start'
     WHERE organization_id=? AND publication_job_id=? AND status='active'`,
  ).run(organizationId, jobId)

  const assignedRows = db
    .prepare(
      `SELECT a.id,a.group_id groupId,a.group_key groupKey,a.group_name groupName,
       a.group_url groupUrl,a.target_value targetValue,a.rank_position rankPosition
       FROM campaign_job_group_assignments a
       JOIN marketplace_groups g ON g.id=a.group_id AND g.organization_id=a.organization_id
       LEFT JOIN marketplace_group_profiles gp ON gp.organization_id=a.organization_id
         AND gp.group_id=a.group_id AND gp.social_account_id=?
       WHERE a.organization_id=? AND a.publication_job_id=? AND g.active=1
         AND (?=1 OR (
           gp.availability_status='available'
           OR (
             COALESCE(gp.availability_status,'unknown') NOT IN ('unavailable','restricted')
             AND COALESCE(g.availability_status,'unknown') NOT IN ('unavailable','restricted')
           )
         ))
       ORDER BY a.rank_position ASC, a.id ASC`,
    )
    .all(accountId, organizationId, jobId, options.keepAssignedTargets ? 1 : 0) as Array<{
    id: number
    groupId: number
    groupKey: string
    groupName: string
    groupUrl: string
    targetValue: string
    rankPosition: number
  }>

  const limit = clamp(1, CAMPAIGN_MAX_MARKETPLACE_GROUPS, campaignJob.requestedMax || 20)
  const targetGroups: string[] = []
  const reservedGroupIds: number[] = []
  const skippedLockedGroupIds: number[] = []
  const reservedSet = new Set<number>()

  const insertRes = db.prepare(
    `INSERT OR IGNORE INTO campaign_group_reservations
      (organization_id,group_id,group_key,campaign_id,publication_job_id,social_account_id,lease_token,status,expires_at)
     VALUES (?,?,?,?,?,?,?,'active',?)`,
  )

  for (const row of assignedRows) {
    if (reservedGroupIds.length >= limit) break
    const res = insertRes.run(
      organizationId,
      row.groupId,
      row.groupKey,
      campaignJob.campaignId,
      jobId,
      accountId,
      leaseToken,
      leaseExpiresIso,
    )
    if (res.changes === 1) {
      reservedGroupIds.push(row.groupId)
      reservedSet.add(row.groupId)
      targetGroups.push(
        row.targetValue || defaultGroupTarget({ name: row.groupName, url: row.groupUrl }),
      )
      db.prepare(
        `UPDATE campaign_job_group_assignments
         SET status='reserved',updated_at=CURRENT_TIMESTAMP
         WHERE id=? AND organization_id=?`,
      ).run(row.id, organizationId)
    } else {
      skippedLockedGroupIds.push(row.groupId)
    }
  }

  // If any planned group was momentarily locked by another concurrent profile, try substituting
  // the next highest-ranked unreserved eligible group for this account so concurrency never starves it.
  if (
    !options.keepAssignedTargets &&
    skippedLockedGroupIds.length > 0 &&
    reservedGroupIds.length < limit
  ) {
    const ranked = rankGroupsForOrganization(db, organizationId, {
      accountIds: [accountId],
      nowMs: now,
      groupTarget: options.groupTarget,
    })
    let nextRank = assignedRows.length + 1
    for (const candidate of ranked) {
      if (reservedGroupIds.length >= limit) break
      if (reservedSet.has(candidate.id) || skippedLockedGroupIds.includes(candidate.id)) continue
      if (!candidate.eligibleAccountIds.includes(accountId)) continue
      const res = insertRes.run(
        organizationId,
        candidate.id,
        candidate.groupKey,
        campaignJob.campaignId,
        jobId,
        accountId,
        leaseToken,
        leaseExpiresIso,
      )
      if (res.changes === 1) {
        reservedGroupIds.push(candidate.id)
        reservedSet.add(candidate.id)
        targetGroups.push(candidate.targetValue)
        db.prepare(
          `INSERT INTO campaign_job_group_assignments
            (organization_id,campaign_id,round_id,publication_job_id,social_account_id,
             group_id,group_key,group_name,group_url,target_value,rank_position,
             score,score_members,score_relevance,score_history,score_freshness,
             member_count,member_count_approximate,rotation_bucket,status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'reserved')
           ON CONFLICT(organization_id,publication_job_id,group_id) DO UPDATE SET
             status='reserved',updated_at=CURRENT_TIMESTAMP`,
        ).run(
          organizationId,
          campaignJob.campaignId,
          campaignJob.roundId,
          jobId,
          accountId,
          candidate.id,
          candidate.groupKey,
          candidate.name,
          candidate.url,
          candidate.targetValue,
          nextRank++,
          candidate.score,
          candidate.scoreMembers,
          candidate.scoreRelevance,
          candidate.scoreHistory,
          candidate.scoreFreshness,
          candidate.memberCount,
          candidate.memberCountApproximate ? 1 : 0,
        )
      }
    }
  }

  return {
    hasCampaignAssignments: true,
    campaignId: campaignJob.campaignId,
    targetGroups,
    reservedGroupIds,
    skippedLockedGroupIds,
  }
}

export function extendCampaignReservationsInTx(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  leaseToken: string,
  leaseExpiresIso: string,
) {
  if (!hasCampaignTables(db) || !leaseToken) return
  db.prepare(
    `UPDATE campaign_group_reservations
     SET expires_at=?
     WHERE organization_id=? AND publication_job_id=? AND lease_token=? AND status='active'`,
  ).run(leaseExpiresIso, organizationId, jobId, leaseToken)
}

export function releaseCampaignReservationsForJobInTx(
  db: DatabaseSync,
  organizationId: number,
  jobId: number,
  outcome:
    | 'completed'
    | 'error'
    | 'retry_scheduled'
    | 'awaiting_confirmation'
    | 'fenced'
    | 'canceled'
    | 'vehicle_sold',
  options: {
    selectedGroups?: string[]
    reason?: string
  } = {},
) {
  if (!hasCampaignTables(db)) return
  const reason = String(options.reason || outcome).slice(0, 160)
  const nextResStatus =
    outcome === 'completed' ? 'completed' : outcome === 'fenced' ? 'fenced' : 'released'

  db.prepare(
    `UPDATE campaign_group_reservations
     SET status=?,released_at=CURRENT_TIMESTAMP,release_reason=?
     WHERE organization_id=? AND publication_job_id=? AND status='active'`,
  ).run(nextResStatus, reason, organizationId, jobId)

  if (outcome === 'completed') {
    const selectedNorm = new Set((options.selectedGroups || []).map(normalizeText).filter(Boolean))
    if (selectedNorm.size > 0) {
      const rows = db
        .prepare(
          `SELECT id,group_key groupKey,group_name groupName,target_value targetValue
           FROM campaign_job_group_assignments
           WHERE organization_id=? AND publication_job_id=?`,
        )
        .all(organizationId, jobId) as Array<{
        id: number
        groupKey: string
        groupName: string
        targetValue: string
      }>
      for (const row of rows) {
        const matched =
          selectedNorm.has(normalizeText(row.targetValue)) ||
          selectedNorm.has(normalizeText(row.groupName)) ||
          (row.groupKey && [...selectedNorm].some((s) => s.includes(normalizeText(row.groupKey))))
        db.prepare(
          `UPDATE campaign_job_group_assignments SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        ).run(matched ? 'published' : 'released', row.id)
      }
    } else {
      db.prepare(
        `UPDATE campaign_job_group_assignments
         SET status='published',updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND publication_job_id=? AND status IN ('reserved','assigned')`,
      ).run(organizationId, jobId)
    }
  } else if (outcome === 'retry_scheduled') {
    db.prepare(
      `UPDATE campaign_job_group_assignments
       SET status='assigned',updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND status='reserved'`,
    ).run(organizationId, jobId)
  } else if (outcome === 'error') {
    db.prepare(
      `UPDATE campaign_job_group_assignments
       SET status='failed',updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND status IN ('reserved','assigned')`,
    ).run(organizationId, jobId)
  } else if (outcome === 'canceled' || outcome === 'vehicle_sold') {
    db.prepare(
      `UPDATE campaign_job_group_assignments
       SET status='canceled',updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND status IN ('reserved','assigned')`,
    ).run(organizationId, jobId)
  } else if (outcome === 'awaiting_confirmation') {
    db.prepare(
      `UPDATE campaign_job_group_assignments
       SET status='released',updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND publication_job_id=? AND status='reserved'`,
    ).run(organizationId, jobId)
  }

  const linkedCampaigns = db
    .prepare(
      `SELECT DISTINCT campaign_id campaignId FROM campaign_jobs
       WHERE organization_id=? AND publication_job_id=?`,
    )
    .all(organizationId, jobId) as Array<{ campaignId: number }>
  for (const row of linkedCampaigns) {
    refreshCampaignStatusInTx(db, organizationId, row.campaignId)
  }
}

type EvaluatedPair = {
  vehicleId: number
  vehicleLabel: string
  accountId: number
  accountLabel: string
  disposition: 'created' | 'expedited' | 'skipped'
  existingJobId: number | null
  blockReason: string
  blockMessage: string
  alreadyImmediateInActiveCampaignId: number | null
}

function isProfileOnline(account: { status: string; lastSeenAt: string | null }, nowMs: number) {
  const seen = parseSqliteTimestamp(account.lastSeenAt)
  return (
    account.status === 'connected' &&
    seen !== null &&
    seen <= nowMs + 60_000 &&
    nowMs - seen <= 300_000
  )
}

export function listCampaignProfiles(
  db: DatabaseSync,
  organizationId: number,
  rankedGroups?: RankedGroupItem[],
  nowMs = Date.now(),
  options: { unmeteredImmediate?: boolean } = {},
): CampaignProfileSummary[] {
  const policyRow = db
    .prepare(
      'SELECT central_managed managed,enabled FROM autonomy_policies WHERE organization_id=?',
    )
    .get(organizationId) as { managed: number; enabled: number } | undefined
  const centralManaged = policyRow?.managed === 1
  const centralEnabled = policyRow?.enabled === 1

  const accounts = db
    .prepare(
      `SELECT a.id,a.label,a.browser_profile browserProfile,a.status,a.last_seen_at lastSeenAt,
       a.automation_paused automationPaused,COALESCE(a.automation_pause_reason,'') automationPauseReason,
       u.active ownerActive,
       COALESCE(ap.mode,'disabled') autonomyMode
       FROM social_accounts a
       JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
       LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
         AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
       WHERE a.organization_id=? AND a.platform='facebook'
       ORDER BY a.id ASC`,
    )
    .all(organizationId) as Array<{
    id: number
    label: string
    browserProfile: string | null
    status: string
    lastSeenAt: string | null
    automationPaused: number
    automationPauseReason: string
    ownerActive: number
    autonomyMode: string
  }>

  const groups = rankedGroups ?? rankGroupsForOrganization(db, organizationId, { nowMs })

  return accounts.map((acc) => {
    const cap = profileCapacity(db, organizationId, acc.id, nowMs)
    const eligibleGroups = groups.filter((g) => g.eligibleAccountIds.includes(acc.id))
    let grossEligibleMembers = 0
    let unknownMemberGroupCount = 0
    for (const g of eligibleGroups) {
      if (g.memberCount !== null) grossEligibleMembers += g.memberCount
      else unknownMemberGroupCount++
    }

    let blockReason = ''
    let blockMessage = ''
    if (acc.ownerActive !== 1) {
      blockReason = 'profile_owner_inactive'
      blockMessage = 'Usuário proprietário do perfil está inativo.'
    } else if (!acc.browserProfile?.trim()) {
      blockReason = 'profile_browser_missing'
      blockMessage = 'Perfil do Brave não possui diretório configurado.'
    } else if (acc.automationPaused === 1) {
      blockReason = 'profile_paused'
      blockMessage = acc.automationPauseReason || 'Automação pausada neste perfil.'
    } else if (centralManaged && !centralEnabled && !options.unmeteredImmediate) {
      blockReason = 'central_disabled'
      blockMessage = 'Autorização global da Central de Autonomia está desligada.'
    } else if (centralManaged && acc.autonomyMode === 'disabled') {
      blockReason = 'profile_mode_disabled'
      blockMessage = 'Perfil desativado na política central de autonomia.'
    } else if (centralManaged && acc.autonomyMode === 'manual') {
      blockReason = 'profile_mode_manual'
      blockMessage =
        'Perfil em modo manual (ative modo Full ou Supervisionado para campanhas autônomas).'
    }

    return {
      id: acc.id,
      label: acc.label,
      browserProfile: acc.browserProfile || '',
      status: acc.status,
      online: isProfileOnline(acc, nowMs),
      autonomyMode: centralManaged ? acc.autonomyMode : 'legacy',
      centralManaged,
      centralEnabled,
      automationPaused: acc.automationPaused === 1,
      automationPauseReason: acc.automationPauseReason,
      usedToday: cap.used,
      queuedToday: cap.queuedToday,
      dailyLimit: cap.dailyLimit,
      remainingDaily: Math.max(0, cap.dailyLimit - cap.queuedToday),
      retryAfterSeconds: cap.retryAfterSeconds,
      eligibleGroupCount: eligibleGroups.length,
      grossEligibleMembers,
      unknownMemberGroupCount,
      eligibleForLaunch: !blockReason,
      blockReason,
      blockMessage,
    }
  })
}

function evaluateCampaignPlan(
  db: DatabaseSync,
  auth: { userId: number; organizationId: number },
  input: {
    accountIds: number[]
    vehicleIds?: number[]
    strategy: CampaignStrategy
    maxGroupsPerJob: number
    weights: CampaignWeights
    roundNumber: number
    cooldownHours: number
    nowMs: number
    unmeteredImmediate: boolean
  },
  deps: Pick<
    CampaignLaunchDeps,
    'canWriteVehicle' | 'allowedExtensionAccount' | 'publicationDuplicateRisk' | 'groupTarget'
  >,
) {
  const org = auth.organizationId
  const rankedGroups = rankGroupsForOrganization(db, org, {
    weights: input.weights,
    accountIds: input.accountIds,
    nowMs: input.nowMs,
    groupTarget: deps.groupTarget,
  })
  const allProfiles = listCampaignProfiles(db, org, rankedGroups, input.nowMs, {
    unmeteredImmediate: input.unmeteredImmediate,
  })
  const profileMap = new Map(allProfiles.map((p) => [p.id, p]))
  const selectedProfiles = input.accountIds
    .map((id) => profileMap.get(id))
    .filter((p): p is CampaignProfileSummary => Boolean(p))

  const vehicles = (
    input.vehicleIds && input.vehicleIds.length
      ? db
          .prepare(
            `SELECT v.id,v.year,v.make,v.model,v.trim,v.price,v.km,v.location,v.description,
             v.status,v.sold_at soldAt,v.vehicle_type vehicleType,v.transmission,
             v.fuel_type fuelType,v.body_type bodyType,v.exterior_color exteriorColor,
             v.interior_color interiorColor,v.vehicle_condition condition,
             (SELECT COUNT(*) FROM vehicle_images vi WHERE vi.vehicle_id=v.id AND vi.organization_id=v.organization_id) imageCount
             FROM vehicles v
             WHERE v.organization_id=? AND v.id IN (${input.vehicleIds.map(() => '?').join(',')})
             ORDER BY v.id ASC`,
          )
          .all(org, ...input.vehicleIds)
      : db
          .prepare(
            `SELECT v.id,v.year,v.make,v.model,v.trim,v.price,v.km,v.location,v.description,
             v.status,v.sold_at soldAt,v.vehicle_type vehicleType,v.transmission,
             v.fuel_type fuelType,v.body_type bodyType,v.exterior_color exteriorColor,
             v.interior_color interiorColor,v.vehicle_condition condition,
             (SELECT COUNT(*) FROM vehicle_images vi WHERE vi.vehicle_id=v.id AND vi.organization_id=v.organization_id) imageCount
             FROM vehicles v
             WHERE v.organization_id=? AND v.status!='Vendido' AND v.sold_at IS NULL
             ORDER BY v.id ASC`,
          )
          .all(org)
  ) as Array<{
    id: number
    year: number
    make: string
    model: string
    trim: string
    price: number
    km: number
    location: string
    description: string
    status: string
    soldAt: string | null
    vehicleType: string
    transmission: string
    fuelType: string
    bodyType: string
    exteriorColor: string
    interiorColor: string
    condition: string
    imageCount: number
  }>

  const remainingCreateQuota = new Map<number, number>()
  for (const p of selectedProfiles) remainingCreateQuota.set(p.id, p.remainingDaily)

  const pairs: EvaluatedPair[] = []
  const waveIndexByAccount = new Map<number, number>()
  const distributionSlots: DistributionJobSlot[] = []

  // Cache per-vehicle checks so we evaluate cleanly and deterministically.
  const vehicleChecks = new Map<
    number,
    { ok: boolean; reason: string; message: string; label: string }
  >()
  for (const v of vehicles) {
    const label = `${v.year} ${v.make} ${v.model}${v.trim ? ' ' + v.trim : ''}`.trim()
    if (v.status === 'Vendido' || v.soldAt !== null) {
      vehicleChecks.set(v.id, {
        ok: false,
        reason: 'vehicle_sold',
        message: 'Veículo marcado como vendido.',
        label,
      })
      continue
    }
    if (!deps.canWriteVehicle(v.id, auth)) {
      vehicleChecks.set(v.id, {
        ok: false,
        reason: 'permission_denied',
        message: 'Sem permissão para publicar este veículo.',
        label,
      })
      continue
    }
    const missing = publicationReadinessIssues(v, v.imageCount)
    if (missing.length) {
      vehicleChecks.set(v.id, {
        ok: false,
        reason: 'vehicle_not_ready',
        message: `Dados incompletos: ${missing.join(', ')}.`,
        label,
      })
      continue
    }
    const sharedPhotoRisk = deps.publicationDuplicateRisk(org, v.id)
    if (sharedPhotoRisk) {
      vehicleChecks.set(v.id, {
        ok: false,
        reason: 'shared_photo_duplicate',
        message: sharedPhotoRisk.message,
        label,
      })
      continue
    }
    vehicleChecks.set(v.id, { ok: true, reason: '', message: '', label })
  }

  for (const v of vehicles) {
    const vCheck = vehicleChecks.get(v.id)!
    for (const profile of selectedProfiles) {
      if (!vCheck.ok) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: null,
          blockReason: vCheck.reason,
          blockMessage: vCheck.message,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      if (!profile.eligibleForLaunch) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: null,
          blockReason: profile.blockReason,
          blockMessage: profile.blockMessage,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      if (!deps.allowedExtensionAccount(profile.id, auth)) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: null,
          blockReason: 'profile_forbidden',
          blockMessage: 'Usuário não autorizado para operar este perfil.',
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      // Check existing confirmed listing on THIS specific profile.
      const activeLedger = db
        .prepare(
          `SELECT publication_job_id jobId FROM publication_listing_ledger
           WHERE organization_id=? AND vehicle_id=? AND social_account_id=? AND status='active'
           LIMIT 1`,
        )
        .get(org, v.id, profile.id) as { jobId: number } | undefined
      if (activeLedger) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: activeLedger.jobId,
          blockReason: 'already_published_on_profile',
          blockMessage: `Anúncio já ativo neste perfil (trabalho #${activeLedger.jobId}).`,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      // Check existing jobs on THIS profile for THIS vehicle.
      const existingJobs = db
        .prepare(
          `SELECT id,status,paused,extension_visible visible,scheduled_at scheduledAt,
           publish_attempt_at publishAttemptAt,fill_report fillReport
           FROM publication_jobs
           WHERE organization_id=? AND vehicle_id=? AND social_account_id=?
             AND status IN ('completed','filling','awaiting_confirmation','pending')
           ORDER BY CASE status WHEN 'completed' THEN 0 WHEN 'awaiting_confirmation' THEN 1 WHEN 'filling' THEN 2 ELSE 3 END, id DESC`,
        )
        .all(org, v.id, profile.id) as Array<{
        id: number
        status: string
        paused: number
        visible: number
        scheduledAt: string | null
        publishAttemptAt: string | null
        fillReport: string | null
      }>

      const completedJob = existingJobs.find((j) => j.status === 'completed')
      if (completedJob) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: completedJob.id,
          blockReason: 'already_published_on_profile',
          blockMessage: `Veículo já publicado neste perfil (trabalho #${completedJob.id}).`,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      const uncertainOrReview = existingJobs.find(
        (j) =>
          j.status === 'awaiting_confirmation' ||
          publicationMayExist(j) ||
          openResultConflict(db, org, j.id),
      )
      if (uncertainOrReview) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: uncertainOrReview.id,
          blockReason: 'uncertain_or_review_on_profile',
          blockMessage: `Trabalho #${uncertainOrReview.id} aguarda revisão ou possui publicação incerta; não será repetido automaticamente.`,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      const fillingJob = existingJobs.find((j) => j.status === 'filling')
      if (fillingJob) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: fillingJob.id,
          blockReason: 'already_active_on_profile',
          blockMessage: `Trabalho #${fillingJob.id} já está em execução neste perfil.`,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      const pendingJob = existingJobs.find((j) => j.status === 'pending')
      if (pendingJob) {
        const marketplaceOnly = marketplaceOnlyRequested(db, org, pendingJob.id)
        if (marketplaceOnly || pendingJob.paused === 1 || pendingJob.visible !== 1) {
          pairs.push({
            vehicleId: v.id,
            vehicleLabel: vCheck.label,
            accountId: profile.id,
            accountLabel: profile.label,
            disposition: 'skipped',
            existingJobId: pendingJob.id,
            blockReason: marketplaceOnly ? 'marketplace_only' : 'existing_job_paused_or_hidden',
            blockMessage: marketplaceOnly
              ? `Trabalho #${pendingJob.id} autorizado exclusivamente no Marketplace.`
              : `Trabalho pendente #${pendingJob.id} está pausado ou oculto da extensão.`,
            alreadyImmediateInActiveCampaignId: null,
          })
          continue
        }

        // Check if this pending job is ALREADY immediate (scheduled_at IS NULL) in an active campaign!
        const activeCampLink = hasCampaignTables(db)
          ? (db
              .prepare(
                `SELECT cj.campaign_id campaignId
                 FROM campaign_jobs cj
                 JOIN campaigns c ON c.id=cj.campaign_id AND c.organization_id=cj.organization_id
                 WHERE cj.organization_id=? AND cj.publication_job_id=? AND c.status='active'
                 ORDER BY cj.id DESC LIMIT 1`,
              )
              .get(org, pendingJob.id) as { campaignId: number } | undefined)
          : undefined

        if (!pendingJob.scheduledAt && activeCampLink) {
          pairs.push({
            vehicleId: v.id,
            vehicleLabel: vCheck.label,
            accountId: profile.id,
            accountLabel: profile.label,
            disposition: 'skipped',
            existingJobId: pendingJob.id,
            blockReason: 'already_queued_immediate',
            blockMessage: `Trabalho #${pendingJob.id} já está enfileirado para disparo imediato na campanha #${activeCampLink.campaignId}.`,
            alreadyImmediateInActiveCampaignId: activeCampLink.campaignId,
          })
          continue
        }

        // Eligible existing pending job (scheduled in future or outside active campaign) -> EXPEDITE!
        const waveIndex = waveIndexByAccount.get(profile.id) || 0
        waveIndexByAccount.set(profile.id, waveIndex + 1)
        const key = `${v.id}:${profile.id}`
        distributionSlots.push({ key, vehicleId: v.id, accountId: profile.id, waveIndex })
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'expedited',
          existingJobId: pendingJob.id,
          blockReason: '',
          blockMessage: '',
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }

      // Needs a NEW job -> verify remaining daily quota for this profile!
      const quotaLeft = input.unmeteredImmediate
        ? Number.MAX_SAFE_INTEGER
        : (remainingCreateQuota.get(profile.id) ?? 0)
      if (quotaLeft <= 0) {
        pairs.push({
          vehicleId: v.id,
          vehicleLabel: vCheck.label,
          accountId: profile.id,
          accountLabel: profile.label,
          disposition: 'skipped',
          existingJobId: null,
          blockReason: 'daily_limit_reached',
          blockMessage: `Limite diário do perfil atingido (${profile.dailyLimit}/dia).`,
          alreadyImmediateInActiveCampaignId: null,
        })
        continue
      }
      if (!input.unmeteredImmediate) remainingCreateQuota.set(profile.id, quotaLeft - 1)

      const waveIndex = waveIndexByAccount.get(profile.id) || 0
      waveIndexByAccount.set(profile.id, waveIndex + 1)
      const key = `${v.id}:${profile.id}`
      distributionSlots.push({ key, vehicleId: v.id, accountId: profile.id, waveIndex })
      pairs.push({
        vehicleId: v.id,
        vehicleLabel: vCheck.label,
        accountId: profile.id,
        accountLabel: profile.label,
        disposition: 'created',
        existingJobId: null,
        blockReason: '',
        blockMessage: '',
        alreadyImmediateInActiveCampaignId: null,
      })
    }
  }

  const history = loadGroupRotationHistory(db, org, input.cooldownHours)
  const activeReservedGroupIds = new Set(
    rankedGroups.filter((g) => g.activeReservation !== null).map((g) => g.id),
  )
  const distributed = distributeGroupsForCampaignJobs(distributionSlots, rankedGroups, {
    strategy: input.strategy,
    maxGroupsPerJob: input.maxGroupsPerJob,
    roundNumber: input.roundNumber,
    history,
    activeReservedGroupIds,
  })

  return {
    vehicles,
    selectedProfiles,
    rankedGroups,
    pairs,
    distributed,
  }
}

function parseAccountIdsInput(db: DatabaseSync, organizationId: number, raw: unknown): number[] {
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) {
    const rows = db
      .prepare(
        "SELECT id FROM social_accounts WHERE organization_id=? AND platform='facebook' ORDER BY id ASC",
      )
      .all(organizationId) as Array<{ id: number }>
    return rows.map((r) => r.id)
  }
  if (!Array.isArray(raw)) {
    throw new CampaignError(400, 'Lista de perfis inválida.', 'invalid_accounts')
  }
  const unique = [...new Set(raw.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!unique.length) {
    throw new CampaignError(400, 'Selecione ao menos um perfil válido.', 'invalid_accounts')
  }
  const placeholders = unique.map(() => '?').join(',')
  const found = db
    .prepare(
      `SELECT id FROM social_accounts WHERE organization_id=? AND platform='facebook' AND id IN (${placeholders}) ORDER BY id ASC`,
    )
    .all(organizationId, ...unique) as Array<{ id: number }>
  if (found.length !== unique.length) {
    throw new CampaignError(
      400,
      'Um ou mais perfis selecionados não pertencem a esta empresa.',
      'invalid_accounts',
    )
  }
  return found.map((r) => r.id)
}

function parseVehicleIdsInput(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    throw new CampaignError(400, 'Lista de veículos inválida.', 'invalid_vehicles')
  }
  const unique = [
    ...new Set(raw.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)),
  ].slice(0, 500)
  return unique.length ? unique : undefined
}

export function previewCampaignLaunch(
  db: DatabaseSync,
  auth: { userId: number; organizationId: number },
  input: CampaignLaunchInput,
  deps: Pick<
    CampaignLaunchDeps,
    'canWriteVehicle' | 'allowedExtensionAccount' | 'publicationDuplicateRisk' | 'groupTarget'
  >,
  nowMs = Date.now(),
) {
  const settings = getCampaignSettings(db, auth.organizationId)
  const accountIds = parseAccountIdsInput(db, auth.organizationId, input.accountIds)
  const vehicleIds = parseVehicleIdsInput(input.vehicleIds)
  const strategy = sanitizeCampaignStrategy(input.strategy, settings.defaultStrategy)
  const maxGroupsPerJob = sanitizeMaxGroupsPerJob(input.maxGroupsPerJob, settings.maxGroupsPerJob)
  const weights = parseAndValidateWeights(input.weights, settings.weights)
  const triggerSource =
    input.triggerSource === 'immediate_publish'
      ? 'immediate_publish'
      : input.triggerSource === 'campaign_center' || input.triggerSource === 'api'
        ? input.triggerSource
        : 'api'

  const nextRound = hasCampaignTables(db)
    ? (
        db
          .prepare(
            'SELECT COALESCE(MAX(round_number),0)+1 n FROM campaigns WHERE organization_id=?',
          )
          .get(auth.organizationId) as { n: number }
      ).n || 1
    : 1

  const plan = evaluateCampaignPlan(
    db,
    auth,
    {
      accountIds,
      vehicleIds,
      strategy,
      maxGroupsPerJob,
      weights,
      roundNumber: nextRound,
      cooldownHours: settings.rotationCooldownHours,
      nowMs,
      unmeteredImmediate: triggerSource === 'immediate_publish',
    },
    deps,
  )

  let jobsToCreate = 0
  let jobsToExpedite = 0
  let jobsSkipped = 0
  let totalAssignedGroups = 0
  let grossPotentialMembers = 0
  let hasApproximateMembers = false
  let unknownMemberGroupsCount = 0
  const blockCounts: Record<string, number> = {}

  const items = plan.pairs.map((p) => {
    if (p.disposition === 'created') jobsToCreate++
    else if (p.disposition === 'expedited') jobsToExpedite++
    else {
      jobsSkipped++
      if (p.blockReason) blockCounts[p.blockReason] = (blockCounts[p.blockReason] || 0) + 1
    }
    const dist = plan.distributed.get(`${p.vehicleId}:${p.accountId}`)
    if (dist) {
      totalAssignedGroups += dist.assignments.length
      grossPotentialMembers += dist.grossPotentialMembers
      if (dist.hasApproximateMembers) hasApproximateMembers = true
      unknownMemberGroupsCount += dist.unknownMemberGroupsCount
    }
    return {
      vehicleId: p.vehicleId,
      vehicleLabel: p.vehicleLabel,
      accountId: p.accountId,
      accountLabel: p.accountLabel,
      disposition: p.disposition,
      existingJobId: p.existingJobId,
      blockReason: p.blockReason,
      blockMessage: p.blockMessage,
      assignedGroupsCount: dist?.assignments.length ?? 0,
      grossPotentialMembers: dist?.grossPotentialMembers ?? 0,
      unknownMemberGroupsCount: dist?.unknownMemberGroupsCount ?? 0,
      assignments: dist?.assignments ?? [],
    }
  })

  return {
    roundNumber: nextRound,
    strategy,
    maxGroupsPerJob,
    weights,
    selectedAccountIds: accountIds,
    totalVehiclesEvaluated: plan.vehicles.length,
    totalPairsEvaluated: plan.pairs.length,
    jobsToCreate,
    jobsToExpedite,
    jobsSkipped,
    totalAssignedGroups,
    grossPotentialMembers,
    hasApproximateMembers,
    unknownMemberGroupsCount,
    grossMembersDisclaimer: CAMPAIGN_GROSS_MEMBERS_DISCLAIMER,
    blockCounts,
    items,
  }
}

export function launchImmediateCampaign(
  db: DatabaseSync,
  auth: { userId: number; organizationId: number },
  input: CampaignLaunchInput,
  deps: CampaignLaunchDeps,
  nowMs = Date.now(),
) {
  if (!deps.isAdmin(auth)) {
    throw new CampaignError(
      403,
      'Somente administradores podem iniciar campanhas imediatas.',
      'forbidden',
    )
  }
  if (!hasCampaignTables(db)) {
    throw new CampaignError(500, 'Schema de campanhas não aplicado.', 'schema_unavailable')
  }

  const settings = getCampaignSettings(db, auth.organizationId)
  const accountIds = parseAccountIdsInput(db, auth.organizationId, input.accountIds)
  const vehicleIds = parseVehicleIdsInput(input.vehicleIds)
  if (
    input.strategy !== undefined &&
    !(CAMPAIGN_STRATEGIES as readonly string[]).includes(String(input.strategy))
  ) {
    throw new CampaignError(400, 'Estratégia de distribuição inválida.', 'invalid_strategy')
  }
  const strategy = sanitizeCampaignStrategy(input.strategy, settings.defaultStrategy)
  if (
    input.maxGroupsPerJob !== undefined &&
    (!Number.isInteger(Number(input.maxGroupsPerJob)) ||
      Number(input.maxGroupsPerJob) < 1 ||
      Number(input.maxGroupsPerJob) > CAMPAIGN_MAX_MARKETPLACE_GROUPS)
  ) {
    throw new CampaignError(
      400,
      'A quantidade máxima de grupos por trabalho deve ficar entre 1 e 20.',
      'invalid_max_groups',
    )
  }
  const maxGroupsPerJob = sanitizeMaxGroupsPerJob(input.maxGroupsPerJob, settings.maxGroupsPerJob)
  const weights = parseAndValidateWeights(input.weights, settings.weights)
  const triggerSource =
    input.triggerSource === 'immediate_publish'
      ? 'immediate_publish'
      : input.triggerSource === 'campaign_center' || input.triggerSource === 'api'
        ? input.triggerSource
        : 'api'

  const rawKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : ''
  if (rawKey && !/^[a-zA-Z0-9._:-]{8,120}$/.test(rawKey)) {
    throw new CampaignError(400, 'Chave de idempotência inválida.', 'invalid_idempotency_key')
  }
  const idempotencyKey = rawKey || `camp_${randomUUID().replace(/-/g, '')}`
  const requestFingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        accountIds,
        vehicleIds: vehicleIds ?? null,
        strategy,
        maxGroupsPerJob,
        weights,
      }),
    )
    .digest('hex')

  const orgSettings = db
    .prepare(
      'SELECT max_retries maxRetries,fill_groups fillGroups FROM organization_settings WHERE organization_id=?',
    )
    .get(auth.organizationId) as { maxRetries?: number; fillGroups?: number } | undefined
  const defaultMaxRetries = Math.max(1, Math.min(10, Number(orgSettings?.maxRetries) || 3))

  let createdCampaignId: number
  let isIdempotent = false
  let notifySummary: {
    campaignId: number
    name: string
    roundNumber: number
    jobsCreated: number
    jobsExpedited: number
    jobsSkipped: number
    profilesCount: number
    totalAssignedGroups: number
    grossPotentialMembers: number
  } | null

  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    // 1. Explicit idempotency key check (handles retries & concurrent double clicks atomically).
    const existingByKey = db
      .prepare('SELECT id FROM campaigns WHERE organization_id=? AND idempotency_key=?')
      .get(auth.organizationId, idempotencyKey) as { id: number } | undefined
    if (existingByKey) {
      createdCampaignId = existingByKey.id
      isIdempotent = true
      db.exec('COMMIT')
      inTx = false
      return {
        ok: true,
        idempotent: true,
        campaign: getCampaignDetail(db, auth.organizationId, createdCampaignId, nowMs),
      }
    }

    reconcileCampaignReservationsInTx(db, auth.organizationId, nowMs)

    const nextRound =
      (
        db
          .prepare(
            'SELECT COALESCE(MAX(round_number),0)+1 n FROM campaigns WHERE organization_id=?',
          )
          .get(auth.organizationId) as { n: number }
      ).n || 1

    const plan = evaluateCampaignPlan(
      db,
      auth,
      {
        accountIds,
        vehicleIds,
        strategy,
        maxGroupsPerJob,
        weights,
        roundNumber: nextRound,
        cooldownHours: settings.rotationCooldownHours,
        nowMs,
        unmeteredImmediate: triggerSource === 'immediate_publish',
      },
      deps,
    )

    const actionablePairs = plan.pairs.filter((p) => p.disposition !== 'skipped')

    // 2. Burst double-click protection even when caller didn't supply a shared idempotencyKey:
    // If nothing new would be created or expedited AND an active campaign with the same fingerprint
    // was just started (or owns the already-queued immediate jobs), return it idempotently!
    if (actionablePairs.length === 0) {
      const linkedActiveId = plan.pairs.find(
        (p) => p.alreadyImmediateInActiveCampaignId !== null,
      )?.alreadyImmediateInActiveCampaignId
      const recentSameFingerprint = db
        .prepare(
          `SELECT id FROM campaigns
           WHERE organization_id=? AND request_fingerprint=? AND status='active'
             AND datetime(started_at)>=datetime('now','-60 seconds')
           ORDER BY id DESC LIMIT 1`,
        )
        .get(auth.organizationId, requestFingerprint) as { id: number } | undefined
      const reuseId = recentSameFingerprint?.id ?? linkedActiveId ?? null
      if (reuseId !== null) {
        createdCampaignId = reuseId
        isIdempotent = true
        db.exec('COMMIT')
        inTx = false
        return {
          ok: true,
          idempotent: true,
          campaign: getCampaignDetail(db, auth.organizationId, createdCampaignId, nowMs),
        }
      }
    }

    const customName = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : ''
    const campaignName = customName || `Campanha imediata #${nextRound}`

    let jobsCreated = 0
    let jobsExpedited = 0
    let jobsSkipped = 0
    let totalAssignedGroups = 0
    let grossPotentialMembers = 0
    let hasApproximateMembers = 0
    let unknownMemberGroupsCount = 0

    for (const p of plan.pairs) {
      if (p.disposition === 'created') jobsCreated++
      else if (p.disposition === 'expedited') jobsExpedited++
      else jobsSkipped++
      const dist = plan.distributed.get(`${p.vehicleId}:${p.accountId}`)
      if (dist) {
        totalAssignedGroups += dist.assignments.length
        grossPotentialMembers += dist.grossPotentialMembers
        if (dist.hasApproximateMembers) hasApproximateMembers = 1
        unknownMemberGroupsCount += dist.unknownMemberGroupsCount
      }
    }

    const initialStatus = jobsCreated + jobsExpedited > 0 ? 'active' : 'blocked'
    const campRes = db
      .prepare(
        `INSERT INTO campaigns
          (organization_id,name,trigger_source,unmetered_immediate,idempotency_key,request_fingerprint,
           strategy,max_groups_per_job,weights_json,selected_account_ids_json,
           status,round_number,total_vehicles_evaluated,total_pairs_evaluated,
           jobs_created,jobs_expedited,jobs_skipped,total_assigned_groups,
           gross_potential_members,has_approximate_members,unknown_member_groups_count,
           created_by,completed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        auth.organizationId,
        campaignName,
        triggerSource,
        triggerSource === 'immediate_publish' ? 1 : 0,
        idempotencyKey,
        requestFingerprint,
        strategy,
        maxGroupsPerJob,
        JSON.stringify(weights),
        JSON.stringify(accountIds),
        initialStatus,
        nextRound,
        plan.vehicles.length,
        plan.pairs.length,
        jobsCreated,
        jobsExpedited,
        jobsSkipped,
        totalAssignedGroups,
        grossPotentialMembers,
        hasApproximateMembers,
        unknownMemberGroupsCount,
        auth.userId,
        initialStatus === 'blocked' ? new Date(nowMs).toISOString() : null,
      )
    createdCampaignId = Number(campRes.lastInsertRowid)

    const roundRes = db
      .prepare(
        `INSERT INTO campaign_rounds
          (organization_id,campaign_id,round_number,strategy,assigned_jobs_count,assigned_groups_count,gross_potential_members)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        auth.organizationId,
        createdCampaignId,
        nextRound,
        strategy,
        jobsCreated + jobsExpedited,
        totalAssignedGroups,
        grossPotentialMembers,
      )
    const roundId = Number(roundRes.lastInsertRowid)

    // Determine starting priority per account so immediate campaign jobs run first in deterministic order.
    const minPriorityByAccount = new Map<number, number>()
    for (const accId of accountIds) {
      const row = db
        .prepare(
          `SELECT COALESCE(MIN(queue_priority), 10) minP FROM publication_jobs
           WHERE organization_id=? AND social_account_id=? AND status='pending'`,
        )
        .get(auth.organizationId, accId) as { minP: number }
      minPriorityByAccount.set(accId, Math.max(1, Number(row.minP || 10)))
    }
    const nextOffsetByAccount = new Map<number, number>()

    for (const pair of plan.pairs) {
      const key = `${pair.vehicleId}:${pair.accountId}`
      const dist = plan.distributed.get(key)

      if (pair.disposition === 'skipped') {
        db.prepare(
          `INSERT INTO campaign_jobs
            (organization_id,campaign_id,round_id,publication_job_id,vehicle_id,social_account_id,
             disposition,block_reason,block_message,requested_groups_count,assigned_groups_count,
             gross_potential_members,has_approximate_members,unknown_member_groups_count,rotation_slot)
           VALUES (?,?,?,?,?,?,'skipped',?,?,?,0,0,0,0,0)`,
        ).run(
          auth.organizationId,
          createdCampaignId,
          roundId,
          pair.existingJobId,
          pair.vehicleId,
          pair.accountId,
          pair.blockReason,
          pair.blockMessage,
          maxGroupsPerJob,
        )
        continue
      }

      const offset = nextOffsetByAccount.get(pair.accountId) || 0
      nextOffsetByAccount.set(pair.accountId, offset + 1)
      const priority = (minPriorityByAccount.get(pair.accountId) || 1) + offset

      let jobId: number
      if (pair.disposition === 'created') {
        const variantSeed = randomInt(1, 2_147_483_646)
        const listing = listingSnapshotForVehicle(
          db,
          auth.organizationId,
          pair.vehicleId,
          variantSeed,
        )
        if (!listing) {
          throw new CampaignError(
            409,
            'Veículo indisponível durante o preparo da campanha.',
            'vehicle_unavailable',
          )
        }
        const listingHash = calculateListingHash(listing)
        const inserted = db
          .prepare(
            `INSERT INTO publication_jobs
              (organization_id,vehicle_id,social_account_id,status,queue_priority,scheduled_at,max_retries,variant_seed,extension_visible,paused)
             VALUES (?,?,?,'pending',?,NULL,?,?,1,0)`,
          )
          .run(
            auth.organizationId,
            pair.vehicleId,
            pair.accountId,
            priority,
            defaultMaxRetries,
            variantSeed,
          )
        jobId = Number(inserted.lastInsertRowid)
        reserveListingHash(db, auth.organizationId, pair.vehicleId, jobId, listingHash)
        db.prepare(
          "UPDATE vehicles SET status=CASE WHEN status='Publicado' THEN status ELSE 'Pronto' END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=?",
        ).run(pair.vehicleId, auth.organizationId)
        deps.recordJobEvent(auth.organizationId, jobId, 'campaign_job_created', auth.userId, {
          campaignId: createdCampaignId,
          roundNumber: nextRound,
          strategy,
          accountId: pair.accountId,
          assignedGroups: dist?.assignments.length ?? 0,
          grossPotentialMembers: dist?.grossPotentialMembers ?? 0,
        })
      } else {
        jobId = pair.existingJobId!
        db.prepare(
          `UPDATE publication_jobs
           SET scheduled_at=NULL,queue_priority=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND organization_id=? AND status='pending' AND paused=0 AND extension_visible=1`,
        ).run(priority, jobId, auth.organizationId)
        // Replace any prior non-reserved assignments for this expedited pending job with fresh rotated groups.
        db.prepare(
          `DELETE FROM campaign_job_group_assignments
           WHERE organization_id=? AND publication_job_id=? AND status!='reserved'`,
        ).run(auth.organizationId, jobId)
        deps.recordJobEvent(auth.organizationId, jobId, 'campaign_expedited', auth.userId, {
          campaignId: createdCampaignId,
          roundNumber: nextRound,
          strategy,
          accountId: pair.accountId,
          assignedGroups: dist?.assignments.length ?? 0,
          grossPotentialMembers: dist?.grossPotentialMembers ?? 0,
        })
      }

      const assignments = dist?.assignments ?? []
      db.prepare(
        `INSERT INTO campaign_jobs
          (organization_id,campaign_id,round_id,publication_job_id,vehicle_id,social_account_id,
           disposition,block_reason,block_message,requested_groups_count,assigned_groups_count,
           gross_potential_members,has_approximate_members,unknown_member_groups_count,rotation_slot)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        auth.organizationId,
        createdCampaignId,
        roundId,
        jobId,
        pair.vehicleId,
        pair.accountId,
        pair.disposition,
        assignments.length === 0 ? 'insufficient_groups' : '',
        assignments.length === 0
          ? 'Nenhum grupo elegível disponível sem conflito nesta rodada; o veículo será publicado no Marketplace.'
          : '',
        maxGroupsPerJob,
        assignments.length,
        dist?.grossPotentialMembers ?? 0,
        dist?.hasApproximateMembers ? 1 : 0,
        dist?.unknownMemberGroupsCount ?? 0,
        dist?.rotationSlot ?? 0,
      )

      const insertAssignment = db.prepare(
        `INSERT INTO campaign_job_group_assignments
          (organization_id,campaign_id,round_id,publication_job_id,social_account_id,
           group_id,group_key,group_name,group_url,target_value,rank_position,
           score,score_members,score_relevance,score_history,score_freshness,
           member_count,member_count_approximate,rotation_bucket,status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'assigned')
         ON CONFLICT(organization_id,publication_job_id,group_id) DO UPDATE SET
           campaign_id=excluded.campaign_id,
           round_id=excluded.round_id,
           rank_position=excluded.rank_position,
           score=excluded.score,
           score_members=excluded.score_members,
           score_relevance=excluded.score_relevance,
           score_history=excluded.score_history,
           score_freshness=excluded.score_freshness,
           member_count=excluded.member_count,
           member_count_approximate=excluded.member_count_approximate,
           rotation_bucket=excluded.rotation_bucket,
           status='assigned',
           updated_at=CURRENT_TIMESTAMP`,
      )

      for (const a of assignments) {
        insertAssignment.run(
          auth.organizationId,
          createdCampaignId,
          roundId,
          jobId,
          pair.accountId,
          a.groupId,
          a.groupKey,
          a.groupName,
          a.groupUrl,
          a.targetValue,
          a.rankPosition,
          a.score,
          a.scoreMembers,
          a.scoreRelevance,
          a.scoreHistory,
          a.scoreFreshness,
          a.memberCount,
          a.memberCountApproximate ? 1 : 0,
          a.rotationBucket,
        )
      }

      if (assignments.length === 0 && Boolean(orgSettings?.fillGroups)) {
        deps.recordJobEvent(auth.organizationId, jobId, 'campaign_groups_shortage', auth.userId, {
          campaignId: createdCampaignId,
          roundNumber: nextRound,
          requestedGroups: maxGroupsPerJob,
          assignedGroups: 0,
        })
      }
    }

    // Record structured orchestrator decision for auditability.
    try {
      db.prepare(
        `INSERT INTO central_orchestrator_decisions
          (organization_id,social_account_id,publication_job_id,command_uid,decision,reason,policy_revision,autonomy_mode,details)
         VALUES (?,NULL,NULL,'','campaign_launched',?,NULL,'full',?)`,
      ).run(
        auth.organizationId,
        `Campanha #${createdCampaignId} (${campaignName}) iniciada: ${jobsCreated} criados, ${jobsExpedited} antecipados, ${jobsSkipped} bloqueados.`,
        serializeBoundedJsonString(
          {
            campaignId: createdCampaignId,
            roundNumber: nextRound,
            strategy,
            jobsCreated,
            jobsExpedited,
            jobsSkipped,
            totalAssignedGroups,
            grossPotentialMembers,
          },
          8_000,
        ),
      )
    } catch {
      /* orchestrator decision audit is best-effort */
    }

    notifySummary = {
      campaignId: createdCampaignId,
      name: campaignName,
      roundNumber: nextRound,
      jobsCreated,
      jobsExpedited,
      jobsSkipped,
      profilesCount: accountIds.length,
      totalAssignedGroups,
      grossPotentialMembers,
    }

    db.exec('COMMIT')
    inTx = false
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    if (error instanceof DuplicateListingHashError) {
      throw new CampaignError(409, error.message, 'duplicate_listing_hash', {
        conflictingJobId: error.conflictingJobId,
      })
    }
    throw error
  }

  // Fire-and-forget structured Telegram notification if enabled (never blocks response).
  if (notifySummary && !isIdempotent) {
    void emitCampaignTelegramNotification(db, auth.organizationId, notifySummary)
  }

  return {
    ok: true,
    idempotent: false,
    campaign: getCampaignDetail(db, auth.organizationId, createdCampaignId, nowMs),
  }
}

async function emitCampaignTelegramNotification(
  db: DatabaseSync,
  organizationId: number,
  summary: {
    campaignId: number
    name: string
    roundNumber: number
    jobsCreated: number
    jobsExpedited: number
    jobsSkipped: number
    profilesCount: number
    totalAssignedGroups: number
    grossPotentialMembers: number
  },
) {
  try {
    const monitor = telegramMonitorSettings(db, organizationId)
    if (!monitor.categories.includes('schedule') && !monitor.categories.includes('execution'))
      return
    const credentials = getAlertCredentials(db, organizationId)
    if (!credentials.telegramBotToken || !credentials.telegramChatId) return
    const key = `campaign:launch:${summary.campaignId}`
    const claimed = db
      .prepare(
        'INSERT OR IGNORE INTO telegram_monitor_delivery(organization_id,delivery_key,claimed_at) VALUES(?,?,?)',
      )
      .run(organizationId, key, Date.now())
    if (!claimed.changes) return
    const lines = [
      `🚀 ${summary.name} (Rodada #${summary.roundNumber})`,
      `Perfis participantes: ${summary.profilesCount}`,
      `Trabalhos elegíveis: ${summary.jobsCreated} criados · ${summary.jobsExpedited} antecipados · ${summary.jobsSkipped} bloqueados`,
      `Grupos atribuídos: ${summary.totalAssignedGroups}`,
      `Público potencial bruto: ${summary.grossPotentialMembers.toLocaleString('pt-BR')} (soma bruta, não representa pessoas únicas)`,
    ]
    const ok = await sendTelegramOperational(lines.join('\n'), credentials)
    db.prepare(
      'UPDATE telegram_monitor_delivery SET outcome=? WHERE organization_id=? AND delivery_key=?',
    ).run(ok ? 'sent' : 'failed', organizationId, key)
  } catch (error) {
    logger.warn('Campaigns', 'Falha opcional ao notificar campanha no Telegram', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export function cancelCampaign(
  db: DatabaseSync,
  auth: { userId: number; organizationId: number },
  campaignId: number,
  deps: Pick<CampaignLaunchDeps, 'isAdmin' | 'recordJobEvent'>,
) {
  if (!deps.isAdmin(auth)) {
    throw new CampaignError(403, 'Somente administradores podem cancelar campanhas.', 'forbidden')
  }
  const campaign = db
    .prepare('SELECT id,status FROM campaigns WHERE id=? AND organization_id=?')
    .get(campaignId, auth.organizationId) as { id: number; status: string } | undefined
  if (!campaign) {
    throw new CampaignError(404, 'Campanha não encontrada.', 'campaign_not_found')
  }

  let canceledJobs = 0
  let preservedJobs = 0
  db.exec('BEGIN IMMEDIATE')
  let inTx = true
  try {
    const linked = db
      .prepare(
        `SELECT cj.publication_job_id jobId,j.status,j.publish_attempt_at publishAttemptAt,j.fill_report fillReport
         FROM campaign_jobs cj
         JOIN publication_jobs j ON j.id=cj.publication_job_id AND j.organization_id=cj.organization_id
         WHERE cj.organization_id=? AND cj.campaign_id=? AND cj.disposition IN ('created','expedited')`,
      )
      .all(auth.organizationId, campaignId) as Array<{
      jobId: number
      status: string
      publishAttemptAt: string | null
      fillReport: string | null
    }>

    for (const job of linked) {
      if (job.status === 'pending' && !publicationMayExist(job)) {
        const updated = db
          .prepare(
            `UPDATE publication_jobs
             SET status='canceled',paused=1,extension_visible=0,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP
             WHERE id=? AND organization_id=? AND status='pending' AND publish_attempt_at IS NULL`,
          )
          .run(job.jobId, auth.organizationId)
        if (updated.changes === 1) {
          canceledJobs++
          releaseUnpublishedHash(db, auth.organizationId, job.jobId)
          releaseCampaignReservationsForJobInTx(db, auth.organizationId, job.jobId, 'canceled', {
            reason: 'campaign_canceled',
          })
          deps.recordJobEvent(auth.organizationId, job.jobId, 'canceled', auth.userId, {
            reason: 'campaign_canceled',
            campaignId,
          })
        }
      } else {
        preservedJobs++
      }
    }

    db.prepare(
      `UPDATE campaigns
       SET status='canceled',completed_at=COALESCE(completed_at,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP
       WHERE id=? AND organization_id=?`,
    ).run(campaignId, auth.organizationId)
    db.exec('COMMIT')
    inTx = false
  } catch (error) {
    if (inTx) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore rollback failure */
      }
    }
    throw error
  }

  return {
    ok: true,
    campaignId,
    canceledJobs,
    preservedJobs,
    campaign: getCampaignDetail(db, auth.organizationId, campaignId),
  }
}

export function getCampaignDetail(
  db: DatabaseSync,
  organizationId: number,
  campaignId: number,
  nowMs = Date.now(),
) {
  if (!hasCampaignTables(db)) return null
  const camp = db
    .prepare(
      `SELECT id,name,trigger_source triggerSource,idempotency_key idempotencyKey,strategy,
       max_groups_per_job maxGroupsPerJob,weights_json weightsJson,
       selected_account_ids_json selectedAccountIdsJson,status,round_number roundNumber,
       total_vehicles_evaluated totalVehiclesEvaluated,total_pairs_evaluated totalPairsEvaluated,
       jobs_created jobsCreated,jobs_expedited jobsExpedited,jobs_skipped jobsSkipped,
       total_assigned_groups totalAssignedGroups,gross_potential_members grossPotentialMembers,
       has_approximate_members hasApproximateMembers,unknown_member_groups_count unknownMemberGroupsCount,
       created_by createdBy,started_at startedAt,completed_at completedAt,updated_at updatedAt
       FROM campaigns WHERE id=? AND organization_id=?`,
    )
    .get(campaignId, organizationId) as Record<string, unknown> | undefined
  if (!camp) return null

  let weights: CampaignWeights = { ...DEFAULT_CAMPAIGN_WEIGHTS }
  try {
    weights = { ...weights, ...JSON.parse(String(camp.weightsJson || '{}')) }
  } catch {
    /* ignore */
  }
  let selectedAccountIds: number[] = []
  try {
    const parsed = JSON.parse(String(camp.selectedAccountIdsJson || '[]'))
    if (Array.isArray(parsed)) selectedAccountIds = parsed.map(Number).filter(Number.isInteger)
  } catch {
    /* ignore */
  }

  const rounds = db
    .prepare(
      `SELECT id,round_number roundNumber,strategy,assigned_jobs_count assignedJobsCount,
       assigned_groups_count assignedGroupsCount,gross_potential_members grossPotentialMembers,
       created_at createdAt
       FROM campaign_rounds WHERE organization_id=? AND campaign_id=? ORDER BY round_number ASC, id ASC`,
    )
    .all(organizationId, campaignId)

  const jobRows = db
    .prepare(
      `SELECT cj.id,cj.publication_job_id publicationJobId,cj.vehicle_id vehicleId,
       cj.social_account_id accountId,cj.disposition,cj.block_reason blockReason,
       cj.block_message blockMessage,cj.requested_groups_count requestedGroupsCount,
       cj.assigned_groups_count assignedGroupsCount,cj.gross_potential_members grossPotentialMembers,
       cj.has_approximate_members hasApproximateMembers,
       cj.unknown_member_groups_count unknownMemberGroupsCount,cj.rotation_slot rotationSlot,
       v.year,v.make,v.model,v.trim,v.status vehicleStatus,
       a.label accountLabel,
       j.status jobStatus,j.error_code errorCode,j.scheduled_at scheduledAt,
       j.started_at startedAt,j.filled_at filledAt,j.result_url resultUrl,
       j.publish_attempt_at publishAttemptAt,j.fill_report fillReport
       FROM campaign_jobs cj
       JOIN vehicles v ON v.id=cj.vehicle_id AND v.organization_id=cj.organization_id
       JOIN social_accounts a ON a.id=cj.social_account_id AND a.organization_id=cj.organization_id
       LEFT JOIN publication_jobs j ON j.id=cj.publication_job_id AND j.organization_id=cj.organization_id
       WHERE cj.organization_id=? AND cj.campaign_id=?
       ORDER BY cj.id ASC`,
    )
    .all(organizationId, campaignId) as Array<{
    id: number
    publicationJobId: number | null
    vehicleId: number
    accountId: number
    disposition: 'created' | 'expedited' | 'skipped'
    blockReason: string
    blockMessage: string
    requestedGroupsCount: number
    assignedGroupsCount: number
    grossPotentialMembers: number
    hasApproximateMembers: number
    unknownMemberGroupsCount: number
    rotationSlot: number
    year: number
    make: string
    model: string
    trim: string
    vehicleStatus: string
    accountLabel: string
    jobStatus: string | null
    errorCode: string | null
    scheduledAt: string | null
    startedAt: string | null
    filledAt: string | null
    resultUrl: string | null
    publishAttemptAt: string | null
    fillReport: string | null
  }>

  const assignmentRows = db
    .prepare(
      `SELECT publication_job_id jobId,group_id groupId,group_key groupKey,group_name groupName,
       group_url groupUrl,target_value targetValue,rank_position rankPosition,
       score,score_members scoreMembers,score_relevance scoreRelevance,
       score_history scoreHistory,score_freshness scoreFreshness,
       member_count memberCount,member_count_approximate memberCountApproximate,
       rotation_bucket rotationBucket,status
       FROM campaign_job_group_assignments
       WHERE organization_id=? AND campaign_id=?
       ORDER BY publication_job_id ASC, rank_position ASC, id ASC`,
    )
    .all(organizationId, campaignId) as Array<{
    jobId: number
    groupId: number
    groupKey: string
    groupName: string
    groupUrl: string
    targetValue: string
    rankPosition: number
    score: number
    scoreMembers: number
    scoreRelevance: number
    scoreHistory: number
    scoreFreshness: number
    memberCount: number | null
    memberCountApproximate: number
    rotationBucket: number
    status: string
  }>

  const assignmentsByJob = new Map<number, typeof assignmentRows>()
  for (const row of assignmentRows) {
    const list = assignmentsByJob.get(row.jobId) || []
    list.push(row)
    assignmentsByJob.set(row.jobId, list)
  }

  const activeResRows = db
    .prepare(
      `SELECT group_id groupId,group_key groupKey,publication_job_id publicationJobId,
       social_account_id accountId,status,reserved_at reservedAt,expires_at expiresAt,
       released_at releasedAt,release_reason releaseReason
       FROM campaign_group_reservations
       WHERE organization_id=? AND campaign_id=?
       ORDER BY id DESC LIMIT 400`,
    )
    .all(organizationId, campaignId) as Array<{
    groupId: number
    groupKey: string
    publicationJobId: number
    accountId: number
    status: string
    reservedAt: string
    expiresAt: string
    releasedAt: string | null
    releaseReason: string
  }>

  const activeLocksByAccount = new Map<number, number>()
  for (const r of activeResRows) {
    if (r.status === 'active') {
      const expMs = parseSqliteTimestamp(r.expiresAt)
      if (expMs !== null && expMs > nowMs) {
        activeLocksByAccount.set(r.accountId, (activeLocksByAccount.get(r.accountId) || 0) + 1)
      }
    }
  }

  const progressByProfileMap = new Map<
    number,
    {
      accountId: number
      accountLabel: string
      total: number
      pending: number
      active: number
      completed: number
      failed: number
      review: number
      canceled: number
      skipped: number
      assignedGroups: number
      activeGroupLocks: number
      grossPotentialMembers: number
    }
  >()

  const counts = {
    pending: 0,
    active: 0,
    completed: 0,
    failed: 0,
    review: 0,
    canceled: 0,
    skipped: 0,
  }

  const jobs = jobRows.map((row) => {
    let pStats = progressByProfileMap.get(row.accountId)
    if (!pStats) {
      pStats = {
        accountId: row.accountId,
        accountLabel: row.accountLabel,
        total: 0,
        pending: 0,
        active: 0,
        completed: 0,
        failed: 0,
        review: 0,
        canceled: 0,
        skipped: 0,
        assignedGroups: 0,
        activeGroupLocks: activeLocksByAccount.get(row.accountId) || 0,
        grossPotentialMembers: 0,
      }
      progressByProfileMap.set(row.accountId, pStats)
    }

    const effectiveStatus = row.disposition === 'skipped' ? 'skipped' : row.jobStatus || 'pending'

    if (row.disposition === 'skipped') {
      counts.skipped++
      pStats.skipped++
    } else {
      pStats.total++
      pStats.assignedGroups += row.assignedGroupsCount
      pStats.grossPotentialMembers += row.grossPotentialMembers
      if (effectiveStatus === 'pending') {
        counts.pending++
        pStats.pending++
      } else if (effectiveStatus === 'filling') {
        counts.active++
        pStats.active++
      } else if (effectiveStatus === 'completed' || effectiveStatus === 'removed') {
        counts.completed++
        pStats.completed++
      } else if (effectiveStatus === 'awaiting_confirmation') {
        counts.review++
        pStats.review++
      } else if (effectiveStatus === 'canceled') {
        counts.canceled++
        pStats.canceled++
      } else {
        counts.failed++
        pStats.failed++
      }
    }

    const uncertain = Boolean(
      row.jobStatus &&
      publicationMayExist({
        publishAttemptAt: row.publishAttemptAt,
        fillReport: row.fillReport,
      }),
    )

    const jobAssignments = row.publicationJobId
      ? assignmentsByJob.get(row.publicationJobId) || []
      : []

    return {
      id: row.id,
      publicationJobId: row.publicationJobId,
      vehicleId: row.vehicleId,
      vehicleLabel: `${row.year} ${row.make} ${row.model}${row.trim ? ' ' + row.trim : ''}`.trim(),
      vehicleStatus: row.vehicleStatus,
      accountId: row.accountId,
      accountLabel: row.accountLabel,
      disposition: row.disposition,
      effectiveStatus,
      jobStatus: row.jobStatus,
      errorCode: row.errorCode,
      uncertainPublication: uncertain,
      blockReason: row.blockReason,
      blockMessage: row.blockMessage,
      requestedGroupsCount: row.requestedGroupsCount,
      assignedGroupsCount: row.assignedGroupsCount,
      grossPotentialMembers: row.grossPotentialMembers,
      hasApproximateMembers: row.hasApproximateMembers === 1,
      unknownMemberGroupsCount: row.unknownMemberGroupsCount,
      rotationSlot: row.rotationSlot,
      scheduledAt: row.scheduledAt,
      startedAt: row.startedAt,
      filledAt: row.filledAt,
      resultUrl: row.resultUrl,
      groups: jobAssignments.map((a) => ({
        groupId: a.groupId,
        groupKey: a.groupKey,
        groupName: a.groupName,
        groupUrl: a.groupUrl,
        targetValue: a.targetValue,
        rankPosition: a.rankPosition,
        score: a.score,
        scoreMembers: a.scoreMembers,
        scoreRelevance: a.scoreRelevance,
        scoreHistory: a.scoreHistory,
        scoreFreshness: a.scoreFreshness,
        memberCount: a.memberCount,
        memberCountKnown: a.memberCount !== null,
        memberCountApproximate: a.memberCountApproximate === 1,
        rotationBucket: a.rotationBucket,
        status: a.status,
      })),
    }
  })

  return {
    id: Number(camp.id),
    name: String(camp.name || ''),
    triggerSource: String(camp.triggerSource || 'immediate_publish'),
    idempotencyKey: String(camp.idempotencyKey || ''),
    strategy: sanitizeCampaignStrategy(camp.strategy),
    maxGroupsPerJob: Number(camp.maxGroupsPerJob || 20),
    weights,
    selectedAccountIds,
    status: String(camp.status || 'active'),
    roundNumber: Number(camp.roundNumber || 1),
    totalVehiclesEvaluated: Number(camp.totalVehiclesEvaluated || 0),
    totalPairsEvaluated: Number(camp.totalPairsEvaluated || 0),
    jobsCreated: Number(camp.jobsCreated || 0),
    jobsExpedited: Number(camp.jobsExpedited || 0),
    jobsSkipped: Number(camp.jobsSkipped || 0),
    totalAssignedGroups: Number(camp.totalAssignedGroups || 0),
    grossPotentialMembers: Number(camp.grossPotentialMembers || 0),
    hasApproximateMembers: Number(camp.hasApproximateMembers || 0) === 1,
    unknownMemberGroupsCount: Number(camp.unknownMemberGroupsCount || 0),
    grossMembersDisclaimer: CAMPAIGN_GROSS_MEMBERS_DISCLAIMER,
    startedAt: String(camp.startedAt || ''),
    completedAt: (camp.completedAt as string | null) || null,
    updatedAt: String(camp.updatedAt || ''),
    counts,
    profileProgress: [...progressByProfileMap.values()],
    rounds,
    reservations: activeResRows,
    jobs,
  }
}

export function getCampaignsOverview(
  db: DatabaseSync,
  organizationId: number,
  options: { nowMs?: number; groupTarget?: (group: { name: string; url: string }) => string } = {},
) {
  const nowMs = options.nowMs ?? Date.now()
  if (hasCampaignTables(db)) {
    try {
      reconcileCampaignReservations(db, organizationId, nowMs)
    } catch {
      /* read-safe fallback */
    }
  }

  const settings = getCampaignSettings(db, organizationId)
  const rankedGroups = rankGroupsForOrganization(db, organizationId, {
    weights: settings.weights,
    nowMs,
    groupTarget: options.groupTarget,
  })
  const profiles = listCampaignProfiles(db, organizationId, rankedGroups, nowMs)

  const vehicleRows = db
    .prepare(
      `SELECT v.id,v.year,v.make,v.model,v.price,v.km,v.location,v.description,v.status,v.sold_at soldAt,
       v.vehicle_type vehicleType,v.transmission,v.fuel_type fuelType,v.body_type bodyType,
       v.exterior_color exteriorColor,v.interior_color interiorColor,v.vehicle_condition condition,
       (SELECT COUNT(*) FROM vehicle_images vi WHERE vi.vehicle_id=v.id AND vi.organization_id=v.organization_id) imageCount
       FROM vehicles v WHERE v.organization_id=?`,
    )
    .all(organizationId) as Array<{
    id: number
    year: number
    make: string
    model: string
    price: number
    km: number
    location: string
    description: string
    status: string
    soldAt: string | null
    vehicleType: string
    transmission: string
    fuelType: string
    bodyType: string
    exteriorColor: string
    interiorColor: string
    condition: string
    imageCount: number
  }>

  let activeVehicles = 0
  let readyVehicles = 0
  let soldVehicles = 0
  for (const v of vehicleRows) {
    if (v.status === 'Vendido' || v.soldAt !== null) {
      soldVehicles++
      continue
    }
    activeVehicles++
    if (publicationReadinessIssues(v, v.imageCount).length === 0) readyVehicles++
  }

  const recentRows = hasCampaignTables(db)
    ? (db
        .prepare(
          `SELECT id,name,trigger_source triggerSource,strategy,max_groups_per_job maxGroupsPerJob,
           status,round_number roundNumber,total_vehicles_evaluated totalVehiclesEvaluated,
           jobs_created jobsCreated,jobs_expedited jobsExpedited,jobs_skipped jobsSkipped,
           total_assigned_groups totalAssignedGroups,gross_potential_members grossPotentialMembers,
           has_approximate_members hasApproximateMembers,unknown_member_groups_count unknownMemberGroupsCount,
           started_at startedAt,completed_at completedAt
           FROM campaigns WHERE organization_id=? ORDER BY id DESC LIMIT 20`,
        )
        .all(organizationId) as Array<Record<string, unknown>>)
    : []

  const campaigns = recentRows.map((c) => {
    const id = Number(c.id)
    const statusRows = db
      .prepare(
        `SELECT cj.disposition,j.status jobStatus,COUNT(*) n
         FROM campaign_jobs cj
         LEFT JOIN publication_jobs j ON j.id=cj.publication_job_id AND j.organization_id=cj.organization_id
         WHERE cj.organization_id=? AND cj.campaign_id=?
         GROUP BY cj.disposition,j.status`,
      )
      .all(organizationId, id) as Array<{
      disposition: string
      jobStatus: string | null
      n: number
    }>
    const counts = {
      pending: 0,
      active: 0,
      completed: 0,
      failed: 0,
      review: 0,
      canceled: 0,
      skipped: 0,
    }
    for (const s of statusRows) {
      if (s.disposition === 'skipped') counts.skipped += s.n
      else if (s.jobStatus === 'pending') counts.pending += s.n
      else if (s.jobStatus === 'filling') counts.active += s.n
      else if (s.jobStatus === 'completed' || s.jobStatus === 'removed') counts.completed += s.n
      else if (s.jobStatus === 'awaiting_confirmation') counts.review += s.n
      else if (s.jobStatus === 'canceled') counts.canceled += s.n
      else counts.failed += s.n
    }
    return {
      id,
      name: String(c.name || ''),
      triggerSource: String(c.triggerSource || 'immediate_publish'),
      strategy: sanitizeCampaignStrategy(c.strategy),
      maxGroupsPerJob: Number(c.maxGroupsPerJob || 20),
      status: String(c.status || 'active'),
      roundNumber: Number(c.roundNumber || 1),
      totalVehiclesEvaluated: Number(c.totalVehiclesEvaluated || 0),
      jobsCreated: Number(c.jobsCreated || 0),
      jobsExpedited: Number(c.jobsExpedited || 0),
      jobsSkipped: Number(c.jobsSkipped || 0),
      totalAssignedGroups: Number(c.totalAssignedGroups || 0),
      grossPotentialMembers: Number(c.grossPotentialMembers || 0),
      hasApproximateMembers: Number(c.hasApproximateMembers || 0) === 1,
      unknownMemberGroupsCount: Number(c.unknownMemberGroupsCount || 0),
      startedAt: String(c.startedAt || ''),
      completedAt: (c.completedAt as string | null) || null,
      counts,
    }
  })

  const latestCampaignId = campaigns[0]?.id ?? null
  const activeCampaign =
    latestCampaignId !== null
      ? getCampaignDetail(db, organizationId, latestCampaignId, nowMs)
      : null

  const activeLocksCount = hasCampaignTables(db)
    ? (
        db
          .prepare(
            "SELECT COUNT(*) n FROM campaign_group_reservations WHERE organization_id=? AND status='active' AND datetime(expires_at)>CURRENT_TIMESTAMP",
          )
          .get(organizationId) as { n: number }
      ).n
    : 0

  return {
    settings,
    profiles,
    eligibleSummary: {
      activeVehicles,
      readyVehicles,
      soldVehicles,
      eligibleProfiles: profiles.filter((p) => p.eligibleForLaunch).length,
      onlineProfiles: profiles.filter((p) => p.online).length,
      activeGroupLocks: activeLocksCount,
    },
    rankedGroups,
    campaigns,
    activeCampaign,
    grossMembersDisclaimer: CAMPAIGN_GROSS_MEMBERS_DISCLAIMER,
  }
}
