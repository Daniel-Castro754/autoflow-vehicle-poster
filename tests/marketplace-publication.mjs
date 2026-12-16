import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { audienceTargetKey } from '../server/services/audience-plan.ts'

const fixture = readFileSync('tests/fixtures/marketplace-step1-vehicle-pt-BR.html', 'utf8')
const itemId = '888999777'
const group = 'Feirão de Carros Sul'
const groupUrl = 'https://www.facebook.com/groups/feirao-carros-sul'
const pageHtml = fixture.replace(
  '</body>',
  `<script>
const byId = id => document.getElementById(id)
document.querySelector('input[type=file]').onchange = async e => {
  const files = Array.from(e.target.files)
  for (const file of files) (await createImageBitmap(file)).close()
  byId('photo-counter').textContent = files.length
}
const city = byId('field-location')
const list = byId('location-listbox')
city.oninput = () => {
  list.innerHTML = '<div role="option">Criciúma, SC</div>'
  list.hidden = false
  city.setAttribute('aria-expanded','true')
  list.firstChild.onclick = () => {
    city.value = 'Criciúma, SC'
    city.setAttribute('aria-expanded','false')
    list.hidden = true
  }
}
byId('btn-advance').onclick = () => {
  if (!byId('vehicle-form').checkValidity() || byId('photo-counter').textContent !== '1') return
  document.body.innerHTML = '<main role="main"><h1>Anunciar em mais locais</h1><p>Marketplace</p><div aria-label="Seus grupos"><div data-group-id="feirao-carros-sul"><a href="${groupUrl}">${group}</a><div>Grupo público · 42 mil membros</div><input type="checkbox" aria-label="${group}"></div></div><button>Postar</button></main>'
  document.querySelector('button').onclick = async () => {
    await window.recordListing(document.querySelector('input').checked)
    history.pushState({}, '', '/marketplace/you/selling')
    document.body.innerHTML = '<main><article><a href="/marketplace/item/${itemId}">Toyota Corolla 2024 XEi</a> Ativo</article></main>'
  }
}
</script></body>`,
)

