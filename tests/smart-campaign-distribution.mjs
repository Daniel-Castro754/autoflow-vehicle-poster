import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient, pickFreePort } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import {
  DEFAULT_CAMPAIGN_WEIGHTS,
  distributeGroupsForCampaignJobs,
  getCampaignSettings,
  rankGroupsForOrganization,
  reconcileCampaignReservations,
  reserveCampaignGroupsForJobInTx,
  saveCampaignSettings,
} from '../server/services/campaign-distribution.ts'
import { expireStaleExecutionCommands } from '../server/services/central-orchestrator.ts'
import {
  hasUnmeteredImmediateCampaignJob,
  centralProfileEligibleForRouting,
} from '../server/services/autonomy-guard.ts'

async function spawnServerOnDataDir(dataDir) {
  const port = await pickFreePort()
  const base = `http://127.0.0.1:${port}/api`
  const child = spawn(process.execPath, ['server/server.ts'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      AUTH_SECRET: 'audit-test-secret-at-least-32-characters',
      INITIAL_ADMIN_EMAIL: 'audit@test.local',
      INITIAL_ADMIN_PASSWORD: 'audit-test-password',
      GOOGLE_CLIENT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (c) => (output += c))
  child.stderr.on('data', (c) => (output += c))
  const close = async () => {
    if (child.exitCode === null && !child.killed) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Restarted server exited: ${output}`)
    try {
      if ((await fetch(base + '/health')).ok) return { base, child, close }
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  await close()
  throw new Error(`Restarted server did not start: ${output}`)
}

const server = await startTestServer()
let db = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
registerSqliteFunctions(db)
const expectStatus = (promise, status) => assert.rejects(promise, (e) => e.status === status)

let restartedServer = null

try {
  const anon = createApiClient(server.base, '')
  const login = await anon('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  let api = createApiClient(server.base, login.token)
  const owner = db
    .prepare('SELECT id,organization_id org FROM users WHERE email=?')
    .get(server.email)

  // Enable fill_groups, auto_advance, zero operational interval for deterministic test pacing,
  // and set default location to Criciúma - SC (PR #241 compatibility).
  db.prepare(
    `UPDATE organization_settings
     SET default_location='Criciúma - SC',autopilot_enabled=0,auto_publish=0,
         auto_advance=1,fill_groups=1,execution_interval_minutes=0,daily_limit=30
     WHERE organization_id=?`,
  ).run(owner.org)

  // Delete seeded demo vehicles so inventory tests are 100% deterministic.
  db.prepare('DELETE FROM vehicles WHERE organization_id=?').run(owner.org)

  const createAccount = (name) =>
    api('/social-accounts', {
      method: 'POST',
      body: JSON.stringify({ userId: owner.id, label: name, browserProfile: name }),
    })

  const p1 = await createAccount('Perfil Alfa')
  const p2 = await createAccount('Perfil Beta')
  const p3 = await createAccount('Perfil Gama')
  const profiles = [p1, p2, p3]

  for (const acc of profiles) {
    db.prepare(
      "UPDATE social_accounts SET status='connected',automation_paused=0,last_seen_at=CURRENT_TIMESTAMP WHERE id=?",
    ).run(acc.id)
  }

  // Register protocol-3 extension presence on all 3 profiles, enable central management in FULL mode!
  const instances = {
    [p1.id]: 'inst_campaign_alfa_0001',
    [p2.id]: 'inst_campaign_beta_0002',
    [p3.id]: 'inst_campaign_gama_0003',
  }

  // Configure initial central autonomy policy & set all 3 profiles to FULL mode.
  const initialPol = await api('/operations/autonomy')
  let rev = initialPol.revision
  for (const acc of profiles) {
    await api('/extension/commands/poll', {
      method: 'POST',
      body: JSON.stringify({
        accountId: acc.id,
        instanceId: instances[acc.id],
        protocol: 3,
        receivedRevision: rev,
        localPause: 'none',
        autoRun: true,
        facebookSession: { ready: true, reason: '' },
      }),
    })
  }
  const cutover = await api('/operations/autonomy/activate', {
    method: 'POST',
    body: JSON.stringify({
      expectedRevision: rev,
      confirm: 'activate_managed_stopped',
    }),
  })
  const fullPolicy = await api('/operations/autonomy', {
    method: 'PATCH',
    body: JSON.stringify({
      expectedRevision: cutover.revision,
      enabled: true,
      profiles: profiles.map((acc) => ({ accountId: acc.id, mode: 'full' })),
    }),
  })
  rev = fullPolicy.revision

  // Helper to poll, ack, start, and bind a command for a profile (Protocol 3 subordinate executor).
  async function syncAndPoll(accountId, client = api, revision = rev) {
    return client('/extension/commands/poll', {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        instanceId: instances[accountId],
        protocol: 3,
        receivedRevision: revision,
        localPause: 'none',
        autoRun: true,
        facebookSession: { ready: true, reason: '' },
      }),
    })
  }

  async function startPolledCommand(accountId, cmd, tabId, docId, client = api) {
    await client(`/extension/commands/${cmd.commandUid}/ack`, {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        instanceId: instances[accountId],
        status: 'accepted',
      }),
    })
    const started = await client(`/extension/commands/${cmd.commandUid}/start`, {
      method: 'POST',
      body: JSON.stringify({
        accountId,
        instanceId: instances[accountId],
        tabId,
        document: '/marketplace/create/vehicle',
        reservationToken: cmd.reservationToken,
        policyRevision: cmd.policyRevision,
      }),
    })
    await client(`/extension/jobs/${started.jobId}/bind-document`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId,
        document: '/marketplace/create/vehicle',
        documentId: docId,
        commandUid: cmd.commandUid,
        instanceId: instances[accountId],
        policyRevision: cmd.policyRevision,
      }),
    })
    return { ...started, documentId: docId, tabId, commandUid: cmd.commandUid }
  }

  // Helper to create ready vehicles with unique photo bytes (avoids cross-vehicle shared-photo check).
  async function createReadyVehicle(model, price, seedByte, client = api) {
    const v = await client('/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        year: 2024,
        make: 'Toyota',
        model,
        trim: 'XEi',
        price,
        km: 18000,
        vehicleType: 'Carro/picape',
        location: 'Criciúma - SC',
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'Sedã',
        exteriorColor: 'Prateado',
        interiorColor: 'Preto',
        condition: 'Excelente',
        description: `Veículo 2024 Toyota ${model} revisado em Criciúma - SC.`,
      }),
    })
    await client(`/vehicles/${v.id}/images`, {
      method: 'POST',
      body: JSON.stringify({
        name: `foto-${seedByte}.jpg`,
        mimeType: 'image/jpeg',
        dataBase64: jpegBase64(`smart-campaign-photo-${seedByte}`),
      }),
    })
    const curation = await client(`/vehicles/${v.id}/photos/curation`)
    await client(`/vehicles/${v.id}/photos/selection`, {
      method: 'POST',
      body: JSON.stringify({
        photoIds: curation.recommendation,
        fingerprint: curation.fingerprint,
      }),
    })
    return v
  }

  // ---------------------------------------------------------------------------
  // SCENARIO 14A (PR #240 compatibility) + SCENARIOS 5 & 7 (Restricted + Unknown Members)
  // Ingest Stage 2 group telemetry across profiles via PR #240 endpoint and verify ranking!
  // ---------------------------------------------------------------------------
  const sharedGroupsTelemetry = [
    {
      name: 'Carros Criciúma SC',
      url: 'https://www.facebook.com/groups/carros-criciuma-sc',
      memberCountRaw: '24,5 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Feirão Veículos Sul SC',
      url: 'https://www.facebook.com/groups/feirao-veiculos-sul-sc',
      memberCountRaw: '18,2 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Seminovos Santa Catarina',
      url: 'https://www.facebook.com/groups/seminovos-sc',
      memberCountRaw: '12,0 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Autos Região Carbonífera',
      url: 'https://www.facebook.com/groups/autos-carbonifera',
      memberCountRaw: '9,4 mil membros',
      availabilityStatus: 'available',
      privacy: 'Privado',
    },
    {
      name: 'Repasse Carros Criciúma',
      url: 'https://www.facebook.com/groups/repasse-criciuma',
      memberCountRaw: '6,8 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Classificados Gerais Sul',
      url: 'https://www.facebook.com/groups/classificados-sul',
      memberCountRaw: '5,1 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Bazar Criciúma',
      url: 'https://www.facebook.com/groups/bazar-criciuma',
      memberCountRaw: '3,2 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Compra e Venda SC',
      url: 'https://www.facebook.com/groups/compra-venda-sc',
      memberCountRaw: '2,4 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    {
      name: 'Motos e Carros SC',
      url: 'https://www.facebook.com/groups/motos-carros-sc',
      memberCountRaw: '1,6 mil membros',
      availabilityStatus: 'available',
      privacy: 'Público',
    },
    // Group with UNKNOWN member count (never coerced to 0!)
    {
      name: 'Clube Seminovos Criciúma Sem Contagem',
      url: 'https://www.facebook.com/groups/clube-sem-contagem',
      memberCountRaw: '',
      availabilityStatus: 'available',
      privacy: 'Privado',
    },
  ]

  // All 3 profiles participate in the 10 shared groups above.
  for (const acc of profiles) {
    const ingest = await api('/extension/groups/telemetry', {
      method: 'POST',
      body: JSON.stringify({
        accountId: acc.id,
        groups: sharedGroupsTelemetry,
      }),
    })
    assert.equal(ingest.ok, true)
  }

  // Group restricted specifically on P2 and P3 (ONLY available on P1!), plus globally unavailable group!
  await api('/extension/groups/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      accountId: p1.id,
      groups: [
        {
          name: 'VIP Carros Exclusivo Alfa',
          url: 'https://www.facebook.com/groups/vip-alfa',
          memberCountRaw: '30,0 mil membros',
          availabilityStatus: 'available',
        },
        {
          name: 'Grupo Bloqueado Global',
          url: 'https://www.facebook.com/groups/bloqueado-global',
          memberCountRaw: '40,0 mil membros',
          availabilityStatus: 'unavailable',
        },
      ],
    }),
  })
  await api('/extension/groups/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      accountId: p2.id,
      groups: [
        {
          name: 'VIP Carros Exclusivo Alfa',
          url: 'https://www.facebook.com/groups/vip-alfa',
          memberCountRaw: '30,0 mil membros',
          availabilityStatus: 'restricted',
        },
        {
          name: 'Grupo Bloqueado Global',
          url: 'https://www.facebook.com/groups/bloqueado-global',
          memberCountRaw: '40,0 mil membros',
          availabilityStatus: 'unavailable',
        },
      ],
    }),
  })
  db.prepare(
    "UPDATE marketplace_groups SET availability_status='unavailable' WHERE organization_id=? AND group_key='bloqueado-global'",
  ).run(owner.org)

  // Activate the authorized groups via PR #240 metadata route (PR #240 safely discovers new groups with active=0 until admin authorizes them!).
  const discoveredGroups = db
    .prepare('SELECT id,group_key groupKey FROM marketplace_groups WHERE organization_id=?')
    .all(owner.org)
  for (const g of discoveredGroups) {
    await api(`/groups/${g.id}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify({ active: true }),
    })
  }

  // Validate configurable weights (reject bad sum, accept valid sum = 100, verify default 60/20/10/10).
  const defaultSettings = getCampaignSettings(db, owner.org)
  assert.deepEqual(defaultSettings.weights, DEFAULT_CAMPAIGN_WEIGHTS)
  await expectStatus(
    api('/campaigns/settings', {
      method: 'PATCH',
      body: JSON.stringify({ weights: { members: 70, relevance: 20, history: 10, freshness: 10 } }),
    }),
    400,
  )
  saveCampaignSettings(db, owner.org, owner.id, {
    defaultStrategy: 'balanced_rotation',
    maxGroupsPerJob: 3,
    weights: { members: 60, relevance: 20, history: 10, freshness: 10 },
  })

  // Validate ranking rules: unknown members stay null (NOT 0), restricted/unavailable excluded!
  const ranked = rankGroupsForOrganization(db, owner.org, { accountIds: [p1.id, p2.id, p3.id] })
  const unknownGroup = ranked.find((g) => g.groupKey === 'clube-sem-contagem')
  assert.ok(unknownGroup, 'Unknown-member group must be present in ranking')
  assert.equal(unknownGroup.memberCount, null, 'Unknown member count must be null, NEVER 0')
  assert.equal(unknownGroup.memberCountKnown, false)
  assert.equal(
    unknownGroup.scoreMembers,
    35,
    'Unknown member count must get neutral midpoint, not 0',
  )
  assert.ok(
    unknownGroup.score > 35,
    'Automotive/regional relevance & freshness must boost unknown group',
  )

  const globalBlocked = ranked.find((g) => g.groupKey === 'bloqueado-global')
  assert.deepEqual(
    globalBlocked?.eligibleAccountIds,
    [],
    'Globally unavailable group must be excluded from all profiles',
  )

  const vipAlfa = ranked.find((g) => g.groupKey === 'vip-alfa')
  assert.deepEqual(
    vipAlfa?.eligibleAccountIds,
    [p1.id],
    'Group restricted on P2 and absent from P3 telemetry must be eligible ONLY for P1',
  )
  console.log(
    '✓ Cenários 5, 7 e 14 (PR #240): ranking 60/20/10/10, membros desconhecidos como null e exclusão de grupos restritos/indisponíveis.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 1: Two available vehicles × three profiles + SCENARIO 9 (Idempotent repeated click)
  // ---------------------------------------------------------------------------
  const v1 = await createReadyVehicle('Corolla', 129000, 101)
  const v2 = await createReadyVehicle('Yaris', 94000, 102)
  // Add a 3rd vehicle that is NOT ready (missing photos) to confirm only eligible vehicles get jobs!
  const vIncomplete = await api('/vehicles', {
    method: 'POST',
    body: JSON.stringify({
      year: 2023,
      make: 'Fiat',
      model: 'Argo',
      trim: 'Drive',
      price: 75000,
      km: 25000,
      vehicleType: 'Carro/picape',
      location: 'Criciúma - SC',
      transmission: 'Manual',
      fuelType: 'Flex',
      bodyType: 'Hatch',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      condition: 'Bom',
      description: 'Sem fotos ainda.',
    }),
  })
  assert.ok(vIncomplete.id)

  // Preview first (read-only check, must not write jobs).
  const previewRes = await api(
    `/campaigns/preview?accountIds=${p1.id},${p2.id},${p3.id}&strategy=balanced_rotation&maxGroupsPerJob=3`,
  )
  assert.equal(
    previewRes.preview.jobsToCreate,
    6,
    '2 ready vehicles × 3 profiles = 6 eligible jobs',
  )
  assert.equal(previewRes.preview.jobsSkipped, 3, '1 incomplete vehicle × 3 profiles = 3 skipped')
  assert.equal(previewRes.preview.blockCounts.vehicle_not_ready, 3)

  // Launch immediate campaign with explicit idempotency key!
  const launchPayload = {
    name: 'Campanha Teste Rodada 1',
    accountIds: [p1.id, p2.id, p3.id],
    strategy: 'balanced_rotation',
    maxGroupsPerJob: 3,
    idempotencyKey: 'camp_test_click_001',
    triggerSource: 'immediate_publish',
  }
  db.prepare(
    'UPDATE organization_settings SET daily_limit=1,execution_interval_minutes=25 WHERE organization_id=?',
  ).run(owner.org)
  db.prepare(
    'UPDATE autonomy_policies SET enabled=0,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?',
  ).run(owner.org)
  const stoppedPolicy = db
    .prepare('SELECT revision FROM autonomy_policies WHERE organization_id=?')
    .get(owner.org)
  const limitedPreview = await api(
    `/campaigns/preview?accountIds=${p1.id},${p2.id},${p3.id}&strategy=balanced_rotation&maxGroupsPerJob=3&triggerSource=campaign_center`,
  )
  assert.equal(
    limitedPreview.preview.jobsToCreate,
    0,
    'other campaign triggers retain central authorization',
  )
  assert.equal(limitedPreview.preview.blockCounts.central_disabled, 6)
  const immediatePreview = await api(
    `/campaigns/preview?accountIds=${p1.id},${p2.id},${p3.id}&strategy=balanced_rotation&maxGroupsPerJob=3&triggerSource=immediate_publish`,
  )
  assert.equal(
    immediatePreview.preview.jobsToCreate,
    6,
    'immediate launch bypasses central and profile capacity limits',
  )
  assert.equal(immediatePreview.preview.blockCounts.central_disabled, undefined)
  const camp1Res = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify(launchPayload),
  })
  assert.equal(camp1Res.ok, true)
  assert.equal(camp1Res.idempotent, false)
  const camp1 = camp1Res.campaign
  assert.equal(camp1.roundNumber, 1)
  assert.equal(camp1.jobsCreated, 6)
  assert.equal(camp1.jobsSkipped, 3)
  assert.ok(camp1.grossMembersDisclaimer.includes('Não representa alcance real'))
  const campaignAuthorization = db
    .prepare('SELECT unmetered_immediate unmeteredImmediate FROM campaigns WHERE id=?')
    .get(camp1.id)
  assert.equal(campaignAuthorization.unmeteredImmediate, 1)
  assert.equal(hasUnmeteredImmediateCampaignJob(db, owner.org, p1.id), true)
  assert.equal(centralProfileEligibleForRouting(db, owner.org, p1.id).eligible, true)
  const immediateDispatch = await api('/extension/commands/poll', {
    method: 'POST',
    body: JSON.stringify({
      accountId: p1.id,
      instanceId: instances[p1.id],
      protocol: 3,
      receivedRevision: stoppedPolicy.revision,
      localPause: 'none',
      autoRun: true,
      facebookSession: { ready: true, reason: '' },
      autonomyApplication: {
        instanceId: instances[p1.id],
        revision: stoppedPolicy.revision,
        running: false,
      },
    }),
  })
  assert.ok(
    immediateDispatch.command,
    `authorized immediate campaign dispatches with central authorization off: ${JSON.stringify(immediateDispatch)}`,
  )
  assert.equal(immediateDispatch.command.immediateCampaignOverride, true)
  db.prepare(
    "UPDATE central_execution_commands SET delivery_state='expired' WHERE command_uid=?",
  ).run(immediateDispatch.command.commandUid)
  db.prepare(
    'UPDATE autonomy_policies SET enabled=1,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE organization_id=?',
  ).run(owner.org)
  rev = db
    .prepare('SELECT revision FROM autonomy_policies WHERE organization_id=?')
    .get(owner.org).revision
  db.prepare(
    'UPDATE organization_settings SET daily_limit=30,execution_interval_minutes=0 WHERE organization_id=?',
  ).run(owner.org)

  // Repeated click #1: SAME idempotencyKey -> MUST return exact same campaign idempotently!
  const dupClick1 = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify(launchPayload),
  })
  assert.equal(dupClick1.idempotent, true)
  assert.equal(dupClick1.campaign.id, camp1.id)

  // Repeated click #2: DIFFERENT idempotencyKey while jobs are already immediate -> STILL idempotent, 0 new jobs!
  const dupClick2 = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify({ ...launchPayload, idempotencyKey: 'camp_test_click_002' }),
  })
  assert.equal(dupClick2.idempotent, true)
  assert.equal(dupClick2.campaign.id, camp1.id)

  const totalJobsCount = db
    .prepare('SELECT COUNT(*) n FROM publication_jobs WHERE organization_id=?')
    .get(owner.org).n
  assert.equal(totalJobsCount, 6, 'Repeated clicks must never duplicate publication jobs')

  // Verify wave 0 (first job of each profile) has ZERO overlapping groups across the 3 profiles!
  const wave0Jobs = [p1.id, p2.id, p3.id].map((accId) =>
    camp1.jobs.find((j) => j.accountId === accId && j.vehicleId === v1.id),
  )
  const wave0GroupSets = wave0Jobs.map((j) => new Set(j.groups.map((g) => g.groupId)))
  for (let i = 0; i < wave0GroupSets.length; i++) {
    assert.equal(wave0GroupSets[i].size, 3, `Profile ${i + 1} wave 0 must have 3 assigned groups`)
    for (let j = i + 1; j < wave0GroupSets.length; j++) {
      const overlap = [...wave0GroupSets[i]].filter((gid) => wave0GroupSets[j].has(gid))
      assert.deepEqual(
        overlap,
        [],
        'Simultaneous wave-0 profiles must receive disjoint shared groups (zero overlap)',
      )
    }
  }
  // Confirm P2 and P3 did NOT receive VIP Alfa or Bloqueado Global!
  for (const job of camp1.jobs.filter((j) => j.accountId === p2.id || j.accountId === p3.id)) {
    assert.ok(!job.groups.some((g) => g.groupKey === 'vip-alfa'))
    assert.ok(!job.groups.some((g) => g.groupKey === 'bloqueado-global'))
  }
  console.log(
    '✓ Cenários 1, 4 e 9: 2 veículos × 3 perfis (6 trabalhos), grupos compartilhados sem sobreposição e idempotência de clique repetido.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 2 (Parallel concurrency across profiles) + SCENARIO 3 (Sequential per profile)
  // + SCENARIO 4 (Transactional SQLite unique group reservation lock)
  // + SCENARIO 12 (Profile 2 fails without interrupting P1 & P3)
  // ---------------------------------------------------------------------------
  const [poll1, poll2, poll3] = await Promise.all([
    syncAndPoll(p1.id),
    syncAndPoll(p2.id),
    syncAndPoll(p3.id),
  ])
  assert.equal(poll1.decision, 'dispatched')
  assert.equal(poll2.decision, 'dispatched')
  assert.equal(poll3.decision, 'dispatched')

  const [exec1, exec2, exec3] = await Promise.all([
    startPolledCommand(p1.id, poll1.command, 201, 'doc_p1_v1'),
    startPolledCommand(p2.id, poll2.command, 202, 'doc_p2_v1'),
    startPolledCommand(p3.id, poll3.command, 203, 'doc_p3_v1'),
  ])

  // All 3 executions are simultaneously active ('filling') with disjoint targetGroups!
  assert.equal(exec1.automation.targetGroups.length, 3)
  assert.equal(exec2.automation.targetGroups.length, 3)
  assert.equal(exec3.automation.targetGroups.length, 3)
  assert.equal(exec1.automation.autoPublish, true, 'Full autonomy mode must remain preserved')
  const activeReservations = db
    .prepare(
      "SELECT group_id groupId,social_account_id accountId,publication_job_id jobId FROM campaign_group_reservations WHERE organization_id=? AND status='active'",
    )
    .all(owner.org)
  assert.equal(
    activeReservations.length,
    9,
    'All 3 concurrent profiles hold 3 exclusive locks each = 9 active locks',
  )
  assert.equal(
    new Set(activeReservations.map((r) => r.groupId)).size,
    9,
    'Every active reservation must hold a distinct group_id (zero race collisions)',
  )

  // Directly prove SQLite partial UNIQUE index blocks a racing reservation on an already-locked group!
  assert.throws(
    () => {
      db.prepare(
        `INSERT INTO campaign_group_reservations
          (organization_id,group_id,group_key,campaign_id,publication_job_id,social_account_id,lease_token,status,expires_at)
         VALUES (?,?,?,?,?,?,?,'active',datetime('now','+120 seconds'))`,
      ).run(
        owner.org,
        activeReservations[0].groupId,
        'race-key',
        camp1.id,
        exec2.jobId,
        p2.id,
        'race-token',
      )
    },
    /UNIQUE constraint failed/,
    'SQLite partial unique index must enforce exclusive active group reservation',
  )

  // Sequential per profile check: P1 polling again while V1 is filling MUST NOT get V2!
  const p1BusyPoll = await syncAndPoll(p1.id)
  assert.equal(p1BusyPoll.command, null)
  assert.ok(
    ['execution_in_progress', 'blocked_instance_busy', 'blocked_unresolved_work'].includes(
      p1BusyPoll.decision,
    ),
    `Expected busy block for P1, got ${p1BusyPoll.decision}`,
  )

  // Heartbeat extends reservation expiry in lockstep.
  await api(`/extension/jobs/${exec1.jobId}/heartbeat`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: exec1.leaseToken,
      tabId: exec1.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec1.documentId,
      commandUid: exec1.commandUid,
      instanceId: instances[p1.id],
      policyRevision: poll1.command.policyRevision,
    }),
  })

  // SCENARIO 12: Profile 2 fails with non-retryable auth error -> releases P2 locks cleanly,
  // while P1 and P3 complete V1 normally!
  await api(`/extension/jobs/${exec2.jobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: exec2.leaseToken,
      tabId: exec2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec2.documentId,
      commandUid: exec2.commandUid,
      instanceId: instances[p2.id],
      error: 'Sessão do Facebook expirada',
      failureCode: 'facebook_auth_required',
    }),
  })
  const p2ActiveLocksAfterError = db
    .prepare(
      "SELECT COUNT(*) n FROM campaign_group_reservations WHERE organization_id=? AND publication_job_id=? AND status='active'",
    )
    .get(owner.org, exec2.jobId).n
  assert.equal(
    p2ActiveLocksAfterError,
    0,
    'Failed profile must release its active group reservations',
  )

  const confirmedGroupsReport = (execution) => ({
    selectedGroups: execution.automation.targetGroups,
    missingGroups: [],
    groupOutcomes: execution.automation.targetGroups.map((expected) => {
      const id = expected.match(/\/groups\/([^/?#]+)/)?.[1] || ''
      return {
        expected,
        expectedGroupId: id,
        observedGroupId: id,
        observedName: expected.split('|')[0].trim(),
        status: 'confirmed',
        identityMatched: true,
        availability: 'selected',
        permission: 'allowed',
      }
    }),
  })

  // Complete P1 V1 and P3 V1!
  for (const [accId, exec, itemNum] of [
    [p1.id, exec1, 550001],
    [p3.id, exec3, 550003],
  ]) {
    await api(`/extension/jobs/${exec.jobId}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: exec.leaseToken,
        tabId: exec.tabId,
        document: '/marketplace/create/vehicle',
        documentId: exec.documentId,
        commandUid: exec.commandUid,
        instanceId: instances[accId],
        policyRevision: rev,
      }),
    })
    const intent = {
      leaseToken: exec.leaseToken,
      tabId: exec.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec.documentId,
      commandUid: exec.commandUid,
      instanceId: instances[accId],
      policyRevision: rev,
    }
    await assert.rejects(
      api(`/extension/jobs/${exec.jobId}/publish-started`, {
        method: 'POST',
        body: JSON.stringify({
          ...intent,
          report: {
            selectedGroups: exec.automation.targetGroups,
            groupOutcomes: confirmedGroupsReport(exec).groupOutcomes.slice(1),
          },
        }),
      }),
      (error) => error.status === 409 && error.body.reason === 'authorized_groups_not_confirmed',
    )
    assert.equal(
      db
        .prepare('SELECT publish_attempt_at attempt FROM publication_jobs WHERE id=?')
        .get(exec.jobId).attempt,
      null,
    )
    await api(`/extension/jobs/${exec.jobId}/publish-started`, {
      method: 'POST',
      body: JSON.stringify({
        ...intent,
        report: confirmedGroupsReport(exec),
      }),
    })
    await api(`/extension/jobs/${exec.jobId}/fill-result`, {
      method: 'PATCH',
      body: JSON.stringify({
        leaseToken: exec.leaseToken,
        tabId: exec.tabId,
        document: '/marketplace/create/vehicle',
        documentId: exec.documentId,
        commandUid: exec.commandUid,
        instanceId: instances[accId],
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: true,
        publishAttempted: true,
        selectedGroups: exec.automation.targetGroups,
        resultUrl: `https://www.facebook.com/marketplace/item/${itemNum}/`,
      }),
    })
  }
  // Immediate campaigns bypass profile cooldowns until their own jobs finish.
  const p1CooldownPoll = await syncAndPoll(p1.id)
  assert.equal(p1CooldownPoll.decision, 'dispatched')
  db.prepare(
    'UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE organization_id=?',
  ).run(owner.org)

  // P1 & P3 automatically receive their NEXT sequential job (V2)!
  const poll1Next = p1CooldownPoll
  const poll3Next = await syncAndPoll(p3.id)
  assert.equal(poll1Next.decision, 'dispatched')
  assert.equal(poll3Next.decision, 'dispatched')
  const exec1V2 = await startPolledCommand(p1.id, poll1Next.command, 211, 'doc_p1_v2')
  const exec3V2 = await startPolledCommand(p3.id, poll3Next.command, 213, 'doc_p3_v2')

  // Complete P1 V2 normally!
  await api(`/extension/jobs/${exec1V2.jobId}/publish-check`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: exec1V2.leaseToken,
      tabId: exec1V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec1V2.documentId,
      commandUid: exec1V2.commandUid,
      instanceId: instances[p1.id],
      policyRevision: rev,
    }),
  })
  await api(`/extension/jobs/${exec1V2.jobId}/publish-started`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: exec1V2.leaseToken,
      tabId: exec1V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec1V2.documentId,
      commandUid: exec1V2.commandUid,
      instanceId: instances[p1.id],
      policyRevision: rev,
      report: confirmedGroupsReport(exec1V2),
    }),
  })
  await api(`/extension/jobs/${exec1V2.jobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: exec1V2.leaseToken,
      tabId: exec1V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec1V2.documentId,
      commandUid: exec1V2.commandUid,
      instanceId: instances[p1.id],
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      published: true,
      publishAttempted: true,
      selectedGroups: exec1V2.automation.targetGroups,
      resultUrl: 'https://www.facebook.com/marketplace/item/550011/',
    }),
  })
  console.log(
    '✓ Cenários 2, 3 e 12: concorrência paralela entre perfis, execução sequencial por perfil e isolamento de falha do Perfil Beta.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 13: Uncertain publication on P3 V2 -> fenced, evidence preserved, NEVER auto-retried!
  // ---------------------------------------------------------------------------
  await api(`/extension/jobs/${exec3V2.jobId}/publish-check`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: exec3V2.leaseToken,
      tabId: exec3V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec3V2.documentId,
      commandUid: exec3V2.commandUid,
      instanceId: instances[p3.id],
      policyRevision: rev,
    }),
  })
  await api(`/extension/jobs/${exec3V2.jobId}/publish-started`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: exec3V2.leaseToken,
      tabId: exec3V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec3V2.documentId,
      commandUid: exec3V2.commandUid,
      instanceId: instances[p3.id],
      policyRevision: rev,
      report: confirmedGroupsReport(exec3V2),
    }),
  })
  const uncertainRes = await api(`/extension/jobs/${exec3V2.jobId}/fill-result`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseToken: exec3V2.leaseToken,
      tabId: exec3V2.tabId,
      document: '/marketplace/create/vehicle',
      documentId: exec3V2.documentId,
      commandUid: exec3V2.commandUid,
      instanceId: instances[p3.id],
      error: 'Navegação perdida após clique em Postar',
      publishAttempted: true,
    }),
  })
  assert.equal(uncertainRes.status, 'awaiting_confirmation')
  assert.equal(uncertainRes.publishResultUnknown, true)

  const fencedLocks = db
    .prepare(
      'SELECT status FROM campaign_group_reservations WHERE organization_id=? AND publication_job_id=?',
    )
    .all(owner.org, exec3V2.jobId)
  assert.ok(fencedLocks.length > 0 && fencedLocks.every((r) => r.status === 'fenced'))

  // A new campaign preview MUST skip (v2, p3) with uncertain_or_review_on_profile (never auto-retry!).
  const previewAfterUncertain = await api(`/campaigns/preview?accountIds=${p3.id}`)
  const p3V2Item = previewAfterUncertain.preview.items.find(
    (i) => i.vehicleId === v2.id && i.accountId === p3.id,
  )
  assert.equal(p3V2Item.disposition, 'skipped')
  assert.equal(p3V2Item.blockReason, 'uncertain_or_review_on_profile')
  console.log(
    '✓ Cenário 13: publicação com resultado incerto cercada (fenced), evidência preservada e repetição automática bloqueada.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 11: Vehicle sold during execution!
  // Create V3, launch campaign on P1 & P2, start V3 on P1 while P2 is pending, mark V3 sold!
  // ---------------------------------------------------------------------------
  const v3 = await createReadyVehicle('Hilux', 239000, 103)
  db.prepare(
    'UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE organization_id=?',
  ).run(owner.org)
  // Resolve P2's earlier failed V2 pending job so P2 is clean for V3.
  db.prepare(
    "UPDATE publication_jobs SET status='canceled' WHERE organization_id=? AND social_account_id=? AND status IN ('pending','error')",
  ).run(owner.org, p2.id)

  const campSoldRes = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Campanha Teste Venda',
      accountIds: [p1.id, p2.id],
      vehicleIds: [v3.id],
      strategy: 'balanced_rotation',
      maxGroupsPerJob: 2,
      idempotencyKey: 'camp_test_sold_001',
    }),
  })
  assert.equal(campSoldRes.campaign.jobsCreated, 2)
  const pollP1V3 = await syncAndPoll(p1.id)
  assert.equal(pollP1V3.decision, 'dispatched')
  const execP1V3 = await startPolledCommand(p1.id, pollP1V3.command, 221, 'doc_p1_v3')
  const p2V3Job = campSoldRes.campaign.jobs.find(
    (j) => j.accountId === p2.id && j.vehicleId === v3.id,
  )

  // Mark V3 as SOLD mid-execution!
  const soldRes = await api(`/vehicles/${v3.id}/mark-sold`, {
    method: 'POST',
    body: JSON.stringify({}),
  })
  assert.equal(soldRes.canceledJobs, 1, 'Pending P2 job must be canceled immediately')
  assert.equal(soldRes.reviewJobs, 1, 'Active P1 job must be fenced for review')

  // P1 publish-check MUST fail with 409 because V3 is sold!
  await expectStatus(
    api(`/extension/jobs/${execP1V3.jobId}/publish-check`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: execP1V3.leaseToken,
        tabId: execP1V3.tabId,
        document: '/marketplace/create/vehicle',
        documentId: execP1V3.documentId,
        commandUid: execP1V3.commandUid,
        instanceId: instances[p1.id],
        policyRevision: rev,
      }),
    }),
    409,
  )
  // Active reservations on V3 MUST be released/fenced!
  const v3ActiveRes = db
    .prepare(
      "SELECT COUNT(*) n FROM campaign_group_reservations WHERE organization_id=? AND publication_job_id IN (?,?) AND status='active'",
    )
    .get(owner.org, execP1V3.jobId, p2V3Job.publicationJobId).n
  assert.equal(v3ActiveRes, 0, 'Sold vehicle jobs must hold zero active group reservations')
  console.log(
    '✓ Cenário 11: veículo vendido durante execução cancela pendentes, bloqueia publish-check e libera reservas de grupos.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 8: Rotation across eligible campaigns (without generating extra publications)
  // ---------------------------------------------------------------------------
  // Clear review state on P1 so P1 can run fresh vehicles V4 & V5 across Campaign A and Campaign B!
  db.prepare(
    "UPDATE publication_jobs SET status='canceled' WHERE organization_id=? AND status='awaiting_confirmation' AND vehicle_id=?",
  ).run(owner.org, v3.id)
  const v4 = await createReadyVehicle('SW4', 310000, 104)
  const v5 = await createReadyVehicle('RAV4', 279000, 105)

  const rotCampA = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Campanha Rotação A',
      accountIds: [p1.id, p2.id],
      vehicleIds: [v4.id],
      strategy: 'balanced_rotation',
      maxGroupsPerJob: 3,
      idempotencyKey: 'camp_rot_a',
    }),
  })
  assert.equal(
    rotCampA.campaign.jobsCreated,
    2,
    'Only 1 vehicle × 2 profiles = 2 jobs (no extra jobs fabricated)',
  )
  const rotAGroupIds = new Set(
    rotCampA.campaign.jobs.flatMap((j) => j.groups.map((g) => g.groupId)),
  )
  assert.equal(rotAGroupIds.size, 6)

  const rotCampB = await api('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Campanha Rotação B',
      accountIds: [p1.id, p2.id],
      vehicleIds: [v5.id],
      strategy: 'balanced_rotation',
      maxGroupsPerJob: 3,
      idempotencyKey: 'camp_rot_b',
    }),
  })
  assert.equal(rotCampB.campaign.roundNumber, rotCampA.campaign.roundNumber + 1)
  assert.equal(
    rotCampB.campaign.jobsCreated,
    2,
    'Must NOT create extra publications just to complete a round',
  )
  const rotBGroupIds = new Set(
    rotCampB.campaign.jobs.flatMap((j) => j.groups.map((g) => g.groupId)),
  )
  const newGroupsInRoundB = [...rotBGroupIds].filter((gid) => !rotAGroupIds.has(gid))
  assert.ok(
    newGroupsInRoundB.length >= 4,
    `Round B must rotate to unused eligible groups first (got ${newGroupsInRoundB.length} rotated groups)`,
  )
  // Also confirm Profile 1's assigned groups rotated compared to Round A!
  const p1RoundA = rotCampA.campaign.jobs
    .find((j) => j.accountId === p1.id)
    .groups.map((g) => g.groupId)
  const p1RoundB = rotCampB.campaign.jobs
    .find((j) => j.accountId === p1.id)
    .groups.map((g) => g.groupId)
  assert.notDeepEqual(
    p1RoundA,
    p1RoundB,
    'Profile 1 group set must rotate across consecutive campaigns',
  )
  console.log(
    '✓ Cenário 8: rotação coordenada entre campanhas elegíveis preservando histórico de rodadas sem gerar trabalhos extras.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 6: Insufficient groups (fewer eligible groups than maxGroupsPerJob * profiles,
  // including 0 groups fallback without crashing)
  // ---------------------------------------------------------------------------
  {
    const tinyPool = ranked.filter((g) => g.eligibleAccountIds.includes(p1.id)).slice(0, 2)
    const slots = [
      { key: '1:1', vehicleId: 1, accountId: p1.id, waveIndex: 0 },
      { key: '1:2', vehicleId: 1, accountId: p2.id, waveIndex: 0 },
      { key: '1:3', vehicleId: 1, accountId: p3.id, waveIndex: 0 },
    ]
    // Ensure tinyPool is eligible for all 3 profiles
    const tinyShared = ranked
      .filter(
        (g) =>
          g.eligibleAccountIds.includes(p1.id) &&
          g.eligibleAccountIds.includes(p2.id) &&
          g.eligibleAccountIds.includes(p3.id),
      )
      .slice(0, 2)
    assert.equal(tinyShared.length, 2)
    const distributed = distributeGroupsForCampaignJobs(slots, tinyShared, {
      strategy: 'balanced_rotation',
      maxGroupsPerJob: 20,
      roundNumber: 1,
      history: {
        lastUsedRoundByGroup: new Map(),
        usageCountByGroup: new Map(),
        lastAccountByGroup: new Map(),
      },
    })
    const counts = [...distributed.values()].map((r) => r.assignments.length).sort((a, b) => b - a)
    assert.deepEqual(
      counts,
      [1, 1, 0],
      '2 shared groups across 3 concurrent profiles -> [1, 1, 0] with zero collisions',
    )
    const assignedTotalIds = [...distributed.values()].flatMap((r) =>
      r.assignments.map((a) => a.groupId),
    )
    assert.equal(new Set(assignedTotalIds).size, 2, 'Zero duplicate group across concurrent wave')
    assert.equal(tinyPool.length, 2)
  }
  console.log(
    '✓ Cenário 6: quantidade insuficiente de grupos distribuída sem sobreposição, sem travamento e sem gerar trabalhos extras.',
  )

  // ---------------------------------------------------------------------------
  // SCENARIO 10: Docker / Server restart mid-campaign -> reconciles reservations & jobs safely!
  // Start V4 on P1 (without publish-started) and V4 on P2 (WITH publish-started = uncertain),
  // expire leases to simulate container restart outage, shut down Server #1 and boot Server #2!
  // ---------------------------------------------------------------------------
  db.prepare(
    'UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE organization_id=?',
  ).run(owner.org)
  const pollP1V4 = await syncAndPoll(p1.id)
  const pollP2V4 = await syncAndPoll(p2.id)
  assert.equal(pollP1V4.decision, 'dispatched')
  assert.equal(pollP2V4.decision, 'dispatched')
  const execP1V4 = await startPolledCommand(p1.id, pollP1V4.command, 231, 'doc_p1_v4')
  const execP2V4 = await startPolledCommand(p2.id, pollP2V4.command, 232, 'doc_p2_v4')

  // Mark P2 V4 as publish-started (uncertain outcome!) BEFORE simulated Docker restart.
  await api(`/extension/jobs/${execP2V4.jobId}/publish-check`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: execP2V4.leaseToken,
      tabId: execP2V4.tabId,
      document: '/marketplace/create/vehicle',
      documentId: execP2V4.documentId,
      commandUid: execP2V4.commandUid,
      instanceId: instances[p2.id],
      policyRevision: rev,
    }),
  })
  await api(`/extension/jobs/${execP2V4.jobId}/publish-started`, {
    method: 'POST',
    body: JSON.stringify({
      leaseToken: execP2V4.leaseToken,
      tabId: execP2V4.tabId,
      document: '/marketplace/create/vehicle',
      documentId: execP2V4.documentId,
      commandUid: execP2V4.commandUid,
      instanceId: instances[p2.id],
      policyRevision: rev,
      report: confirmedGroupsReport(execP2V4),
    }),
  })

  // Kill Server #1 (simulate Docker container restart), age leases/started_at past timeout.
  await new Promise((resolve) => {
    server.child.once('exit', resolve)
    server.child.kill()
  })
  db.prepare(
    `UPDATE publication_jobs
     SET lease_expires_at=datetime('now','-10 minutes'),started_at=datetime('now','-25 minutes')
     WHERE organization_id=? AND id IN (?,?)`,
  ).run(owner.org, execP1V4.jobId, execP2V4.jobId)
  db.prepare(
    `UPDATE campaign_group_reservations
     SET expires_at=datetime('now','-10 minutes')
     WHERE organization_id=? AND publication_job_id IN (?,?)`,
  ).run(owner.org, execP1V4.jobId, execP2V4.jobId)

  // Boot Server #2 on the EXACT SAME dataDir (simulating Docker container coming back up)!
  restartedServer = await spawnServerOnDataDir(server.dataDir)
  // Re-open db handle to observe Server #2's committed startup reconciliation cleanly.
  db.close()
  db = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
  registerSqliteFunctions(db)

  const p1V4AfterRestart = db
    .prepare('SELECT status,retry_count retryCount FROM publication_jobs WHERE id=?')
    .get(execP1V4.jobId)
  const p2V4AfterRestart = db
    .prepare('SELECT status,paused FROM publication_jobs WHERE id=?')
    .get(execP2V4.jobId)

  assert.equal(
    p1V4AfterRestart.status,
    'pending',
    'Non-uncertain job interrupted by Docker restart must safely return to pending',
  )
  assert.equal(
    p2V4AfterRestart.status,
    'awaiting_confirmation',
    'Uncertain job interrupted by Docker restart must stay fenced in awaiting_confirmation (NEVER auto-retried)',
  )
  assert.equal(p2V4AfterRestart.paused, 1)

  const remainingActiveAfterRestart = db
    .prepare(
      "SELECT COUNT(*) n FROM campaign_group_reservations WHERE organization_id=? AND publication_job_id IN (?,?) AND status='active'",
    )
    .get(owner.org, execP1V4.jobId, execP2V4.jobId).n
  assert.equal(
    remainingActiveAfterRestart,
    0,
    'Startup reconciliation after restart must leave zero stale active group reservations',
  )
  const p2V4ResStatuses = db
    .prepare(
      'SELECT status FROM campaign_group_reservations WHERE organization_id=? AND publication_job_id=?',
    )
    .all(owner.org, execP2V4.jobId)
  assert.ok(p2V4ResStatuses.every((r) => r.status === 'fenced'))

  // Verify Campaigns Overview API works cleanly after restart!
  const api2 = createApiClient(restartedServer.base, login.token)
  const overviewAfterRestart = await api2('/campaigns/overview')
  assert.equal(overviewAfterRestart.ok, true)
  assert.ok(overviewAfterRestart.campaigns.length >= 4)
  assert.ok(overviewAfterRestart.rankedGroups.length >= 10)
  assert.equal(overviewAfterRestart.eligibleSummary.activeGroupLocks, 0)

  // Verify manual reconcile endpoint + reserveCampaignGroupsForJobInTx safety check
  const manualReconcile = await api2('/campaigns/reconcile', { method: 'POST' })
  assert.equal(manualReconcile.ok, true)
  assert.equal(typeof expireStaleExecutionCommands, 'function')
  assert.equal(typeof reconcileCampaignReservations, 'function')
  assert.equal(typeof reserveCampaignGroupsForJobInTx, 'function')
  console.log(
    '✓ Cenário 10: reinicialização do servidor/Docker durante campanha reconcilia reservas, recupera trabalhos seguros e mantém incertos cercados.',
  )

  // Also verify expediting an already-scheduled pending job preserves controls without duplicating!
  const v6 = await createReadyVehicle('Corolla Cross', 169000, 106, api2)
  const futureTime = new Date(Date.now() + 2 * 3600_000).toISOString()
  const manualScheduled = await api2('/publications', {
    method: 'POST',
    body: JSON.stringify({ vehicleId: v6.id, accountId: p1.id, scheduledAt: futureTime }),
  })
  const expediteRes = await api2('/campaigns/launch', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Campanha Antecipação',
      accountIds: [p1.id],
      vehicleIds: [v6.id],
      strategy: 'top_ranked',
      maxGroupsPerJob: 4,
      idempotencyKey: 'camp_expedite_v6',
    }),
  })
  assert.equal(expediteRes.campaign.jobsCreated, 0)
  assert.equal(expediteRes.campaign.jobsExpedited, 1)
  const expeditedRow = db
    .prepare('SELECT scheduled_at scheduledAt FROM publication_jobs WHERE id=?')
    .get(manualScheduled.id)
  assert.equal(
    expeditedRow.scheduledAt,
    null,
    'Expedited job must have scheduled_at cleared for immediate execution',
  )
  console.log(
    '✓ Disparo imediato antecipa trabalho pendente elegível sem duplicação e mantendo controles operacionais.',
  )
} finally {
  db.close()
  if (restartedServer) await restartedServer.close()
  await server.close()
}
