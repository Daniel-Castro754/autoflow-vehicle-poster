import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_VERSIONS } from './helpers/schema-checkpoint.mjs'
import { pickFreePort, createApiClient } from './helpers/server.mjs'
import { jpegBase64 } from './helpers/images.mjs'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runHealthCheck } from '../server/services/health-monitor.ts'
import { runGroupCurationSweep } from '../server/services/group-curation-worker.ts'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import assert from 'node:assert/strict'

// Test-only rollback of migrations 39..42 to construct genuine older fixtures.
// Drop triggers before their referenced tables. Never use this on live data.
function removeAutonomySchema(db) {
  db.exec(`
    DROP TABLE IF EXISTS marketplace_group_publications;
    DROP TABLE IF EXISTS marketplace_group_profiles;
    DROP TABLE IF EXISTS marketplace_group_member_history;
    DROP TABLE IF EXISTS central_executor_presence;
    DROP TABLE IF EXISTS central_orchestrator_decisions;
    DROP TABLE IF EXISTS central_execution_commands;
    DROP TRIGGER autonomy_managed_no_fallback;
    DROP TRIGGER autonomy_managed_revision;
    DROP TRIGGER invalidate_autonomy_profile_identity;
    DROP TRIGGER autonomy_profile_added;
    DROP TRIGGER autonomy_profile_removed;
    DROP TRIGGER autonomy_organization_added;
    DROP TABLE autonomy_policy_audit;
    DROP TABLE autonomy_profile_policies;
    DROP TABLE autonomy_policies;
    DELETE FROM schema_migrations WHERE version>=39;
  `)
}

// Upgrading main must preserve its checkpoint. Upgrading PR schema v5 must keep
// the checksums of migrations already applied and add only the new migration.
for (const legacy of [true, false]) {
  const migrationDb = new DatabaseSync(':memory:')
  initializeBaseSchema(migrationDb)
  let originalChecksums
  if (legacy) {
    migrationDb.exec(`ALTER TABLE publication_jobs ADD COLUMN publish_attempt_at TEXT;
      INSERT INTO organizations(id,name) VALUES(1,'Legacy');
      INSERT INTO vehicles(id,organization_id,year,make,model) VALUES(1,1,2023,'Toyota','Corolla');
      INSERT INTO publication_jobs(id,organization_id,vehicle_id,publish_attempt_at) VALUES(1,1,1,'2026-09-20 12:00:00');`)
  } else {
    applyMigrations(migrationDb)
    removeAutonomySchema(migrationDb)
    migrationDb.exec(
      'DELETE FROM schema_migrations WHERE version>=6; ALTER TABLE publication_jobs DROP COLUMN publish_attempt_at;',
    )
    originalChecksums = migrationDb
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
  }
  applyMigrations(migrationDb)
  applyMigrations(migrationDb)
  // Keep the expected schema explicit: missing or unexpected migrations must fail.
  const versions = migrationDb
    .prepare('SELECT version FROM schema_migrations ORDER BY version')
    .all()
  assert.deepEqual(
    versions.map((row) => row.version),
    EXPECTED_SCHEMA_VERSIONS,
  )
  const consumerColumn = migrationDb
    .prepare('PRAGMA table_info(social_accounts)')
    .all()
    .find((column) => column.name === 'last_consumer_auto_run')
  assert.equal(consumerColumn?.type, 'INTEGER')
  assert.equal(consumerColumn?.notnull, 0)
  if (legacy)
    assert.equal(
      migrationDb.prepare('SELECT publish_attempt_at FROM publication_jobs WHERE id=1').get()
        .publish_attempt_at,
      '2026-09-20 12:00:00',
    )
  else
    assert.deepEqual(
      migrationDb
        .prepare('SELECT version,checksum FROM schema_migrations WHERE version<=5 ORDER BY version')
        .all(),
      originalChecksums,
    )
  migrationDb.close()
}

// Exercise the upgrade from schema 28 independently. Existing accounts must
// start with unknown consumer state; an explicitly recorded pause must survive
// reopening the schema, with every prior migration checksum unchanged.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    removeAutonomySchema(db)
    db.exec(`
      DELETE FROM schema_migrations WHERE version>=29;
      DROP TABLE commander_action_requests;
      DROP TABLE commander_permission_audit;
      DROP TABLE commander_permission_policy;
      DROP TABLE commander_memory;
      DROP TABLE commander_diagnostic_history;
      DROP TABLE commander_diagnostic_settings;
      DROP TABLE commander_ai_usage;
      DROP TABLE telegram_commander;
      ALTER TABLE organization_settings DROP COLUMN deepseek_api_key;
      DROP TABLE telegram_monitor_delivery;
      DROP TABLE telegram_monitor_profiles;
      DROP TABLE telegram_monitor_settings;
      DROP TABLE consumer_history;
      DROP TABLE consumer_presence_checkpoint;
      ALTER TABLE social_accounts DROP COLUMN last_consumer_auto_run;
      INSERT INTO organizations(id,name) VALUES(1,'Upgrade');
      INSERT INTO users(id,organization_id,name,email,password_hash)
        VALUES(1,1,'Owner','upgrade@example.local','fixture');
      INSERT INTO social_accounts(id,organization_id,user_id,label) VALUES(1,1,1,'Legacy');
    `)
    const before = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    applyMigrations(db)
    assert.equal(
      db.prepare('SELECT last_consumer_auto_run value FROM social_accounts WHERE id=1').get().value,
      null,
    )
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=28 ORDER BY version',
        )
        .all(),
      before,
    )
    db.exec('UPDATE social_accounts SET last_consumer_auto_run=0 WHERE id=1')
    applyMigrations(db)
    assert.equal(
      db.prepare('SELECT last_consumer_auto_run value FROM social_accounts WHERE id=1').get().value,
      0,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) count FROM schema_migrations').get().count,
      EXPECTED_SCHEMA_VERSION,
    )
  } finally {
    db.close()
  }
}

// Upgrade schema 29 without changing earlier checksums or existing data.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    removeAutonomySchema(db)
    db.exec(
      "DELETE FROM schema_migrations WHERE version>=30; DROP TABLE commander_action_requests; DROP TABLE commander_permission_audit; DROP TABLE commander_permission_policy; DROP TABLE commander_memory; DROP TABLE commander_diagnostic_history; DROP TABLE commander_diagnostic_settings; DROP TABLE commander_ai_usage; DROP TABLE telegram_commander; ALTER TABLE organization_settings DROP COLUMN deepseek_api_key; DROP TABLE telegram_monitor_delivery; DROP TABLE telegram_monitor_profiles; DROP TABLE telegram_monitor_settings; DROP TABLE consumer_history; DROP TABLE consumer_presence_checkpoint; INSERT INTO organizations(id,name) VALUES(1,'Keep me')",
    )
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=29 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(db.prepare('SELECT name FROM organizations WHERE id=1').get().name, 'Keep me')
    assert.equal(db.prepare('SELECT COUNT(*) n FROM consumer_history').get().n, 0)
  } finally {
    db.close()
  }
}

