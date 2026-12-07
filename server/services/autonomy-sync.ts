import type { DatabaseSync } from 'node:sqlite'
import { sanitizeVersionToken } from './selector-health.ts'
import { sanitizeBuildIdentity, type ExtensionComponentHashes } from './build-identity.ts'

// Advisory negotiation and persisted executor presence telemetry. Never treat
// presence or receipt alone as authorization to dispatch or publish; every
// execution command and critical operation revalidates policy and session state.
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
export type PauseReason = (typeof reasons)[number]
export type AutonomyProtocol = 1 | 2 | 3

type Observation = {
  protocol: AutonomyProtocol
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
type PresenceMeta = {
  userId?: number
  sessionId?: string
  facebookReady?: boolean | null
  facebookReason?: string
  lastError?: string
  extensionVersion?: string
  selectorConfigVersion?: string
  executionEngineVersion?: string
  evidenceContractVersion?: string
  buildCommit?: string
  buildFingerprint?: string
  componentHashes?: Partial<ExtensionComponentHashes> | null
}
export type LiveExecutorPresence = {
  instanceId: string
  sessionId: string
  userId: number | null
  protocol: AutonomyProtocol
  receivedRevision: number | null
  appliedRevision: number | null
  appliedRunning: boolean | null
  localPause: PauseReason
  facebookReady: boolean | null
  facebookReason: string
  lastError: string
  extensionVersion: string
  selectorConfigVersion: string
  executionEngineVersion: string
  evidenceContractVersion: string
  buildCommit: string
  buildFingerprint: string
  componentHashes: ExtensionComponentHashes
  lastValidationStatus: string
  lastValidationAt: string | null
  lastValidationSelectorVersion: string
  lastValidationSummary: string
  observedAt: number
}

const applications = new WeakMap<DatabaseSync, Map<string, Application>>()
const applicationTtl = 90000
const observations = new WeakMap<DatabaseSync, Map<string, Observation>>()
const presenceTableCache = new WeakMap<DatabaseSync, boolean>()
const presenceVersionColumnsCache = new WeakMap<DatabaseSync, boolean>()
const presenceBuildColumnsCache = new WeakMap<DatabaseSync, boolean>()
const ttl = 300000

function hasPresenceBuildColumns(db: DatabaseSync): boolean {
  const cached = presenceBuildColumnsCache.get(db)
  if (cached !== undefined) return cached
  if (!hasPresenceTable(db)) return false
  try {
    const cols = db.prepare('PRAGMA table_info(central_executor_presence)').all() as Array<{
      name: string
    }>
    const ok =
      cols.some((c) => c.name === 'execution_engine_version') &&
      cols.some((c) => c.name === 'evidence_contract_version') &&
      cols.some((c) => c.name === 'build_fingerprint')
    if (ok) presenceBuildColumnsCache.set(db, true)
    return ok
  } catch {
    return false
  }
}

function parseComponentHashesJson(raw: string | undefined | null): ExtensionComponentHashes {
  if (!raw) {
    return { selectorsHash: '', engineHash: '', backgroundHash: '', manifestHash: '', uiHash: '' }
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const clean = sanitizeBuildIdentity({ componentHashes: parsed })
    return (
      clean.componentHashes || {
        selectorsHash: '',
        engineHash: '',
        backgroundHash: '',
        manifestHash: '',
        uiHash: '',
      }
    )
  } catch {
    return { selectorsHash: '', engineHash: '', backgroundHash: '', manifestHash: '', uiHash: '' }
  }
}

function hasPresenceTable(db: DatabaseSync): boolean {
  const cached = presenceTableCache.get(db)
  if (cached !== undefined) return cached
  try {
    const row = db
      .prepare(
        "SELECT 1 ok FROM sqlite_master WHERE type='table' AND name='central_executor_presence'",
      )
      .get() as { ok?: number } | undefined
    const exists = row?.ok === 1
    if (exists) presenceTableCache.set(db, true)
    return exists
  } catch {
    return false
  }
}

function hasPresenceVersionColumns(db: DatabaseSync): boolean {
  const cached = presenceVersionColumnsCache.get(db)
  if (cached !== undefined) return cached
  if (!hasPresenceTable(db)) return false
  try {
    const cols = db.prepare('PRAGMA table_info(central_executor_presence)').all() as Array<{
      name: string
    }>
    const ok =
      cols.some((c) => c.name === 'extension_version') &&
      cols.some((c) => c.name === 'selector_config_version') &&
      cols.some((c) => c.name === 'last_validation_status')
    if (ok) presenceVersionColumnsCache.set(db, true)
    return ok
  } catch {
    return false
  }
}

export function parseStagedObservation(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (
    Object.keys(value).length !== 4 ||
    (value.protocol !== 1 && value.protocol !== 2 && value.protocol !== 3) ||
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
  if (value.protocol >= 2 && !/^[a-zA-Z0-9_-]{12,100}$/.test(value.instanceId)) return null
  return {
    protocol: value.protocol as AutonomyProtocol,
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
  meta?: PresenceMeta,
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
  if (hasPresenceTable(db)) {
    try {
      const fbReady = meta?.facebookReady === true ? 1 : meta?.facebookReady === false ? 0 : null
      const fbReason = String(meta?.facebookReason || '').slice(0, 160)
      const lastError = String(meta?.lastError || '').slice(0, 200)
      const extVersion = sanitizeVersionToken(meta?.extensionVersion)
      const selectorVersion = sanitizeVersionToken(meta?.selectorConfigVersion)
      const buildClean = sanitizeBuildIdentity(meta)
      const engineVersion = buildClean.executionEngineVersion || ''
      const contractVersion = buildClean.evidenceContractVersion || ''
      const buildCommit = buildClean.buildCommit || ''
      const buildFingerprint = buildClean.buildFingerprint || ''
      const hasComponentHashes = Boolean(
        buildClean.componentHashes &&
        Object.values(buildClean.componentHashes).some((v) => Boolean(v)),
      )
      const componentHashesJson = hasComponentHashes
        ? JSON.stringify(buildClean.componentHashes)
        : ''
      if (hasPresenceBuildColumns(db)) {
        db.prepare(
          `INSERT INTO central_executor_presence
            (organization_id,account_id,instance_id,session_id,user_id,protocol,received_revision,
             applied_revision,applied_running,local_pause,facebook_ready,facebook_reason,last_error,
             extension_version,selector_config_version,execution_engine_version,evidence_contract_version,
             build_commit,build_fingerprint,component_hashes_json,observed_at,updated_at)
           VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
           ON CONFLICT(organization_id,account_id) DO UPDATE SET
            instance_id=excluded.instance_id,
            session_id=CASE WHEN excluded.session_id!='' THEN excluded.session_id ELSE central_executor_presence.session_id END,
            user_id=COALESCE(excluded.user_id,central_executor_presence.user_id),
            protocol=excluded.protocol,
            received_revision=excluded.received_revision,
            applied_revision=NULL,
            applied_running=NULL,
            local_pause=excluded.local_pause,
            facebook_ready=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_ready ELSE central_executor_presence.facebook_ready END,
            facebook_reason=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_reason ELSE central_executor_presence.facebook_reason END,
            last_error=CASE WHEN excluded.last_error!='' THEN excluded.last_error ELSE central_executor_presence.last_error END,
            extension_version=CASE WHEN excluded.extension_version!='' THEN excluded.extension_version ELSE central_executor_presence.extension_version END,
            selector_config_version=CASE WHEN excluded.selector_config_version!='' THEN excluded.selector_config_version ELSE central_executor_presence.selector_config_version END,
            execution_engine_version=CASE WHEN excluded.execution_engine_version!='' THEN excluded.execution_engine_version ELSE central_executor_presence.execution_engine_version END,
            evidence_contract_version=CASE WHEN excluded.evidence_contract_version!='' THEN excluded.evidence_contract_version ELSE central_executor_presence.evidence_contract_version END,
            build_commit=CASE WHEN excluded.build_commit!='' THEN excluded.build_commit WHEN excluded.build_fingerprint!='' AND excluded.build_fingerprint!=central_executor_presence.build_fingerprint THEN '' ELSE central_executor_presence.build_commit END,
            build_fingerprint=CASE WHEN excluded.build_fingerprint!='' THEN excluded.build_fingerprint ELSE central_executor_presence.build_fingerprint END,
            component_hashes_json=CASE WHEN excluded.component_hashes_json!='' AND excluded.component_hashes_json!='{}' THEN excluded.component_hashes_json ELSE central_executor_presence.component_hashes_json END,
            observed_at=excluded.observed_at,
            updated_at=CURRENT_TIMESTAMP`,
        ).run(
          org,
          account,
          value.instanceId,
          String(meta?.sessionId || '').slice(0, 120),
          typeof meta?.userId === 'number' ? meta.userId : null,
          value.protocol,
          value.receivedRevision,
          value.localPause,
          fbReady,
          fbReason,
          lastError,
          extVersion,
          selectorVersion,
          engineVersion,
          contractVersion,
          buildCommit,
          buildFingerprint,
          componentHashesJson || '{}',
          now,
        )
      } else if (hasPresenceVersionColumns(db)) {
        db.prepare(
          `INSERT INTO central_executor_presence
            (organization_id,account_id,instance_id,session_id,user_id,protocol,received_revision,
             applied_revision,applied_running,local_pause,facebook_ready,facebook_reason,last_error,
             extension_version,selector_config_version,observed_at,updated_at)
           VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
           ON CONFLICT(organization_id,account_id) DO UPDATE SET
            instance_id=excluded.instance_id,
            session_id=CASE WHEN excluded.session_id!='' THEN excluded.session_id ELSE central_executor_presence.session_id END,
            user_id=COALESCE(excluded.user_id,central_executor_presence.user_id),
            protocol=excluded.protocol,
            received_revision=excluded.received_revision,
            applied_revision=NULL,
            applied_running=NULL,
            local_pause=excluded.local_pause,
            facebook_ready=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_ready ELSE central_executor_presence.facebook_ready END,
            facebook_reason=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_reason ELSE central_executor_presence.facebook_reason END,
            last_error=CASE WHEN excluded.last_error!='' THEN excluded.last_error ELSE central_executor_presence.last_error END,
            extension_version=CASE WHEN excluded.extension_version!='' THEN excluded.extension_version ELSE central_executor_presence.extension_version END,
            selector_config_version=CASE WHEN excluded.selector_config_version!='' THEN excluded.selector_config_version ELSE central_executor_presence.selector_config_version END,
            observed_at=excluded.observed_at,
            updated_at=CURRENT_TIMESTAMP`,
        ).run(
          org,
          account,
          value.instanceId,
          String(meta?.sessionId || '').slice(0, 120),
          typeof meta?.userId === 'number' ? meta.userId : null,
          value.protocol,
          value.receivedRevision,
          value.localPause,
          fbReady,
          fbReason,
          lastError,
          extVersion,
          selectorVersion,
          now,
        )
      } else {
        db.prepare(
          `INSERT INTO central_executor_presence
            (organization_id,account_id,instance_id,session_id,user_id,protocol,received_revision,
             applied_revision,applied_running,local_pause,facebook_ready,facebook_reason,last_error,observed_at,updated_at)
           VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,CURRENT_TIMESTAMP)
           ON CONFLICT(organization_id,account_id) DO UPDATE SET
            instance_id=excluded.instance_id,
            session_id=CASE WHEN excluded.session_id!='' THEN excluded.session_id ELSE central_executor_presence.session_id END,
            user_id=COALESCE(excluded.user_id,central_executor_presence.user_id),
            protocol=excluded.protocol,
            received_revision=excluded.received_revision,
            applied_revision=NULL,
            applied_running=NULL,
            local_pause=excluded.local_pause,
            facebook_ready=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_ready ELSE central_executor_presence.facebook_ready END,
            facebook_reason=CASE WHEN excluded.facebook_ready IS NOT NULL THEN excluded.facebook_reason ELSE central_executor_presence.facebook_reason END,
            last_error=CASE WHEN excluded.last_error!='' THEN excluded.last_error ELSE central_executor_presence.last_error END,
            observed_at=excluded.observed_at,
            updated_at=CURRENT_TIMESTAMP`,
        ).run(
          org,
          account,
          value.instanceId,
          String(meta?.sessionId || '').slice(0, 120),
          typeof meta?.userId === 'number' ? meta.userId : null,
          value.protocol,
          value.receivedRevision,
          value.localPause,
          fbReady,
          fbReason,
          lastError,
          now,
        )
      }
    } catch {
      // Presence table may be unavailable in bare unit-test databases.
    }
  }
  return true
}

export function updateExecutorFeedback(
  db: DatabaseSync,
  org: number,
  account: number,
  feedback: {
    facebookReady?: boolean | null
    facebookReason?: string
    lastError?: string
    extensionVersion?: string
    selectorConfigVersion?: string
    executionEngineVersion?: string
    evidenceContractVersion?: string
    buildCommit?: string
    buildFingerprint?: string
    componentHashes?: Partial<ExtensionComponentHashes> | null
  },
) {
  if (!hasPresenceTable(db)) return
  try {
    const sets: string[] = ['updated_at=CURRENT_TIMESTAMP']
    const params: (string | number | null)[] = []
    if (feedback.facebookReady !== undefined) {
      sets.push('facebook_ready=?')
      params.push(feedback.facebookReady === true ? 1 : feedback.facebookReady === false ? 0 : null)
    }
    if (feedback.facebookReason !== undefined) {
      sets.push('facebook_reason=?')
      params.push(String(feedback.facebookReason || '').slice(0, 160))
    }
    if (feedback.lastError !== undefined) {
      sets.push('last_error=?')
      params.push(String(feedback.lastError || '').slice(0, 200))
    }
    if (hasPresenceVersionColumns(db)) {
      const extVersion = sanitizeVersionToken(feedback.extensionVersion)
      if (extVersion) {
        sets.push('extension_version=?')
        params.push(extVersion)
      }
      const selectorVersion = sanitizeVersionToken(feedback.selectorConfigVersion)
      if (selectorVersion) {
        sets.push('selector_config_version=?')
        params.push(selectorVersion)
      }
    }
    if (hasPresenceBuildColumns(db)) {
      const clean = sanitizeBuildIdentity(feedback)
      if (clean.executionEngineVersion) {
        sets.push('execution_engine_version=?')
        params.push(clean.executionEngineVersion)
      }
      if (clean.evidenceContractVersion) {
        sets.push('evidence_contract_version=?')
        params.push(clean.evidenceContractVersion)
      }
      if (clean.buildCommit) {
        sets.push('build_commit=?')
        params.push(clean.buildCommit)
      }
      if (clean.buildFingerprint) {
        sets.push('build_fingerprint=?')
        params.push(clean.buildFingerprint)
      }
      if (clean.componentHashes && Object.values(clean.componentHashes).some((v) => Boolean(v))) {
        sets.push('component_hashes_json=?')
        params.push(JSON.stringify(clean.componentHashes))
      }
    }
    if (sets.length === 1) return
    params.push(org, account)
    db.prepare(
      `UPDATE central_executor_presence SET ${sets.join(',')} WHERE organization_id=? AND account_id=?`,
    ).run(...params)
  } catch {
    // Advisory telemetry only.
  }
}

export function recordExecutorValidationResult(
  db: DatabaseSync,
  org: number,
  account: number,
  validation: {
    status: 'pending' | 'passed' | 'failed' | 'aborted'
    selectorConfigVersion: string
    summary: string
    extensionVersion?: string
  },
) {
  if (!hasPresenceVersionColumns(db)) return
  try {
    const ext = sanitizeVersionToken(validation.extensionVersion)
    const sel = sanitizeVersionToken(validation.selectorConfigVersion)
    const summary = String(validation.summary || '').slice(0, 300)
    db.prepare(
      `UPDATE central_executor_presence
       SET last_validation_status=?,last_validation_at=CURRENT_TIMESTAMP,
           last_validation_selector_version=?,last_validation_summary=?,
           extension_version=CASE WHEN ?!='' THEN ? ELSE extension_version END,
           selector_config_version=CASE WHEN ?!='' THEN ? ELSE selector_config_version END,
           updated_at=CURRENT_TIMESTAMP
       WHERE organization_id=? AND account_id=?`,
    ).run(validation.status, sel, summary, ext, ext, sel, sel, org, account)
  } catch {
    // Advisory telemetry only.
  }
}

export function readLiveExecutorPresence(
  db: DatabaseSync,
  org: number,
  account: number,
  now = Date.now(),
): LiveExecutorPresence | null {
  const row = readLastKnownExecutorPresence(db, org, account)
  if (!row || row.observedAt > now || now - row.observedAt > ttl) return null
  return row
}

export function readLastKnownExecutorPresence(
  db: DatabaseSync,
  org: number,
  account: number,
): LiveExecutorPresence | null {
  if (!hasPresenceTable(db)) return null
  try {
    const withBuild = hasPresenceBuildColumns(db)
    const withVersions = hasPresenceVersionColumns(db)
    const row = db
      .prepare(
        withBuild
          ? `SELECT instance_id instanceId,session_id sessionId,user_id userId,protocol,
             received_revision receivedRevision,applied_revision appliedRevision,applied_running appliedRunning,
             local_pause localPause,facebook_ready facebookReady,facebook_reason facebookReason,
             last_error lastError,extension_version extensionVersion,selector_config_version selectorConfigVersion,
             execution_engine_version executionEngineVersion,evidence_contract_version evidenceContractVersion,
             build_commit buildCommit,build_fingerprint buildFingerprint,component_hashes_json componentHashesJson,
             last_validation_status lastValidationStatus,last_validation_at lastValidationAt,
             last_validation_selector_version lastValidationSelectorVersion,last_validation_summary lastValidationSummary,
             observed_at observedAt
             FROM central_executor_presence WHERE organization_id=? AND account_id=?`
          : withVersions
            ? `SELECT instance_id instanceId,session_id sessionId,user_id userId,protocol,
               received_revision receivedRevision,applied_revision appliedRevision,applied_running appliedRunning,
               local_pause localPause,facebook_ready facebookReady,facebook_reason facebookReason,
               last_error lastError,extension_version extensionVersion,selector_config_version selectorConfigVersion,
               last_validation_status lastValidationStatus,last_validation_at lastValidationAt,
               last_validation_selector_version lastValidationSelectorVersion,last_validation_summary lastValidationSummary,
               observed_at observedAt
               FROM central_executor_presence WHERE organization_id=? AND account_id=?`
            : `SELECT instance_id instanceId,session_id sessionId,user_id userId,protocol,
               received_revision receivedRevision,applied_revision appliedRevision,applied_running appliedRunning,
               local_pause localPause,facebook_ready facebookReady,facebook_reason facebookReason,
               last_error lastError,observed_at observedAt
               FROM central_executor_presence WHERE organization_id=? AND account_id=?`,
      )
      .get(org, account) as
      | {
          instanceId: string
          sessionId: string
          userId: number | null
          protocol: AutonomyProtocol
          receivedRevision: number | null
          appliedRevision: number | null
          appliedRunning: number | null
          localPause: PauseReason
          facebookReady: number | null
          facebookReason: string
          lastError: string
          extensionVersion?: string
          selectorConfigVersion?: string
          executionEngineVersion?: string
          evidenceContractVersion?: string
          buildCommit?: string
          buildFingerprint?: string
          componentHashesJson?: string
          lastValidationStatus?: string
          lastValidationAt?: string | null
          lastValidationSelectorVersion?: string
          lastValidationSummary?: string
          observedAt: number
        }
      | undefined
    if (!row) return null
    return {
      instanceId: row.instanceId,
      sessionId: row.sessionId,
      userId: row.userId,
      protocol: row.protocol,
      receivedRevision: row.receivedRevision,
      appliedRevision: row.appliedRevision,
      appliedRunning: row.appliedRunning === null ? null : Boolean(row.appliedRunning),
      localPause: reasons.includes(row.localPause) ? row.localPause : 'legacy_unknown',
      facebookReady: row.facebookReady === null ? null : Boolean(row.facebookReady),
      facebookReason: row.facebookReason || '',
      lastError: row.lastError || '',
      extensionVersion: row.extensionVersion || '',
      selectorConfigVersion: row.selectorConfigVersion || '',
      executionEngineVersion: row.executionEngineVersion || '',
      evidenceContractVersion: row.evidenceContractVersion || '',
      buildCommit: row.buildCommit || '',
      buildFingerprint: row.buildFingerprint || '',
      componentHashes: parseComponentHashesJson(row.componentHashesJson),
      lastValidationStatus: row.lastValidationStatus || '',
      lastValidationAt: row.lastValidationAt || null,
      lastValidationSelectorVersion: row.lastValidationSelectorVersion || '',
      lastValidationSummary: row.lastValidationSummary || '',
      observedAt: row.observedAt,
    }
  } catch {
    return null
  }
}

export function stagedSynchronization(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  let entry = observations.get(db)?.get(org + ':' + account)
  if (!entry || entry.observedAt > now || now - entry.observedAt > ttl) {
    const persisted = readLiveExecutorPresence(db, org, account, now)
    if (persisted) {
      entry = {
        protocol: persisted.protocol,
        instanceId: persisted.instanceId,
        receivedRevision: persisted.receivedRevision,
        localPause: persisted.localPause,
        observedAt: persisted.observedAt,
      }
    }
  }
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
  if (hasPresenceTable(db)) {
    try {
      db.prepare(
        'DELETE FROM central_executor_presence WHERE organization_id=? AND account_id=?',
      ).run(org, account)
    } catch {
      // Ignore in unit-test databases without presence table.
    }
  }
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
    receipt.protocol < 2 ||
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
  if (hasPresenceTable(db)) {
    try {
      db.prepare(
        `UPDATE central_executor_presence
         SET applied_revision=?,applied_running=?,session_id=?,user_id=?,updated_at=CURRENT_TIMESTAMP
         WHERE organization_id=? AND account_id=? AND instance_id=?`,
      ).run(
        value.revision,
        Number(value.running),
        sessionId,
        userId,
        org,
        account,
        receipt.instanceId,
      )
    } catch {
      // Ignore in unit tests without presence table.
    }
  }
  return true
}
export function reportedApplication(
  db: DatabaseSync,
  org: number,
  account: number,
  revision: number,
  now = Date.now(),
) {
  let entry = applications.get(db)?.get(org + ':' + account)
  if (
    !entry ||
    entry.revision !== revision ||
    entry.observedAt > now ||
    now - entry.observedAt > applicationTtl
  ) {
    const persisted = readLiveExecutorPresence(db, org, account, now)
    if (
      persisted &&
      persisted.appliedRevision === revision &&
      persisted.appliedRunning !== null &&
      persisted.userId !== null &&
      persisted.sessionId &&
      now - persisted.observedAt <= applicationTtl
    ) {
      entry = {
        instanceId: persisted.instanceId,
        revision: persisted.appliedRevision,
        running: persisted.appliedRunning,
        userId: persisted.userId,
        sessionId: persisted.sessionId,
        observedAt: persisted.observedAt,
      }
    }
  }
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
    receipt.protocol < 2 ||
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
