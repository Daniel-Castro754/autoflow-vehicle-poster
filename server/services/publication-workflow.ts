import type { DatabaseSync } from 'node:sqlite'
import { parseSqliteTimestamp } from './profile-capacity.ts'
import { fullHistoryPublicationMayExist } from './execution-reconciliation.ts'
import { openResultConflict } from './result-conflicts.ts'

// Immutable rules for executions started by this release. Legacy executions retain the original ceiling.
export const WORKFLOW_VERSION = 1
const limits = new Map<string, number>([
  ['initializing', 120],
  ['filling_fields', 300],
  ['filling_location', 180],
  ['recovering_fields', 240],
  ['uploading_photos', 300],
  ['advancing_stage', 180],
  ['advance_dispatched', 180],
  ['audience_loading', 180],
  ['audience_mounted', 180],
  ['groups_validating', 300],
  ['selecting_groups', 300],
  ['audience_ready', 180],
  ['publishing', 300],
  ['confirming_publication', 300],
])
export function stageLimitSeconds(stage: string, version: number, ceiling: number) {
  return version === WORKFLOW_VERSION ? Math.min(ceiling, limits.get(stage) ?? ceiling) : ceiling
}

export function executionVersion(db: DatabaseSync, org: number, jobId: number, uid: string) {
  const row = db
    .prepare(
      `SELECT json_extract(details,'$.workflowVersion') version FROM publication_job_events
    WHERE organization_id=? AND publication_job_id=? AND event_type IN ('draft_validation_started','filling_started')
    AND json_valid(details) AND json_extract(details,'$.commandUid')=? ORDER BY id DESC LIMIT 1`,
    )
    .get(org, jobId, uid)
  return row?.version == null ? 0 : Number(row.version)
}

type Candidate = {
  org: number
  id: number
  account: number
  status: string
  state: string
  paused: number
  visible: number
  sold: number
  schedule: string | null
  updated: string
  created: string
  executorSeen: string | null
  lease: string | null
  attempt: string | null
  stage: string
  stageAt: string | null
  heartbeat: string | null
  uid: string | null
  delivery: string | null
  expires: string | null
  purpose: string | null
  validation: string | null
  ended: string | null
  validationUid: string | null
  validationAccount: number | null
  selector: string
  timeout: number
  listing: string | null
  lastIssue: string | null
  intent: number
  policy: number
}

