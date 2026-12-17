import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { initializeBaseSchema } from '../server/database/schema.ts'
import { applyMigrations } from '../server/database/migrations.ts'
import { initializeCredentialVault } from '../server/services/credential-vault.ts'
import { channelConfig, stockSnapshot, digest } from '../server/services/channel-providers.ts'
import { createChannelManager } from '../server/services/channel-manager.ts'
import { publicationWebhooks } from '../server/services/publication-webhooks.ts'
import { createApiClient, startTestServer } from './helpers/server.mjs'
import { jpegBase64 } from './helpers/images.mjs'

const temp = mkdtempSync(join(tmpdir(), 'af-channel-'))
const database = join(temp, 'test.sqlite')
let db = new DatabaseSync(database)
const now = Date.parse('2026-05-02T18:00:00Z')
let time = now
try {
  initializeBaseSchema(db)
  applyMigrations(db)
  applyMigrations(db)
  process.env.AUTOFLOW_VAULT_KEY = randomBytes(32).toString('hex')
  initializeCredentialVault(temp)
  db.exec(`INSERT INTO organizations(id,name) VALUES(1,'A'),(2,'B');
    INSERT INTO users(id,organization_id,name,email,password_hash,role) VALUES (1,1,'A','a@example.test','x','admin'),(2,1,'B','b@example.test','x','seller');
    INSERT OR REPLACE INTO organization_settings(organization_id,auto_publish,daily_limit) VALUES(1,1,3);
    UPDATE autonomy_policies SET enabled=1,central_managed=1 WHERE organization_id=1;`)
  const add = (vehicle) => {
    db.prepare(
      "INSERT INTO vehicles(id,organization_id,year,make,model,price,status) VALUES(?,1,2024,'A','B',56000,'Pronto')",
    ).run(vehicle)
    for (let i = 0; i < 2; i++) {
      const name = randomBytes(12).toString('hex') + '.jpg'
      const bytes = Buffer.from(jpegBase64(vehicle + '-' + i), 'base64')
      writeFileSync(join(temp, name), bytes)
      db.prepare(
        "INSERT INTO vehicle_images(organization_id,vehicle_id,file_name,original_name,mime_type,content_hash,position) VALUES(1,?,?,'x.jpg','image/jpeg',?,?)",
      ).run(vehicle, name, digest(bytes), i)
    }
  }
  for (let i = 1; i <= 8; i++) add(i)
  const cfg = channelConfig(temp, {
    AUTOFLOW_CHANNEL_ORG_ID: '1',
    AUTOFLOW_META_PAGE_IDS: '123',
    AUTOFLOW_META_APP_ID: '1000',
    AUTOFLOW_META_APP_SECRET: 'fixture',
    AUTOFLOW_META_USER_TOKEN: 'seed',
    AUTOFLOW_INSTAGRAM_MEDIA_ORIGIN: 'https://media.example.test',
    AUTOFLOW_CHANNEL_BOT_TOKEN: '123456:' + randomBytes(20).toString('hex'),
    AUTOFLOW_CHANNEL_CHAT_ID: '-12345',
    AUTOFLOW_PUBLICATION_WEBHOOK: 'https://receiver.example.test/events',
    AUTOFLOW_PUBLICATION_WEBHOOK_KEY: randomBytes(32).toString('hex'),
  })
  assert.equal(channelConfig(temp, {}).org, 0)
  assert.equal(
    channelConfig(temp, {
      AUTOFLOW_PUBLICATION_WEBHOOK: 'http://127.0.0.1/',
      AUTOFLOW_PUBLICATION_WEBHOOK_KEY: cfg.signingKey,
    }).hook,
    '',
  )
  let uploads = 0,
    feeds = 0,
    exchanges = 0,
    igWrites = 0,
    telegrams = 0,
    queries = 0,
    processing = true,
    timeout = false
  const remote = async (url, options) => {
    const { pathname: path } = new URL(url)
    const post = options.body
    const json = (data) => Response.json(data)
    assert.equal(options.redirect, 'error')
    if (path.endsWith('/oauth/access_token')) {
      exchanges++
      return json({ access_token: 'fixture-long', expires_in: 5184000 })
    }
    if (path.endsWith('/me/accounts'))
      return json({
        data: [
          {
            id: '123',
            name: 'Test page',
            tasks: ['CREATE_CONTENT', 'MANAGE', 'MODERATE'],
            access_token: 'page-token',
            instagram_business_account: { id: '234' },
          },
          { id: '333', tasks: ['CREATE_CONTENT'], access_token: 'hidden' },
        ],
      })
    if (path.endsWith('/photos')) {
      assert.equal(post.get('published'), 'false')
      assert.ok(post.get('source').size > 0)
      return json({ id: String(++uploads) })
    }
    if (path.endsWith('/feed')) {
      feeds++
      assert.equal(
        db
          .prepare(
            "SELECT status FROM channel_publications WHERE provider='facebook_page' ORDER BY id DESC LIMIT 1",
          )
          .get().status,
        'sending',
      )
      assert.deepEqual(JSON.parse(post.get('attached_media')), [
        { media_fbid: '1' },
        { media_fbid: '2' },
      ])
      return json({ id: '123_456' })
    }
    if (path.endsWith('/123_456')) {
      queries++
      return json({
        id: '123_456',
        from: { id: '123' },
        is_published: queries > 1,
        permalink_url: 'https://www.facebook.com/123/posts/456/',
      })
    }
    if (path.endsWith('/media')) {
      if (++igWrites < 3)
        assert.ok(post.get('image_url').startsWith('https://media.example.test/uploads/'))
      else assert.equal(post.get('children'), '701,702')
      return json({ id: String(700 + igWrites) })
    }
    if (/\/70[1-3]$/.test(path)) {
      const status_code = processing ? 'IN_PROGRESS' : 'FINISHED'
      processing = false
      return json({ id: path.split('/').at(-1), status_code })
    }
    if (path.endsWith('/media_publish')) {
      assert.equal(post.get('creation_id'), '703')
      return json({ id: '890' })
    }
    if (path.endsWith('/890'))
      return json({
        id: '890',
        owner: { id: '234' },
        permalink: 'https://www.instagram.com/p/test/',
      })
    if (path.endsWith('/sendPhoto')) {
      telegrams++
      if (timeout) throw new Error('ambiguous timeout')
      return json({ ok: true, result: { message_id: 987, chat: { id: -12345 } } })
    }
    throw new Error('unexpected request')
  }
  const manager = () => createChannelManager(db, cfg, remote, () => time)
  let engine = manager()
  const targets = await engine.destinations()
  assert.deepEqual(
    targets.targets.map((t) => t.destination),
    ['-12345', '123', '234'],
  )
  assert.ok(!JSON.stringify(targets).includes('token'))
  assert.ok(
    db
      .prepare('SELECT encrypted_token val FROM channel_meta_credentials')
      .get()
      .val.startsWith('enc:v1:'),
  )
  const approval = (provider, vehicleId = 1) => ({
    provider,
    vehicleId,
    destination: targets.targets.find((t) => t.provider === provider).destination,
    confirmed: true,
    scheduledAt: time,
    snapshot: stockSnapshot(db, 1, vehicleId, provider).hash,
  })
  const task = (id) => db.prepare('SELECT * FROM channel_publications WHERE id=?').get(id)
  const fb = 'facebook_page'
  assert.throws(() => engine.schedule(2, approval(fb)), /permission_missing/)
  assert.throws(
    () => engine.schedule(1, { ...approval(fb), confirmed: false }),
    /approval_required/,
  )
  const id = engine.schedule(1, approval(fb))
  assert.throws(() => engine.schedule(1, approval(fb)), /duplicate/)
  await Promise.all([engine.advance(fb), engine.advance(fb)])
  assert.equal(uploads, 1)
  db.close()
  db = new DatabaseSync(database)
  initializeBaseSchema(db)
  applyMigrations(db)
  engine = manager()
  const bodies = []
  const deliver = publicationWebhooks(db, cfg, async (url, { headers, body }) => {
    assert.equal(url, cfg.hook)
    assert.equal(
      headers['X-AutoFlow-Signature'],
      'sha256=' +
        createHmac('sha256', cfg.signingKey)
          .update(headers['X-AutoFlow-Timestamp'] + '.' + body)
          .digest('hex'),
    )
    bodies.push(body)
    return new Response(null, { status: bodies.length === 1 ? 503 : 204 })
  })
  await engine.advance(fb)
  assert.equal(uploads, 2)
  db.exec('UPDATE autonomy_policies SET enabled=0')
  await engine.advance(fb)
  assert.equal(feeds, 0)
  db.exec('UPDATE autonomy_policies SET enabled=1')
  await engine.advance(fb)
  assert.equal(task(id).status, 'confirming')
  db.exec('UPDATE autonomy_policies SET enabled=0')
  time += 20000
  await engine.advance(fb)
  assert.equal(task(id).status, 'confirming')
  time += 35000
  await engine.advance(fb)
  assert.equal(task(id).status, 'confirmed')
  assert.equal(feeds, 1)
  assert.equal(exchanges, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM publication_listing_ledger').get().n, 0)
  db.exec('UPDATE autonomy_policies SET enabled=1')
  const scheduled = engine.schedule(1, approval('instagram'))
  for (let i = 0; i < 8; i++) {
    time += 60000
    await engine.advance('instagram')
  }
  assert.equal(task(scheduled).status, 'confirmed')
  assert.equal(igWrites, 3)
  const telegram = engine.schedule(1, approval('telegram'))
  await engine.advance('telegram')
  assert.equal(task(telegram).status, 'confirmed')
  timeout = true
  const uncertain = engine.schedule(1, approval('telegram', 2))
  await engine.advance('telegram')
  assert.equal(task(uncertain).status, 'review')
  assert.throws(() => engine.modify(1, uncertain, 'recheck'), /state_changed/)
  assert.throws(() => engine.schedule(1, approval('telegram', 2)), /duplicate/)
  await engine.advance('telegram')
  assert.equal(telegrams, 2)
  const stale = engine.schedule(1, approval('telegram', 3))
  db.exec("UPDATE vehicles SET status='Vendido' WHERE id=3")
  await engine.advance('telegram')
  assert.equal(task(stale).status, 'failed')
  const interrupted = engine.schedule(1, approval('telegram', 4))
  db.prepare(
    "UPDATE channel_publications SET status='sending',sent_at=?,heartbeat=? WHERE id=?",
  ).run(time, time - 120000, interrupted)
  await engine.advance('telegram')
  assert.equal(task(interrupted).status, 'review')
  assert.equal(telegrams, 2)
  const canceled = engine.schedule(1, approval('telegram', 5))
  engine.modify(1, canceled, 'cancel')
  assert.equal(task(canceled).status, 'canceled')
  assert.equal(engine.calendar(2, '2026-05').entries.length, 0)
  const month = engine.calendar(1, '2026-05')
  assert.equal(
    month.metrics.reduce((sum, m) => sum + m.confirmed, 0),
    3,
  )
  db.exec(`INSERT INTO publication_jobs(organization_id,vehicle_id) VALUES(1,1);
    INSERT INTO publication_job_events(organization_id,publication_job_id,event_type,details)
    VALUES(1,1,'publication_result_persisted','{"token":"private","status":"awaiting_confirmation"}');`)
  for (let i = 0; i < 15; i++) await deliver(Date.now() + i * 70000)
  assert.equal(bodies.length, new Set(bodies).size + 1)
  assert.ok(bodies.some((s) => s.includes('marketplace') && s.includes('publication_review')))
  assert.ok(!bodies.some((s) => s.includes('private') || s.includes('token')))
  assert.equal(
    db.prepare('SELECT count(*) n FROM publication_webhooks WHERE delivered_at IS NULL').get().n,
    0,
  )
  assert.equal(db.prepare('SELECT count(*) n FROM central_execution_commands').get().n, 0)
} finally {
  db.close()
  rmSync(temp, { recursive: true, force: true })
}
const server = await startTestServer({ AUTOFLOW_CHANNEL_ORG_ID: '' })
try {
  const login = await createApiClient(server.base, '')('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const client = createApiClient(server.base, login.token)
  const seedDb = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
  const date = '2026-05-02T18:00:00Z'
  const expected = new Map()
  try {
    const { organization_id: org } = seedDb.prepare('SELECT organization_id FROM users').get()
    const { lastInsertRowid: vehicle } = seedDb
      .prepare(
        "INSERT INTO vehicles(organization_id,year,make,model,price,status) VALUES(?,2024,'A','B',56000,'Pronto')",
      )
      .run(org)
    const addJob = seedDb.prepare(
      "INSERT INTO publication_jobs(organization_id,vehicle_id,status,created_at,fill_report) VALUES(?,?,'completed',?,?)",
    )
    const addListing = seedDb.prepare(
      'INSERT INTO publication_listing_ledger(organization_id,vehicle_id,publication_job_id,external_listing_id) VALUES(?,?,?,?)',
    )
    const evidence = { listingState: 'active', clickDispatched: true, published: true }
    for (const [report, status, hasListing] of [
      ['', 'completed', true],
      ['{', 'completed', true],
      [JSON.stringify(evidence), 'confirmed', true],
      [JSON.stringify({ listingState: 'active', published: true }), 'completed', true],
      [JSON.stringify(evidence), 'completed', false],
    ]) {
      const { lastInsertRowid: job } = addJob.run(org, vehicle, date, report)
      if (hasListing) addListing.run(org, vehicle, job, String(job))
      expected.set(Number(job), status)
    }
  } finally {
    seedDb.close()
  }
  const seededCalendar = await client('/publication-channels/calendar?month=2026-05')
  assert.equal(seededCalendar.configured, false)
  assert.deepEqual(new Map(seededCalendar.entries.map(({ id, status }) => [id, status])), expected)
  assert.equal(
    seededCalendar.metrics.find(({ provider }) => provider === 'marketplace').confirmed,
    1,
  )
  const calendar = await client('/publication-channels/calendar')
  assert.equal(calendar.configured, false)
  assert.equal(calendar.metrics.length, 4)
  await assert.rejects(client('/publication-channels/targets'), { status: 403 })
  await assert.rejects(createApiClient(server.base, '')('/publication-channels/calendar'), {
    status: 401,
  })
} finally {
  await server.close()
}
console.log(
  'Independent channels: approval, restart, pause, single submission, correlation, stock, signed retries, calendar and API scope passed.',
)
