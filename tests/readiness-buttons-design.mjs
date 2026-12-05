import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildPriorityPendings,
  computeOperationalKpis,
  summarizeCentralControl,
  summarizeProfileCard,
} from '../src/central-autonomy-view-model.ts'

const ui = readFileSync('src/ReadinessDashboard.tsx', 'utf8')
const css = readFileSync('src/styles.css', 'utf8')
const compactCss = readFileSync('src/central-autonomy.css', 'utf8')
const autonomy = readFileSync('src/CentralAutonomyPanel.tsx', 'utf8')
const viewModel = readFileSync('src/central-autonomy-view-model.ts', 'utf8')
const normalizedAutonomy = autonomy.replace(/\s+/g, ' ')
const normalizedCombined = (autonomy + '\n' + viewModel).replace(/\s+/g, ' ')

// 1. Existing safety, confirmation, endpoints and readiness button classes must remain intact.
for (const path of [
  '/health/readiness',
  '/health/backups',
  '/health/backups/verify',
  '/health/backups/restore-drill',
])
  assert(ui.includes(path), 'Required endpoint unchanged: ' + path)

assert(ui.includes("confirmation: 'TESTAR_RESTAURACAO_ISOLADA'"))
assert(ui.includes('window.confirm('))
for (const action of [
  'onClick={() => void listBackups()}',
  'onClick={() => void verifyBackup(backup.id)}',
  'onClick={() => void restoreTest(backup.id)}',
  'onClick={() => navigate(guide.destination)}',
  'onClick={() => void load()}',
])
  assert(ui.includes(action), 'Interactive control not wired: ' + action)

for (const classname of [
  'readiness-guide-trigger',
  'readiness-guide-chevron',
  'readiness-guide-actions',
  'readiness-button--primary',
  'readiness-button--outline',
  'readiness-button--quiet',
  'readiness-backup-actions',
]) {
  assert(ui.includes(classname), 'UI must use class: ' + classname)
  assert(css.includes('.' + classname), 'Design style must define class: ' + classname)
}

assert(css.includes('.theme-dark .readiness-dashboard'), 'Provide dark-theme support')
assert(css.includes(':focus-visible'), 'Include keyboard focus')
assert(css.includes(':disabled'), 'Include disabled states')
assert(css.includes('@media (max-width: 700px)'), 'Include small-screen layouts')
assert(compactCss.includes('.theme-dark .readiness-dashboard'), 'Compact CSS needs dark theme')
assert(compactCss.includes(':focus-visible'), 'Compact CSS needs keyboard focus')
assert(compactCss.includes('@media (max-width: 1200px)'), 'Compact CSS needs tablet breakpoint')
assert(compactCss.includes('@media (max-width: 700px)'), 'Compact CSS needs mobile breakpoint')
console.log(
  '✓ Readiness buttons: actions preserved, backup confirmation retained, focus and dark theme styled',
)

// 2. Central autonomy panel contracts, simplified operational wording, and section ordering (1 -> 8).
assert(ui.includes('<CentralAutonomyPanel') && ui.includes('api={api}'))
for (const fragment of [
  'expectedRevision: report.revision',
  "confirm: 'activate_managed_stopped'",
  "confirm: 'dispatch_manual_execution'",
  '/operations/autonomy/dispatch',
  "onClick={() => void apply('pause')}",
  'Confirmar alteração',
  'Selecionar todos os associados',
  'Autorização global desligada',
  'Aplicação da política não confirmada',
  'Sem comunicação recente',
  'Sem sinal recente',
  'Modo configurado',
  'Situação atual',
  'Login no Facebook não verificado',
  'Conectado, aguardando autorização',
  'Autônomo completo (full)',
  'Disparar execução manual',
  'Histórico do orquestrador',
  'command_state_unavailable',
  'Diagnóstico operacional:',
  'Política: enviada rev.',
  'Em recuperação',
  'report.activationReadiness.ready',
  'window.setInterval',
  'mutation.current',
  'report.truncated',
  'Preparar controle central',
  'Autorizar consumo global',
  'Pausar todos',
  'Detalhes técnicos',
])
  assert(normalizedCombined.includes(fragment), 'Central autonomy panel missing: ' + fragment)

