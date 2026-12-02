import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import {
  exportGroupsIntelligenceCsv,
  getGroupHistory,
  getGroupsIntelligence,
  GROSS_MEMBERS_DISCLAIMER,
  ingestGroupObservations,
  parseMemberCountText,
  recordGroupConfirmedPublications,
} from '../server/services/group-intelligence.ts'
import { startTestServer, createApiClient } from './helpers/server.mjs'

// ---------------------------------------------------------------------------
// 1. Unit tests: member count parsing & normalization (server + extension parity)
// ---------------------------------------------------------------------------
{
  const cases = [
    ['1,2 mil membros', 1200, true],
    ['21,2 mil membros', 21200, true],
    ['42 mil membros', 42000, true],
    ['850 membros', 850, false],
    ['1.250 membros', 1250, false],
    ['1,250 members', 1250, false],
    ['1,5 mi membros', 1_500_000, true],
    ['1,5 milhões de membros', 1_500_000, true],
    ['12.4K members', 12400, true],
    ['1.2M members', 1_200_000, true],
    ['Grupo público · 21,2 mil membros', 21200, true],
    ['Grupo privado · 850 membros', 850, false],
  ]
  for (const [input, expectedCount, expectedApprox] of cases) {
    const parsed = parseMemberCountText(input)
    assert.equal(parsed.count, expectedCount, `Failed count for "${input}"`)
    assert.equal(parsed.approximate, expectedApprox, `Failed approximate flag for "${input}"`)
    assert.ok(parsed.raw.length > 0, `Raw text must be preserved for "${input}"`)
  }
  for (const invalid of ['', 'Grupo público', '--', '0 membros', 'sem dados']) {
    const parsed = parseMemberCountText(invalid)
    assert.equal(parsed.count, null, `Invalid input "${invalid}" must return null, never 0`)
    assert.equal(parsed.approximate, false)
  }

  // Parity check: extension/content.js parseGroupMemberCount & collectAudienceGroupsMetadata
  const selectorSource = await readFile(
    new URL('../extension/selector-config.js', import.meta.url),
    'utf8',
  )
  const contentSource = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8')
  const makeNode = (tag, attrs = {}, text = '', children = []) => {
    const node = {
      tagName: tag.toUpperCase(),
      attrs: new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)])),
      children: [],
      parentElement: null,
      _text: text,
      style: { display: 'block', visibility: 'visible', pointerEvents: 'auto' },
      disabled: false,
      checked: false,
      getAttribute(k) {
        return this.attrs.has(k.toLowerCase()) ? this.attrs.get(k.toLowerCase()) : null
      },
      get textContent() {
        return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join('\n')
      },
      get innerText() {
        return this.textContent
      },
      getBoundingClientRect: () => ({
        left: 20,
        top: 260,
        width: 240,
        height: 32,
        right: 260,
        bottom: 292,
      }),
      matches(sel) {
        return sel
          .split(',')
          .map((s) => s.trim())
          .some((part) => {
            if (part === 'a[href*="/groups/"]')
              return (
                this.tagName === 'A' && String(this.getAttribute('href') || '').includes('/groups/')
              )
            if (part === '[role="checkbox"]') return this.getAttribute('role') === 'checkbox'
            if (part === 'input[type="checkbox"]')
              return this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox'
            if (part === '[aria-disabled="true"]')
              return this.getAttribute('aria-disabled') === 'true'
            return false
          })
      },
      closest(sel) {
        if (this.matches(sel)) return this
        let cur = this.parentElement
        while (cur) {
          if (cur.matches(sel)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelectorAll(sel) {
        const out = []
        const walk = (n) => {
          for (const c of n.children) {
            if (c.matches(sel)) out.push(c)
            walk(c)
          }
        }
        walk(this)
        return out
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null
      },
    }
    for (const child of children) {
      child.parentElement = node
      node.children.push(child)
    }
    return node
  }

  const row1 = makeNode('div', { 'data-group-id': 'feirao-sul-1' }, '', [
    makeNode('a', { href: 'https://www.facebook.com/groups/feirao-sul-1' }, 'Feirão de Carros Sul'),
    makeNode('div', {}, 'Grupo público · 21,2 mil membros'),
    makeNode('div', {
      role: 'checkbox',
      'aria-checked': 'false',
      'aria-label': 'Feirão de Carros Sul',
    }),
  ])
  const row2 = makeNode('div', {}, '', [
    makeNode('a', { href: 'https://www.facebook.com/groups/carros-privado-2' }, 'Repasse SC'),
    makeNode('div', {}, 'Grupo privado · 850 membros · Somente administradores'),
    makeNode('div', {
      role: 'checkbox',
      'aria-checked': 'false',
      'aria-disabled': 'true',
      'aria-label': 'Repasse SC',
    }),
  ])
  // Two homonymous rows without group URL/ID -> must remain 2 distinct observations!
  const homA = makeNode('div', {}, '', [
    makeNode('div', {}, 'Classificados Locais\nGrupo público · 1,2 mil membros'),
    makeNode('div', {
      role: 'checkbox',
      'aria-checked': 'false',
      'aria-label': 'Classificados Locais',
    }),
  ])
  const homB = makeNode('div', {}, '', [
    makeNode('div', {}, 'Classificados Locais\nGrupo público · 4,8 mil membros'),
    makeNode('div', {
      role: 'checkbox',
      'aria-checked': 'false',
      'aria-label': 'Classificados Locais',
    }),
  ])
  // Non-group toggle that must be excluded completely.
  const hideFriends = makeNode('div', {}, 'Ocultar dos amigos', [
    makeNode('div', {
      role: 'checkbox',
      'aria-checked': 'false',
      'aria-label': 'Ocultar dos amigos',
    }),
  ])
  const body = makeNode('body', {}, '', [row1, row2, homA, homB, hideFriends])
  const ctx = {
    window: { innerWidth: 1280, innerHeight: 900 },
    document: {
      documentElement: { lang: 'pt-BR' },
      title: 'Anunciar em mais locais',
      body,
      querySelectorAll: (s) => body.querySelectorAll(s),
      querySelector: (s) => body.querySelector(s),
      getElementById: () => null,
    },
    location: new URL('https://www.facebook.com/marketplace/create/vehicle?step=audience'),
    navigator: { language: 'pt-BR' },
    URLSearchParams,
    URL,
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    getComputedStyle: (el) => el.style,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      storage: { local: { get: (_k, cb) => cb?.({}) } },
      runtime: {
        id: 'ext',
        onMessage: { addListener: () => {} },
        sendMessage: (_m, cb) => cb?.({ ok: true }),
      },
    },
  }
  ctx.globalThis = ctx
  vm.runInNewContext(selectorSource, ctx)
  vm.runInNewContext(
    contentSource.replace(
      '  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {',
      '  globalThis.__ext = { parseGroupMemberCount, collectAudienceGroupsMetadata }\n  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {',
    ),
    ctx,
  )
  assert.deepEqual(
    { ...ctx.__ext.parseGroupMemberCount('1,2 mil membros') },
    {
      count: 1200,
      raw: '1,2 mil membros',
      approximate: true,
    },
  )
  assert.deepEqual(
    { ...ctx.__ext.parseGroupMemberCount('21,2 mil membros') },
    {
      count: 21200,
      raw: '21,2 mil membros',
      approximate: true,
    },
  )
  assert.deepEqual(
    { ...ctx.__ext.parseGroupMemberCount('850 membros') },
    {
      count: 850,
      raw: '850 membros',
      approximate: false,
    },
  )
  const extracted = ctx.__ext.collectAudienceGroupsMetadata()
  assert.equal(extracted.length, 4, 'Must collect 4 group rows and exclude "Ocultar dos amigos"')
  const g1 = extracted.find((g) => g.groupKey === 'feirao-sul-1')
  assert.equal(g1?.memberCount, 21200)
  assert.equal(g1?.memberCountRaw, '21,2 mil membros')
  assert.equal(g1?.isApproximate, true)
  assert.equal(g1?.privacy, 'Público')
  assert.equal(g1?.availabilityStatus, 'available')
  const g2 = extracted.find((g) => g.groupKey === 'carros-privado-2')
  assert.equal(g2?.memberCount, 850)
  assert.equal(g2?.isApproximate, false)
  assert.equal(g2?.privacy, 'Privado')
  assert.equal(g2?.availabilityStatus, 'restricted')
  assert.equal(
    extracted.filter((g) => g.name === 'Classificados Locais').length,
    2,
    'Homonymous DOM rows without groupKey must not be silently collapsed by the extractor',
  )
  console.log(
    '✓ Extração e normalização (servidor + extensão): 1,2 mil / 21,2 mil / 850, aproximado, privacidade e disponibilidade.',
  )
}