async function run(withGroup, recover = false, pendingAudienceRecovery = false) {
  const server = await startTestServer({ PUBLIC_ORIGIN: 'http://127.0.0.1:3333' })
  const db = new DatabaseSync(join(server.dataDir, 'autoflow.db'), { readOnly: true })
  const all = (sql) => db.prepare(sql).all()
  const events = () =>
    all('select event_type from publication_job_events order by id').map((e) => e.event_type)
  const requests = []
  // Keep the unpacked build intact. Only its loopback API may reach the disposable server.
  const proxy = createServer((req, res) => {
    if (!req.url.startsWith('http://127.0.0.1:3333/')) return res.writeHead(403).end()
    const url = new URL(server.base)
    const path = new URL(req.url).pathname + new URL(req.url).search
    const upstream = request(
      {
        hostname: url.hostname,
        port: url.port,
        method: req.method,
        path,
        headers: { ...req.headers, host: url.host },
      },
      (response) => {
        requests.push([new URL(req.url).pathname, response.statusCode])
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      },
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  proxy.on('connect', (_req, socket) => socket.destroy())
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  let context, worker
  const clicks = []
  try {
    const post = (body, method = 'POST') => ({ method, body: JSON.stringify(body) })
    const login = await createApiClient(server.base, '')(
      '/auth/login',
      post({ email: server.email, password: server.password }),
    )
    const api = createApiClient(server.base, login.token)
    const accountId = (
      await api(
        '/social-accounts',
        post({
          userId: all('select id from users')[0].id,
          label: 'Teste',
          browserProfile: 'Teste',
        }),
      )
    ).id
    assert.deepEqual((await api('/operations/workflows')).workflows, [])
    const instanceId = 'executor_integration_01'
    await api('/extension/presence', post({ accountId, instanceId, autoRun: false }))
    const settings = {
      organizationName: 'AutoFlow Teste',
      defaultLocation: 'Criciúma, SC',
      dailyLimit: 2,
      executionIntervalMinutes: 0,
      descriptionTemplate: '',
      autoAdvance: true,
      fillGroups: withGroup || recover || pendingAudienceRecovery,
      groups:
        withGroup || recover || pendingAudienceRecovery
          ? [{ name: group, url: groupUrl, active: true, priority: 1 }]
          : [],
      autoPublish: false,
      autoRetry: true,
      maxRetries: 3,
    }
    await api('/settings', post(settings, 'PATCH'))
    const initial = await api('/operations/autonomy')
    await api(
      '/extension/commands/poll',
      post({
        accountId,
        instanceId,
        protocol: 3,
        receivedRevision: initial.revision,
        localPause: 'none',
        autoRun: false,
      }),
    )
    const cutover = await api(
      '/operations/autonomy/activate',
      post({ expectedRevision: initial.revision, confirm: 'activate_managed_stopped' }),
    )
    await api(
      '/operations/autonomy',
      post(
        {
          expectedRevision: cutover.revision,
          enabled: true,
          profiles: [{ accountId, mode: 'full' }],
        },
        'PATCH',
      ),
    )
    await api('/settings', post({ ...settings, autoPublish: true }, 'PATCH'))
    const createVehicle = async (model, photoLabel) => {
      const vehicle = await api(
        '/vehicles',
        post({
          year: 2024,
          make: 'Toyota',
          model,
          trim: 'XEi',
          price: 125000,
          km: 15000,
          vehicleType: 'Carro/picape',
          location: 'Criciúma, SC',
          transmission: 'Automático',
          fuelType: 'Flex',
          bodyType: 'Sedã',
          condition: 'Excelente',
          exteriorColor: 'Prateado',
          interiorColor: 'Preto',
          description: `Toyota ${model} XEi automático com revisões em dia e manual.`,
          status: 'Pronto',
        }),
      )
      await api(
        `/vehicles/${vehicle.id}/images`,
        post({ name: 'foto.jpg', mimeType: 'image/jpeg', dataBase64: jpegBase64(photoLabel) }),
      )
      const photos = await api(`/vehicles/${vehicle.id}/photos/curation`)
      await api(
        `/vehicles/${vehicle.id}/photos/selection`,
        post({ photoIds: photos.recommendation, fingerprint: photos.fingerprint }),
      )
      return vehicle
    }
    let historicalJob
    if (pendingAudienceRecovery) {
      const historicalVehicle = await createVehicle('Yaris', 'historical-audience-fixture')
      historicalJob = await api(
        '/publications',
        post({ vehicleId: historicalVehicle.id, accountId }),
      )
      // Simulate only a previously failed audience validation, not a publish
      // command or authorization. Both jobs were created through the API.
      const history = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
      try {
        history
          .prepare("UPDATE publication_jobs SET recovery_state='validation_failed' WHERE id=?")
          .run(historicalJob.id)
        history
          .prepare(
            "INSERT INTO selector_recovery_validations(organization_id,social_account_id,publication_job_id,command_uid,previous_selector_version,loaded_selector_version,status,budget_key,failure_domain,completed_at) SELECT organization_id,social_account_id,id,'historical_audience_failure','2026.12.6','2026.12.7','failed',?,'audience_availability',datetime('now','-2 hours') FROM publication_jobs WHERE id=?",
          )
          .run('audience:' + audienceTargetKey([group + ' | ' + groupUrl]), historicalJob.id)
      } finally {
        history.close()
      }
    }
    const vehicle = await createVehicle('Corolla', 'vehicle')
    if (recover) {
      // Only the historical selector pause is synthetic. Both commands come from the real poll.
      const history = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
      history
        .prepare(
          "UPDATE social_accounts SET automation_paused=1,automation_pause_source='selector_circuit_breaker',automation_pause_selector_version='2026.12.1',automation_paused_at=CURRENT_TIMESTAMP WHERE id=?",
        )
        .run(accountId)
      history.close()
    }
    const job = await api(
      '/publications',
      post({
        vehicleId: vehicle.id,
        accountId,
        ...(!withGroup ? { audienceMode: 'marketplace_only' } : {}),
      }),
    )
    assert.equal(all('select id from central_execution_commands').length, 0)
    const extension = resolve('dist/extension')
    context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      viewport: { width: 1440, height: 1200 },
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        `--proxy-server=http://127.0.0.1:${proxy.address().port}`,
        '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    })
    await context.route('https://**/*', (route) =>
      route.request().url().startsWith('https://www.facebook.com/marketplace/create/vehicle')
        ? route.fulfill({ contentType: 'text/html', body: pageHtml })
        : route.abort(),
    )
    await context.exposeFunction('recordListing', (checked) => {
      if (historicalJob) {
        const historical = db
          .prepare('select status,recovery_state from publication_jobs where id=?')
          .get(historicalJob.id)
        assert.equal(historical.status, 'pending')
        assert.equal(historical.recovery_state, 'validation_failed')
        assert.equal(
          db
            .prepare('select count(*) n from central_execution_commands where publication_job_id=?')
            .get(historicalJob.id).n,
          0,
        )
      }
      return clicks.push({ checked, intent: events().includes('publish_intent_persisted') })
    })
    worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'))
    await worker.evaluate((state) => chrome.storage.local.set(state), {
      token: login.token,
      activeAccountId: accountId,
      instanceId,
      autoRun: true,
    })
    await worker.evaluate(() => globalThis.recoverConsumer())

    for (let i = 0; i < 180; i++) {
      const state = db.prepare('select status from publication_jobs where id=?').get(job.id).status
      if (!['pending', 'filling'].includes(state)) break
      if (i === 10 && !all('select id from central_execution_commands').length) break
      if (i === 5 && !all('select id from central_execution_commands').length)
        await worker.evaluate(() => globalThis.recoverConsumer())

      await wait(500)
    }
    const allCommands = all(
      'select command_purpose,auto_publish,publication_job_id,ack_state,delivery_state,execution_document_id,build_fingerprint from central_execution_commands order by id',
    )
    assert.equal(allCommands[0]?.publication_job_id, job.id)
    // Recovery of the older job may legitimately resume after the test
    // publication finishes. It must never receive a publish command here.
    assert.ok(
      allCommands
        .filter((command) => command.publication_job_id !== job.id)
        .every(
          (command) => command.command_purpose === 'draft_validation' && command.auto_publish === 0,
        ),
    )
    const commands = allCommands.filter((command) => command.publication_job_id === job.id)
    if (recover) {
      assert.equal(commands[0]?.command_purpose, 'draft_validation')
      assert.equal(commands[0].auto_publish, 0)
      assert.equal(commands[0].delivery_state, 'completed')
      assert.equal(all('select status from selector_recovery_validations')[0]?.status, 'passed')
      assert.ok(events().includes('selector_circuit_breaker_closed'))
    }
    assert.equal(commands.length, recover ? 2 : 1)
    const cmd = commands.at(-1)
    assert.equal(cmd?.publication_job_id, job.id)
    assert.equal(cmd.command_purpose, 'publish')
    assert.equal(cmd.auto_publish, 1)
    assert.equal(cmd.ack_state, 'acknowledged')
    assert.ok(cmd.execution_document_id)
    assert.deepEqual(clicks, [{ checked: withGroup, intent: true }])
    const result = db
      .prepare('select status,result_url,fill_report,lease_token from publication_jobs where id=?')
      .get(job.id)
    const dispatched = db
      .prepare(
        "select details from central_orchestrator_decisions where publication_job_id=? and decision='dispatched'",
      )
      .all(job.id)
    assert.equal(dispatched.length, 1)
    assert.equal(JSON.parse(dispatched[0].details).commandPurpose, 'publish')
    assert.equal(JSON.parse(dispatched[0].details).autoPublish, true)
    assert.equal(result.status, 'completed')
    assert.equal(result.lease_token, null)
    assert.equal(cmd.delivery_state, 'completed')
    assert.equal(
      all('select external_listing_id from publication_listing_ledger')[0]?.external_listing_id,
      itemId,
    )
    const report = JSON.parse(result.fill_report)

    assert.equal(report.filledCount, 15)
    assert.equal(report.totalCount, 15)
    assert.equal(report.imageCount, 1)
    assert.equal(report.photoEvidence.verified, true)
    assert.equal(report.publishGate.allowed, true)
    assert.equal(report.publishGate.conditions.nativeFormValid, true)
    assert.equal(report.publishGate.conditions.audienceStable, true)
    const plan = JSON.parse(
      all("select details from publication_job_events where event_type='filling_started'")[0]
        .details,
    )
    assert.equal(plan.audiencePlanSource, withGroup ? 'configured' : 'marketplace_only')
    assert.equal(plan.authorizedGroupTargets.length, Number(withGroup))
    assert.equal(report.publishGate.conditions.groupsReady, true)
    assert.equal(report.selectedGroups.length, Number(withGroup))
    assert.equal(report.published, true)
    assert.equal(report.clickDispatched, true)
    assert.equal(report.confirmationStatus, 'confirmed_correlated_selling_list')
    assert.equal(report.listingState, 'active')
    assert.equal(report.externalListingId, itemId)
    assert.ok(result.result_url.endsWith('/marketplace/item/' + itemId))
    assert.equal(
      all("select count(*) n from publication_listing_ledger where status='active'")[0].n,
      1,
    )
    for (const required of [
      'publish_authorization_granted',
      'publish_intent_persisted',
      'auto_published',
      'publication_result_persisted',
    ])
      assert.equal(events().filter((name) => name === required).length, 1)
    assert.equal(
      cmd.build_fingerprint,
      JSON.parse(readFileSync('dist/extension/build-manifest.json', 'utf8')).buildFingerprint,
    )
    for (const step of [
      'poll',
      'ack',
      'start',
      'bind-document',
      'publish-check',
      'publish-started',
      'fill-result',
    ])
      assert.ok(
        requests.some(([path, status]) => path.endsWith('/' + step) && status === 200),
        step,
      )
    assert.equal(requests.filter(([path]) => path.endsWith('/publish-started')).length, 1)
    assert.equal(plan.workflowVersion, 1)
    const checkpoints = all(
      "SELECT details FROM publication_job_events WHERE event_type='workflow_checkpoint'",
    )
      .map((row) => JSON.parse(row.details))
      .filter((row) => row.commandUid === plan.commandUid)
    assert.ok(checkpoints.length > 0)
    assert.ok(
      checkpoints.every(
        (row) =>
          row.stage !== row.previousStage && row.workflowVersion === 1 && row.limitSeconds > 0,
      ),
    )
    assert.equal(plan.commandUid, report.photoEvidence.executionBinding.commandUid)
    assert.equal(cmd.execution_document_id, report.photoEvidence.executionBinding.documentId)
    console.log({
      withGroup,
      recover,
      pendingAudienceRecovery,
      build: cmd.build_fingerprint,
      commands: commands.map((c) => [c.command_purpose, c.auto_publish]),
      fields: report.filledCount,
      groups: report.groupsConfirmed,
      gate: report.publishGate.allowed,
      clicks,
      confirmation: report.confirmationStatus,
      status: result.status,
    })
  } catch (error) {
    console.log(
      requests.slice(-12),
      events(),
      all('select decision,reason from central_orchestrator_decisions order by id desc limit 6'),
      all('select status,execution_stage,substr(fill_report,1,1300) report from publication_jobs'),
    )
    if (worker)
      console.log(
        await worker.evaluate(() =>
          chrome.storage.local.get(['consumerDiagnostics', 'lastManualLaunchError']),
        ),
      )
    throw error
  } finally {
    await context?.close()
    proxy.close()
    db.close()
    await server.close()
  }
}
await run(false)
await run(true)
await run(false, true)
await run(false, false, true)