// Legacy verbose labels replaced per Section 7 must not appear in the panel.
for (const removed of [
  'Estado desejado:',
  'Estado efetivo:',
  'Disponível sem autorização de despacho',
])
  assert(!normalizedCombined.includes(removed), 'Deprecated wording still present: ' + removed)

assert(!autonomy.includes('/extension/jobs/'), 'Panel must not dispatch jobs or publish')
assert(!viewModel.includes('/extension/jobs/'), 'View model must not dispatch jobs or publish')

// Verify exact 1 -> 8 visual order across ReadinessDashboard + CentralAutonomyPanel.
const panelOrder = [
  'Indicadores operacionais',
  'Controle central',
  'Perfis executores',
  'Pendências prioritárias',
  '{children}',
  'Histórico e detalhes técnicos',
]
let lastPos = -1
for (const marker of panelOrder) {
  const pos = autonomy.indexOf(marker)
  assert(pos > lastPos, `Expected section "${marker}" in strict order (pos ${pos} > ${lastPos})`)
  lastPos = pos
}
const pageOrder = [
  'sa-header',
  '<CentralAutonomyPanel',
  'Integrações, segurança e recuperação',
  'Assistente de correção guiada',
]
let pagePos = -1
for (const marker of pageOrder) {
  const pos = ui.indexOf(marker)
  assert(pos > pagePos, `Expected page section "${marker}" in strict order`)
  pagePos = pos
}
console.log(
  '✓ Central autonomy panel: 8-section order, simplified wording, revision-bound actions and batch selection.',
)

// 3. Polling lifecycle and stale-response fences remain strictly preserved.
for (const fragment of [
  'const controller = new AbortController()',
  'window.setTimeout(refresh, 0)',
  'window.setInterval(refresh, 20000)',
  'controller.abort()',
  'window.clearTimeout(initial)',
  'window.clearInterval(timer)',
  '!signal?.aborted && id === sequence.current && !mutation.current',
])
  assert(normalizedAutonomy.includes(fragment), 'Autonomy polling lifecycle missing: ' + fragment)
assert(!normalizedAutonomy.includes('window.clearInterval(timer); sequence.current++'))
assert(!autonomy.includes('window.clearInterval(timer);sequence.current++'))
console.log('✓ Central autonomy polling: deferred initial read, cleanup and stale response fences.')

// 4. Voluntary pause release and emergency review controls remain strictly preserved.
for (const fragment of [
  'release_voluntary_pauses',
  'Retomar pausas voluntárias',
  'resumeTargets',
  'p.pauseRelease?.eligible && p.pauseRelease.pauseId === t.pauseId',
  "action === 'resume' ? '/resume'",
  'Pausa de emergência — revisão local obrigatória',
  'Retomada voluntária solicitada',
])
  assert(normalizedCombined.includes(fragment), 'Voluntary resume panel missing: ' + fragment)
const popup = readFileSync('extension/popup.js', 'utf8')
const normalizedPopup = popup.replace(/\s+/g, ' ')
for (const fragment of [
  "centralManagedSeen ? 'emergency_pause' : 'operator_pause'",
  'releasedEmergencyPause',
  'window.confirm(',
  'Revisar pausa de emergência',
])
  assert(normalizedPopup.includes(fragment), 'Emergency review control missing: ' + fragment)
console.log(
  '✓ Voluntary release UI: explicit confirmation, selected generations and separate emergency review.',
)

