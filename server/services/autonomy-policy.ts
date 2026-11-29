import type { DatabaseSync } from 'node:sqlite'
import { profileSupervisionReport } from './profile-supervision.ts'
import { stagedSynchronization } from './autonomy-sync.ts'

const modes = ['disabled', 'manual', 'supervised', 'full'] as const
type Mode = (typeof modes)[number]
type Policy = { enabled: number; revision: number; updatedAt: string; centralManaged: number }
type Profile = { id: number; label: string; browserProfile: string | null; ownerId: number; platform: string; mode: Mode; updatedAt: string | null }
type Patch = { expectedRevision: number; enabled?: boolean; profiles: { accountId: number; mode: Mode }[] }
export class AutonomyPolicyError extends Error {
  constructor(publicStatus: number, message: string) {
    super(message)
    this.status = publicStatus
  }
  status: number
}
function invalid(): never {
  throw new AutonomyPolicyError(400, 'Configuração de autonomia inválida.')
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
export function parseAutonomyPatch(value: unknown): Patch {
  const body = object(value)
  if (Object.keys(body).some(key => !['expectedRevision', 'enabled', 'profiles'].includes(key)) ||
      typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 ||
      (Object.hasOwn(body, 'enabled') && typeof body.enabled !== 'boolean') ||
      (Object.hasOwn(body, 'profiles') && (!Array.isArray(body.profiles) || body.profiles.length > 250))) return invalid()
  const profiles: Patch['profiles'] = []
  const ids = new Set<number>()
  for (const raw of (body.profiles ?? []) as unknown[]) {
    const row = object(raw)
    if (Object.keys(row).length !== 2 || !validId(row.accountId) || ids.has(row.accountId) ||
        typeof row.mode !== 'string' || !modes.includes(row.mode as Mode)) return invalid()
    ids.add(row.accountId)
    profiles.push({ accountId: row.accountId, mode: row.mode as Mode })
  }
  if (!Object.hasOwn(body, 'enabled') && profiles.length === 0) return invalid()
  return { expectedRevision: body.expectedRevision, enabled: body.enabled as boolean | undefined, profiles }
}
function policy(db: DatabaseSync, org: number) {
  const row = db.prepare('SELECT enabled,revision,updated_at updatedAt,central_managed centralManaged FROM autonomy_policies WHERE organization_id=?').get(org) as Policy | undefined
  if (!row) throw new AutonomyPolicyError(404, 'Organização sem política de autonomia.')
  return row
}
const profileSelect = `SELECT a.id,substr(a.label,1,120) label,a.browser_profile browserProfile,a.user_id ownerId,a.platform,
  COALESCE(p.mode,'disabled') mode,p.updated_at updatedAt
  FROM social_accounts a LEFT JOIN autonomy_profile_policies p
    ON p.account_id=a.id AND p.organization_id=a.organization_id AND p.owner_user_id=a.user_id
      AND p.browser_profile=a.browser_profile
  WHERE a.organization_id=?`
function viewProfile(row: Profile, enabled: boolean) {
  return {
    accountId: row.id, label: row.label, browserProfile: row.browserProfile,
    desiredMode: row.mode, desiredAutomaticConsumption: enabled && ['supervised','full'].includes(row.mode),
    policyUpdatedAt: row.updatedAt, acknowledgedRevision: null,
  }
}
function common(p: Policy) {
  return {
    schemaVersion: 1, enforcement: p.centralManaged ? 'managed_guard' as const : 'staged_only' as const,
    enabled: Boolean(p.enabled), revision: p.revision, updatedAt: p.updatedAt,
    note: p.centralManaged
      ? 'Controle central obrigatório. Apenas reservas supervisionadas com revisão atual; publicação automática bloqueada nesta etapa.'
      : 'Política em preparação; não altera consumo, pausas ou publicação existentes. Nenhuma autorização operacional emitida.',
  }
}
export function autonomyPolicyReport(db: DatabaseSync, org: number) {
  const p = policy(db, org)
  const rows = db.prepare(profileSelect + ' ORDER BY a.id LIMIT 251').all(org) as Profile[]
  const observed = new Map(profileSupervisionReport(db, org).profiles.map(row => [row.id,row]))
  const existing = db.prepare(`SELECT autopilot_enabled autopilotEnabled,auto_advance autoAdvance,
    auto_publish autoPublish,require_confirmation requireConfirmation FROM organization_settings WHERE organization_id=?`).get(org)
  return {
    ...common(p), truncated: rows.length > 250, existingAutomation: existing ?? null,
    profiles: rows.slice(0,250).map(row => ({ ...viewProfile(row,Boolean(p.enabled)), observed: observed.get(row.id) ?? null, synchronization: stagedSynchronization(db,org,row.id,p.revision) })),
  }
}
export function autonomyProfilePolicy(db: DatabaseSync, org: number, accountId: number) {
  const row = db.prepare(profileSelect + ' AND a.id=?').get(org,accountId) as Profile | undefined
  if (!row) throw new AutonomyPolicyError(404, 'Perfil não encontrado.')
  const p = policy(db,org)
  return { ...common(p), profile: viewProfile(row,Boolean(p.enabled)) }
}
export function autonomyAudit(db: DatabaseSync, org: number) {
  const rows = db.prepare(`SELECT id,actor_user_id actorUserId,revision,before_enabled beforeEnabled,
    after_enabled afterEnabled,changes,created_at createdAt
    FROM autonomy_policy_audit WHERE organization_id=? ORDER BY id DESC LIMIT 50`).all(org)
  return { events: rows.map(row => ({ ...row, changes: JSON.parse(String(row.changes)) })) }
}
export function updateAutonomyPolicy(db: DatabaseSync, org: number, actor: number, raw: unknown, authorize: () => boolean) {
  const patch = parseAutonomyPatch(raw)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!authorize() || !db.prepare("SELECT id FROM users WHERE id=? AND organization_id=? AND active=1 AND role='admin'").get(actor,org))
      throw new AutonomyPolicyError(403,'Somente administradores ativos desta organização podem alterar a política.')
    const before = policy(db,org)
    if (before.revision !== patch.expectedRevision) throw new AutonomyPolicyError(409,'Configuração alterada. Consulte a revisão atual antes de salvar.')
    const enabled = patch.enabled === undefined ? before.enabled : Number(patch.enabled)
    const changes: { accountId: number; before: Mode; after: Mode }[] = []
    // A foreign or missing ID rolls back the entire transaction, including previous batch items.
    for (const item of patch.profiles) {
      const row = db.prepare(profileSelect+' AND a.id=?').get(org,item.accountId) as Profile | undefined
      if (!row || row.platform !== 'facebook') throw new AutonomyPolicyError(404,'Perfil não encontrado nesta organização.')
      if (item.mode !== 'disabled' && !row.browserProfile?.trim()) throw new AutonomyPolicyError(409,'Perfil sem associação Brave válida.')
      if (row.mode === item.mode) continue
      if (item.mode === 'disabled') db.prepare('DELETE FROM autonomy_profile_policies WHERE organization_id=? AND account_id=?').run(org,row.id)
      else db.prepare(`INSERT INTO autonomy_profile_policies(account_id,organization_id,owner_user_id,browser_profile,mode)
        VALUES(?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET organization_id=excluded.organization_id,
        owner_user_id=excluded.owner_user_id,browser_profile=excluded.browser_profile,mode=excluded.mode,updated_at=CURRENT_TIMESTAMP`)
        .run(row.id,org,row.ownerId,row.browserProfile!,item.mode)
      changes.push({accountId:row.id,before:row.mode,after:item.mode})
    }
    const changed = enabled !== before.enabled || changes.length > 0
    if (changed) {
      db.prepare('UPDATE autonomy_policies SET enabled=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?').run(enabled,org)
      db.prepare(`INSERT INTO autonomy_policy_audit(organization_id,actor_user_id,revision,before_enabled,after_enabled,changes)
        VALUES(?,?,?,?,?,?)`).run(org,actor,before.revision+1,before.enabled,enabled,JSON.stringify(changes))
    }
    const report = autonomyPolicyReport(db,org)
    db.exec('COMMIT')
    return { ...report, changed }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
