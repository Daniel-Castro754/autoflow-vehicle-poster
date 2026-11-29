import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import {
  profileSupervision,
  profileSupervisionReport,
} from '../server/services/profile-supervision.ts'
import {
  recordConsumerState,
  recordConsumerDecision,
} from '../server/services/execution-diagnostics.ts'
const db = new DatabaseSync(':memory:')
try {
  initializeBaseSchema(db)
  applyMigrations(db)
  db.exec(
    "INSERT INTO organizations(id,name) VALUES(1,'One'),(2,'Other'); INSERT INTO users(id,organization_id,name,email,password_hash) VALUES(1,1,'Owner','one@local','test'),(2,2,'Other','two@local','test'); INSERT INTO social_accounts(id,organization_id,user_id,label,status,last_seen_at) VALUES(1,1,1,'Local','connected',CURRENT_TIMESTAMP),(2,2,2,'Foreign','connected',CURRENT_TIMESTAMP); INSERT INTO vehicles(id,organization_id,year,make,model) VALUES(1,1,2022,'VW','Nivus'),(2,2,2022,'Other','Other'); INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(2,2,2,'filling')",
  )
  const now = Date.now()
  const account = { id: 1, status: 'connected', lastSeenAt: new Date(now).toISOString(), paused: 0 }
  const result = (overrides = {}) => profileSupervision(db, 1, { ...account, ...overrides }, now)
  const before = db.prepare('SELECT total_changes() n').get().n
  assert.equal(result().state, 'consumer_unknown')
  recordConsumerState(db, 1, 1, true, now)
  assert.equal(result().state, 'presence_confirmed')
  recordConsumerDecision(db, 1, 1, { code: 'facebook_not_ready', at: now - 1000 }, now)
  assert.equal(result().state, 'facebook_check')
  recordConsumerDecision(db, 1, 1, { code: 'api_unauthorized', at: now - 1000 }, now)
  assert.equal(result().state, 'session_check')
  recordConsumerDecision(db, 1, 1, { code: 'queue_http_error', at: now - 1000 }, now)
  assert.equal(result().state, 'operational_check')
  recordConsumerDecision(db, 1, 1, { code: 'queue_empty', at: now - 1000 }, now)
  assert.equal(result().state, 'waiting')
  recordConsumerDecision(db, 1, 1, { code: 'facebook_not_ready', at: now - 600000 }, now)
  assert.equal(result().state, 'presence_confirmed')
  assert.equal(result().diagnosticCode, null)
  assert.equal(
    result({ lastSeenAt: new Date(now - 600000).toISOString() }).state,
    'presence_unconfirmed',
  )
  assert.equal(
    result({ lastSeenAt: new Date(now + 600000).toISOString() }).state,
    'presence_unconfirmed',
  )
  recordConsumerState(db, 1, 1, false, now)
  assert.equal(result().state, 'consumer_paused')
  assert.equal(result({ paused: 1 }).state, 'server_paused')
  const report = profileSupervisionReport(db, 1, now)
  assert.equal(report.profiles.length, 1)
  assert.equal(report.profiles[0].id, 1)
  assert.equal(report.profiles[0].executed, false)
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before)
  db.exec(
    "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(1,1,1,'awaiting_confirmation')",
  )
  assert.equal(result({ paused: 1 }).state, 'execution_or_review')
  assert.equal(result().reviewJobs, 1)
} finally {
  db.close()
}
console.log(
  '✓ Profile supervision: local presence, fresh evidence, pause, unresolved work, tenant isolation and no mutations',
)
