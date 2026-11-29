import type { DatabaseSync } from 'node:sqlite'

type Guard =
  | { managed: false; allowed: true }
  | { managed: true; allowed: true; revision: number }
  | { managed: true; allowed: false; reason: string }
type Policy = { centralManaged: number; enabled: number; revision: number }

export function centralManaged(db: DatabaseSync, org: number) {
  const row = db
    .prepare('SELECT central_managed centralManaged FROM autonomy_policies WHERE organization_id=?')
    .get(org) as { centralManaged: number } | undefined
  // Missing policy is unexpected, not a permission to fall back.
  return row?.centralManaged !== 0
}

/** Server policy is authoritative. A client revision is a stale-command fence,
 * not proof of identity, permission, session readiness or human approval.
 * Must run again in the transaction that acquires the existing lease.
 */
export function centralReservationGuard(
  db: DatabaseSync,
  org: number,
  accountId: number,
  jobId: number,
  raw: unknown,
): Guard {
  const p = db
    .prepare(
      'SELECT central_managed centralManaged,enabled,revision FROM autonomy_policies WHERE organization_id=?',
    )
    .get(org) as Policy | undefined
  if (p?.centralManaged === 0)
    return raw === undefined
      ? { managed: false, allowed: true }
      : { managed: true, allowed: false, reason: 'managed_policy_unavailable' }
  const deny = (reason: string): Guard => ({ managed: true, allowed: false, reason })
  if (!p || p.centralManaged !== 1 || p.enabled !== 1) return deny('central_disabled')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny('protocol_required')
  const input = raw as Record<string, unknown>
  if (
    Object.keys(input).length !== 2 ||
    input.protocol !== 2 ||
    typeof input.revision !== 'number' ||
    !Number.isSafeInteger(input.revision) ||
    input.revision !== p.revision
  )
    return deny('revision_required')
  const account = db
    .prepare(
      `SELECT a.automation_paused paused,a.status,a.platform,a.browser_profile profile,
    ap.mode,u.active ownerActive
    FROM social_accounts a JOIN users u ON u.id=a.user_id AND u.organization_id=a.organization_id
    LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
      AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
    WHERE a.id=? AND a.organization_id=?`,
    )
    .get(accountId, org) as
    | {
        paused: number
        status: string
        platform: string
        profile: string | null
        mode: string | null
        ownerActive: number
      }
    | undefined
  if (
    !account ||
    account.platform !== 'facebook' ||
    account.ownerActive !== 1 ||
    !account.profile?.trim() ||
    account.paused !== 0 ||
    account.status !== 'connected'
  )
    return deny('profile_unavailable')
  if (!['supervised', 'full'].includes(account.mode ?? '')) return deny('profile_disabled')
  const job = db
    .prepare(
      'SELECT status FROM publication_jobs WHERE id=? AND organization_id=? AND social_account_id=?',
    )
    .get(jobId, org, accountId) as { status: string } | undefined
  if (job?.status !== 'pending') return deny('pending_only')
  if (
    db
      .prepare(
        "SELECT id FROM publication_jobs WHERE organization_id=? AND social_account_id=? AND status IN ('filling','awaiting_confirmation') LIMIT 1",
      )
      .get(org, accountId)
  )
    return deny('unresolved_work')
  return { managed: true, allowed: true, revision: p.revision }
}
