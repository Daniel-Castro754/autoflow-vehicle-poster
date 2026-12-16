import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { centralReservationGuard } from '../server/services/autonomy-guard.ts'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { parseAutonomyPatch } from '../server/services/autonomy-policy.ts'
import { recordStagedObservation, stagedSynchronization } from '../server/services/autonomy-sync.ts'

for (const input of [
  null,
  [],
  {},
  { expectedRevision: 0 },
  { expectedRevision: '0', enabled: true },
  { expectedRevision: 0, enabled: 1 },
  { expectedRevision: 0, enabled: true, autoPublish: true },
  { expectedRevision: 0, profiles: [{ accountId: 1, mode: 'full', extra: true }] },
  {
    expectedRevision: 0,
    profiles: [
      { accountId: 1, mode: 'full' },
      { accountId: 1, mode: 'manual' },
    ],
  },
  { expectedRevision: 0, profiles: [{ accountId: 1, mode: 'unknown' }] },
  {
    expectedRevision: 0,
    profiles: Array.from({ length: 251 }, (_, i) => ({ accountId: i + 1, mode: 'manual' })),
  },
]) {
  assert.throws(
    () => parseAutonomyPatch(input),
    (e) => e.status === 400,
  )
}
// A reported receipt is scoped, expiring and never an applied authorization.
{
  const db = new DatabaseSync(':memory:')
  const now = 1700000000000
  const input = {
    protocol: 1,
    instanceId: 'fixture-instance',
    receivedRevision: 3,
    localPause: 'legacy_unknown',
  }
  try {
    assert.equal(recordStagedObservation(db, 1, 4, 3, input, now), true)
    assert.equal(stagedSynchronization(db, 1, 4, 3, now).state, 'received')
    assert.equal(stagedSynchronization(db, 1, 4, 3, now).applied, false)
    assert.equal(stagedSynchronization(db, 2, 4, 3, now).state, 'not_reported')
    assert.equal(stagedSynchronization(db, 1, 5, 3, now).state, 'not_reported')
    assert.equal(stagedSynchronization(db, 1, 4, 4, now).state, 'awaiting_revision')
    assert.equal(stagedSynchronization(db, 1, 4, 3, now - 1).state, 'not_reported')
    assert.equal(stagedSynchronization(db, 1, 4, 3, now + 300001).state, 'not_reported')
    assert.equal(
      recordStagedObservation(db, 1, 4, 3, { ...input, receivedRevision: 4 }, now),
      false,
    )
    assert.equal(
      recordStagedObservation(db, 1, 4, 3, { ...input, localPause: 'arbitrary secret' }, now),
      false,
    )
    assert.equal(
      recordStagedObservation(db, 1, 4, 3, { ...input, protocol: 2, instanceId: 'short' }, now),
      false,
    )
    assert.equal(recordStagedObservation(db, 1, 4, 3, { ...input, protocol: 2 }, now), true)
    assert.equal(stagedSynchronization(db, 1, 4, 3, now).protocol, 2)
    assert.equal(stagedSynchronization(db, 1, 4, 3, now + 300001).protocol, null)
  } finally {
    db.close()
  }
}
const server = await startTestServer()
const db = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
const base = '/operations/autonomy'
const expectStatus = (promise, status) => assert.rejects(promise, (e) => e.status === status)
try {
  const anon = createApiClient(server.base, '')
  const login = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const api = createApiClient(server.base, login.token)
  const owner = db
    .prepare('SELECT id,organization_id org FROM users WHERE email=?')
    .get(server.email)
  const create = (name) =>
    api('/social-accounts', {
      method: 'POST',
      body: JSON.stringify({ userId: owner.id, label: name, browserProfile: name }),
    })
  const a = await create('Profile A'),
    b = await create('Profile B')
  const other = Number(
    db.prepare("INSERT INTO organizations(name) VALUES('Foreign')").run().lastInsertRowid,
  )
  const otherOwner = Number(
    db
      .prepare(
        "INSERT INTO users(organization_id,name,email,password_hash) VALUES(?,'Other','foreign@local','test')",
      )
      .run(other).lastInsertRowid,
  )
  const foreign = Number(
    db
      .prepare(
        "INSERT INTO social_accounts(organization_id,user_id,label,browser_profile) VALUES(?,?,'Foreign','Foreign')",
      )
      .run(other, otherOwner).lastInsertRowid,
  )
  const snapshot = () => ({
    settings: db
      .prepare('SELECT * FROM organization_settings WHERE organization_id=?')
      .get(owner.org),
    accounts: db
      .prepare('SELECT * FROM social_accounts WHERE organization_id=? ORDER BY id')
      .all(owner.org),
    jobs: db
      .prepare('SELECT * FROM publication_jobs WHERE organization_id=? ORDER BY id')
      .all(owner.org),
  })
  db.prepare('UPDATE social_accounts SET automation_paused=1 WHERE id=?').run(b.id)
  const vehicle = Number(
    db
      .prepare("INSERT INTO vehicles(organization_id,year,make,model) VALUES(?,2022,'VW','Nivus')")
      .run(owner.org).lastInsertRowid,
  )
  db.prepare(
    "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(?,?,?,'awaiting_confirmation')",
  ).run(owner.org, vehicle, b.id)
  const initial = await api(base)
  assert.equal(initial.enforcement, 'staged_only')
  assert.equal(initial.enabled, false)
  assert(
    initial.profiles.every((p) => p.desiredMode === 'disabled' && p.acknowledgedRevision === null),
  )
  assert(!initial.profiles.some((p) => p.accountId === foreign))
  const legacy = snapshot()
  const patch = (body) => api(base, { method: 'PATCH', body: JSON.stringify(body) })
  await expectStatus(anon(base), 401)
  await expectStatus(
    patch({
      expectedRevision: initial.revision,
      enabled: true,
      profiles: [
        { accountId: a.id, mode: 'full' },
        { accountId: foreign, mode: 'manual' },
      ],
    }),
    404,
  )
  assert.deepEqual(await api(base + '/audit'), { events: [] })
  assert.equal((await api(base)).enabled, false)
  const configured = await patch({
    expectedRevision: initial.revision,
    enabled: true,
    profiles: [
      { accountId: a.id, mode: 'supervised' },
      { accountId: b.id, mode: 'full' },
    ],
  })
  assert.equal(configured.revision, initial.revision + 1)
  assert.equal(configured.changed, true)
  assert.equal(
    configured.profiles.find((p) => p.accountId === b.id).observed.state,
    'execution_or_review',
  )
  assert.deepEqual(
    snapshot(),
    legacy,
    'Staged policy must not touch legacy settings, accounts or jobs',
  )
  await expectStatus(patch({ expectedRevision: initial.revision, enabled: false }), 409)
  const noop = await patch({
    expectedRevision: configured.revision,
    enabled: true,
    profiles: [{ accountId: a.id, mode: 'supervised' }],
  })
  assert.equal(noop.changed, false)
  assert.equal(noop.revision, configured.revision)
  const audit = await api(base + '/audit')
  assert.equal(audit.events.length, 1)
  assert.deepEqual(audit.events[0].changes, [
    { accountId: a.id, before: 'disabled', after: 'supervised' },
    { accountId: b.id, before: 'disabled', after: 'full' },
  ])
  assert.equal(audit.events[0].actorUserId, owner.id)
  const extension = await api('/extension/autonomy-policy?accountId=' + a.id)
  assert.equal(extension.profile.desiredMode, 'supervised')
  assert.equal(extension.enforcement, 'staged_only')
  assert(!Object.hasOwn(extension, 'profiles'))
  await expectStatus(api('/extension/autonomy-policy?accountId=' + foreign), 403)
  await expectStatus(api('/extension/autonomy-policy?accountId=1&accountId=2'), 400)
  const sellerEmail = 'seller-autonomy@local.test',
    password = 'strong-password-test-123'
  await api('/team/users', {
    method: 'POST',
    body: JSON.stringify({ name: 'Seller', email: sellerEmail, password, role: 'seller' }),
  })
  const sellerId = db.prepare('SELECT id FROM users WHERE email=?').get(sellerEmail).id
  const sellerLogin = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: sellerEmail, password }),
  })
  const seller = createApiClient(server.base, sellerLogin.token)
  await expectStatus(seller(base), 403)
  await expectStatus(seller(base + '/audit'), 403)
  await expectStatus(
    seller(base, {
      method: 'PATCH',
      body: JSON.stringify({ expectedRevision: configured.revision, enabled: false }),
    }),
    403,
  )
  await expectStatus(seller('/extension/autonomy-policy?accountId=' + a.id), 403)
  db.prepare('UPDATE social_accounts SET user_id=? WHERE id=?').run(sellerId, a.id)
  const changed = await api(base)
  assert(changed.revision > configured.revision)
  assert.equal(changed.profiles.find((p) => p.accountId === a.id).desiredMode, 'disabled')
  await expectStatus(
    patch({ expectedRevision: configured.revision, profiles: [{ accountId: a.id, mode: 'full' }] }),
    409,
  )
  assert.equal(
    (await seller('/extension/autonomy-policy?accountId=' + a.id)).profile.desiredMode,
    'disabled',
  )
  const stopped = await patch({ expectedRevision: changed.revision, enabled: false })
  assert(stopped.profiles.every((p) => !p.desiredAutomaticConsumption))
  assert.equal(stopped.profiles.find((p) => p.accountId === b.id).desiredMode, 'full')
  assert.equal((await api(base + '/audit')).events.length, 2)
  assert.equal(
    db.prepare('SELECT automation_paused FROM social_accounts WHERE id=?').get(b.id)
      .automation_paused,
    1,
  )
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE social_account_id=?').get(b.id).status,
    'awaiting_confirmation',
  )
  assert.deepEqual(
    db.prepare('SELECT * FROM organization_settings WHERE organization_id=?').get(owner.org),
    legacy.settings,
  )
  assert.equal(
    db.prepare('SELECT enabled FROM autonomy_policies WHERE organization_id=?').get(other).enabled,
    0,
  )
  console.log(
    'OK: staged autonomy, strict input, admin permissions, scoped reads, atomic batch, revision, identity invalidation, audit and legacy preservation.',
  )

  // Administrative cutover and managed enforcement in a disposable database.
  const c = await create('Profile C')
  db.prepare("UPDATE social_accounts SET status='connected',automation_paused=0 WHERE id=?").run(
    c.id,
  )
  db.prepare(
    'UPDATE organization_settings SET auto_publish=1,auto_advance=1,execution_interval_minutes=0 WHERE organization_id=?',
  ).run(owner.org)
  const beforeActivation = await api(base)
  const configuredC = await patch({
    expectedRevision: beforeActivation.revision,
    enabled: true,
    profiles: [{ accountId: c.id, mode: 'supervised' }],
  })
  const created = await api('/vehicles', {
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
      description: 'Veículo de teste central supervisionado com dados reais de fixture.',
      status: 'Pronto',
    }),
  })
  await api('/vehicles/' + created.id + '/images', {
    method: 'POST',
    body: JSON.stringify({
      name: 'foto.jpg',
      mimeType: 'image/jpeg',
      dataBase64: jpegBase64('central-guard-fixture'),
    }),
  })
  const photo = await api('/vehicles/' + created.id + '/photos/curation')
  await api('/vehicles/' + created.id + '/photos/selection', {
    method: 'POST',
    body: JSON.stringify({
      photoIds: photo.recommendation,
      fingerprint: photo.fingerprint,
    }),
  })
  const job = Number(
    db
      .prepare(
        "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(?,?,?,'pending')",
      )
      .run(owner.org, created.id, c.id).lastInsertRowid,
  )
  assert.deepEqual(centralReservationGuard(db, owner.org, c.id, job, undefined), {
    managed: false,
    allowed: true,
  })
  assert.equal(
    centralReservationGuard(db, owner.org, c.id, job, {
      protocol: 2,
      revision: configuredC.revision,
    }).reason,
    'managed_policy_unavailable',
  )
  const activate = (body, client = api) =>
    client(base + '/activate', { method: 'POST', body: JSON.stringify(body) })
  const activation = { expectedRevision: configuredC.revision, confirm: 'activate_managed_stopped' }
  const presence = (protocol, receivedRevision) =>
    api('/extension/presence', {
      method: 'POST',
      body: JSON.stringify({
        accountId: c.id,
        autoRun: false,
        autonomySync: {
          protocol,
          instanceId: 'managed_fixture_01',
          receivedRevision,
          localPause: 'none',
        },
      }),
    })
  await expectStatus(activate(activation, anon), 401)
  await expectStatus(activate(activation, seller), 403)
  await expectStatus(activate({ ...activation, confirm: 'yes' }), 400)
  await expectStatus(activate({ ...activation, enabled: true }), 400)
  await expectStatus(
    activate({ ...activation, expectedRevision: activation.expectedRevision - 1 }),
    409,
  )
  await expectStatus(activate(activation), 409)
  assert((await api(base)).activationReadiness.blockers.includes('legacy_automation_enabled'))
  db.prepare(
    'UPDATE organization_settings SET auto_publish=0,autopilot_enabled=0 WHERE organization_id=?',
  ).run(owner.org)
  await presence(1, configuredC.revision)
  assert((await api(base)).activationReadiness.blockers.includes('compatible_extension_required'))
  await expectStatus(activate(activation), 409)
  await presence(2, configuredC.revision)
  assert((await api(base)).activationReadiness.blockers.includes('compatible_extension_required'))
  await expectStatus(activate(activation), 409)
  await presence(3, configuredC.revision - 1)
  await expectStatus(activate(activation), 409)
  await presence(3, configuredC.revision)
  assert.equal((await api(base)).activationReadiness.ready, true)
  db.prepare("UPDATE publication_jobs SET status='filling' WHERE id=?").run(job)
  await expectStatus(activate(activation), 409)
  db.prepare(
    "UPDATE publication_jobs SET status='pending',lease_expires_at=datetime('now','+2 minutes') WHERE id=?",
  ).run(job)
  await expectStatus(activate(activation), 409)
  db.prepare('UPDATE publication_jobs SET lease_expires_at=NULL WHERE id=?').run(job)
  const preCutover = snapshot()
  const cutover = await activate(activation)
  assert.equal(cutover.enforcement, 'managed_guard')
  assert.equal(cutover.revision, configuredC.revision + 1)
  assert.equal(cutover.enabled, false)
  assert(cutover.profiles.every((p) => !p.desiredAutomaticConsumption))
  assert.equal(cutover.profiles.find((p) => p.accountId === c.id).desiredMode, 'supervised')
  assert.deepEqual(
    snapshot(),
    preCutover,
    'Cutover must preserve settings, pauses and all existing jobs',
  )
  assert.equal(
    db.prepare('SELECT central_managed FROM autonomy_policies WHERE organization_id=?').get(other)
      .central_managed,
    0,
  )
  assert.deepEqual((await api(base + '/audit')).events[0].changes, [
    { kind: 'management_activated', before: 'staged_only', after: 'managed_guard' },
  ])
  await expectStatus(activate({ ...activation, expectedRevision: cutover.revision }), 409)
  assert.equal(
    centralReservationGuard(db, owner.org, c.id, job, { protocol: 2, revision: cutover.revision })
      .reason,
    'central_disabled',
  )
  let managed = await patch({ expectedRevision: cutover.revision, enabled: true })
  assert.equal(managed.revision, cutover.revision + 1)
  // The publication fence must remain effective even if legacy settings are later enabled.
  db.prepare('UPDATE organization_settings SET auto_publish=1 WHERE organization_id=?').run(
    owner.org,
  )
  assert.throws(
    () =>
      db
        .prepare('UPDATE autonomy_policies SET central_managed=0 WHERE organization_id=?')
        .run(owner.org),
    /cannot fall back/,
  )
  // Application is an authenticated, recent client report, distinct from receipt.
  const instanceId = 'managed_fixture_01'
  const reportApplication = (client = api, overrides = {}) =>
    client('/extension/presence', {
      method: 'POST',
      body: JSON.stringify({
        accountId: c.id,
        autoRun: true,
        autonomySync: {
          protocol: 2,
          instanceId,
          receivedRevision: managed.revision,
          localPause: 'none',
        },
        autonomyApplication: { instanceId, revision: managed.revision, running: true },
        ...overrides,
      }),
    })
  const currentProfile = async () => (await api(base)).profiles.find((p) => p.accountId === c.id)
  await reportApplication()
  assert.equal((await currentProfile()).acknowledgedRevision, managed.revision)
  assert.equal((await currentProfile()).application.running, true)
  assert.equal((await currentProfile()).synchronization.applied, true)
  assert(!Object.hasOwn((await currentProfile()).application, 'sessionId'))
  assert(!Object.hasOwn((await currentProfile()).application, 'instanceId'))
  await reportApplication(api, {
    autonomyApplication: {
      instanceId: 'different_instance_01',
      revision: managed.revision,
      running: true,
    },
  })
  assert.equal((await currentProfile()).application, null)
  await reportApplication(api, { autoRun: false })
  assert.equal((await currentProfile()).application, null)
  await reportApplication(api, {
    autonomySync: {
      protocol: 2,
      instanceId,
      receivedRevision: managed.revision - 1,
      localPause: 'none',
    },
  })
  assert.equal((await currentProfile()).application, null)
  await expectStatus(reportApplication(seller), 403)
  const secondLogin = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const secondClient = createApiClient(server.base, secondLogin.token)
  await reportApplication(secondClient)
  assert.equal((await currentProfile()).application.running, true)
  await secondClient('/auth/logout', { method: 'POST' })
  assert.equal((await currentProfile()).application, null)
  await reportApplication()
  db.prepare('UPDATE social_accounts SET automation_paused=1 WHERE id=?').run(c.id)
  assert.equal((await currentProfile()).application, null)
  db.prepare('UPDATE social_accounts SET automation_paused=0 WHERE id=?').run(c.id)
  await reportApplication(api, { autonomyApplication: undefined })
  assert.equal((await currentProfile()).application, null)
  console.log(
    'OK: scoped application report, stale/foreign instance rejection, revoked session, server pause and legacy invalidation.',
  )
  // Remote release requires an explicit, fresh, exact voluntary generation.
  const pauseId = 'voluntary_pause_001'
  const reportPause = (revision, code = 'operator_pause', id = pauseId, client = api) =>
    reportApplication(client, {
      autoRun: false,
      autonomyApplication: undefined,
      autonomySync: { protocol: 2, instanceId, receivedRevision: revision, localPause: code },
      autonomyPause: { instanceId, pauseId: id, revision },
    })
  const resume = (body, client = api) =>
    client(base + '/resume', { method: 'POST', body: JSON.stringify(body) })
  const requestRelease = (revision, id = pauseId) => ({
    expectedRevision: revision,
    confirm: 'release_voluntary_pauses',
    profiles: [{ accountId: c.id, pauseId: id }],
  })
  await reportPause(managed.revision, 'emergency_pause')
  assert.equal((await currentProfile()).pauseRelease.eligible, false)
  await expectStatus(resume(requestRelease(managed.revision)), 409)
  await reportPause(managed.revision)
  assert.equal((await currentProfile()).pauseRelease.eligible, true)
  await expectStatus(resume(requestRelease(managed.revision), seller), 403)
  await expectStatus(resume(requestRelease(managed.revision - 1)), 409)
  await expectStatus(resume(requestRelease(managed.revision, 'different_pause_001')), 409)
  await expectStatus(
    resume({
      ...requestRelease(managed.revision),
      profiles: [...requestRelease(managed.revision).profiles, { accountId: foreign, pauseId }],
    }),
    409,
  )
  assert.equal((await api(base)).revision, managed.revision)
  db.prepare("UPDATE publication_jobs SET status='awaiting_confirmation' WHERE id=?").run(job)
  await expectStatus(resume(requestRelease(managed.revision)), 409)
  db.prepare("UPDATE publication_jobs SET status='pending' WHERE id=?").run(job)
  const releaseSnapshot = snapshot()
  const oldRevision = managed.revision
  managed = await resume(requestRelease(oldRevision))
  assert.equal(managed.revision, oldRevision + 1)
  assert.equal(managed.profiles.find((p) => p.accountId === c.id).pauseRelease.pending, true)
  assert.deepEqual(snapshot(), releaseSnapshot)
  assert.deepEqual((await api(base + '/audit')).events[0].changes, [
    { kind: 'voluntary_pause_release_requested', accountId: c.id },
  ])
  assert.equal((await reportPause(oldRevision)).autonomyRelease, undefined)
  const delivery = await reportPause(managed.revision)
  assert.equal(delivery.autonomyRelease.pauseId, pauseId)
  assert.equal(delivery.autonomyRelease.instanceId, instanceId)
  assert.equal(delivery.autonomyRelease.revision, managed.revision)
  assert.equal((await reportPause(managed.revision)).autonomyRelease, undefined)
  // A changed pause generation cannot receive the previous command.
  managed = await resume(requestRelease(managed.revision))
  assert.equal(
    (await reportPause(managed.revision, 'operator_pause', 'different_pause_001')).autonomyRelease,
    undefined,
  )
  assert.equal((await reportPause(managed.revision)).autonomyRelease, undefined)
  // Revoking the requesting administrator's session cancels an undelivered command.
  const thirdLogin = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const thirdClient = createApiClient(server.base, thirdLogin.token)
  managed = await resume(requestRelease(managed.revision), thirdClient)
  await thirdClient('/auth/logout', { method: 'POST' })
  assert.equal((await reportPause(managed.revision)).autonomyRelease, undefined)
  console.log(
    'OK: voluntary release generation, admin and session scope, atomic batch, revision, one-shot delivery and safety pause preservation.',
  )
  const oldProof = { protocol: 2, revision: managed.revision }
  const prepare = (centralAuthorization) =>
    api('/extension/jobs/' + job + '/prepare', {
      method: 'POST',
      body: JSON.stringify({
        accountId: c.id,
        instanceId: 'managed_fixture_01',
        tabId: 101,
        document: '/marketplace/create/vehicle',
        centralAuthorization,
      }),
    })
  const blocked = (promise, reason) =>
    assert.rejects(promise, (e) => e.status === 409 && e.body.centralBlock === reason)
  await blocked(prepare(undefined), 'protocol_required')
  await blocked(prepare(oldProof), 'protocol_upgrade_required')
  await blocked(
    prepare({
      protocol: 3,
      revision: managed.revision - 1,
      commandUid: 'missing_command_0001',
      reservationToken: '0'.repeat(48),
    }),
    'command_invalid',
  )
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(job).status,
    'pending',
  )
  const reviewVehicle = Number(
    db
      .prepare(
        "INSERT INTO vehicles(organization_id,year,make,model) VALUES(?,2023,'Toyota','Yaris')",
      )
      .run(owner.org).lastInsertRowid,
  )
  const review = Number(
    db
      .prepare(
        "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(?,?,?,'awaiting_confirmation')",
      )
      .run(owner.org, reviewVehicle, c.id).lastInsertRowid,
  )
  const blockedPoll = await api('/extension/commands/poll', {
    method: 'POST',
    body: JSON.stringify({
      accountId: c.id,
      instanceId: 'managed_fixture_01',
      protocol: 3,
      receivedRevision: managed.revision,
      localPause: 'none',
      autoRun: true,
    }),
  })
  assert.equal(blockedPoll.decision, 'blocked_unresolved_work')
  assert.equal(blockedPoll.command, null)
  db.prepare('DELETE FROM publication_jobs WHERE id=?').run(review)
  const queue = await api('/extension/queue?accountId=' + c.id)
  assert.equal(queue.centralPolicy.enforcement, 'managed_guard')
  assert.equal(queue.automation.autoPublish, false)
  assert.equal(queue.automation.autonomousMode, false)
  const polled = await api('/extension/commands/poll', {
    method: 'POST',
    body: JSON.stringify({
      accountId: c.id,
      instanceId: 'managed_fixture_01',
      protocol: 3,
      receivedRevision: managed.revision,
      localPause: 'none',
      autoRun: true,
    }),
  })
  assert.equal(polled.decision, 'dispatched')
  assert.equal(polled.command.jobId, job)
  assert.equal(polled.command.mode, 'supervised')
  assert.equal(polled.command.autoPublish, false)
  const proof = {
    protocol: 3,
    revision: polled.command.policyRevision,
    commandUid: polled.command.commandUid,
    reservationToken: polled.command.reservationToken,
  }
  assert.equal(centralReservationGuard(db, owner.org, b.id, job, proof).reason, 'command_invalid')
  const prepared = await prepare(proof)
  assert.equal(prepared.automation.autoPublish, false)
  assert.deepEqual(prepared.centralReservation, {
    protocol: 3,
    commandUid: polled.command.commandUid,
    revision: managed.revision,
    mode: 'supervised',
    autoPublish: false,
    commandPurpose: 'publish',
    triggerSource: 'orchestrator',
  })
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(job).status,
    'filling',
  )
  const body = {
    leaseToken: prepared.leaseToken,
    tabId: prepared.tabId,
    document: prepared.document,
    documentId: prepared.documentId,
    commandUid: polled.command.commandUid,
    instanceId: 'managed_fixture_01',
    policyRevision: managed.revision,
  }
  for (const action of ['publish-check', 'publish-started']) {
    await blocked(
      api('/extension/jobs/' + job + '/' + action, { method: 'POST', body: JSON.stringify(body) }),
      'supervised_only',
    )
  }
  const paused = await patch({ expectedRevision: managed.revision, enabled: false })
  assert.equal(paused.enforcement, 'managed_guard')
  assert.equal((await currentProfile()).acknowledgedRevision, null)
  await blocked(prepare(proof), 'central_disabled')
  assert.equal(
    db.prepare('SELECT publish_attempt_at FROM publication_jobs WHERE id=?').get(job)
      .publish_attempt_at,
    null,
  )
  assert.equal(
    db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(job).status,
    'filling',
  )
  console.log(
    'OK: managed reservation guard, protocol 3 command dispatch, no legacy fallback, stale revision, unresolved work, supervised payload and publication fencing.',
  )
} finally {
  db.close()
  await server.close()
}