export function workflowSnapshot(db: DatabaseSync, org: number, now = Date.now()) {
  const rows = db
    .prepare(
      `SELECT j.organization_id org,j.id,j.social_account_id account,j.status,j.recovery_state state,
    j.paused,j.extension_visible visible,j.scheduled_at schedule,j.created_at created,j.updated_at updated,
    a.last_seen_at executorSeen, (v.sold_at IS NOT NULL OR v.status='Vendido') sold,
    j.lease_expires_at lease,j.publish_attempt_at attempt,j.execution_stage stage,
    j.execution_stage_updated_at stageAt,j.last_heartbeat_at heartbeat, c.command_uid uid,
    c.delivery_state delivery,c.expires_at expires,c.command_purpose purpose,
    r.loaded_selector_version selector, r.status validation,r.command_uid validationUid,r.social_account_id validationAccount,r.completed_at ended,
    COALESCE(s.stuck_timeout_minutes,15) timeout,COALESCE(p.enabled,0) policy,
    CASE WHEN json_valid(j.fill_report) THEN json_extract(j.fill_report,'$.listingState') END listing,
    EXISTS(SELECT 1 FROM publication_job_events e WHERE e.publication_job_id=j.id AND e.organization_id=j.organization_id AND e.event_type='publish_intent_persisted') intent,
    (SELECT json_extract(e.details,'$.issue') FROM publication_job_events e
      WHERE e.organization_id=j.organization_id AND e.publication_job_id=j.id AND e.event_type='workflow_watchdog'
      AND json_valid(e.details) ORDER BY e.id DESC LIMIT 1) lastIssue
    FROM publication_jobs j JOIN vehicles v ON v.organization_id=j.organization_id AND v.id=j.vehicle_id
    LEFT JOIN social_accounts a ON a.organization_id=j.organization_id AND a.id=j.social_account_id
    LEFT JOIN organization_settings s ON s.organization_id=j.organization_id
    LEFT JOIN autonomy_policies p ON p.organization_id=j.organization_id AND p.central_managed=1
    LEFT JOIN central_execution_commands c ON c.id=(SELECT MAX(cc.id) FROM central_execution_commands cc
      WHERE cc.organization_id=j.organization_id AND cc.publication_job_id=j.id)
    LEFT JOIN selector_recovery_validations r ON r.id=(SELECT MAX(rr.id) FROM selector_recovery_validations rr
      WHERE rr.organization_id=j.organization_id AND rr.publication_job_id=j.id)
    WHERE j.organization_id=? AND (j.status IN ('pending','filling','awaiting_confirmation')
      OR (j.status='completed' AND json_valid(j.fill_report) AND json_extract(j.fill_report,'$.listingState') IN ('under_review','submitted')))
    ORDER BY j.id`,
    )
    .all(org) as unknown as Candidate[]
  return rows.map((row) => {
    const ms = (date: string | null) => parseSqliteTimestamp(date) ?? 0
    const version = row.uid ? executionVersion(db, org, row.id, row.uid) : 0
    const limit = stageLimitSeconds(
      row.stage,
      version,
      Math.min(300, Math.max(60, row.timeout * 60)),
    )
    const stale = ms(row.executorSeen) < now - 180000
    const pendingDelivery = ['issued', 'delivered', 'acknowledged'].includes(row.delivery || '')
    let issue = ''
    if (row.status === 'completed') issue = 'external_review'
    else if (
      row.attempt ||
      (row.status === 'awaiting_confirmation' &&
        (row.intent ||
          openResultConflict(db, org, row.id) ||
          fullHistoryPublicationMayExist(db, org, row.id)))
    )
      issue = 'reconcile_only'
    else if (version !== 0 && version !== WORKFLOW_VERSION) issue = 'incompatible_version'
    else if (pendingDelivery && ms(row.expires) <= now)
      issue = row.delivery === 'acknowledged' ? 'ack_without_start' : 'delivery_expired'
    else if (row.status === 'filling') {
      if (ms(row.lease) <= now) issue = 'lease_expired'
      else if (ms(row.stageAt) && ms(row.stageAt) + limit * 1000 <= now) issue = 'activity_stalled'
      else if (stale && ms(row.heartbeat) < now - 120000) issue = 'executor_disconnected'
    } else if (
      row.status === 'awaiting_confirmation' &&
      row.validation === 'passed' &&
      row.uid &&
      row.uid === row.validationUid &&
      row.purpose === 'draft_validation' &&
      row.delivery === 'completed' &&
      row.account === row.validationAccount &&
      ms(row.ended) > 0 &&
      ms(row.ended) >= ms(row.updated) &&
      !row.lease &&
      !row.sold &&
      !row.paused &&
      row.visible &&
      row.policy &&
      ['validating_review', 'validating_pending'].includes(row.state)
    )
      issue = 'passed_without_transition'
    else if (
      !pendingDelivery &&
      row.status === 'pending' &&
      row.visible &&
      !row.paused &&
      row.policy &&
      !row.sold &&
      (!row.schedule || ms(row.schedule) > 0) &&
      Math.max(ms(row.updated), ms(row.schedule), ms(row.created)) <= now - row.timeout * 60000
    )
      issue = stale ? 'executor_offline' : 'pending_without_progress'
    return {
      jobId: row.id,
      accountId: row.account,
      status: row.status,
      stage: row.stage,
      stageAt: row.stageAt,
      heartbeat: row.heartbeat,
      version,
      limitSeconds: limit,
      issue,
      lastIssue: row.lastIssue,
      commandUid: row.uid,
      selector: row.selector,
    }
  })
}

// The regular orchestrator owns all dispatch and expiry. Repair only a proven interrupted
// draft transition. Preserve schedule, pending work on another account and external uncertainty.
export function inspectPublicationWorkflows(db: DatabaseSync, org: number, now = Date.now()) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const events = db.prepare(
      "INSERT INTO publication_job_events (organization_id,publication_job_id,event_type,details) VALUES (?,?,'workflow_watchdog',?)",
    )
    for (const entry of workflowSnapshot(db, org, now)) {
      if (entry.issue === (entry.lastIssue || '')) continue
      let repaired = false
      if (
        entry.issue === 'passed_without_transition' &&
        !fullHistoryPublicationMayExist(db, org, entry.jobId) &&
        !openResultConflict(db, org, entry.jobId)
      ) {
        repaired = !!db
          .prepare(
            `UPDATE publication_jobs SET status='pending',recovery_state='validated_recovered',
          last_recovery_at=CURRENT_TIMESTAMP, last_recovery_selector_version=?,
          error_code=NULL,started_at=NULL,filled_at=NULL,lease_owner=NULL,lease_expires_at=NULL,
          updated_at=CURRENT_TIMESTAMP,execution_stage='',execution_stage_updated_at=NULL
          WHERE organization_id=? AND id=? AND status='awaiting_confirmation'
          AND lease_token IS NULL AND publish_attempt_at IS NULL AND COALESCE(result_url,'')=''
          AND NOT EXISTS(SELECT 1 FROM central_execution_commands c WHERE c.organization_id=? AND c.publication_job_id=?
            AND c.delivery_state IN ('issued','delivered','acknowledged','started'))`,
          )
          .run(entry.selector, org, entry.jobId, org, entry.jobId).changes
      }
      events.run(
        org,
        entry.jobId,
        JSON.stringify({
          issue: entry.issue,
          version: entry.version,
          stage: entry.stage,
          commandUid: entry.commandUid,
          repaired,
        }),
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
