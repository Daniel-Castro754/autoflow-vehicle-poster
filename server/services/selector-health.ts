import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'

export type SelectorHealthReport = {
  configVersion: string
  pageLocale: string
  criticalTotal: number
  missingCount: number
  successRate: number
  severe: boolean
  missingFields: string[]
}

const SELECTOR_CIRCUIT_BREAKER_PREFIX = 'Possível mudança no formulário do Facebook:'
const LEGACY_SELECTOR_PAUSE_PATTERN =
  /(?:falha|erro).{0,80}(?:identifica|localiza|encontra).{0,80}(?:campo|seletor|formul)|(?:campo|seletor|formul).{0,80}(?:não|nao).{0,40}(?:encontr|identific|localiz)/i
let cachedCompiledSelectorVersion: string | null = null
let cachedCompiledExtensionVersion: string | null = null
const pauseMetaColumnsCache = new WeakMap<DatabaseSync, boolean>()

function hasPauseMetaColumns(db: DatabaseSync): boolean {
  const cached = pauseMetaColumnsCache.get(db)
  if (cached !== undefined) return cached
  try {
    const cols = db.prepare('PRAGMA table_info(social_accounts)').all() as Array<{ name: string }>
    const ok =
      cols.some((c) => c.name === 'automation_pause_source') &&
      cols.some((c) => c.name === 'automation_pause_selector_version')
    pauseMetaColumnsCache.set(db, ok)
    return ok
  } catch {
    return false
  }
}

export function sanitizeVersionToken(value: unknown): string {
  const raw = String(value || '')
    .trim()
    .slice(0, 50)
  return /^[a-zA-Z0-9._-]{1,50}$/.test(raw) ? raw : ''
}

export function parseSelectorVersion(value: unknown): number[] | null {
  const clean = sanitizeVersionToken(value)
  if (!clean) return null
  if (!/^\d+(?:\.\d+)+$/.test(clean)) return null
  const parts = clean.split('.').map((segment) => Number(segment))
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null
  return parts
}

export function compareSelectorVersions(a: unknown, b: unknown): number | null {
  const left = parseSelectorVersion(a)
  const right = parseSelectorVersion(b)
  if (!left || !right) return null
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? 0
    const r = right[i] ?? 0
    if (l > r) return 1
    if (l < r) return -1
  }
  return 0
}

export function isNewerSelectorVersion(loaded: unknown, failed: unknown): boolean {
  return compareSelectorVersions(loaded, failed) === 1
}

// Repository-compiled versions are diagnostic context only — NEVER proof that a
// connected browser executor has actually reloaded the updated extension bundle.
export function getCompiledSelectorConfigVersion(): string {
  if (cachedCompiledSelectorVersion !== null) return cachedCompiledSelectorVersion
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const content = readFileSync(join(here, '..', '..', 'extension', 'selector-config.js'), 'utf8')
    const match = content.match(/\bversion\s*:\s*['"]([^'"]+)['"]/)
    cachedCompiledSelectorVersion = sanitizeVersionToken(match?.[1] || '')
  } catch {
    cachedCompiledSelectorVersion = ''
  }
  return cachedCompiledSelectorVersion
}

export function getCompiledExtensionVersion(): string {
  if (cachedCompiledExtensionVersion !== null) return cachedCompiledExtensionVersion
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const manifest = JSON.parse(
      readFileSync(join(here, '..', '..', 'extension', 'manifest.json'), 'utf8'),
    ) as { version?: string }
    cachedCompiledExtensionVersion = sanitizeVersionToken(manifest.version || '')
  } catch {
    cachedCompiledExtensionVersion = ''
  }
  return cachedCompiledExtensionVersion
}

export function isSelectorCircuitBreakerPause(account: {
  paused?: number | boolean | null
  pauseSource?: string | null
  pauseReason?: string | null
}): boolean {
  if (!account.paused) return false
  const source = String(account.pauseSource || '').trim()
  if (source === 'manual') return false
  if (source === 'selector_circuit_breaker') return true
  const reason = String(account.pauseReason || '').trim()
  return (
    !source &&
    (reason.startsWith(SELECTOR_CIRCUIT_BREAKER_PREFIX) ||
      LEGACY_SELECTOR_PAUSE_PATTERN.test(reason))
  )
}

export function backfillLegacySelectorPauseMetadata(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  selectorVersion?: string | null,
) {
  if (!hasPauseMetaColumns(db)) return false
  const account = db
    .prepare(
      `SELECT automation_paused paused, automation_pause_source pauseSource,
        automation_pause_reason pauseReason, automation_pause_selector_version pauseVersion
       FROM social_accounts WHERE id=? AND organization_id=?`,
    )
    .get(accountId, organizationId) as
    | {
        paused: number
        pauseSource: string | null
        pauseReason: string | null
        pauseVersion: string | null
      }
    | undefined
  if (!account || !isSelectorCircuitBreakerPause(account)) return false
  const cleanVersion = sanitizeVersionToken(selectorVersion)
  const result = db
    .prepare(
      `UPDATE social_accounts
       SET automation_pause_source=CASE WHEN COALESCE(automation_pause_source,'')='' THEN 'selector_circuit_breaker' ELSE automation_pause_source END,
           automation_pause_selector_version=CASE WHEN COALESCE(automation_pause_selector_version,'')='' AND ?!='' THEN ? ELSE automation_pause_selector_version END
       WHERE id=? AND organization_id=? AND automation_paused=1`,
    )
    .run(cleanVersion, cleanVersion, accountId, organizationId)
  return result.changes > 0
}

