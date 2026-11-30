import type { DatabaseSync } from 'node:sqlite'

// Advisory negotiation only. Never use this receipt to authorize a reservation,
// dispatch, publication, pause release or login. A restart clears observations.
const reasons = [
  'none',
  'operator_pause',
  'maintenance_pause',
  'authentication_required',
  'facebook_not_ready',
  'dispatch_failed',
  'result_conflict',
  'legacy_unknown',
  'emergency_pause',
] as const
type PauseReason = (typeof reasons)[number]
type Observation = {
  protocol: 1 | 2
  instanceId: string
  receivedRevision: number | null
  localPause: PauseReason
  observedAt: number
}
type Application = {
  instanceId: string
  revision: number
  running: boolean
  userId: number
  sessionId: string
  observedAt: number
}
const applications = new WeakMap<DatabaseSync, Map<string, Application>>()
const applicationTtl = 90000
const observations = new WeakMap<DatabaseSync, Map<string, Observation>>()
const ttl = 300000
export function parseStagedObservation(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (
    Object.keys(value).length !== 4 ||
    (value.protocol !== 1 && value.protocol !== 2) ||
    typeof value.instanceId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(value.instanceId) ||
    !(
      value.receivedRevision === null ||
      (typeof value.receivedRevision === 'number' &&
        Number.isSafeInteger(value.receivedRevision) &&
        value.receivedRevision >= 0)
    ) ||
    typeof value.localPause !== 'string' ||
    !reasons.includes(value.localPause as PauseReason)
  )
    return null
  if (value.protocol === 2 && !/^[a-zA-Z0-9_-]{12,100}$/.test(value.instanceId)) return null
  return {
    protocol: value.protocol as 1 | 2,
    instanceId: value.instanceId,
    receivedRevision: value.receivedRevision as number | null,
    localPause: value.localPause as PauseReason,
  }
}
export function recordStagedObservation(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  raw: unknown,
  now = Date.now(),
) {
  const value = parseStagedObservation(raw)
  if (!value || (value.receivedRevision !== null && value.receivedRevision > revision)) return false
  let entries = observations.get(db)
  if (!entries) {
    entries = new Map()
    observations.set(db, entries)
  }
  for (const [key, entry] of entries)
    if (entry.observedAt > now || now - entry.observedAt > ttl) entries.delete(key)
  const key = org + ':' + account
  entries.delete(key)
  if (entries.size >= 1000) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  entries.set(key, { ...value, observedAt: now })
  // A new heartbeat must supply a new application report, never inherit one.
  applications.get(db)?.delete(key)
  return true
}
export function stagedSynchronization(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  const entry = observations.get(db)?.get(org + ':' + account)
  if (!entry || entry.observedAt > now || now - entry.observedAt > ttl)
    return {
      state: 'not_reported',
      receivedRevision: null,
      localPause: null,
      observedAt: null,
      protocol: null,
      applied: false,
    }
  return {
    state: entry.receivedRevision === revision ? 'received' : 'awaiting_revision',
    receivedRevision: entry.receivedRevision,
    localPause: entry.localPause,
    protocol: entry.protocol,
    observedAt: new Date(entry.observedAt).toISOString(),
    applied: false,
  }
}

export function forgetStagedObservation(db: DatabaseSync, org: number, account: number) {
  observations.get(db)?.delete(org + ':' + account)
  applications.get(db)?.delete(org + ':' + account)
  pauseOffers.get(db)?.delete(org + ':' + account)
}