// Upgrade 38 -> 40: pre-existing profiles, pause, publication evidence and
// settings must survive. The new policy starts disabled and remains staged.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    removeAutonomySchema(db)
    db.exec(`
      INSERT INTO organizations(id,name) VALUES(1,'Existing');
      INSERT INTO users(id,organization_id,name,email,password_hash)
        VALUES(1,1,'Owner','owner@example.local','fixture');
      INSERT INTO organization_settings(organization_id,auto_advance,auto_publish,autopilot_enabled)
        VALUES(1,1,1,1);
      INSERT INTO social_accounts(id,organization_id,user_id,label,browser_profile,automation_paused,last_consumer_auto_run)
        VALUES(1,1,1,'Existing','Default',1,0);
      INSERT INTO vehicles(id,organization_id,year,make,model) VALUES(1,1,2023,'Toyota','Corolla');
      INSERT INTO publication_jobs(id,organization_id,vehicle_id,social_account_id,status,publish_attempt_at)
        VALUES(1,1,1,1,'awaiting_confirmation','2026-09-20 12:00:00');
    `)
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    assert.equal(prior.length, 38)
    const snapshot = () =>
      ['organization_settings', 'social_accounts', 'publication_jobs'].map((table) =>
        db.prepare('SELECT * FROM ' + table + ' WHERE organization_id=1 ORDER BY rowid').all(),
      )
    const before = snapshot()
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=38 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n,
      EXPECTED_SCHEMA_VERSION,
    )
    assert.equal(
      db.prepare('SELECT enabled FROM autonomy_policies WHERE organization_id=1').get().enabled,
      0,
    )
    assert.equal(
      db.prepare('SELECT central_managed FROM autonomy_policies WHERE organization_id=1').get()
        .central_managed,
      0,
    )
    assert.equal(
      db.prepare('SELECT revision FROM autonomy_policies WHERE organization_id=1').get().revision,
      0,
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM autonomy_profile_policies').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM autonomy_policy_audit').get().n, 0)
  } finally {
    db.close()
  }
}