export function latestSelectorFailureVersionForAccount(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  explicitVersion?: string | null,
): string | null {
  const explicit = sanitizeVersionToken(explicitVersion)
  if (parseSelectorVersion(explicit)) return explicit
  try {
    const row = db
      .prepare(
        `SELECT selector_config_version version
         FROM selector_health_events
         WHERE organization_id=? AND social_account_id=? AND selector_config_version!=''
         ORDER BY severe DESC, id DESC LIMIT 1`,
      )
      .get(organizationId, accountId) as { version?: string } | undefined
    const candidate = sanitizeVersionToken(row?.version)
    if (parseSelectorVersion(candidate)) return candidate
  } catch {
    // Table may be absent in isolated unit tests.
  }
  try {
    const row = db
      .prepare(
        `SELECT selector_config_version version, fill_report fillReport
         FROM publication_jobs
         WHERE organization_id=? AND social_account_id=?
         ORDER BY id DESC LIMIT 10`,
      )
      .all(organizationId, accountId) as Array<{ version?: string; fillReport?: string }>
    for (const item of row) {
      const direct = sanitizeVersionToken(item.version)
      if (parseSelectorVersion(direct)) return direct
      if (item.fillReport) {
        try {
          const parsed = JSON.parse(item.fillReport) as Record<string, unknown>
          const nested =
            sanitizeVersionToken(parsed.selectorConfigVersion) ||
            sanitizeVersionToken(
              (parsed.selectorHealth as Record<string, unknown> | undefined)?.configVersion,
            )
          if (parseSelectorVersion(nested)) return nested
        } catch {
          // Ignore malformed legacy report.
        }
      }
    }
  } catch {
    // Ignore in bare test schemas.
  }
  return null
}

export function sanitizeSelectorHealth(
  value: unknown,
  fallbackMissingFields: string[] = [],
): SelectorHealthReport {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const criticalTotal = Math.max(0, Math.min(100, Math.trunc(Number(raw.criticalTotal) || 0)))
  const missingFields = fallbackMissingFields.map(String).slice(0, 30)
  const missingCount = Math.max(
    missingFields.length,
    Math.max(0, Math.min(criticalTotal || 100, Math.trunc(Number(raw.missingCount) || 0))),
  )
  const providedRate = Number(raw.successRate)
  const computedRate =
    criticalTotal > 0 ? Math.max(0, Math.min(1, (criticalTotal - missingCount) / criticalTotal)) : 1
  return {
    configVersion: String(raw.configVersion || '')
      .trim()
      .slice(0, 50),
    pageLocale: String(raw.pageLocale || '')
      .trim()
      .slice(0, 20),
    criticalTotal,
    missingCount,
    successRate: Number.isFinite(providedRate)
      ? Math.max(0, Math.min(1, providedRate))
      : computedRate,
    severe:
      raw.severe === true ||
      missingCount >= 3 ||
      (criticalTotal > 0 && missingCount >= 2 && missingCount / criticalTotal >= 0.3),
    missingFields,
  }
}

export function recordSelectorHealth(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  jobId: number,
  health: SelectorHealthReport,
) {
  db.prepare(
    `INSERT INTO selector_health_events (
      organization_id,social_account_id,publication_job_id,selector_config_version,page_locale,
      critical_total,missing_count,success_rate,missing_fields,severe
    ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    organizationId,
    accountId,
    jobId,
    health.configVersion,
    health.pageLocale,
    health.criticalTotal,
    health.missingCount,
    health.successRate,
    JSON.stringify(health.missingFields),
    health.severe ? 1 : 0,
  )
}

export function openSelectorCircuitBreaker(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
  jobId: number,
  missingFields: string[],
  selectorConfigVersion = '',
) {
  const reason =
    `${SELECTOR_CIRCUIT_BREAKER_PREFIX} ${missingFields.join(', ') || 'vários campos críticos não foram encontrados'}.`.slice(
      0,
      500,
    )
  const cleanVersion = sanitizeVersionToken(selectorConfigVersion)
  if (hasPauseMetaColumns(db)) {
    db.prepare(
      `UPDATE social_accounts
        SET automation_paused=1,automation_pause_reason=?,automation_paused_at=CURRENT_TIMESTAMP,
            automation_pause_source='selector_circuit_breaker',automation_pause_selector_version=?
        WHERE id=? AND organization_id=?`,
    ).run(reason, cleanVersion, accountId, organizationId)
  } else {
    db.prepare(
      `UPDATE social_accounts
        SET automation_paused=1,automation_pause_reason=?,automation_paused_at=CURRENT_TIMESTAMP
        WHERE id=? AND organization_id=?`,
    ).run(reason, accountId, organizationId)
  }
  void jobId
  return { reason, selectorConfigVersion: cleanVersion }
}

export function closeSelectorCircuitBreaker(
  db: DatabaseSync,
  organizationId: number,
  accountId: number,
) {
  if (hasPauseMetaColumns(db)) {
    db.prepare(
      `UPDATE social_accounts
        SET automation_paused=0,automation_pause_reason='',automation_paused_at=NULL,
            automation_pause_source='',automation_pause_selector_version=''
        WHERE id=? AND organization_id=?`,
    ).run(accountId, organizationId)
  } else {
    db.prepare(
      `UPDATE social_accounts
        SET automation_paused=0,automation_pause_reason='',automation_paused_at=NULL
        WHERE id=? AND organization_id=?`,
    ).run(accountId, organizationId)
  }
  return true
}