// Application is a scoped client report, not a grant to reserve or publish.
// The authenticated session is taken from the server, never the request body.
function applicationScope(
  db: DatabaseSync,
  org: number,
  account: number,
  userId: number,
  sessionId: string,
) {
  return db
    .prepare(
      `SELECT a.automation_paused paused,a.status,a.browser_profile profile,a.platform,
    p.central_managed managed,p.enabled,p.revision,COALESCE(ap.mode,'disabled') mode
    FROM social_accounts a JOIN autonomy_policies p ON p.organization_id=a.organization_id
    JOIN users owner ON owner.id=a.user_id AND owner.organization_id=a.organization_id AND owner.active=1
    JOIN auth_sessions s ON s.id=? AND s.organization_id=a.organization_id AND s.user_id=?
      AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
    JOIN users actor ON actor.id=s.user_id AND actor.organization_id=a.organization_id AND actor.active=1
    LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
      AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
    WHERE a.organization_id=? AND a.id=? AND (actor.role='admin' OR actor.id=a.user_id)`,
    )
    .get(sessionId, userId, org, account) as
    | {
        paused: number
        status: string
        profile: string | null
        platform: string
        managed: number
        enabled: number
        revision: number
        mode: string
      }
    | undefined
}
export function recordApplication(
  db: DatabaseSync,
  org: number,
  account: number,
  userId: number,
  sessionId: string | undefined,
  raw: unknown,
  autoRun: unknown,
  now = Date.now(),
) {
  const key = org + ':' + account
  applications.get(db)?.delete(key)
  if (!sessionId || !raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const value = raw as Record<string, unknown>
  const receipt = observations.get(db)?.get(key)
  if (
    Object.keys(value).length !== 3 ||
    typeof value.running !== 'boolean' ||
    autoRun !== value.running ||
    !receipt ||
    receipt.protocol !== 2 ||
    receipt.observedAt !== now ||
    value.instanceId !== receipt.instanceId ||
    value.revision !== receipt.receivedRevision ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision)
  )
    return false
  const scope = applicationScope(db, org, account, userId, sessionId)
  if (
    !scope ||
    scope.managed !== 1 ||
    scope.revision !== value.revision ||
    (value.running &&
      (scope.enabled !== 1 ||
        !['supervised', 'full'].includes(scope.mode) ||
        scope.paused !== 0 ||
        scope.status !== 'connected' ||
        scope.platform !== 'facebook' ||
        !scope.profile?.trim() ||
        receipt.localPause !== 'none'))
  )
    return false
  let entries = applications.get(db)
  if (!entries) {
    entries = new Map()
    applications.set(db, entries)
  }
  for (const [id, item] of entries)
    if (item.observedAt > now || now - item.observedAt > applicationTtl) entries.delete(id)
  if (entries.size >= 1000) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  entries.set(key, {
    instanceId: receipt.instanceId,
    revision: value.revision,
    running: value.running,
    userId,
    sessionId,
    observedAt: now,
  })
  return true
}
export function reportedApplication(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  const entry = applications.get(db)?.get(org + ':' + account)
  if (
    !entry ||
    entry.revision !== revision ||
    entry.observedAt > now ||
    now - entry.observedAt > applicationTtl
  )
    return null
  const scope = applicationScope(db, org, account, entry.userId, entry.sessionId)
  if (
    !scope ||
    scope.managed !== 1 ||
    scope.revision !== revision ||
    (entry.running &&
      (scope.enabled !== 1 ||
        !['supervised', 'full'].includes(scope.mode) ||
        scope.paused !== 0 ||
        scope.status !== 'connected'))
  )
    return null
  return {
    revision: entry.revision,
    running: entry.running,
    reportedAt: new Date(entry.observedAt).toISOString(),
  }
}

