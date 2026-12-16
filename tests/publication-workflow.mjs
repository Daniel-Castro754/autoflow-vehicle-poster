import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  inspectPublicationWorkflows,
  workflowSnapshot,
  stageLimitSeconds,
} from '../server/services/publication-workflow.ts'

const db = new DatabaseSync(':memory:')
initializeBaseSchema(db)
applyMigrations(db)
db.exec(`
INSERT INTO organizations(id,name) VALUES (1,'Fixture'),(2,'Other');
INSERT INTO users(id,organization_id,name,email,password_hash) VALUES (1,1,'A','a@example.test','x');
INSERT INTO social_accounts(id,organization_id,user_id,label) VALUES(1,1,1,'Test');
INSERT INTO vehicles(id,organization_id,make,model,year,status) VALUES(1,1,'A','B',2023,'Pronto');
UPDATE autonomy_policies SET central_managed=1,enabled=1 WHERE organization_id=1;
INSERT INTO publication_jobs(id,organization_id,vehicle_id,social_account_id,created_at,updated_at)
VALUES(1,1,1,1,datetime('now','-2 hours'),datetime('now','-2 hours'));
`)
const snapshot = () => workflowSnapshot(db, 1)[0]
assert.equal(snapshot().issue, 'executor_offline')
assert.deepEqual(workflowSnapshot(db, 2), [])
db.exec('UPDATE social_accounts SET last_seen_at=CURRENT_TIMESTAMP')
assert.equal(snapshot().issue, 'pending_without_progress')
inspectPublicationWorkflows(db, 1)
inspectPublicationWorkflows(db, 1)
assert.equal(
  db
    .prepare("SELECT count(*) n FROM publication_job_events WHERE event_type='workflow_watchdog'")
    .get().n,
  1,
)
db.exec("UPDATE publication_jobs SET scheduled_at=datetime('now','+1 day')")
assert.equal(snapshot().issue, '')
// A historical draft validation has no publication capability.
db.exec(`INSERT INTO central_execution_commands
 (organization_id,social_account_id,publication_job_id,command_uid,authorized_instance_id,authorized_session_id,
 authorized_user_id,policy_revision,autonomy_mode,auto_publish,command_purpose,reservation_token,delivery_state,expires_at)
 VALUES(1,1,1,'draft','x','s',1,1,'supervised',0,'draft_validation','expired','acknowledged',datetime('now','-2 minutes'));`)
assert.equal(snapshot().issue, 'ack_without_start')
db.exec(`UPDATE central_execution_commands SET delivery_state='started';
UPDATE publication_jobs SET status='filling',execution_stage='audience_loading',
execution_stage_updated_at=datetime('now','-190 seconds'),lease_expires_at=datetime('now','+15 minutes');
INSERT INTO publication_job_events(organization_id,publication_job_id,event_type,details)
 VALUES(1,1,'draft_validation_started','{"commandUid":"draft","workflowVersion":1}');`)
assert.equal(snapshot().issue, 'activity_stalled')
assert.equal(stageLimitSeconds('audience_loading', 0, 300), 300)
assert.equal(stageLimitSeconds('audience_loading', 1, 100), 100)
db.exec(
  "UPDATE publication_job_events SET details=json_set(details,'$.workflowVersion',2) WHERE event_type='draft_validation_started'",
)
assert.equal(snapshot().issue, 'incompatible_version')
db.exec(
  "UPDATE publication_job_events SET details=json_set(details,'$.workflowVersion',1) WHERE event_type='draft_validation_started';UPDATE publication_jobs SET lease_expires_at=NULL",
)
assert.equal(snapshot().issue, 'lease_expired')
db.exec(`UPDATE central_execution_commands SET delivery_state='completed';
 UPDATE publication_jobs SET status='awaiting_confirmation',recovery_state='validating_review';
 INSERT INTO selector_recovery_validations(organization_id,social_account_id,publication_job_id,command_uid,status,completed_at)
 VALUES(1,1,1,'draft','passed',CURRENT_TIMESTAMP);`)
assert.equal(snapshot().issue, 'passed_without_transition')
db.exec('UPDATE publication_jobs SET publish_attempt_at=CURRENT_TIMESTAMP')
assert.equal(snapshot().issue, 'reconcile_only')
inspectPublicationWorkflows(db, 1)
assert.equal(snapshot().status, 'awaiting_confirmation')
db.exec('UPDATE publication_jobs SET publish_attempt_at=NULL,paused=1')
inspectPublicationWorkflows(db, 1)
assert.equal(snapshot().status, 'awaiting_confirmation')
db.exec('UPDATE publication_jobs SET paused=0')
inspectPublicationWorkflows(db, 1)
assert.equal(snapshot().status, 'pending')
assert.equal(snapshot().issue, '')
assert.ok(db.prepare('SELECT scheduled_at FROM publication_jobs').get().scheduled_at)
db.close()
console.log(
  'Workflow watchdog: scoped inspection, timing, evidence, pause, recovery and schedule passed.',
)
