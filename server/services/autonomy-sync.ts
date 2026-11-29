import type { DatabaseSync } from 'node:sqlite'

// Advisory negotiation only. Never use this receipt to authorize a reservation,
// dispatch, publication, pause release or login. A restart clears observations.
const reasons = ['none','operator_pause','maintenance_pause','authentication_required',
  'facebook_not_ready','dispatch_failed','result_conflict','legacy_unknown'] as const
type PauseReason = (typeof reasons)[number]
type Observation = { protocol: 1 | 2; instanceId: string; receivedRevision: number | null; localPause: PauseReason; observedAt: number }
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
}