// ---------------------------------------------------------------------------
// 2. Full Server Integration: ingestion, identity, anti-zero, growth 7/30/90d,
//    profile coverage, confirmed publications, filters, history & CSV export
// ---------------------------------------------------------------------------
const server = await startTestServer()
const db = new DatabaseSync(join(server.dataDir, 'autoflow.db'))
try {
  const anonymous = createApiClient(server.base, '')
  const login = await anonymous('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: server.email, password: server.password }),
  })
  const api = createApiClient(server.base, login.token)
  const adminRow = db
    .prepare('SELECT id,organization_id orgId FROM users WHERE email=?')
    .get(server.email)
  const orgId = Number(adminRow.orgId)

  // Create two Brave profiles (accounts) in this org + a foreign org & seller.
  const acc1 = Number(
    db
      .prepare(
        "INSERT INTO social_accounts(organization_id,user_id,label,browser_profile,status) VALUES(?,?,'Perfil Matriz','Default','connected')",
      )
      .run(orgId, adminRow.id).lastInsertRowid,
  )
  const acc2 = Number(
    db
      .prepare(
        "INSERT INTO social_accounts(organization_id,user_id,label,browser_profile,status) VALUES(?,?,'Perfil Filial','Profile 2','connected')",
      )
      .run(orgId, adminRow.id).lastInsertRowid,
  )
  const foreignOrg = Number(
    db.prepare("INSERT INTO organizations(name) VALUES('Outra Revenda')").run().lastInsertRowid,
  )
  const foreignUser = Number(
    db
      .prepare(
        "INSERT INTO users(organization_id,name,email,password_hash,role) VALUES(?,'Outro','other@test.local','x','admin')",
      )
      .run(foreignOrg).lastInsertRowid,
  )
  const foreignAcc = Number(
    db
      .prepare(
        "INSERT INTO social_accounts(organization_id,user_id,label,browser_profile) VALUES(?,?,'Externo','Default')",
      )
      .run(foreignOrg, foreignUser).lastInsertRowid,
  )

  // Unauthorized / foreign profile telemetry must fail closed with 403.
  await assert.rejects(
    api('/extension/groups/telemetry', {
      method: 'POST',
      body: JSON.stringify({ accountId: foreignAcc, groups: [] }),
    }),
    (error) => error.status === 403,
  )

  // Seed one legacy group without groupKey + one registered group with no collection yet.
  db.prepare(
    "INSERT INTO marketplace_groups(organization_id,name,url,group_key,active,priority,city,state,category) VALUES(?,'Feirão Criciúma','','',1,1,'Criciúma','SC','Veículos')",
  ).run(orgId)
  db.prepare(
    "INSERT INTO marketplace_groups(organization_id,name,url,group_key,active,priority,city,state,category) VALUES(?,'Grupo Sem Coleta','https://www.facebook.com/groups/sem-coleta','sem-coleta',1,2,'Tubarão','SC','Regional')",
  ).run(orgId)

  const nowMs = Date.now()
  const isoDaysAgo = (days) => new Date(nowMs - days * 86_400_000).toISOString()

  // Historical snapshots across -95d, -32d, -8d, and now for growth 7/30/90d verification!
  const t95 = ingestGroupObservations(
    db,
    orgId,
    acc1,
    [
      {
        name: 'Feirão Criciúma',
        url: 'https://www.facebook.com/groups/feirao-criciuma-100',
        memberCountRaw: '18,0 mil membros',
        privacy: 'Público',
        availabilityStatus: 'available',
        collectedAt: isoDaysAgo(95),
      },
      // Two DIFFERENT groups sharing the EXACT same name with DIFFERENT stable IDs!
      {
        name: 'Carros Seminovos',
        url: 'https://www.facebook.com/groups/carros-seminovos-norte',
        memberCountRaw: '1,2 mil membros',
        privacy: 'Público',
        availabilityStatus: 'available',
        city: 'Joinville',
        state: 'SC',
        collectedAt: isoDaysAgo(32),
      },
      {
        name: 'Carros Seminovos',
        url: 'https://www.facebook.com/groups/carros-seminovos-sul',
        memberCountRaw: '850 membros',
        privacy: 'Privado',
        availabilityStatus: 'restricted',
        city: 'Criciúma',
        state: 'SC',
        collectedAt: isoDaysAgo(32),
      },
    ],
    { defaultCollectedAt: isoDaysAgo(95) },
  )
  assert.equal(t95.updated, 1, 'Unique legacy group without ID must bind to its stable groupKey')
  assert.equal(t95.created, 2, 'Two same-named groups with distinct IDs must stay separate rows')

  // Verify two distinct rows exist for "Carros Seminovos".
  const homonymRows = db
    .prepare(
      "SELECT id,group_key groupKey,member_count memberCount FROM marketplace_groups WHERE organization_id=? AND name='Carros Seminovos' ORDER BY id",
    )
    .all(orgId)
  assert.equal(homonymRows.length, 2)
  assert.notEqual(homonymRows[0].groupKey, homonymRows[1].groupKey)

  // Sending a name-only observation for "Carros Seminovos" MUST be skipped as ambiguous!
  const ambiguous = ingestGroupObservations(db, orgId, acc1, [
    {
      name: 'Carros Seminovos',
      memberCountRaw: '9,9 mil membros',
      collectedAt: isoDaysAgo(1),
    },
  ])
  assert.equal(ambiguous.skippedAmbiguous, 1)
  assert.equal(
    db.prepare('SELECT member_count n FROM marketplace_groups WHERE id=?').get(homonymRows[0].id).n,
    1200,
  )
  assert.equal(
    db.prepare('SELECT member_count n FROM marketplace_groups WHERE id=?').get(homonymRows[1].id).n,
    850,
  )

  // Continue history for Feirão Criciúma: -32d (20.000), -8d (20.800), now (21.200) via HTTP telemetry endpoint!
  ingestGroupObservations(db, orgId, acc1, [
    {
      name: 'Feirão Criciúma',
      url: 'https://www.facebook.com/groups/feirao-criciuma-100',
      memberCountRaw: '20,0 mil membros',
      collectedAt: isoDaysAgo(32),
    },
  ])
  ingestGroupObservations(db, orgId, acc2, [
    {
      name: 'Feirão Criciúma',
      url: 'https://www.facebook.com/groups/feirao-criciuma-100',
      memberCountRaw: '20,8 mil membros',
      collectedAt: isoDaysAgo(8),
    },
  ])

  // Real HTTP POST /api/extension/groups/telemetry with latest count + a failed collection (null count)
  // AND a formula-injection test name on an extra group to verify CSV neutralization!
  const httpIngest = await api('/extension/groups/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      accountId: acc1,
      collectedAt: isoDaysAgo(0),
      groups: [
        {
          name: 'Feirão Criciúma Oficial', // renamed on FB, matched by stable groupKey!
          url: 'https://www.facebook.com/groups/feirao-criciuma-100',
          memberCountRaw: '21,2 mil membros',
          privacy: 'Público',
          availabilityStatus: 'available',
          collectedAt: isoDaysAgo(0),
        },
        {
          // Collection failed (no member count): MUST NOT overwrite 1.200 with 0!
          name: 'Carros Seminovos',
          url: 'https://www.facebook.com/groups/carros-seminovos-norte',
          memberCount: null,
          memberCountRaw: '',
          availabilityStatus: 'available',
          collectedAt: isoDaysAgo(0),
        },
        {
          name: '=CMD|Motos SC',
          url: 'https://www.facebook.com/groups/motos-sc-99',
          memberCountRaw: '850 membros',
          privacy: 'Público',
          availabilityStatus: 'available',
          collectedAt: isoDaysAgo(10), // stale (>7d)
        },
      ],
    }),
  })
  assert.equal(httpIngest.ok, true)
  assert.equal(httpIngest.updated, 2)
  assert.equal(httpIngest.created, 1)
  assert.equal(httpIngest.failedCountPreserved, 1)

  const feirao = db
    .prepare(
      "SELECT id,name,member_count memberCount,member_count_raw raw,member_count_approximate approx FROM marketplace_groups WHERE organization_id=? AND group_key='feirao-criciuma-100'",
    )
    .get(orgId)
  assert.equal(
    feirao.name,
    'Feirão Criciúma Oficial',
    'Stable ID must update renamed group without duplicating',
  )
  assert.equal(feirao.memberCount, 21200)
  assert.equal(feirao.raw, '21,2 mil membros')
  assert.equal(feirao.approx, 1)

  // Confirm failed collection preserved 1.200 (never replaced with 0).
  const norte = db
    .prepare(
      "SELECT member_count memberCount,member_count_raw raw FROM marketplace_groups WHERE organization_id=? AND group_key='carros-seminovos-norte'",
    )
    .get(orgId)
  assert.equal(norte.memberCount, 1200)
  assert.equal(norte.raw, '1,2 mil membros')

  // Record confirmed publications for Feirão Criciúma and verify idempotency.
  const vehicleId = Number(
    db
      .prepare(
        "INSERT INTO vehicles(organization_id,year,make,model,price,km,status) VALUES(?,2024,'Toyota','Corolla',135000,12000,'Pronto')",
      )
      .run(orgId).lastInsertRowid,
  )
  const jobId = Number(
    db
      .prepare(
        "INSERT INTO publication_jobs(organization_id,vehicle_id,social_account_id,status) VALUES(?,?,?,'completed')",
      )
      .run(orgId, vehicleId, acc1).lastInsertRowid,
  )
  assert.equal(
    recordGroupConfirmedPublications(db, orgId, jobId, vehicleId, acc1, [
      'Feirão Criciúma Oficial | https://www.facebook.com/groups/feirao-criciuma-100',
    ]),
    1,
  )
  // Replaying same job must be idempotent (0 additional rows).
  assert.equal(
    recordGroupConfirmedPublications(db, orgId, jobId, vehicleId, acc1, [
      'Feirão Criciúma Oficial | https://www.facebook.com/groups/feirao-criciuma-100',
    ]),
    0,
  )

  // Query GET /api/groups/intelligence and check consolidated summary, growth, profiles & filters.
  const intel = await api('/groups/intelligence?sortBy=members_desc')
  assert.equal(intel.ok, true)
  assert.equal(intel.summary.totalRegistered, 5)
  assert.equal(intel.summary.totalWithData, 4)
  assert.equal(intel.summary.grossMembersSum, 21200 + 1200 + 850 + 850)
  assert.equal(intel.summary.averageMembersPerGroup, Math.round((21200 + 1200 + 850 + 850) / 4))
  assert.equal(intel.summary.hasApproximateValues, true)
  assert.equal(intel.summary.grossMembersDisclaimer, GROSS_MEMBERS_DISCLAIMER)
  assert.match(
    intel.summary.grossMembersDisclaimer,
    /Não representa alcance real nem pessoas únicas/i,
  )
  assert.equal(intel.summary.confirmedPublicationsTotal, 1)
  assert.equal(intel.groups[0].groupKey, 'feirao-criciuma-100')
  assert.equal(intel.groups[0].growth7d.delta, 400) // 21200 - 20800
  assert.equal(intel.groups[0].growth30d.delta, 1200) // 21200 - 20000
  assert.equal(intel.groups[0].growth90d.delta, 3200) // 21200 - 18000
  assert.equal(intel.groups[0].participatingProfiles.length, 2)
  assert.equal(intel.groups[0].confirmedPublications, 1)
  assert.equal(intel.groups[0].stale, false)
  assert.equal(intel.summary.topGrowingGroups[0].id, feirao.id)
  assert.equal(intel.summary.topGrowingGroups[0].delta, 1200)
  assert.equal(intel.summary.profileCoverage.length, 2)
  const cov1 = intel.summary.profileCoverage.find((p) => p.accountId === acc1)
  assert.equal(cov1.totalGroups, 4)
  assert.equal(cov1.confirmedPublications, 1)

  // Filters: category, region, staleOnly, sortBy=members_asc
  const motosOnly = await api('/groups/intelligence?category=Motos')
  assert.equal(motosOnly.groups.length, 1)
  assert.equal(motosOnly.groups[0].groupKey, 'motos-sc-99')
  const staleOnly = await api('/groups/intelligence?staleOnly=1')
  assert.ok(staleOnly.groups.some((g) => g.groupKey === 'sem-coleta'))
  assert.ok(staleOnly.groups.some((g) => g.groupKey === 'motos-sc-99'))
  assert.ok(!staleOnly.groups.some((g) => g.groupKey === 'feirao-criciuma-100'))
  const regionFiltered = await api(
    '/groups/intelligence?region=' + encodeURIComponent('Criciúma - SC'),
  )
  assert.equal(regionFiltered.groups.length, 2)
  const ascSorted = await api('/groups/intelligence?sortBy=members_asc')
  assert.equal(ascSorted.groups[0].memberCount, 0)

  // History endpoint GET /api/groups/:id/history
  const hist = await api(`/groups/${feirao.id}/history?days=120`)
  assert.equal(hist.ok, true)
  assert.equal(hist.points.length, 4)
  assert.equal(hist.growth.d7.delta, 400)
  assert.equal(hist.growth.d30.delta, 1200)
  assert.equal(hist.growth.d90.delta, 3200)
  assert.equal(hist.publications.length, 1)
  assert.equal(hist.publications[0].jobId, jobId)

  // PATCH /api/groups/:id/metadata
  const metaRes = await api(`/groups/${feirao.id}/metadata`, {
    method: 'PATCH',
    body: JSON.stringify({ category: 'Veículos', city: 'Criciúma', state: 'SC', active: true }),
  })
  assert.equal(metaRes.ok, true)
  assert.equal(metaRes.group.category, 'Veículos')

  // CSV Export endpoint & formula injection neutralization
  const csvResp = await fetch(`${server.base}/groups/export.csv?sortBy=members_desc`, {
    headers: { Authorization: `Bearer ${login.token}` },
  })
  assert.equal(csvResp.status, 200)
  assert.match(String(csvResp.headers.get('content-type')), /text\/csv/i)
  const csvBytes = Buffer.from(await csvResp.arrayBuffer())
  assert.deepEqual(
    [...csvBytes.subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    'HTTP CSV must start with UTF-8 BOM',
  )
  const csvBody = csvBytes.toString('utf8')
  assert.ok(csvBody.startsWith('\uFEFFNome;ID Estável;URL;Categoria;'))
  assert.ok(csvBody.includes('21,2 mil membros;Sim;400;1200;3200'))
  assert.ok(
    csvBody.includes("'=CMD|Motos SC"),
    'Spreadsheet formulas in group names must be neutralized',
  )
  // Pure service CSV check matches HTTP export
  const directCsv = exportGroupsIntelligenceCsv(
    getGroupsIntelligence(db, orgId, { sortBy: 'members_desc' }),
  )
  assert.equal(directCsv, csvBody)

  // Cross-org isolation on intelligence & history
  assert.equal(getGroupHistory(db, foreignOrg, feirao.id), null)
  assert.equal(getGroupsIntelligence(db, foreignOrg).summary.totalRegistered, 0)

  // UI contract sanity checks
  const uiSource = await readFile(
    new URL('../src/GroupsIntelligenceView.tsx', import.meta.url),
    'utf8',
  )
  assert.ok(uiSource.includes('não representa alcance real ou pessoas únicas'))
  assert.ok(uiSource.includes('Crescimento (7d / 30d / 90d)'))
  assert.ok(uiSource.includes('Exportar CSV'))
  assert.ok(uiSource.includes('MemberGrowthChart'))

  console.log(
    '✓ Inteligência de grupos: histórico 7/30/90d, anti-duplicidade, proteção contra zero, perfis, publicações confirmadas, API e CSV validados.',
  )
} finally {
  db.close()
  await server.close()
}