// A remote release targets a specific voluntary pause generation. Neither a
// receipt alone nor an old unclassified pause is sufficient. Commands live
// only in this server process and are consumed once, never retried silently.
type PauseOffer = {
  instanceId: string
  pauseId: string
  revision: number
  userId: number
  sessionId: string
  at: number
}
type ReleaseCommand = PauseOffer & {
  accountId: number
  actorId: number
  actorSessionId: string
  expiresAt: number
}
const pauseOffers = new WeakMap<DatabaseSync, Map<string, PauseOffer>>()
const releaseCommands = new WeakMap<DatabaseSync, Map<string, ReleaseCommand>>()
const pauseIdPattern = /^[a-zA-Z0-9_-]{12,100}$/
function activeAdminSession(db: DatabaseSync, org: number, userId: number, sessionId: string) {
  return Boolean(
    db
      .prepare(
        `SELECT s.id FROM auth_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=? AND s.organization_id=? AND s.user_id=? AND s.revoked_at IS NULL
    AND datetime(s.expires_at)>CURRENT_TIMESTAMP AND u.organization_id=? AND u.active=1 AND u.role='admin'`,
      )
      .get(sessionId, org, userId, org),
  )
}
function releaseScope(
  db: DatabaseSync,
  org: number,
  account: number,
  userId: number,
  sessionId: string,
  revision: number,
) {
  const scope = applicationScope(db, org, account, userId, sessionId)
  return Boolean(
    scope &&
    scope.managed === 1 &&
    scope.enabled === 1 &&
    scope.revision === revision &&
    scope.paused === 0 &&
    scope.status === 'connected' &&
    scope.platform === 'facebook' &&
    scope.profile?.trim() &&
    ['supervised', 'full'].includes(scope.mode) &&
    !db
      .prepare(
        `SELECT id FROM publication_jobs WHERE organization_id=? AND social_account_id=?
      AND (status IN ('filling','awaiting_confirmation') OR (lease_expires_at IS NOT NULL AND datetime(lease_expires_at)>CURRENT_TIMESTAMP)) LIMIT 1`,
      )
      .get(org, account),
  )
}
function boundedSet<T>(
  map: WeakMap<DatabaseSync, Map<string, T>>,
  db: DatabaseSync,
  key: string,
  value: T,
) {
  let entries = map.get(db)
  if (!entries) {
    entries = new Map()
    map.set(db, entries)
  }
  entries.delete(key)
  if (entries.size >= 1000) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  entries.set(key, value)
}
export function recordPauseOffer(
  db: DatabaseSync,
  org: number,
  account: number,
  userId: number,
  sessionId: string | undefined,
  raw: unknown,
  autoRun: unknown,
  now: number,
) {
  const key = org + ':' + account
  pauseOffers.get(db)?.delete(key)
  if (!sessionId || autoRun !== false || !raw || typeof raw !== 'object' || Array.isArray(raw))
    return
  const value = raw as Record<string, unknown>
  const receipt = observations.get(db)?.get(key)
  if (
    Object.keys(value).length !== 3 ||
    !receipt ||
    receipt.protocol !== 2 ||
    receipt.observedAt !== now ||
    receipt.localPause !== 'operator_pause' ||
    value.instanceId !== receipt.instanceId ||
    typeof value.pauseId !== 'string' ||
    !pauseIdPattern.test(value.pauseId) ||
    typeof value.revision !== 'number' ||
    value.revision !== receipt.receivedRevision ||
    !releaseScope(db, org, account, userId, sessionId, value.revision)
  )
    return
  boundedSet(pauseOffers, db, key, {
    instanceId: receipt.instanceId,
    pauseId: value.pauseId,
    revision: value.revision,
    userId,
    sessionId,
    at: now,
  })
}
export function currentPauseOffer(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  const offer = pauseOffers.get(db)?.get(org + ':' + account)
  if (
    !offer ||
    offer.revision !== revision ||
    offer.at > now ||
    now - offer.at > 90000 ||
    !releaseScope(db, org, account, offer.userId, offer.sessionId, revision)
  )
    return null
  return offer
}
export function queuePauseRelease(db: DatabaseSync, org: number, command: ReleaseCommand) {
  boundedSet(releaseCommands, db, org + ':' + command.accountId, command)
}
export function takePauseRelease(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now: number,
) {
  const key = org + ':' + account
  const command = releaseCommands.get(db)?.get(key)
  if (!command) return null
  if (
    command.expiresAt <= now ||
    command.revision !== revision ||
    !activeAdminSession(db, org, command.actorId, command.actorSessionId) ||
    !releaseScope(db, org, account, command.userId, command.sessionId, revision)
  ) {
    releaseCommands.get(db)?.delete(key)
    return null
  }
  const offer = currentPauseOffer(db, org, account, revision, now)
  if (!offer) return null
  if (
    offer.pauseId !== command.pauseId ||
    offer.instanceId !== command.instanceId ||
    offer.userId !== command.userId ||
    offer.sessionId !== command.sessionId
  ) {
    releaseCommands.get(db)?.delete(key)
    return null
  }
  releaseCommands.get(db)?.delete(key)
  pauseOffers.get(db)?.delete(key)
  return {
    accountId: account,
    instanceId: offer.instanceId,
    pauseId: offer.pauseId,
    revision,
    expiresAt: command.expiresAt,
  }
}
export function pauseReleaseStatus(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  const offer = currentPauseOffer(db, org, account, revision, now)
  const command = releaseCommands.get(db)?.get(org + ':' + account)
  const pending = Boolean(
    command &&
    command.revision === revision &&
    command.expiresAt > now &&
    activeAdminSession(db, org, command.actorId, command.actorSessionId),
  )
  return { eligible: Boolean(offer) && !pending, pauseId: offer?.pauseId ?? null, pending }
}