// 5. Automated WCAG AA contrast check (>= 4.5:1) for all semantic badge tokens resolved from design-system/tokens.json.
function relativeLuminance(hex) {
  const clean = hex.replace('#', '')
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(clean.slice(offset, offset + 2), 16) / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
function contrastRatio(hexA, hexB) {
  const lumA = relativeLuminance(hexA)
  const lumB = relativeLuminance(hexB)
  const [hi, lo] = lumA >= lumB ? [lumA, lumB] : [lumB, lumA]
  return (hi + 0.05) / (lo + 0.05)
}
const saMapping = {
  '--sa-ok-bg': 'var(--af-ok-bg)',
  '--sa-ok-border': 'var(--af-ok-border)',
  '--sa-ok-fg': 'var(--af-ok-fg)',
  '--sa-active-bg': 'var(--af-info-bg)',
  '--sa-active-border': 'var(--af-info-border)',
  '--sa-active-fg': 'var(--af-info-fg)',
  '--sa-warn-bg': 'var(--af-warn-bg)',
  '--sa-warn-border': 'var(--af-warn-border)',
  '--sa-warn-fg': 'var(--af-warn-fg)',
  '--sa-danger-bg': 'var(--af-danger-bg)',
  '--sa-danger-border': 'var(--af-danger-border)',
  '--sa-danger-fg': 'var(--af-danger-fg)',
}
for (const [saVar, afRef] of Object.entries(saMapping)) {
  assert(
    compactCss.includes(`${saVar}: ${afRef};`),
    `central-autonomy.css must bind ${saVar} to semantic token ${afRef} (no parallel hardcoded palette)`,
  )
}
const tokensCatalog = JSON.parse(readFileSync('design-system/tokens.json', 'utf8'))
const palettesToCheck = [
  ['light', tokensCatalog.color.light],
  ['dark', tokensCatalog.color.dark],
  ...tokensCatalog.themes.map((t) => [t.id, t.tokens]),
]
for (const [themeName, palette] of palettesToCheck) {
  for (const kind of ['ok', 'info', 'warn', 'danger']) {
    const bg = palette.badges?.[kind]?.bg
    const fg = palette.badges?.[kind]?.fg
    assert(bg && fg, `Missing semantic color tokens for ${themeName}/${kind}`)
    const ratio = contrastRatio(bg, fg)
    assert(
      ratio >= 4.5,
      `WCAG AA contrast failure in ${themeName}/${kind}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
    )
  }
}
console.log(
  '✓ Contrast check: all 10 themes + light semantic palettes bound via --af-* pass WCAG AA (>= 4.5:1).',
)

// 6. Comprehensive view-model tests across all 10 required operational states.
function makeProfile(overrides = {}) {
  return {
    accountId: 1,
    label: 'Perfil Alpha',
    browserProfile: 'Profile 1',
    platform: 'facebook',
    desiredMode: 'supervised',
    observed: { state: 'enabled', activeJobs: 0, reviewJobs: 0, guidance: '' },
    desiredAutomaticConsumption: true,
    acknowledgedRevision: 5,
    synchronization: {
      state: 'received',
      receivedRevision: 5,
      protocol: 3,
      localPause: 'none',
      observedAt: '2026-11-30T12:00:00Z',
      applied: true,
    },
    policySync: {
      sentRevision: 5,
      receivedRevision: 5,
      appliedRevision: 5,
      state: 'applied',
    },
    application: { revision: 5, running: true, reportedAt: '2026-11-30T12:00:00Z' },
    pauseRelease: { eligible: false, pauseId: null, pending: false },
    activeCommand: null,
    lastDecision: null,
    executor: {
      availability: 'available',
      operationalState: 'eligible',
      extensionConnected: true,
      authConfirmed: true,
      profileAvailable: true,
      profileAuthorized: true,
      profileEligibleForExecution: true,
      profileExecuting: false,
      profileBlocked: false,
      profileRecovering: false,
      recoveringJobId: null,
      recoveryUntil: null,
      lastSeenAt: '2026-11-30T12:00:00Z',
      protocolVersion: 3,
      protocolCompatible: true,
      authState: 'ok',
      executionState: 'idle',
      currentJob: null,
      queue: {
        pendingCount: 3,
        nextScheduledAt: null,
        used: 2,
        dailyLimit: 10,
        remaining: 8,
        retryAfterSeconds: 0,
        nextAllowedAt: null,
      },
      lastFailure: null,
      nextPlannedAction: 'Aguardando próximo ciclo de despacho.',
      blockReason: null,
    },
    pendingJobs: [],
    ...overrides,
  }
}

function makeReport(overrides = {}) {
  return {
    protocolVersion: 3,
    orchestrationMode: 'server_dispatched',
    enforcement: 'managed_guard',
    enabled: true,
    revision: 5,
    truncated: false,
    summary: {
      onlineProfiles: 1,
      offlineProfiles: 0,
      compatibleProfiles: 1,
      pendingJobsCount: 3,
      activeJobsCount: 0,
      reviewJobsCount: 0,
      errorJobsCount: 0,
      recoveries24h: 0,
      openConflictsCount: 0,
      alerts24h: 0,
      modesCount: { disabled: 0, manual: 0, supervised: 1, full: 0 },
    },
    recentDecisions: [],
    recentRecoveries: [],
    profiles: [makeProfile()],
    activationReadiness: {
      ready: false,
      blockers: ['already_managed'],
      activeWork: 0,
      activeCommands: 0,
      commandStateUnavailable: false,
      compatibleAccountIds: [1],
    },
    ...overrides,
  }
}

// State 1: Modo legado (ready & command_state_unavailable blocked)
{
  const legacyReady = makeReport({
    enforcement: 'staged_only',
    enabled: false,
    activationReadiness: {
      ready: true,
      blockers: [],
      activeWork: 0,
      activeCommands: 0,
      commandStateUnavailable: false,
      compatibleAccountIds: [1],
    },
  })
  const ctrl = summarizeCentralControl(legacyReady, '')
  assert.equal(ctrl.managed, false)
  assert.equal(ctrl.primaryAction, 'activate')
  assert(ctrl.nextRecommendedAction.includes('Preparar controle central'))

  const legacyBlocked = makeReport({
    enforcement: 'staged_only',
    enabled: false,
    activationReadiness: {
      ready: false,
      blockers: ['command_state_unavailable', 'legacy_automation_enabled'],
      activeWork: null,
      activeCommands: null,
      commandStateUnavailable: true,
      compatibleAccountIds: [],
    },
  })
  const blockedCtrl = summarizeCentralControl(legacyBlocked, '')
  assert.equal(blockedCtrl.tone, 'danger')
  assert(blockedCtrl.blockers.some((b) => b.code === 'command_state_unavailable'))
  const pendings = buildPriorityPendings(legacyBlocked, null, '', '')
  assert(
    pendings.some((p) => p.id === 'global:command_state_unavailable' && p.severity === 'blocker'),
  )
}

// State 2: Central preparada, porém parada
{
  const stopped = makeReport({
    enabled: false,
    profiles: [
      makeProfile({
        executor: {
          ...makeProfile().executor,
          operationalState: 'available_standby',
          profileAuthorized: false,
          profileEligibleForExecution: false,
          authConfirmed: false,
          authState: 'unconfirmed',
        },
      }),
    ],
  })
  const ctrl = summarizeCentralControl(stopped, '')
  assert.equal(ctrl.primaryAction, 'enable')
  assert(ctrl.situationLabel.includes('parado'))
  const kpis = computeOperationalKpis(stopped, null)
  assert.equal(kpis.connectedProfiles, 1)
  assert.equal(kpis.eligibleProfiles, 0)
  const card = summarizeProfileCard(stopped.profiles[0], stopped)
  assert.equal(card.currentSituationLabel, 'Conectado, aguardando autorização')
  assert.equal(card.facebookAuthLabel, 'Login no Facebook não verificado')
}

// State 3: Automação central ativa
{
  const active = makeReport()
  const ctrl = summarizeCentralControl(active, '')
  assert.equal(ctrl.primaryAction, 'pause')
  assert.equal(ctrl.tone, 'ok')
  assert.equal(ctrl.situationLabel, 'Automação central ativa')
  const kpis = computeOperationalKpis(active, null)
  assert.equal(kpis.connectedProfiles, 1)
  assert.equal(kpis.eligibleProfiles, 1)
  assert.equal(kpis.pendingJobs, 3)
}

// State 4: Perfil online vs offline vs protocolo incompatível (never confuse offline with incompatible!)
{
  const offlineProfile = makeProfile({
    accountId: 2,
    label: 'Perfil Offline',
    synchronization: {
      state: 'not_reported',
      receivedRevision: null,
      protocol: null,
      localPause: null,
      observedAt: null,
      applied: false,
    },
    application: null,
    executor: {
      ...makeProfile().executor,
      availability: 'offline',
      operationalState: 'offline',
      extensionConnected: false,
      profileEligibleForExecution: false,
      protocolVersion: null,
      protocolCompatible: false,
      lastSeenAt: null,
    },
  })
  const oldProtoProfile = makeProfile({
    accountId: 3,
    label: 'Perfil Protocolo Antigo',
    synchronization: {
      state: 'received',
      receivedRevision: 5,
      protocol: 2,
      localPause: 'none',
      observedAt: '2026-11-30T12:00:00Z',
      applied: false,
    },
    executor: {
      ...makeProfile().executor,
      extensionConnected: true,
      profileEligibleForExecution: false,
      protocolVersion: 2,
      protocolCompatible: false,
    },
  })
  const report = makeReport({
    summary: { ...makeReport().summary, onlineProfiles: 1, offlineProfiles: 1 },
    profiles: [offlineProfile, oldProtoProfile],
  })
  const offlineCard = summarizeProfileCard(offlineProfile, report)
  assert.equal(offlineCard.online, false)
  assert.equal(offlineCard.protocolState, 'no_communication')
  assert.equal(offlineCard.protocolLabel, 'Sem comunicação recente')

  const incompatibleCard = summarizeProfileCard(oldProtoProfile, report)
  assert.equal(incompatibleCard.online, true)
  assert.equal(incompatibleCard.protocolState, 'incompatible')
  assert.equal(incompatibleCard.protocolLabel, 'Protocolo incompatível (v2)')
}

// State 5: Perfis bloqueados (emergência, pausa voluntária, verificação de segurança, autenticação, servidor)
{
  const emergency = makeProfile({
    accountId: 10,
    label: 'Emergência',
    synchronization: { ...makeProfile().synchronization, localPause: 'emergency_pause' },
    executor: {
      ...makeProfile().executor,
      availability: 'local_paused',
      profileEligibleForExecution: false,
      profileBlocked: true,
    },
  })
  const security = makeProfile({
    accountId: 11,
    label: 'Checkpoint',
    executor: {
      ...makeProfile().executor,
      availability: 'security_check',
      authState: 'security_checkpoint',
      profileEligibleForExecution: false,
      profileBlocked: true,
    },
  })
  const report = makeReport({ profiles: [emergency, security] })
  assert.equal(summarizeProfileCard(emergency, report).tone, 'danger')
  assert.equal(
    summarizeProfileCard(security, report).facebookAuthLabel,
    'Verificação de segurança pendente',
  )
  const pendings = buildPriorityPendings(report, null, '', '')
  assert(pendings.some((p) => p.id === 'profile:10:local_paused' && p.severity === 'blocker'))
  assert(pendings.some((p) => p.id === 'profile:11:security_check' && p.severity === 'blocker'))
}

// State 6: Perfil em recuperação
{
  const recovering = makeProfile({
    executor: {
      ...makeProfile().executor,
      operationalState: 'recovering',
      profileEligibleForExecution: false,
      profileRecovering: true,
      recoveringJobId: 42,
      recoveryUntil: '2026-11-30T12:15:00Z',
    },
  })
  const report = makeReport({ profiles: [recovering] })
  const card = summarizeProfileCard(recovering, report)
  assert.equal(card.currentSituationLabel, 'Em recuperação')
  const pendings = buildPriorityPendings(report, null, '', '')
  assert(pendings.some((p) => p.id === 'profile:1:recovering' && p.reason.includes('#42')))
}

// State 7: Política desatualizada (recebida sem confirmação de aplicação)
{
  const outdated = makeProfile({
    policySync: {
      sentRevision: 5,
      receivedRevision: 5,
      appliedRevision: 4,
      state: 'received_not_applied',
    },
    application: { revision: 4, running: true, reportedAt: '2026-11-30T11:55:00Z' },
    executor: { ...makeProfile().executor, profileEligibleForExecution: false },
  })
  const report = makeReport({ profiles: [outdated] })
  const card = summarizeProfileCard(outdated, report)
  assert.equal(card.policyOutdated, true)
  assert.equal(card.policyStatusLabel, 'Aplicação da política não confirmada')
  const pendings = buildPriorityPendings(report, null, '', '')
  assert(pendings.some((p) => p.id === 'profile:1:policy_outdated'))
}

// State 8: Publicações aguardando confirmação + deduplicação com check 'jobs' do /health/readiness
{
  const report = makeReport({
    summary: { ...makeReport().summary, reviewJobsCount: 2, openConflictsCount: 1 },
  })
  const readiness = {
    status: 'attention',
    summary: { attention: 2, configured: 5, inactive: 0, unverified: 0 },
    checks: [
      {
        id: 'jobs',
        section: 'automation',
        title: 'Revisões',
        status: 'attention',
        detail: '2 itens',
        page: 'Publicações',
      },
      {
        id: 'vault',
        section: 'security',
        title: 'Cofre',
        status: 'attention',
        detail: 'Chave pendente',
        page: 'Configurações',
      },
    ],
  }
  const pendings = buildPriorityPendings(report, readiness, '', '')
  const reviewItem = pendings.find((p) => p.id === 'global:review_jobs')
  const conflictItem = pendings.find((p) => p.id === 'global:open_conflicts')
  assert(
    reviewItem && reviewItem.scope !== 'global',
    'review_jobs must not be classified as global scope',
  )
  assert(
    conflictItem && conflictItem.scope !== 'global',
    'open_conflicts must not be classified as global scope',
  )
  assert(
    !pendings.some((p) => p.id === 'readiness:jobs'),
    'Must deduplicate jobs check against global review_jobs',
  )
  assert(pendings.some((p) => p.id === 'readiness:vault' && p.severity === 'blocker'))
  const kpis = computeOperationalKpis(report, readiness)
  assert.equal(kpis.available, true)
  assert.equal(
    kpis.criticalCount,
    kpis.openConflicts + kpis.openAlerts + kpis.criticalReadiness + kpis.commandUnavailable,
    'KPI critical total must equal the sum of its breakdown parts',
  )
}

// State 9: Falha de comunicação (API indisponível nunca assume zero)
{
  const errMsg = 'Não foi possível consultar a política central.'
  const kpis = computeOperationalKpis(null, null)
  assert.equal(kpis.available, false, 'Unavailable API must flag KPIs as unavailable')
  const ctrl = summarizeCentralControl(null, errMsg)
  assert.equal(ctrl.tone, 'danger')
  assert.equal(ctrl.primaryAction, 'none')
  const pendings = buildPriorityPendings(null, null, errMsg, '')
  assert(pendings.some((p) => p.id === 'global:autonomy_error' && p.severity === 'blocker'))
}

// State 10: Pausa global e pausa individual separadas por escopo
{
  const pausedProfile = makeProfile({
    accountId: 20,
    label: 'Perfil Pausado',
    synchronization: { ...makeProfile().synchronization, localPause: 'operator_pause' },
    pauseRelease: { eligible: true, pauseId: 'p-1', pending: false },
    executor: {
      ...makeProfile().executor,
      availability: 'local_paused',
      profileEligibleForExecution: false,
      profileBlocked: true,
    },
  })
  const report = makeReport({ enabled: false, profiles: [pausedProfile] })
  const pendings = buildPriorityPendings(report, null, '', '')
  const globalItem = pendings.find((p) => p.id === 'global:central_paused')
  const profileItem = pendings.find((p) => p.id === 'profile:20:local_paused')
  assert(globalItem && globalItem.scope === 'global')
  assert(
    profileItem &&
      profileItem.scope === 'profile' &&
      profileItem.scopeLabel.includes('Perfil Pausado'),
  )
}

console.log(
  '✓ View-model scenarios: all 10 operational states, deduplication and scope separation verified.',
)