// Upgrade 40 -> 42: preserves all 40 prior checksums, policies, settings and jobs.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    db.exec(`
      DROP TABLE IF EXISTS marketplace_group_publications;
      DROP TABLE IF EXISTS marketplace_group_profiles;
      DROP TABLE IF EXISTS marketplace_group_member_history;
      DROP TABLE central_executor_presence;
      DROP TABLE central_orchestrator_decisions;
      DROP TABLE central_execution_commands;
      DELETE FROM schema_migrations WHERE version>=41;
      INSERT INTO organizations(id,name) VALUES(1,'Schema40');
      INSERT INTO users(id,organization_id,name,email,password_hash)
        VALUES(1,1,'Owner','schema40@example.local','fixture');
      INSERT INTO organization_settings(organization_id,auto_advance,auto_publish,autopilot_enabled)
        VALUES(1,1,1,1);
      INSERT INTO social_accounts(id,organization_id,user_id,label,browser_profile)
        VALUES(1,1,1,'Main','Default');
    `)
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    assert.equal(prior.length, 40)
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=40 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n,
      EXPECTED_SCHEMA_VERSION,
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM central_execution_commands').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM central_orchestrator_decisions').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM central_executor_presence').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM marketplace_group_member_history').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM marketplace_group_profiles').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM marketplace_group_publications').get().n, 0)
  } finally {
    db.close()
  }
}

// Upgrade 41 -> 42: preserves all 41 prior checksums and existing groups metadata.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    db.exec(`
      DROP TABLE IF EXISTS marketplace_group_publications;
      DROP TABLE IF EXISTS marketplace_group_profiles;
      DROP TABLE IF EXISTS marketplace_group_member_history;
      DELETE FROM schema_migrations WHERE version>=42;
      INSERT INTO organizations(id,name) VALUES(1,'Schema41');
      INSERT INTO marketplace_groups(id,organization_id,name,url,group_key,member_count,privacy,priority)
        VALUES(1,1,'Feirão Sul','https://www.facebook.com/groups/feirao-sul','feirao-sul',18400,'Público',1);
    `)
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    assert.equal(prior.length, 41)
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=41 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n,
      EXPECTED_SCHEMA_VERSION,
    )
    const preserved = db
      .prepare(
        'SELECT member_count,availability_status,confirmed_publications_count FROM marketplace_groups WHERE id=1',
      )
      .get()
    assert.equal(preserved.member_count, 18400)
    assert.equal(preserved.availability_status, 'unknown')
    assert.equal(preserved.confirmed_publications_count, 0)
  } finally {
    db.close()
  }
}

// Upgrade 42 -> 43: preserves all 42 prior checksums and adds smart campaign tables cleanly.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    db.exec(`
      DROP TABLE IF EXISTS campaign_group_reservations;
      DROP TABLE IF EXISTS campaign_job_group_assignments;
      DROP TABLE IF EXISTS campaign_jobs;
      DROP TABLE IF EXISTS campaign_rounds;
      DROP TABLE IF EXISTS campaigns;
      DROP TABLE IF EXISTS campaign_settings;
      DELETE FROM schema_migrations WHERE version>=43;
      INSERT INTO organizations(id,name) VALUES(1,'Schema42');
      INSERT INTO marketplace_groups(id,organization_id,name,url,group_key,member_count,privacy,priority)
        VALUES(1,1,'Feirão SC','https://www.facebook.com/groups/feirao-sc','feirao-sc',21200,'Público',1);
    `)
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    assert.equal(prior.length, 42)
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=42 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n,
      EXPECTED_SCHEMA_VERSION,
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaigns').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_rounds').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_jobs').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_job_group_assignments').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_group_reservations').get().n, 0)
    assert.equal(
      db.prepare('SELECT member_count FROM marketplace_groups WHERE id=1').get().member_count,
      21200,
    )
  } finally {
    db.close()
  }
}

// Upgrade 43 -> 44: preserves all 43 prior checksums and adds selector recovery validation & execution tracking.
{
  const db = new DatabaseSync(':memory:')
  try {
    initializeBaseSchema(db)
    applyMigrations(db)
    db.exec(`
      DROP TABLE IF EXISTS selector_recovery_validations;
      DELETE FROM schema_migrations WHERE version>=44;
      INSERT INTO organizations(id,name) VALUES(1,'Schema43');
      INSERT INTO users(id,organization_id,name,email,password_hash)
        VALUES(1,1,'Owner','schema43@example.local','fixture');
      INSERT INTO social_accounts(id,organization_id,user_id,label,browser_profile,automation_paused,automation_pause_reason)
        VALUES(1,1,1,'Pai','Profile 1',1,'Possível mudança no formulário do Facebook: Localização.');
    `)
    const prior = db
      .prepare('SELECT version,checksum FROM schema_migrations ORDER BY version')
      .all()
    assert.equal(prior.length, 43)
    applyMigrations(db)
    applyMigrations(db)
    assert.deepEqual(
      db
        .prepare(
          'SELECT version,checksum FROM schema_migrations WHERE version<=43 ORDER BY version',
        )
        .all(),
      prior,
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n,
      EXPECTED_SCHEMA_VERSION,
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM selector_recovery_validations').get().n, 0)
    const preserved = db
      .prepare(
        'SELECT automation_paused paused, automation_pause_reason reason FROM social_accounts WHERE id=1',
      )
      .get()
    assert.equal(preserved.paused, 1)
    assert.match(preserved.reason, /Possível mudança/)
  } finally {
    db.close()
  }
}

const port = await pickFreePort()
const base = `http://127.0.0.1:${port}/api`
const dataDir = await mkdtemp(join(tmpdir(), 'autoflow-safety-test-'))
const adminEmail = 'admin-safety@autoflow.local'
const adminPassword = 'admin-safety-password-strong'
const server = spawn(process.execPath, ['server/server.ts'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    AUTH_SECRET: 'publish-safety-test-secret-with-32-chars',
    INITIAL_ADMIN_NAME: 'Administrador Teste',
    INITIAL_ADMIN_EMAIL: adminEmail,
    INITIAL_ADMIN_PASSWORD: adminPassword,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverOutput = ''
let spawnError
let closed = false
const serverClosed = new Promise((resolve) => {
  server.once('close', () => {
    closed = true
    resolve()
  })
})
server.on('error', (error) => {
  spawnError = error
})
const captureOutput = (chunk) => {
  serverOutput = (serverOutput + String(chunk)).slice(-16000)
}
server.stdout.on('data', captureOutput)
server.stderr.on('data', captureOutput)

async function waitForServer() {
  const startedAt = Date.now()
  const deadline = startedAt + 30_000
  let lastProbe = 'Nenhuma resposta HTTP'
  const diagnostic = () =>
    `tempo=${Date.now() - startedAt}ms; porta=${port}; exitCode=${server.exitCode}; signal=${server.signalCode}; última consulta=${lastProbe}; erro de processo=${spawnError?.message || 'nenhum'}; saída=\n${serverOutput || '(vazia)'}`
  while (Date.now() < deadline) {
    if (spawnError || closed || server.exitCode !== null || server.signalCode !== null) {
      await serverClosed
      throw new Error(`A API de teste encerrou antes de iniciar. ${diagnostic()}`)
    }
    try {
      const response = await fetch(base + '/health', {
        signal: AbortSignal.timeout(1000),
      })
      if (response.ok) return
      lastProbe = `HTTP ${response.status}`
    } catch (error) {
      lastProbe = `${error.name}: ${error.message} (${error.cause?.code || 'sem código'})`
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`A API de teste não iniciou em 30 segundos. ${diagnostic()}`)
}
async function login(email, password) {
  const response = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error)
  return data.token
}
async function call(path, token, options = {}) {
  return createApiClient(base, token)(path, options)
}
async function expectStatus(status, operation) {
  try {
    await operation()
    throw new Error(`A operação deveria responder ${status}.`)
  } catch (error) {
    if (error.status !== status) throw error
  }
}

let fixtureVehicleNumber = 0
async function createReadyVehicle(token, overrides = {}) {
  fixtureVehicleNumber++
  const vehicle = await call('/vehicles', token, {
    method: 'POST',
    body: JSON.stringify({
      year: 2023,
      make: 'Toyota',
      model: 'Corolla',
      trim: 'XEi',
      price: 119900,
      km: 42000,
      vehicleType: 'Carro/picape',
      location: 'São Paulo, SP',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'Sedã',
      condition: 'Excelente',
      exteriorColor: 'Prateado',
      interiorColor: 'Preto',
      description: `Veículo para teste de segurança de publicação ${fixtureVehicleNumber}.`,
      status: 'Pronto',
      ...overrides,
    }),
  })
  await call(`/vehicles/${vehicle.id}/images`, token, {
    method: 'POST',
    body: JSON.stringify({
      name: 'foto.jpg',
      mimeType: 'image/jpeg',
      dataBase64: jpegBase64(`foto-${vehicle.id}`),
    }),
  })
  const curation = await call(`/vehicles/${vehicle.id}/photos/curation`, token)
  await call(`/vehicles/${vehicle.id}/photos/selection`, token, {
    method: 'POST',
    body: JSON.stringify({
      photoIds: curation.recommendation,
      fingerprint: curation.fingerprint,
    }),
  })
  return vehicle
}

let testDb
try {
  await waitForServer()
  const adminToken = await login(adminEmail, adminPassword)
  await call('/settings', adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      organizationName: 'Safety Test',
      dailyLimit: 50,
      executionIntervalMinutes: 0,
      stuckTimeoutMinutes: 1,
      maxRetries: 3,
      descriptionTemplate: '',
      autoAdvance: true,
      fillGroups: false,
      autoPublish: false,
    }),
  })
  const account = await call('/social-accounts', adminToken, {
    method: 'POST',
    body: JSON.stringify({
      userId: (await call('/team', adminToken)).users[0].id,
      label: 'Facebook Teste',
      browserProfile: 'Brave Perfil Teste',
    }),
  })
  testDb = new DatabaseSync(join(dataDir, 'autoflow.db'))
  const jobRow = (id) =>
    testDb
      .prepare(
        'SELECT status,paused,fill_report fillReport,attempt_count attemptCount,retry_count retryCount,publish_attempt_at publishAttemptAt,last_lease_token lastLeaseToken FROM publication_jobs WHERE id=?',
      )
      .get(id)
  const backdateStuck = (id) => {
    testDb
      .prepare("UPDATE publication_jobs SET started_at=datetime('now','-5 minutes') WHERE id=?")
      .run(id)
    testDb
      .prepare(
        "UPDATE publication_jobs SET lease_expires_at=datetime('now','-1 second') WHERE id=?",
      )
      .run(id)
  }

  // 1. Reenvio de fill-result com o mesmo leaseToken depois de já processado deve ser idempotente.
  const vehicleA = await createReadyVehicle(adminToken)
  const publicationA = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleA.id, accountId: account.id }),
  })
  const preparedA = await call(`/extension/jobs/${publicationA.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_alpha' }),
  })
  const firstResult = await call(`/extension/jobs/${publicationA.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedA.leaseToken,
      filledCount: 14,
      totalCount: 14,
      imageCount: 1,
      missing: [],
      fields: [],
      advanced: true,
      selectedGroups: [],
      missingGroups: [],
      flowIssues: [],
      published: true,
      publishAttempted: true,
      resultUrl: 'https://www.facebook.com/marketplace/item/1',
      extensionVersion: '0.13.0',
    }),
  })
  if (firstResult.status !== 'completed')
    throw new Error('O primeiro envio de resultado deveria concluir o trabalho.')
  const resend = await call(`/extension/jobs/${publicationA.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedA.leaseToken,
      filledCount: 14,
      totalCount: 14,
      imageCount: 1,
      missing: [],
      fields: [],
      advanced: true,
      selectedGroups: [],
      missingGroups: [],
      flowIssues: [],
      published: true,
      publishAttempted: true,
      resultUrl: 'https://www.facebook.com/marketplace/item/1',
      extensionVersion: '0.13.0',
    }),
  })
  if (resend.status !== 'completed' || resend.idempotent !== true)
    throw new Error('O reenvio do mesmo resultado deveria ser idempotente.')
  if (jobRow(publicationA.id).status !== 'completed')
    throw new Error('O reenvio idempotente não deveria alterar o estado do trabalho.')
  await expectStatus(409, () =>
    call(`/extension/jobs/${publicationA.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: 'token-diferente-de-qualquer-ciclo',
        error: 'Não deveria ser aceito',
      }),
    }),
  )

  // 2. Um job travado cujo checkpoint de publish-started foi registrado não pode voltar
  //    direto para "pending" automaticamente: o clique em Publicar pode já ter ocorrido.
  const vehicleB = await createReadyVehicle(adminToken)
  const publicationB = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleB.id, accountId: account.id }),
  })
  const preparedB = await call(`/extension/jobs/${publicationB.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_beta' }),
  })
  await call(`/extension/jobs/${publicationB.id}/publish-check`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ leaseToken: preparedB.leaseToken }),
  })
  await call(`/extension/jobs/${publicationB.id}/publish-started`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ leaseToken: preparedB.leaseToken, report: { publishAttempted: true } }),
  })
  if (!jobRow(publicationB.id).publishAttemptAt)
    throw new Error('O checkpoint de publish-started não foi persistido.')
  backdateStuck(publicationB.id)
  await runHealthCheck(testDb, { autoRecover: true })
  const recoveredB = jobRow(publicationB.id)
  if (recoveredB.status !== 'awaiting_confirmation' || !recoveredB.paused)
    throw new Error('Um job com publicação possivelmente em andamento voltou direto para a fila.')
  if (!JSON.parse(recoveredB.fillReport || '{}').publishAttempted)
    throw new Error('O relatório do job ambíguo não sinalizou a tentativa de publicação.')
  await expectStatus(409, () =>
    call(`/publications/${publicationB.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending' }),
    }),
  )
  await call(`/publications/${publicationB.id}`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'pending', confirmNoPublication: true }),
  })
  if (jobRow(publicationB.id).status !== 'pending')
    throw new Error('A confirmação manual deveria liberar o trabalho para a fila.')
  if (jobRow(publicationB.id).retryCount !== 1)
    throw new Error('A repetição manual deveria consumir uma unidade do orçamento de retry.')

  // The PR's bound document can still reconcile a confirmed result after main's
  // watchdog recovery, including records that predate the checkpoint column.
  for (const recovery of ['manual', 'monitor']) {
    const lateVehicle = await createReadyVehicle(adminToken)
    const lateJob = await call('/publications', adminToken, {
      method: 'POST',
      body: JSON.stringify({ vehicleId: lateVehicle.id, accountId: account.id }),
    })
    const latePrepared = await call(`/extension/jobs/${lateJob.id}/prepare`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ accountId: account.id, instanceId: 'safety_late_instance' }),
    })
    await call(`/extension/jobs/${lateJob.id}/publish-check`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: latePrepared.leaseToken }),
    })
    assert.equal(
      jobRow(lateJob.id).publishAttemptAt,
      null,
      'Preflight alone is not evidence of a click',
    )
    await call(`/extension/jobs/${lateJob.id}/publish-started`, adminToken, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: latePrepared.leaseToken,
        report: { publishAttempted: true },
      }),
    })
    if (recovery === 'monitor')
      testDb
        .prepare('UPDATE publication_jobs SET publish_attempt_at=NULL WHERE id=?')
        .run(lateJob.id)
    backdateStuck(lateJob.id)
    await expectStatus(409, () =>
      call(`/extension/jobs/${lateJob.id}/prepare`, adminToken, {
        method: 'POST',
        body: JSON.stringify({ accountId: account.id, instanceId: 'safety_late_instance' }),
      }),
    )
    if (recovery === 'manual')
      await call(`/publications/${lateJob.id}/recover`, adminToken, { method: 'POST' })
    else await runHealthCheck(testDb, { autoRecover: true })
    assert.equal(jobRow(lateJob.id).status, 'awaiting_confirmation')
    const report = {
      leaseToken: latePrepared.leaseToken,
      published: true,
      publishAttempted: true,
      resultUrl: `https://www.facebook.com/marketplace/item/321${lateJob.id}`,
    }
    const confirmed = await call(`/extension/jobs/${lateJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify(report),
    })
    assert.equal(confirmed.status, 'completed')
    const duplicate = await call(`/extension/jobs/${lateJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify(report),
    })
    assert.equal(duplicate.idempotent, true)
  }

  // A delayed report of a click must not be silently acknowledged as a
  // duplicate of a report that explicitly said no publication was attempted.
  const replayVehicle = await createReadyVehicle(adminToken)
  const replayJob = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: replayVehicle.id, accountId: account.id }),
  })
  const replayPrepared = await call(`/extension/jobs/${replayJob.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'reconciliation_replay' }),
  })
  const replay = (body) =>
    call(`/extension/jobs/${replayJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ leaseToken: replayPrepared.leaseToken, ...body }),
    })
  await replay({ published: false, publishAttempted: false })
  const beforeReplay = jobRow(replayJob.id)
  assert.equal((await replay({ published: false, publishAttempted: false })).idempotent, true)
  await expectStatus(409, () => replay({ published: false, publishAttempted: true }))
  assert.deepEqual(jobRow(replayJob.id), beforeReplay)
  assert.equal(
    testDb
      .prepare(
        "SELECT COUNT(*) n FROM publication_job_events WHERE publication_job_id=? AND event_type='fill_result_conflict'",
      )
      .get(replayJob.id).n,
    1,
  )
  await expectStatus(409, () =>
    call(`/publications/${replayJob.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending', confirmNoPublication: true }),
    }),
  )

  // A contradictory report cannot replace a late recovery snapshot, and a
  // later positive result must not silently override an open conflict.
  const lateConflictVehicle = await createReadyVehicle(adminToken)
  const lateConflictJob = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: lateConflictVehicle.id, accountId: account.id }),
  })
  const lateConflictPrepared = await call(
    `/extension/jobs/${lateConflictJob.id}/prepare`,
    adminToken,
    {
      method: 'POST',
      body: JSON.stringify({ accountId: account.id, instanceId: 'reconciliation_late_conflict' }),
    },
  )
  await call(`/extension/jobs/${lateConflictJob.id}/publish-check`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ leaseToken: lateConflictPrepared.leaseToken }),
  })
  await call(`/extension/jobs/${lateConflictJob.id}/publish-started`, adminToken, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: lateConflictPrepared.leaseToken,
      report: { publishAttempted: true },
    }),
  })
  backdateStuck(lateConflictJob.id)
  await runHealthCheck(testDb, { autoRecover: true })
  const beforeLateConflict = jobRow(lateConflictJob.id)
  assert.equal(beforeLateConflict.status, 'awaiting_confirmation')
  const lateConflictResult = (body) =>
    call(`/extension/jobs/${lateConflictJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: lateConflictPrepared.leaseToken,
        published: true,
        publishAttempted: true,
        ...body,
      }),
    })
  await expectStatus(409, () => lateConflictResult({ error: 'Contradictory result' }))
  assert.deepEqual(jobRow(lateConflictJob.id), beforeLateConflict)
  await expectStatus(409, () =>
    lateConflictResult({ resultUrl: 'https://www.facebook.com/marketplace/item/7654321' }),
  )
  assert.deepEqual(jobRow(lateConflictJob.id), beforeLateConflict)

  // A positive report contradicting an already acknowledged non-publication is not idempotent.
  const conflictVehicle = await createReadyVehicle(adminToken)
  const conflictJob = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: conflictVehicle.id, accountId: account.id }),
  })
  const conflictPrepared = await call(
    '/extension/jobs/' + conflictJob.id + '/prepare',
    adminToken,
    {
      method: 'POST',
      body: JSON.stringify({ accountId: account.id, instanceId: 'safety_conflict_instance' }),
    },
  )
  await call('/extension/jobs/' + conflictJob.id + '/fill-result', adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: conflictPrepared.leaseToken,
      published: false,
      publishAttempted: false,
    }),
  })
  for (let i = 0; i < 2; i++)
    await expectStatus(409, () =>
      call('/extension/jobs/' + conflictJob.id + '/fill-result', adminToken, {
        method: 'PATCH',
        body: JSON.stringify({
          leaseToken: conflictPrepared.leaseToken,
          published: true,
          resultUrl: 'https://www.facebook.com/marketplace/item/999999',
        }),
      }),
    )
  assert.equal(jobRow(conflictJob.id).status, 'awaiting_confirmation')
  const conflictEvents = testDb
    .prepare(
      "SELECT details FROM publication_job_events WHERE publication_job_id=? AND event_type='fill_result_conflict'",
    )
    .all(conflictJob.id)
  assert.equal(conflictEvents.length, 1)
  assert.equal(JSON.parse(conflictEvents[0].details).conflictCode, 'result_conflict')
  assert(!conflictEvents[0].details.includes(conflictPrepared.leaseToken))
  assert(!conflictEvents[0].details.includes('facebook.com'))
  const conflictId = testDb
    .prepare(
      "SELECT id FROM publication_job_events WHERE publication_job_id=? AND event_type='fill_result_conflict'",
    )
    .get(conflictJob.id).id
  const resolutionPath = '/operations/conflicts/' + conflictId
  const resolve = () =>
    call(resolutionPath, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ verifiedFacebook: true, outcome: 'not_published' }),
    })
  await expectStatus(409, resolve)
  await expectStatus(409, () =>
    call('/publications/' + conflictJob.id, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending', confirmNoPublication: true }),
    }),
  )
  await call('/publications/' + conflictJob.id, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'canceled', confirmNoPublication: true }),
  })
  assert.equal((await resolve()).ok, true)
  assert.equal((await resolve()).idempotent, true)
  const statusRequest = (body) =>
    call('/extension/conflicts/status', adminToken, { method: 'POST', body: JSON.stringify(body) })
  const identity = {
    conflictId,
    jobId: conflictJob.id,
    leaseToken: conflictPrepared.leaseToken,
    tabId: conflictPrepared.tabId,
    document: conflictPrepared.document,
    documentId: conflictPrepared.documentId,
  }
  assert.equal((await statusRequest(identity)).resolved, true)
  await expectStatus(404, () => statusRequest({ ...identity, leaseToken: 'wrong-lease' }))
  await expectStatus(404, () => statusRequest({ ...identity, jobId: conflictJob.id + 1 }))
  assert.equal(jobRow(conflictJob.id).status, 'canceled')

  // 3. Sem sinal de publish-check, a recuperação automática continua segura (volta para
  //    "pending"), mas passa a respeitar max_retries (via retry_count, não attempt_count) em
  //    vez de poder repetir para sempre. Uma recuperação não-esgotada também passa a contar
  //    para esse orçamento (retry_count incrementa), coisa que antes não acontecia.
  const vehicleC = await createReadyVehicle(adminToken)
  const publicationC = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleC.id, accountId: account.id }),
  })
  await call(`/extension/jobs/${publicationC.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_gamma' }),
  })
  backdateStuck(publicationC.id)
  await runHealthCheck(testDb, { autoRecover: true })
  const recoveredC = jobRow(publicationC.id)
  if (recoveredC.status !== 'pending' || recoveredC.publishAttemptAt)
    throw new Error('Um job sem sinal de publicação deveria voltar normalmente para a fila.')
  if (recoveredC.retryCount !== 1)
    throw new Error('Uma recuperação automática não-esgotada deveria incrementar retry_count.')

  const recoveryEvent = testDb
    .prepare(
      "SELECT details FROM publication_job_events WHERE publication_job_id=? AND event_type='stalled_recovered' ORDER BY id DESC LIMIT 1",
    )
    .get(publicationC.id)
  assert(recoveryEvent)
  const budget = JSON.parse(recoveryEvent.details)
  assert.equal(budget.previousRetryCount, 0)
  assert.equal(budget.retryCount, 1)
  assert.equal(budget.maxRetries, 3)
  assert.equal(budget.remainingRetries, 2)
  assert.equal(budget.recoveredBy, 'health_monitor')
  await runHealthCheck(testDb, { autoRecover: true })
  assert.equal(
    jobRow(publicationC.id).retryCount,
    1,
    'Another sweep cannot spend the same recovery twice',
  )
  assert.equal(
    testDb
      .prepare(
        "SELECT COUNT(*) n FROM publication_job_events WHERE publication_job_id=? AND event_type='stalled_recovered'",
      )
      .get(publicationC.id).n,
    1,
  )

  testDb.prepare('UPDATE publication_jobs SET retry_count=3 WHERE id=?').run(publicationC.id)
  await call(`/extension/jobs/${publicationC.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_gamma' }),
  })
  backdateStuck(publicationC.id)
  await runHealthCheck(testDb, { autoRecover: true })
  const exhaustedC = jobRow(publicationC.id)
  if (exhaustedC.status !== 'error')
    throw new Error(
      'Um job que esgotou o orçamento de retry deveria virar erro em vez de repetir para sempre.',
    )

  assert.equal(exhaustedC.retryCount, 3, 'Exhaustion cannot consume an extra retry')
  const exhaustionBudget = JSON.parse(
    testDb
      .prepare(
        "SELECT details FROM publication_job_events WHERE publication_job_id=? AND event_type='stalled_exhausted' ORDER BY id DESC LIMIT 1",
      )
      .get(publicationC.id).details,
  )
  assert.equal(exhaustionBudget.previousRetryCount, 3)
  assert.equal(exhaustionBudget.retryCount, 3)
  assert.equal(exhaustionBudget.maxRetries, 3)
  assert.equal(exhaustionBudget.remainingRetries, 0)
  assert.equal(exhaustionBudget.recoveredBy, 'health_monitor')

  // 3a. Recuperação manual usa o mesmo orçamento de retry do monitor e não pode criar loop infinito.
  const manualVehicle = await createReadyVehicle(adminToken)
  const manualRecovery = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: manualVehicle.id, accountId: account.id }),
  })
  const manualPrepared = await call(`/extension/jobs/${manualRecovery.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'manual_recovery_budget' }),
  })
  testDb
    .prepare(
      "UPDATE publication_jobs SET started_at=datetime('now','-30 minutes'),lease_expires_at=datetime('now','-1 second'),retry_count=max_retries WHERE id=?",
    )
    .run(manualRecovery.id)
  const manualExhausted = await call(`/publications/${manualRecovery.id}/recover`, adminToken, {
    method: 'POST',
  })
  if (
    manualExhausted.status !== 'error' ||
    manualExhausted.recovery?.exhausted !== true ||
    manualExhausted.recovery?.toStatus !== 'error'
  )
    throw new Error('A recuperação manual deveria respeitar o orçamento de retries esgotado.')
  const manualRow = jobRow(manualRecovery.id)
  if (manualRow.status !== 'error')
    throw new Error('Um job esgotado não pode voltar para a fila pela recuperação manual.')
  const exhaustedEvent = testDb
    .prepare(
      "SELECT details FROM publication_job_events WHERE publication_job_id=? AND event_type='stalled_exhausted' ORDER BY id DESC LIMIT 1",
    )
    .get(manualRecovery.id)
  if (!exhaustedEvent)
    throw new Error('A recuperação manual esgotada deveria registrar stalled_exhausted.')
  void manualPrepared

  // 3b. attempt_count alto por causa de falhas sem auto-retry ativo (equivalente a reaberturas
  //     fora do mecanismo de retry automático) não deve, sozinho, esgotar o auto-retry do
  //     fill-result quando ele finalmente for ativado — só retry_count governa essa decisão.
  const vehicleH = await createReadyVehicle(adminToken)
  const publicationH = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleH.id, accountId: account.id }),
  })
  for (let i = 0; i < 5; i++) {
    const prepared = await call(`/extension/jobs/${publicationH.id}/prepare`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_h' }),
    })
    await call(`/extension/jobs/${publicationH.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: prepared.leaseToken,
        error: 'Falha sem auto-retry ativo',
        extensionVersion: '0.16.0',
      }),
    })
  }
  const beforeAutoRetry = jobRow(publicationH.id)
  if (
    beforeAutoRetry.attemptCount < 5 ||
    beforeAutoRetry.retryCount !== 0 ||
    beforeAutoRetry.status !== 'error'
  )
    throw new Error(
      'O cenário deveria simular várias falhas sem auto-retry, sem nenhum retry automático contabilizado ainda.',
    )
  // The organization, not the request body, enables automatic retries.
  testDb.prepare('UPDATE organization_settings SET auto_retry=1').run()
  const preparedH = await call(`/extension/jobs/${publicationH.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_h' }),
  })
  const lateAutoRetryResult = await call(
    `/extension/jobs/${publicationH.id}/fill-result`,
    adminToken,
    {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: preparedH.leaseToken,
        error: 'Agora com auto-retry ativo',
        failureCode: 'marketplace_form_timeout',
        autoRetry: true,
        extensionVersion: '0.16.0',
      }),
    },
  )
  if (lateAutoRetryResult.status !== 'pending' || lateAutoRetryResult.autoRetry !== true)
    throw new Error(
      'attempt_count alto por falhas anteriores não deveria esgotar o auto-retry, que ainda não tinha sido usado.',
    )

  // 4. Um relatório de preenchimento parcial que sinaliza suspeita de mudança de layout do
  //    Facebook deve persistir esse sinal no fill_report (o disparo do alerta em si não é
  //    verificável sem Telegram/webhook configurado, mas degrada graciosamente sem erro).
  const vehicleD = await createReadyVehicle(adminToken)
  const publicationD = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleD.id, accountId: account.id }),
  })
  const preparedD = await call(`/extension/jobs/${publicationD.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_delta' }),
  })
  const driftResult = await call(`/extension/jobs/${publicationD.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedD.leaseToken,
      filledCount: 12,
      totalCount: 14,
      imageCount: 1,
      missing: ['Ano', 'Fabricante'],
      fields: [],
      advanced: false,
      selectedGroups: [],
      missingGroups: [],
      flowIssues: [
        'O Facebook não liberou a segunda etapa após as tentativas de preenchimento e correção.',
      ],
      published: false,
      publishAttempted: false,
      layoutDriftSuspected: true,
      notFoundFields: ['Ano', 'Fabricante'],
      extensionVersion: '0.14.0',
    }),
  })
  if (driftResult.status !== 'awaiting_confirmation')
    throw new Error(
      'Um preenchimento parcial sem exceção deveria aguardar confirmação normalmente.',
    )
  const driftReport = JSON.parse(jobRow(publicationD.id).fillReport || '{}')
  if (driftReport.layoutDriftSuspected !== true)
    throw new Error('O sinal de suspeita de mudança de layout não foi persistido no relatório.')
  assert.deepEqual([...driftReport.notFoundFields].sort(), ['Ano', 'Fabricante'].sort())

  // 5. auto_curate_groups=1 deve aplicar a curadoria sozinho (sem clique manual no painel)
  //    quando o worker periódico roda — mesmo resultado que POST /api/groups/auto-curate já produz.
  await call('/settings', adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      organizationName: 'Safety Test',
      dailyLimit: 50,
      executionIntervalMinutes: 0,
      stuckTimeoutMinutes: 1,
      maxRetries: 3,
      descriptionTemplate: '',
      autoAdvance: true,
      fillGroups: true,
      autoPublish: false,
      autoCurateGroups: true,
      groups: [
        {
          name: 'Grupo Bom',
          url: 'https://www.facebook.com/groups/111111',
          active: true,
          priority: 1,
        },
        {
          name: 'Grupo Ruim',
          url: 'https://www.facebook.com/groups/222222',
          active: true,
          priority: 2,
        },
      ],
    }),
  })
  const curationSettings = await call('/settings', adminToken)
  if (!curationSettings.settings.autoCurateGroups)
    throw new Error('O toggle de curadoria automática não foi persistido.')
  const goodGroup = curationSettings.settings.groups.find((item) => item.name === 'Grupo Bom')
  const badGroup = curationSettings.settings.groups.find((item) => item.name === 'Grupo Ruim')
  testDb
    .prepare(
      'UPDATE marketplace_groups SET success_count=20,failure_count=0,last_found_at=CURRENT_TIMESTAMP WHERE id=?',
    )
    .run(goodGroup.id)
  testDb
    .prepare('UPDATE marketplace_groups SET success_count=1,failure_count=10 WHERE id=?')
    .run(badGroup.id)
  runGroupCurationSweep(testDb)
  const curatedGood = testDb
    .prepare('SELECT active,priority FROM marketplace_groups WHERE id=?')
    .get(goodGroup.id)
  const curatedBad = testDb
    .prepare('SELECT active,priority FROM marketplace_groups WHERE id=?')
    .get(badGroup.id)
  if (!curatedGood.active || curatedGood.priority !== 1)
    throw new Error(
      'O grupo com bom histórico deveria continuar ativo e em primeiro lugar após a curadoria automática.',
    )
  if (!curatedBad.active || curatedBad.priority !== 2)
    throw new Error(
      'A curadoria deve reduzir a prioridade do grupo com histórico ruim sem desativá-lo.',
    )

  // 6. O agendamento só deve usar histórico com amostra terminal suficiente
  //    e um horário acessível nas próximas 72 horas.
  const vehicleE = await createReadyVehicle(adminToken)
  const publicationE = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleE.id, accountId: account.id }),
  })
  const vehicleEOrgId = testDb
    .prepare('SELECT organization_id organizationId FROM vehicles WHERE id=?')
    .get(vehicleE.id).organizationId
  for (let attempt = 0; attempt < 25; attempt++) {
    const historicalVehicle = testDb
      .prepare(
        'INSERT INTO vehicles(organization_id,year,make,model) SELECT organization_id,year,make,model FROM vehicles WHERE id=?',
      )
      .run(vehicleE.id)
    testDb
      .prepare(
        `INSERT INTO publication_jobs (organization_id,vehicle_id,status,started_at)
         VALUES (?,?,?,datetime('now','-7 days','+3 hours'))`,
      )
      .run(
        vehicleEOrgId,
        Number(historicalVehicle.lastInsertRowid),
        attempt < 20 ? 'completed' : 'error',
      )
  }
  const smartScheduled = await call(`/publications/${publicationE.id}/smart-schedule`, adminToken, {
    method: 'POST',
  })
  if (smartScheduled.confidence !== 'historical')
    throw new Error('O agendamento deveria usar o histórico real quando há dados suficientes.')

  testDb.prepare('UPDATE organization_settings SET auto_retry=1').run()

  // 7. A partir da 2ª falha consecutiva do mesmo job, o auto-retry deve rerotear para uma
  //    conta saudável com espaço disponível em vez de insistir sempre na mesma conta.
  const accountB = await call('/social-accounts', adminToken, {
    method: 'POST',
    body: JSON.stringify({
      userId: (await call('/team', adminToken)).users[0].id,
      label: 'Facebook Teste 2',
      browserProfile: 'Brave Perfil Teste 2',
    }),
  })
  await call(`/extension/queue?accountId=${accountB.id}`, adminToken)
  const vehicleF = await createReadyVehicle(adminToken)
  const publicationF = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleF.id, accountId: account.id }),
  })
  const preparedF1 = await call(`/extension/jobs/${publicationF.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_f1' }),
  })
  const firstFailure = await call(`/extension/jobs/${publicationF.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedF1.leaseToken,
      error: 'Falha simulada 1',
      failureCode: 'marketplace_form_timeout',
      autoRetry: true,
      extensionVersion: '0.15.0',
    }),
  })
  if (firstFailure.accountId !== account.id)
    throw new Error('A primeira falha não deveria rerotear a conta ainda.')
  testDb.prepare('UPDATE publication_jobs SET scheduled_at=NULL WHERE id=?').run(publicationF.id)
  const preparedF2 = await call(`/extension/jobs/${publicationF.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_f1' }),
  })
  const secondFailure = await call(`/extension/jobs/${publicationF.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedF2.leaseToken,
      error: 'Falha simulada 2',
      failureCode: 'marketplace_form_timeout',
      autoRetry: true,
      extensionVersion: '0.15.0',
    }),
  })
  if (secondFailure.accountId !== accountB.id)
    throw new Error(
      'A segunda falha consecutiva deveria rerotear o job para a conta saudável disponível.',
    )
  const rerouted = testDb
    .prepare('SELECT social_account_id accountId FROM publication_jobs WHERE id=?')
    .get(publicationF.id)
  if (rerouted.accountId !== accountB.id)
    throw new Error('O job não foi persistido na nova conta após o reroteamento automático.')
  const reroutedEvent = testDb
    .prepare(
      "SELECT details FROM publication_job_events WHERE publication_job_id=? AND event_type='reassigned' ORDER BY id DESC LIMIT 1",
    )
    .get(publicationF.id)
  const reroutedDetails = JSON.parse(reroutedEvent?.details || '{}')
  if (reroutedDetails.auto !== true || reroutedDetails.reason !== 'repeated_failures')
    throw new Error(
      'O evento de reroteamento automático não foi registrado com os detalhes esperados.',
    )

  // 8. Sem conta alternativa elegível (todas no limite diário), o job continua na mesma conta.
  const accountBOrgId = testDb
    .prepare('SELECT organization_id organizationId FROM social_accounts WHERE id=?')
    .get(accountB.id).organizationId
  for (let i = 0; i < 49; i++) {
    const fillerVehicle = testDb
      .prepare(
        'INSERT INTO vehicles(organization_id,year,make,model) SELECT organization_id,year,make,model FROM vehicles WHERE id=?',
      )
      .run(vehicleF.id)
    testDb
      .prepare(
        `INSERT INTO publication_jobs (organization_id,vehicle_id,social_account_id,status) VALUES (?,?,?,'error')`,
      )
      .run(accountBOrgId, Number(fillerVehicle.lastInsertRowid), accountB.id)
  }
  const vehicleG = await createReadyVehicle(adminToken)
  const publicationG = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: vehicleG.id, accountId: account.id }),
  })
  const preparedG1 = await call(`/extension/jobs/${publicationG.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_g1' }),
  })
  await call(`/extension/jobs/${publicationG.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedG1.leaseToken,
      error: 'Falha simulada 1',
      failureCode: 'marketplace_form_timeout',
      autoRetry: true,
      extensionVersion: '0.15.0',
    }),
  })
  testDb.prepare('UPDATE publication_jobs SET scheduled_at=NULL WHERE id=?').run(publicationG.id)
  const preparedG2 = await call(`/extension/jobs/${publicationG.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_instance_g1' }),
  })
  const noAlternative = await call(`/extension/jobs/${publicationG.id}/fill-result`, adminToken, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: preparedG2.leaseToken,
      error: 'Falha simulada 2',
      failureCode: 'marketplace_form_timeout',
      autoRetry: true,
      extensionVersion: '0.15.0',
    }),
  })
  if (noAlternative.accountId !== account.id)
    throw new Error('Sem conta alternativa disponível, o job deveria permanecer na mesma conta.')

  // Automatic retry must respect operator state and incoming publication evidence.
  const retryGuardAccount = await call('/social-accounts', adminToken, {
    method: 'POST',
    body: JSON.stringify({
      userId: (await call('/team', adminToken)).users[0].id,
      label: 'Retry Guard Test',
      browserProfile: 'Brave Retry Guard',
    }),
  })
  await call(`/extension/queue?accountId=${retryGuardAccount.id}`, adminToken)
  for (const mode of ['job_pause', 'job_hidden', 'account_pause', 'attempted', 'published']) {
    const vehicle = await createReadyVehicle(adminToken)
    const job = await call('/publications', adminToken, {
      method: 'POST',
      body: JSON.stringify({ vehicleId: vehicle.id, accountId: retryGuardAccount.id }),
    })
    const reservation = await call(`/extension/jobs/${job.id}/prepare`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ accountId: retryGuardAccount.id, instanceId: 'retry_guard_test' }),
    })
    if (mode === 'job_pause')
      testDb.prepare('UPDATE publication_jobs SET paused=1 WHERE id=?').run(job.id)
    if (mode === 'job_hidden')
      testDb.prepare('UPDATE publication_jobs SET extension_visible=0 WHERE id=?').run(job.id)
    if (mode === 'account_pause')
      testDb
        .prepare('UPDATE social_accounts SET automation_paused=1 WHERE id=?')
        .run(retryGuardAccount.id)
    const before = jobRow(job.id)
    const result = await call(`/extension/jobs/${job.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: reservation.leaseToken,
        error: 'Transient fixture',
        failureCode: 'marketplace_form_timeout',
        ...(mode === 'attempted' ? { publishAttempted: true } : {}),
        ...(mode === 'published' ? { published: true } : {}),
      }),
    })
    const after = jobRow(job.id)
    assert.equal(after.retryCount, before.retryCount, mode)
    assert.notEqual(result.autoRetry, true, mode)
    assert.equal(after.paused, before.paused, mode)
    assert.equal(
      testDb.prepare('SELECT extension_visible FROM publication_jobs WHERE id=?').get(job.id)
        .extension_visible,
      mode === 'job_hidden' ? 0 : 1,
      mode,
    )
    if (mode === 'attempted' || mode === 'published') {
      assert.equal(result.status, 'awaiting_confirmation', mode)
      assert.equal(result.publishResultUnknown, true, mode)
      assert.equal(JSON.parse(after.fillReport).publishAttempted, true, mode)
    } else {
      assert.equal(result.status, 'error', mode)
    }
    assert.equal(
      testDb
        .prepare('SELECT automation_paused FROM social_accounts WHERE id=?')
        .get(retryGuardAccount.id).automation_paused,
      mode === 'account_pause' ? 1 : 0,
      mode,
    )
    if (mode === 'account_pause')
      testDb
        .prepare('UPDATE social_accounts SET automation_paused=0 WHERE id=?')
        .run(retryGuardAccount.id)
  }

  // An invalid fill result must quarantine a live job rather than let its
  // legitimate worker reach the publication checkpoint. Use a separate fixture
  // so that the normal queue lifecycle does not depend on bypassing a conflict.
  const fencedVehicle = await createReadyVehicle(adminToken)
  const fencedJob = await call('/publications', adminToken, {
    method: 'POST',
    body: JSON.stringify({ vehicleId: fencedVehicle.id, accountId: account.id }),
  })
  const fencedPrepared = await call(`/extension/jobs/${fencedJob.id}/prepare`, adminToken, {
    method: 'POST',
    body: JSON.stringify({ accountId: account.id, instanceId: 'safety_fenced_instance' }),
  })
  await expectStatus(409, () =>
    call(`/extension/jobs/${fencedJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ leaseToken: 'token-incorreto', error: 'Resultado de outra aba' }),
    }),
  )
  const fenceEvents = testDb
    .prepare(
      "SELECT id FROM publication_job_events WHERE publication_job_id=? AND event_type='fill_result_conflict'",
    )
    .all(fencedJob.id)
  assert.equal(fenceEvents.length, 1)
  for (const checkpoint of ['publish-check', 'publish-started']) {
    await expectStatus(409, () =>
      call(`/extension/jobs/${fencedJob.id}/${checkpoint}`, adminToken, {
        method: 'POST',
        body: JSON.stringify({ leaseToken: fencedPrepared.leaseToken }),
      }),
    )
  }
  assert.equal(jobRow(fencedJob.id).publishAttemptAt, null)

  const beforeConflictingRetry = jobRow(fencedJob.id)
  await expectStatus(409, () =>
    call(`/extension/jobs/${fencedJob.id}/fill-result`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: fencedPrepared.leaseToken,
        error: 'Timeout after conflict',
        failureCode: 'marketplace_form_timeout',
      }),
    }),
  )
  assert.deepEqual(jobRow(fencedJob.id), beforeConflictingRetry)

  // An expired execution with an open conflict must not become retryable,
  // even without the publication checkpoint on the current lease.
  const beforeFenceRecovery = jobRow(fencedJob.id)
  backdateStuck(fencedJob.id)
  await expectStatus(409, () =>
    call(`/publications/${fencedJob.id}/recover`, adminToken, { method: 'POST' }),
  )
  assert.equal(jobRow(fencedJob.id).status, 'filling')
  await runHealthCheck(testDb, { autoRecover: true })
  const afterFenceRecovery = jobRow(fencedJob.id)
  assert.equal(afterFenceRecovery.status, 'awaiting_confirmation')
  assert.equal(afterFenceRecovery.paused, 1)
  assert.equal(afterFenceRecovery.retryCount, beforeFenceRecovery.retryCount)
  assert.equal(afterFenceRecovery.fillReport, beforeFenceRecovery.fillReport)
  assert.equal(afterFenceRecovery.publishAttemptAt, null)
  assert.equal(
    testDb.prepare('SELECT extension_visible FROM publication_jobs WHERE id=?').get(fencedJob.id)
      .extension_visible,
    0,
  )
  await expectStatus(409, () =>
    call(`/publications/${fencedJob.id}`, adminToken, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending', confirmNoPublication: true }),
    }),
  )
  await runHealthCheck(testDb, { autoRecover: true })
  assert.equal(
    testDb
      .prepare(
        "SELECT COUNT(*) n FROM publication_job_events WHERE publication_job_id=? AND event_type='stalled_publish_ambiguous'",
      )
      .get(fencedJob.id).n,
    1,
    'Repeated monitor sweeps cannot reset or duplicate the recovery event',
  )
  assert.equal(jobRow(fencedJob.id).status, 'awaiting_confirmation')

  testDb.close()
  console.log(
    JSON.stringify(
      {
        ok: true,
        idempotentFillResult: true,
        invalidResultFencesPublication: true,
        autoRetryPreservesPausesAndEvidence: true,
        contradictoryLateEvidencePreserved: true,
        stalledConflictRemainsQuarantined: true,
        staleRecoveryRequiresConfirmation: true,
        safeRecoveryRespectsMaxRetries: true,
        recoveryBudgetAuditable: true,
        layoutDriftSignalPersisted: true,
        autoGroupCurationApplied: true,
        scheduleLearnsFromHistory: true,
        retryReroutedToHealthyAccount: true,
        retryStaysWithoutAlternative: true,
        retryCountGatesAutoRetryNotAttemptCount: true,
      },
      null,
      2,
    ),
  )
} finally {
  try {
    testDb?.close()
  } catch {
    /* ignore */
  }
  if (!closed) {
    if (server.exitCode === null && server.signalCode === null && !spawnError) server.kill()
    await serverClosed
  }
  await rm(dataDir, { recursive: true, force: true })
}
