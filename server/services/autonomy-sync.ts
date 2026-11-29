import type { DatabaseSync } from 'node:sqlite'

// Advisory negotiation only. Never use this receipt to authorize a reservation,
// dispatch, publication, pause release or login. A restart clears observations.
const reasons = ['none','operator_pause','maintenance_pause','authentication_required',
  'facebook_not_ready','dispatch_failed','result_conflict','legacy_unknown'] as const
type PauseReason = (typeof reasons)[number]
type Observation = { protocol: 1 | 2; instanceId: string; receivedRevision: number | null; localPause: PauseReason; observedAt: number }
type Application = { instanceId:string; revision:number; running:boolean; userId:number; sessionId:string; observedAt:number }
const applications = new WeakMap<DatabaseSync, Map<string, Application>>()
const applicationTtl=90000
const observations = new WeakMap<DatabaseSync, Map<string, Observation>>()
const ttl = 300000
export function parseStagedObservation(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (Object.keys(value).length !== 4 || (value.protocol !== 1 && value.protocol !== 2) ||
      typeof value.instanceId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(value.instanceId) ||
      !(value.receivedRevision === null || (typeof value.receivedRevision === 'number' &&
        Number.isSafeInteger(value.receivedRevision) && value.receivedRevision >= 0)) ||
      typeof value.localPause !== 'string' || !reasons.includes(value.localPause as PauseReason)) return null
  if (value.protocol === 2 && !/^[a-zA-Z0-9_-]{12,100}$/.test(value.instanceId)) return null
  return { protocol: value.protocol as 1 | 2, instanceId: value.instanceId, receivedRevision: value.receivedRevision as number | null, localPause: value.localPause as PauseReason }
}
export function recordStagedObservation(db: DatabaseSync, org: number, account: number, revision: number, raw: unknown, now=Date.now()) {
  const value = parseStagedObservation(raw)
  if (!value || (value.receivedRevision !== null && value.receivedRevision > revision)) return false
  let entries = observations.get(db)
  if (!entries) { entries = new Map(); observations.set(db, entries) }
  for (const [key,entry] of entries) if (entry.observedAt > now || now-entry.observedAt > ttl) entries.delete(key)
  const key = org+':'+account
  entries.delete(key)
  if (entries.size >= 1000) {
    const oldest = entries.keys().next().value
    if (oldest !== undefined) entries.delete(oldest)
  }
  entries.set(key,{ ...value, observedAt:now })
  // A new heartbeat must supply a new application report, never inherit one.
  applications.get(db)?.delete(key)
  return true
}
export function stagedSynchronization(db: DatabaseSync, org: number, account: number, revision: number, now=Date.now()) {
  const entry = observations.get(db)?.get(org+':'+account)
  if (!entry || entry.observedAt > now || now-entry.observedAt > ttl)
    return { state:'not_reported', receivedRevision:null, localPause:null, observedAt:null, protocol:null, applied:false }
  return {
    state: entry.receivedRevision === revision ? 'received' : 'awaiting_revision',
    receivedRevision:entry.receivedRevision, localPause:entry.localPause, protocol:entry.protocol,
    observedAt:new Date(entry.observedAt).toISOString(), applied:false,
  }
}

export function forgetStagedObservation(db: DatabaseSync, org: number, account: number) {
  observations.get(db)?.delete(org+':'+account)
  applications.get(db)?.delete(org+':'+account)
}


// Application is a scoped client report, not a grant to reserve or publish.
// The authenticated session is taken from the server, never the request body.
function applicationScope(db: DatabaseSync, org:number, account:number, userId:number, sessionId:string) {
  return db.prepare(`SELECT a.automation_paused paused,a.status,a.browser_profile profile,a.platform,
    p.central_managed managed,p.enabled,p.revision,COALESCE(ap.mode,'disabled') mode
    FROM social_accounts a JOIN autonomy_policies p ON p.organization_id=a.organization_id
    JOIN users owner ON owner.id=a.user_id AND owner.organization_id=a.organization_id AND owner.active=1
    JOIN auth_sessions s ON s.id=? AND s.organization_id=a.organization_id AND s.user_id=?
      AND s.revoked_at IS NULL AND datetime(s.expires_at)>CURRENT_TIMESTAMP
    JOIN users actor ON actor.id=s.user_id AND actor.organization_id=a.organization_id AND actor.active=1
    LEFT JOIN autonomy_profile_policies ap ON ap.account_id=a.id AND ap.organization_id=a.organization_id
      AND ap.owner_user_id=a.user_id AND ap.browser_profile=a.browser_profile
    WHERE a.organization_id=? AND a.id=? AND (actor.role='admin' OR actor.id=a.user_id)`)
    .get(sessionId,userId,org,account) as {paused:number;status:string;profile:string|null;platform:string;managed:number;enabled:number;revision:number;mode:string}|undefined
}
export function recordApplication(db: DatabaseSync, org:number, account:number, userId:number, sessionId:string|undefined, raw:unknown, autoRun:unknown, now=Date.now()) {
  const key=org+':'+account
  applications.get(db)?.delete(key)
  if(!sessionId || !raw || typeof raw!=='object' || Array.isArray(raw)) return false
  const value=raw as Record<string,unknown>
  const receipt=observations.get(db)?.get(key)
  if(Object.keys(value).length!==3 || typeof value.running!=='boolean' || autoRun!==value.running ||
    !receipt || receipt.protocol!==2 || receipt.observedAt!==now ||
    value.instanceId!==receipt.instanceId || value.revision!==receipt.receivedRevision ||
    typeof value.revision!=='number' || !Number.isSafeInteger(value.revision)) return false
  const scope=applicationScope(db,org,account,userId,sessionId)
  if(!scope || scope.managed!==1 || scope.revision!==value.revision ||
    (value.running && (scope.enabled!==1 || !['supervised','full'].includes(scope.mode) ||
      scope.paused!==0 || scope.status!=='connected' || scope.platform!=='facebook' || !scope.profile?.trim() || receipt.localPause!=='none'))) return false
  let entries=applications.get(db)
  if(!entries){entries=new Map();applications.set(db,entries)}
  for(const [id,item] of entries) if(item.observedAt>now||now-item.observedAt>applicationTtl) entries.delete(id)
  if(entries.size>=1000){const oldest=entries.keys().next().value;if(oldest!==undefined)entries.delete(oldest)}
  entries.set(key,{instanceId:receipt.instanceId,revision:value.revision,running:value.running,userId,sessionId,observedAt:now})
  return true
}
export function reportedApplication(db: DatabaseSync, org:number, account:number, revision:number, now=Date.now()) {
  const entry=applications.get(db)?.get(org+':'+account)
  if(!entry || entry.revision!==revision || entry.observedAt>now || now-entry.observedAt>applicationTtl) return null
  const scope=applicationScope(db,org,account,entry.userId,entry.sessionId)
  if(!scope || scope.managed!==1 || scope.revision!==revision ||
    (entry.running && (scope.enabled!==1 || !['supervised','full'].includes(scope.mode) || scope.paused!==0 || scope.status!=='connected'))) return null
  return {revision:entry.revision,running:entry.running,reportedAt:new Date(entry.observedAt).toISOString()}
}
