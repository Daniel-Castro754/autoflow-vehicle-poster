import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { jpegBase64 } from './helpers/images.mjs'
import { startTestServer, createApiClient } from './helpers/server.mjs'
import { registerSqliteFunctions } from '../server/database/schema.ts'
import {
  audienceTargetKey,
  canonicalGroupTarget,
  readJobAudiencePlan,
} from '../server/services/audience-plan.ts'
import { createMarketplaceGroupService } from '../server/services/marketplace-groups.ts'
import { consolidatedOperationalDiagnostics } from '../server/services/operational-diagnostics.ts'
import {
  functionalBuildBudgetKey,
  getExpectedExtensionBuildIdentity,
} from '../server/services/build-identity.ts'
import {
  classifyOperationalPublicationPhase,
  classifyPublicationOutcomeOrigin,
  extractLastObservedStage,
} from '../server/services/publication-evidence.ts'
import { sanitizeExecutionDiagnostics } from '../server/services/execution-diagnostics.ts'
import {
  AUTOMOBILE_REQUIRED_FIELDS,
  validationEvidenceJson,
  validationBudgetForVersion,
  evaluateSelectorRecoveryCandidate,
  jobHasUnresolvedAudienceValidation,
  recordDraftValidationStartedInTx,
} from '../server/services/selector-recovery.ts'
import {
  expireStaleExecutionCommands,
  completeExecutionCommand,
} from '../server/services/central-orchestrator.ts'

const contentSource = readFileSync(join(process.cwd(), 'extension/content.js'), 'utf8')
const selectorConfigSource = readFileSync(
  join(process.cwd(), 'extension/selector-config.js'),
  'utf8',
)
const backgroundSource = readFileSync(join(process.cwd(), 'extension/background.js'), 'utf8')

// ============================================================================
// PART 1: Content script publishListing(), inspectPublishButton(), publishGate,
//         reportResult() retry (Scenarios: draft_validation block, button missing,
//         button disabled, button ambiguous, native invalid, auth rejected,
//         single click positive confirm, uncertain error banner/challenge,
//         duplicate click prevention, transient SW retry)
// ============================================================================

function createContentPublishHarness({
  buttons = [],
  invalidCount = 0,
  errorBanner = false,
  challenge = false,
  stageText = 'Anunciar em mais locais',
  initialUrl = 'https://www.facebook.com/marketplace/create/vehicle?step=audience',
  onClickNavigate = null,
  onClickSetErrorBanner = false,
  onClickSetChallenge = false,
  onClickSetUnderReview = false,
  onClickBodyText = '',
  onClickSellingLinks = [],
  onClickThrow = false,
  runtimeMessageHandler = null,
} = {}) {
  let currentUrl = initialUrl
  let currentPathname = new URL(initialUrl).pathname
  let hasErrorBanner = errorBanner
  let hasChallenge = challenge
  let hasUnderReview = false
  let extraBodyText = ''
  let activeSellingLinks = []
  let clickCount = 0
  const runtimeMessages = []

  const makeEl = (spec, idx) => {
    const el = {
      tagName: spec.tagName || 'BUTTON',
      disabled: Boolean(spec.disabled),
      isConnected: spec.isConnected !== false,
      innerText: spec.text || 'Publicar',
      textContent: spec.text || 'Publicar',
      value: spec.value || '',
      _attrs: {
        role: spec.role || '',
        'aria-label': spec.ariaLabel ?? spec.text ?? 'Publicar',
        ...(spec.ariaDisabled ? { 'aria-disabled': 'true' } : {}),
      },
      getAttribute(k) {
        return this._attrs[k] ?? null
      },
      closest(sel) {
        if (sel.includes('[role="main"]') && spec.inMain !== false) return { tagName: 'MAIN' }
        return null
      },
      contains(other) {
        return other === this
      },
      getBoundingClientRect() {
        return {
          left: spec.left ?? 80 + idx * 10,
          top: spec.top ?? 640,
          right: (spec.left ?? 80) + 120,
          bottom: (spec.top ?? 640) + 40,
          width: 120,
          height: 40,
        }
      },
      scrollIntoView() {},
      focus() {},
      dispatchEvent() {
        return true
      },
      click() {
        if (onClickThrow) throw new Error('synthetic_click_failure')
        clickCount++
        if (onClickSetErrorBanner) hasErrorBanner = true
        if (onClickSetChallenge) hasChallenge = true
        if (onClickSetUnderReview) hasUnderReview = true
        if (onClickBodyText) extraBodyText = onClickBodyText
        if (onClickSellingLinks.length) activeSellingLinks = onClickSellingLinks
        if (onClickNavigate) {
          currentUrl = onClickNavigate
          currentPathname = new URL(onClickNavigate).pathname
        }
      },
    }
    return el
  }

  const buttonEls = buttons.map(makeEl)
  const invalidNodes = Array.from({ length: invalidCount }, () => ({
    tagName: 'INPUT',
    getBoundingClientRect: () => ({ left: 20, top: 200, width: 100, height: 30 }),
    getAttribute: () => 'true',
    closest: () => null,
    innerText: 'Campo inválido',
    textContent: 'Campo inválido',
  }))
  const alertNode = {
    tagName: 'DIV',
    innerText: 'Não foi possível publicar o anúncio. Tente novamente.',
    textContent: 'Não foi possível publicar o anúncio. Tente novamente.',
    getBoundingClientRect: () => ({ left: 20, top: 200, width: 300, height: 40 }),
    closest: () => null,
    getAttribute: () => 'alert',
  }

  const visibleCheckbox = {
    tagName: 'INPUT',
    type: 'checkbox',
    getBoundingClientRect: () => ({ left: 40, top: 240, width: 20, height: 20 }),
    getAttribute: () => 'checkbox',
    closest: () => null,
  }
  const documentMock = {
    body: {
      get innerText() {
        return (
          stageText +
          (hasChallenge ? ' Confirme que você é humano' : '') +
          (hasErrorBanner ? ' Não foi possível publicar o anúncio.' : '') +
          (hasUnderReview ? ' Seu anúncio está em análise no Marketplace.' : '') +
          (extraBodyText ? ' ' + extraBodyText : '')
        )
      },
      get textContent() {
        return this.innerText
      },
      querySelectorAll(sel) {
        return documentMock.querySelectorAll(sel)
      },
      querySelector(sel) {
        return documentMock.querySelector(sel)
      },
    },
    getElementById: () => null,
    querySelector: (sel) => {
      if (sel === 'input[type="password"]') return hasChallenge ? { tagName: 'INPUT' } : null
      if (sel.includes('checkbox')) return visibleCheckbox
      return null
    },
    querySelectorAll: (sel) => {
      if (sel.includes('button,[role="button"]')) return buttonEls
      if (sel.includes(':invalid') || sel.includes('aria-invalid="true"')) return invalidNodes
      if (sel.includes('[role="alert"]')) return hasErrorBanner ? [alertNode] : []
      if (sel.includes('a[href*="/marketplace/item/"]'))
        return activeSellingLinks.map((item) => ({
          tagName: 'A',
          innerText: item.text || '',
          textContent: item.text || '',
          getAttribute: (k) => (k === 'href' ? item.href : null),
          closest: () => ({
            innerText: item.cardText || item.text || '',
            textContent: item.cardText || item.text || '',
          }),
        }))
      if (sel.includes('checkbox')) return [visibleCheckbox]
      return []
    },
  }

  let nowOffset = 0
  const OriginalDateNow = Date.now
  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    RegExp,
    Error,
    Promise,
    URL,
    URLSearchParams,
    Date: Object.assign(
      function (...a) {
        return new Date(...a)
      },
      {
        now: () => OriginalDateNow() + nowOffset,
        parse: Date.parse,
      },
    ),
    setTimeout: (fn, ms) => {
      let cancelled = false
      const id = { cancel: () => (cancelled = true) }
      queueMicrotask(() => {
        if (cancelled) return
        nowOffset += Math.max(Number(ms) || 100, 1000)
        fn()
      })
      return id
    },
    clearTimeout: (id) => id?.cancel?.(),
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    PointerEvent: class {
      constructor(type, init) {
        this.type = type
        Object.assign(this, init)
      }
    },
    MouseEvent: class {
      constructor(type, init) {
        this.type = type
        Object.assign(this, init)
      }
    },
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
    }),
    window: { innerWidth: 1280, innerHeight: 900, location: null },
    location: {
      get href() {
        return currentUrl
      },
      get pathname() {
        return currentPathname
      },
      get search() {
        return new URL(currentUrl).search
      },
    },
    document: documentMock,
    chrome: {
      storage: {
        local: {
          get: (_keys, cb) => {
            if (cb) cb({})
            return Promise.resolve({})
          },
        },
      },
      runtime: {
        id: 'autoflow-test-ext',
        lastError: null,
        onMessage: { addListener: () => {} },
        sendMessage: (msg, cb) => {
          runtimeMessages.push(msg)
          if (runtimeMessageHandler) {
            const resp = runtimeMessageHandler(msg)
            if (resp && resp.__runtimeError) {
              ctx.chrome.runtime.lastError = { message: resp.__runtimeError }
              cb?.(undefined)
              ctx.chrome.runtime.lastError = null
              return
            }
            cb?.(resp ?? { ok: true })
          } else {
            cb?.({ ok: true })
          }
        },
      },
    },
  })
  ctx.window.location = ctx.location
  ctx.globalThis = ctx

  vm.runInContext(selectorConfigSource, ctx)
  // Expose internal functions at end of content.js IIFE for surgical unit testing
  const instrumented = contentSource.replace(
    /chrome\.runtime\.onMessage\.addListener\(/,
    `globalThis.__TEST_EXPORTS__ = { publishListing, inspectPublishButton, detectPublicationConfirmation, reportResult, publishDispatchedJobs }; chrome.runtime.onMessage.addListener(`,
  )
  vm.runInContext(instrumented, ctx)
  return {
    exports: ctx.__TEST_EXPORTS__,
    getClickCount: () => clickCount,
    runtimeMessages,
    setUrl: (u) => {
      currentUrl = u
      currentPathname = new URL(u).pathname
    },
  }
}

// 1.1 draft_validation strictly blocked in publishListing defense-in-depth
{
  const h = createContentPublishHarness({ buttons: [{ text: 'Publicar' }] })
  const traces = []
  const res = await h.exports.publishListing(
    async () => {
      throw new Error('must never call beforeClick')
    },
    async () => {
      throw new Error('must never call checkPermission')
    },
    42,
    'doc_val_42',
    { validationOnly: true, trace: (code, d) => traces.push({ code, ...d }) },
  )
  assert.equal(res.clicked, false)
  assert.equal(res.confirmed, false)
  assert.equal(res.validationBlocked, true)
  assert.equal(h.getClickCount(), 0)
  assert.ok(traces.some((t) => t.code === 'publish_gate_blocked'))
}

// 1.2 Button missing -> unavailable, zero clicks
{
  const h = createContentPublishHarness({ buttons: [] })
  const traces = []
  const res = await h.exports.publishListing(null, null, 101, 'doc_101', {
    trace: (code, d) => traces.push({ code, ...d }),
  })
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'button_missing')
  assert.equal(h.getClickCount(), 0)
  assert.ok(
    traces.some((t) => t.code === 'publish_button_unavailable' && t.reason === 'button_missing'),
  )
}

// 1.3 Button disabled -> unavailable, zero clicks
{
  const h = createContentPublishHarness({ buttons: [{ text: 'Publicar', disabled: true }] })
  const traces = []
  const res = await h.exports.publishListing(null, null, 102, 'doc_102', {
    trace: (code, d) => traces.push({ code, ...d }),
  })
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'button_disabled')
  assert.equal(h.getClickCount(), 0)
  assert.ok(
    traces.some((t) => t.code === 'publish_button_unavailable' && t.reason === 'button_disabled'),
  )
}

// 1.4 Ambiguous buttons (2 enabled "Publicar" in main form) -> refused, zero clicks
{
  const h = createContentPublishHarness({
    buttons: [
      { text: 'Publicar', left: 80, top: 640, inMain: true },
      { text: 'Publicar', left: 85, top: 680, inMain: true },
    ],
  })
  const traces = []
  const res = await h.exports.publishListing(null, null, 103, 'doc_103', {
    trace: (code, d) => traces.push({ code, ...d }),
  })
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'button_ambiguous')
  assert.equal(h.getClickCount(), 0)
  assert.ok(
    traces.some((t) => t.code === 'publish_button_unavailable' && t.reason === 'button_ambiguous'),
  )
}

// 1.5 Native invalid form -> refused before click
{
  const h = createContentPublishHarness({ buttons: [{ text: 'Publicar' }], invalidCount: 2 })
  const traces = []
  const res = await h.exports.publishListing(null, null, 104, 'doc_104', {
    trace: (code, d) => traces.push({ code, ...d }),
  })
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'native_form_invalid')
  assert.equal(h.getClickCount(), 0)
  assert.ok(traces.some((t) => t.code === 'publish_button_unavailable'))
}

// 1.6 Authorization rejected -> emits publish_authorization_rejected + AUTOFLOW_PUBLISH_ABORTED, zero clicks
{
  const h = createContentPublishHarness({ buttons: [{ text: 'Publicar' }] })
  const traces = []
  const res = await h.exports.publishListing(
    async () => {
      throw new Error('must not call beforeClick after rejected permission')
    },
    async () => {
      throw new Error('Politica central bloqueou publicacao')
    },
    105,
    'doc_105',
    { trace: (code, d) => traces.push({ code, ...d }) },
  )
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'authorization_rejected')
  assert.equal(h.getClickCount(), 0)
  assert.ok(traces.some((t) => t.code === 'publish_authorization_requested'))
  assert.ok(traces.some((t) => t.code === 'publish_authorization_rejected'))
  assert.equal(
    h.runtimeMessages.some((m) => m.type === 'AUTOFLOW_PUBLISH_ABORTED' && m.jobId === 105),
    true,
    'Rejected publish-check preserves AUTOFLOW_PUBLISH_ABORTED notification',
  )
}

// 1.7 Single click with positive confirmation (/marketplace/item/9988776655) + duplicate click prevention
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/9988776655/',
  })
  const traces = []
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    106,
    'doc_106',
    {
      trace: (code, d) => traces.push({ code, ...d }),
      commandUid: 'cmd_pub_106',
      commandPurpose: 'publish',
    },
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, true)
  assert.equal(res.confirmationKind, 1)
  assert.equal(res.confirmationStatus, 'confirmed_listing_url')
  assert.equal(h.getClickCount(), 1)
  for (const requiredCode of [
    'publish_button_detected',
    'publish_authorization_requested',
    'publish_authorization_granted',
    'publish_intent_persisted',
    'publish_click_dispatched',
  ]) {
    assert.ok(
      traces.some((t) => t.code === requiredCode),
      `Missing required trace event: ${requiredCode}`,
    )
  }
  assert.ok(h.runtimeMessages.some((m) => m.type === 'AUTOFLOW_PUBLISH_CLICK_DISPATCHED'))

  // Second attempt on same jobId MUST be blocked as duplicate!
  const dup = await h.exports.publishListing(
    async () => {},
    async () => {},
    106,
    'doc_106',
    {
      trace: (code, d) => traces.push({ code, ...d }),
    },
  )
  assert.equal(dup.clicked, false)
  assert.equal(dup.duplicatePrevented, true)
  assert.equal(h.getClickCount(), 1)
}

// 1.8 Click followed by error banner -> uncertain fail-fast (no false confirmation)
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickSetErrorBanner: true,
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    107,
    'doc_107',
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, false)
  assert.equal(res.confirmationStatus, 'uncertain_error_banner')
  assert.equal(h.getClickCount(), 1)
}

// 1.9 Click followed by human challenge -> uncertain_challenge
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickSetChallenge: true,
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    108,
    'doc_108',
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, false)
  assert.equal(res.confirmationStatus, 'uncertain_challenge')
}

// 1.10 Synchronous click failure -> NOT reported as clicked:true, calls AUTOFLOW_PUBLISH_ABORTED
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickThrow: true,
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    109,
    'doc_109',
  )
  assert.equal(res.clicked, false)
  assert.equal(res.reason, 'click_dispatch_failed')
  assert.ok(h.runtimeMessages.some((m) => m.type === 'AUTOFLOW_PUBLISH_ABORTED'))
}

// 1.11 Transient persistence failure on reportResult() -> retries and succeeds
{
  let calls = 0
  const h = createContentPublishHarness({
    runtimeMessageHandler: () => {
      calls++
      if (calls === 1) return { __runtimeError: 'Receiving end does not exist' }
      return { ok: true }
    },
  })
  const ok = await h.exports.reportResult({ type: 'AUTOFLOW_FILL_RESULT', jobId: 110 })
  assert.equal(ok, true)
  assert.equal(calls, 2)
}

// 1.12 P0.2 Scenario 2: Generic navigation to /marketplace/you/selling WITHOUT correlated listing -> NOT confirmed (uncertain)
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    111,
    'doc_111',
    { expectedListingTokens: ['Corolla', 'Toyota', '2023'] },
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, false)
  assert.equal(res.confirmationKind, 0)
  assert.equal(res.confirmationStatus, 'uncertain_generic_navigation')
  assert.equal(res.listingState, 'uncertain')
}

// 1.13 P0.2 Scenario 3: Navigation to preexisting/unrelated listing -> NOT confirmed
{
  // (a) Redirect to preexisting item ID already present in initialUrl query param
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    initialUrl: 'https://www.facebook.com/marketplace/create/vehicle?step=audience&item_id=44444',
    onClickNavigate: 'https://www.facebook.com/marketplace/item/44444/',
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    112,
    'doc_112',
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, false)
  assert.equal(res.confirmationStatus, 'uncertain_preexisting_listing')
  assert.equal(res.listingState, 'uncertain')

  // (b) Redirect to /marketplace/you/selling containing ONLY an unrelated vehicle listing
  const hUnrelated = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/555444333',
        text: 'Honda Civic 2019 Touring',
        cardText: 'Honda Civic 2019 Touring - Ativo',
      },
    ],
  })
  const resUnrelated = await hUnrelated.exports.publishListing(
    async () => {},
    async () => {},
    1120,
    'doc_1120',
    { expectedListingTokens: ['Corolla', 'Toyota', '2023'] },
  )
  assert.equal(resUnrelated.clicked, true)
  assert.equal(resUnrelated.confirmed, false)
  assert.equal(resUnrelated.confirmationStatus, 'uncertain_generic_navigation')
  assert.equal(resUnrelated.listingState, 'uncertain')
}

// 1.14 P0.2 Scenario 4: Correlated listing in /marketplace/you/selling DOM -> confirmed with verified ID & URL
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/888999777',
        text: 'Toyota Corolla 2023 XEi',
        cardText: 'Toyota Corolla 2023 XEi - Ativo',
      },
    ],
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    113,
    'doc_113',
    { expectedListingTokens: ['Corolla', 'Toyota', '2023'] },
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, true)
  assert.equal(res.confirmationKind, 2)
  assert.equal(res.confirmationStatus, 'confirmed_correlated_selling_list')
  assert.equal(res.externalListingId, '888999777')
  assert.equal(res.listingState, 'active')
}

// 1.15 P0.2 Scenario 5: Redirect followed by error banner or challenge -> NOT confirmed (uncertain)
{
  const hErr = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/999000111/',
    onClickSetErrorBanner: true,
  })
  const resErr = await hErr.exports.publishListing(
    async () => {},
    async () => {},
    114,
    'doc_114',
  )
  assert.equal(resErr.clicked, true)
  assert.equal(resErr.confirmed, false)
  assert.equal(resErr.confirmationStatus, 'uncertain_error_banner')
  assert.equal(resErr.listingState, 'uncertain')

  const hCh = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/999000222/',
    onClickSetChallenge: true,
  })
  const resCh = await hCh.exports.publishListing(
    async () => {},
    async () => {},
    115,
    'doc_115',
  )
  assert.equal(resCh.clicked, true)
  assert.equal(resCh.confirmed, false)
  assert.equal(resCh.confirmationStatus, 'uncertain_challenge')
  assert.equal(resCh.listingState, 'uncertain')
}

// 1.16 P0.2 Scenario 6: Listing under review ("em análise") -> differentiated as under_review
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickSetUnderReview: true,
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    116,
    'doc_116',
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, true)
  assert.equal(res.confirmationStatus, 'confirmed_under_review')
  assert.equal(res.listingState, 'under_review')
}

// 1.17 P0.3: Audience revalidation failing AFTER beforeClick() aborts safely with zero click
{
  let allowAudience = true
  const h = createContentPublishHarness({ buttons: [{ text: 'Publicar' }] })
  const res = await h.exports.publishListing(
    async () => {
      // Simulate audience checkboxes disappearing during /publish-started roundtrip
      allowAudience = false
    },
    async () => {},
    117,
    'doc_117',
    {
      revalidateBeforeClick: () =>
        allowAudience ? { ok: true } : { ok: false, reason: 'groups_selection_lost_before_click' },
    },
  )
  assert.equal(res.clicked, false)
  assert.equal(res.abortedBeforeClick, true)
  assert.equal(res.reason, 'groups_selection_lost_before_click')
  assert.equal(h.getClickCount(), 0)
  assert.ok(h.runtimeMessages.some((m) => m.type === 'AUTOFLOW_PUBLISH_ABORTED'))
}

// 1.18 Final Contract Scenario 1: Navigation to unknown /marketplace/item/<id> belonging to ANOTHER vehicle -> NOT confirmed
{
  const h = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/777111222/',
    onClickBodyText: 'Honda Civic 2019 Touring R$ 112.000 68.000 km Ativo',
  })
  const res = await h.exports.publishListing(
    async () => {},
    async () => {},
    118,
    'doc_118',
    {
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
      expectedListingTokens: ['Nivus', 'Volkswagen', '2022'],
    },
  )
  assert.equal(res.clicked, true)
  assert.equal(res.confirmed, false)
  assert.equal(res.confirmationStatus, 'uncertain_unrelated_listing')
  assert.equal(res.listingState, 'uncertain')
}

// 1.19 Final Contract Scenario 2: Same make + year, DIFFERENT model (Volkswagen Nivus 2022 vs Volkswagen Polo 2022)
{
  // (a) /marketplace/you/selling card with Volkswagen Polo 2022
  const hSelling = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/777222333',
        text: 'Volkswagen Polo 2022 Highline',
        cardText: 'Volkswagen Polo 2022 Highline R$ 94.000 35.000 km Ativo',
      },
    ],
  })
  const resSelling = await hSelling.exports.publishListing(
    async () => {},
    async () => {},
    119,
    'doc_119',
    {
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
      expectedListingTokens: ['Nivus', 'Volkswagen', '2022'],
    },
  )
  assert.equal(resSelling.clicked, true)
  assert.equal(resSelling.confirmed, false)
  assert.equal(resSelling.confirmationStatus, 'uncertain_generic_navigation')
  assert.equal(resSelling.listingState, 'uncertain')

  // (b) Even with flat expectedListingTokens ONLY (no structured expectedListing), Polo 2022 MUST NOT match Nivus 2022!
  const hFlat = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/777222334',
        text: 'Volkswagen Polo 2022',
        cardText: 'Volkswagen Polo 2022 - Ativo',
      },
    ],
  })
  const resFlat = await hFlat.exports.publishListing(
    async () => {},
    async () => {},
    1190,
    'doc_1190',
    { expectedListingTokens: ['Volkswagen', 'Nivus', '2022'] },
  )
  assert.equal(resFlat.clicked, true)
  assert.equal(resFlat.confirmed, false)
  assert.equal(resFlat.confirmationStatus, 'uncertain_generic_navigation')
}

// 1.20 Final Contract Scenario 3: Multiple candidate listings -> ambiguous rejected; complementary price/km disambiguates!
{
  // (a) Two equally plausible Volkswagen Nivus 2022 listings -> MUST reject as uncertain_ambiguous_listing
  const hAmb = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/888000111',
        text: 'Volkswagen Nivus 2022',
        cardText: 'Volkswagen Nivus 2022 Ativo',
      },
      {
        href: '/marketplace/item/888000222',
        text: 'Volkswagen Nivus 2022',
        cardText: 'Volkswagen Nivus 2022 Ativo',
      },
    ],
  })
  const resAmb = await hAmb.exports.publishListing(
    async () => {},
    async () => {},
    120,
    'doc_120',
    {
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
    },
  )
  assert.equal(resAmb.clicked, true)
  assert.equal(resAmb.confirmed, false)
  assert.equal(resAmb.confirmationStatus, 'uncertain_ambiguous_listing')
  assert.equal(resAmb.listingState, 'uncertain')

  // (b) Two Volkswagen Nivus 2022 cards where ONLY the second has matching complementary price & mileage -> picks second!
  const hDisamb = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/you/selling',
    onClickSellingLinks: [
      {
        href: '/marketplace/item/888000333',
        text: 'Volkswagen Nivus 2022',
        cardText: 'Volkswagen Nivus 2022 Ativo',
      },
      {
        href: '/marketplace/item/888000444',
        text: 'Volkswagen Nivus 2022 Highline',
        cardText: 'Volkswagen Nivus 2022 Highline R$ 119.900 42.000 km Ativo',
      },
    ],
  })
  const resDisamb = await hDisamb.exports.publishListing(
    async () => {},
    async () => {},
    1201,
    'doc_1201',
    {
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
    },
  )
  assert.equal(resDisamb.clicked, true)
  assert.equal(resDisamb.confirmed, true)
  assert.equal(resDisamb.externalListingId, '888000444')
  assert.equal(resDisamb.listingState, 'active')
}

// 1.21 Final Contract Scenario 4: Redirect to /marketplace/item/<id> differentiates under_review vs submitted vs active!
{
  // (a) Under review after redirect
  const hReview = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/777555666/',
    onClickBodyText:
      'Volkswagen Nivus 2022 R$ 119.900 — Seu anúncio está em análise no Marketplace.',
  })
  const resReview = await hReview.exports.publishListing(
    async () => {},
    async () => {},
    121,
    'doc_121',
    {
      expectedListing: { make: 'Volkswagen', model: 'Nivus', year: '2022', price: 119900 },
    },
  )
  assert.equal(resReview.clicked, true)
  assert.equal(resReview.confirmed, true)
  assert.equal(resReview.confirmationStatus, 'confirmed_under_review')
  assert.equal(resReview.listingState, 'under_review')
  assert.equal(resReview.externalListingId, '777555666')

  // (b) Correlated /marketplace/item/<id> WITHOUT explicit "active" indicator -> classified as 'submitted', NOT blindly 'active'!
  const hSubmitted = createContentPublishHarness({
    buttons: [{ text: 'Publicar' }],
    onClickNavigate: 'https://www.facebook.com/marketplace/item/777555777/',
    onClickBodyText: 'Volkswagen Nivus 2022 R$ 119.900 42.000 km',
  })
  const resSub = await hSubmitted.exports.publishListing(
    async () => {},
    async () => {},
    1210,
    'doc_1210',
    {
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
    },
  )
  assert.equal(resSub.clicked, true)
  assert.equal(resSub.confirmed, true)
  assert.equal(resSub.confirmationStatus, 'confirmed_listing_url')
  assert.equal(resSub.listingState, 'submitted')
  assert.equal(resSub.externalListingId, '777555777')
}

console.log(
  '✓ Part 1 (21 content.js publishListing/button/gate/audience-revalidation/discriminating-correlation tests): all assertions passed.',
)

// ============================================================================
// PART 2: Background script tab closure verification, premature closure,
//         redirect during confirmation, SW restart with pendingPublishes,
//         offline outbox preservation when token/API unavailable
// ============================================================================

function createBackgroundHarness({
  initialStorage = {},
  removeTabFails = false,
  observedTabUrl = 'https://www.facebook.com/marketplace/create/vehicle',
  fetchHandler = null,
  tabMessageHandler = null,
} = {}) {
  const stored = structuredClone(initialStorage)
  const listeners = { message: null, tabRemoved: null, tabUpdated: null }
  const removedTabs = []
  const fetchCalls = []

  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.14.0' }),
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => (listeners.message = fn) },
    },
    alarms: {
      get: (_n, cb) => cb?.(null),
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const list = Array.isArray(keys)
            ? keys
            : typeof keys === 'string'
              ? [keys]
              : Object.keys(stored)
          const out = {}
          for (const k of list) if (Object.hasOwn(stored, k)) out[k] = structuredClone(stored[k])
          if (cb) {
            cb(out)
            return
          }
          return Promise.resolve(out)
        },
        set: (vals, cb) => {
          Object.assign(stored, structuredClone(vals))
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
        remove: (keys, cb) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete stored[k]
          if (cb) {
            cb()
            return
          }
          return Promise.resolve()
        },
      },
    },
    tabs: {
      query: (_q, cb) => (cb ? cb([]) : Promise.resolve([])),
      get: (tabId, cb) => {
        cb?.({
          id: tabId,
          url: observedTabUrl,
          status: 'complete',
          discarded: false,
        })
      },
      sendMessage: (tabId, msg, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb
        const reply =
          typeof tabMessageHandler === 'function'
            ? tabMessageHandler(tabId, msg)
            : { active: false }
        if (callback) {
          callback(reply)
          return
        }
        return Promise.resolve(reply)
      },
      remove: async (tabId) => {
        removedTabs.push(tabId)
        if (removeTabFails) throw new Error('No tab with id: ' + tabId)
      },
      onRemoved: { addListener: (fn) => (listeners.tabRemoved = fn) },
      onUpdated: { addListener: (fn) => (listeners.tabUpdated = fn) },
    },
  }

  const ctx = vm.createContext({
    chrome,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Error,
    Promise,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    importScripts: () => {},
    fetch: async (url, init) => {
      fetchCalls.push({ url, init })
      if (fetchHandler) return fetchHandler(url, init)
      if (String(url).includes('/fill-result')) {
        let parsed = {}
        try {
          parsed = JSON.parse(String(init?.body || '{}'))
        } catch {
          /* ignore */
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            status: parsed.published === true ? 'completed' : 'awaiting_confirmation',
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      }
    },
  })
  ctx.globalThis = ctx
  const instrumentedBg =
    backgroundSource +
    '\nglobalThis.__BG_EXPORTS__ = { safeRemoveTab, acknowledgeResult, validatePendingTab, queueFillResult, deliverResult, consultPendingPublications };'
  vm.runInContext(instrumentedBg, ctx)

  const sendMessage = (msg, sender = {}) =>
    new Promise((resolve) => {
      listeners.message(msg, sender, (resp) => resolve(resp))
    })

  return {
    stored,
    listeners,
    removedTabs,
    fetchCalls,
    exports: ctx.__BG_EXPORTS__,
    sendMessage,
  }
}

// 2.1 Expected tab closure after terminal draft_validation -> records closed:true + tabClosureHistory
{
  const h = createBackgroundHarness({
    initialStorage: {
      token: 'tok-bg-1',
      pendingJob: {
        jobId: 4,
        accountId: 3,
        leaseToken: 'lease_val_4',
        tabId: 77,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_val_4',
        commandUid: 'cmd_val_51',
        commandPurpose: 'draft_validation',
      },
      pendingResults: {
        '4:lease_val_4': {
          jobId: 4,
          leaseToken: 'lease_val_4',
          version: 'v1',
          payload: {
            documentId: 'doc_val_4',
            published: false,
            publishAttempted: false,
            draftValidation: {
              validationCompleted: true,
              validationTerminal: true,
              tabCloseReason: 'audience_ready_groups_validated',
              audienceStage: { state: 'audience_ready', transitionPending: false },
            },
          },
        },
      },
    },
  })
  await h.exports.acknowledgeResult(h.stored.pendingResults['4:lease_val_4'], {
    ok: true,
    status: 'pending',
    draftValidation: { passed: true },
  })
  assert.deepEqual(h.removedTabs, [77])
  assert.equal(h.stored.lastValidationTabClosure.closed, true)
  assert.equal(h.stored.lastValidationTabClosure.requested, true)
  assert.equal(h.stored.lastValidationTabClosure.commandUid, 'cmd_val_51')
  assert.ok(h.stored.lastValidationTabClosure.closedAt > 0)
  assert.ok(
    h.stored.tabClosureHistory.some((e) => e.code === 'execution_tab_close_requested'),
    'must record execution_tab_close_requested',
  )
  assert.ok(
    h.stored.tabClosureHistory.some((e) => e.code === 'execution_tab_closed'),
    'must record execution_tab_closed',
  )
}

// 2.2 Failed chrome.tabs.remove -> records closed:false, closeError & execution_tab_close_failed
{
  const h = createBackgroundHarness({
    removeTabFails: true,
    initialStorage: {
      token: 'tok-bg-2',
      pendingJob: {
        jobId: 4,
        accountId: 3,
        leaseToken: 'lease_val_fail',
        tabId: 88,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_val_fail',
        commandUid: 'cmd_val_52',
        commandPurpose: 'draft_validation',
      },
      pendingResults: {
        '4:lease_val_fail': {
          jobId: 4,
          leaseToken: 'lease_val_fail',
          version: 'v1',
          payload: {
            documentId: 'doc_val_fail',
            published: false,
            publishAttempted: false,
            draftValidation: {
              validationCompleted: true,
              validationTerminal: true,
              tabCloseReason: 'terminal_validation_failure',
              audienceStage: { state: 'audience_ready', transitionPending: false },
            },
          },
        },
      },
    },
  })
  await h.exports.acknowledgeResult(h.stored.pendingResults['4:lease_val_fail'], {
    ok: true,
    status: 'awaiting_confirmation',
    draftValidation: { passed: false },
  })
  assert.equal(h.stored.lastValidationTabClosure.requested, true)
  assert.equal(h.stored.lastValidationTabClosure.closed, false)
  assert.equal(h.stored.lastValidationTabClosure.closedAt, null)
  assert.match(h.stored.lastValidationTabClosure.closeError, /No tab with id/)
  assert.ok(
    h.stored.tabClosureHistory.some((e) => e.code === 'execution_tab_close_failed'),
    'must record execution_tab_close_failed',
  )
}

// 2.3 Authorized publish tab is NEVER closed by acknowledgeResult & SW restart preserves pendingPublishes
{
  const h = createBackgroundHarness({
    initialStorage: {
      token: 'tok-bg-pub',
      instanceId: 'inst_daniel_001',
      pendingJob: {
        jobId: 20,
        accountId: 1,
        leaseToken: 'lease_pub_20',
        tabId: 91,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_20',
        commandUid: 'cmd_pub_20',
        commandPurpose: 'publish',
        policyRevision: 6,
      },
    },
  })
  const sender = {
    tab: { id: 91, url: 'https://www.facebook.com/marketplace/create/vehicle' },
    frameId: 0,
    url: 'https://www.facebook.com/marketplace/create/vehicle',
    documentId: 'doc_pub_20',
  }
  const startResp = await h.sendMessage(
    {
      type: 'AUTOFLOW_PUBLISH_STARTED',
      jobId: 20,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_20',
      report: { filledCount: 15, totalCount: 15 },
    },
    sender,
  )
  assert.equal(startResp.ok, true)
  assert.equal(h.stored.pendingPublishes['20'].commandUid, 'cmd_pub_20')
  assert.equal(h.stored.pendingPublishes['20'].instanceId, 'inst_daniel_001')
  assert.equal(h.stored.pendingPublishes['20'].policyRevision, 6)
  assert.equal(h.stored.pendingPublishes['20'].phase, 'intent_persisted')

  // Simulate SW restart by booting a fresh background harness with the persisted storage!
  const restarted = createBackgroundHarness({ initialStorage: h.stored })
  const dupStart = await restarted.sendMessage(
    {
      type: 'AUTOFLOW_PUBLISH_STARTED',
      jobId: 20,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_20',
      report: { filledCount: 15, totalCount: 15 },
    },
    sender,
  )
  assert.equal(dupStart.ok, false)
  assert.equal(dupStart.duplicatePrevented, true)

  // P0.2 Scenario 1: Persisted intent WITHOUT click followed by navigation (even /marketplace/item/...)
  // MUST NEVER mark published=true!
  restarted.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/item/555555555/',
  })
  restarted.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/you/selling',
  })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(
    restarted.fetchCalls.filter((c) => c.url.includes('/fill-result')).length,
    0,
    'Persisted intent without click_dispatched MUST NEVER emit fill-result published=true on navigation',
  )

  // Mark click dispatched (sharing knownPreexistingItemIds & expectedListing with background)
  await restarted.sendMessage(
    {
      type: 'AUTOFLOW_PUBLISH_CLICK_DISPATCHED',
      jobId: 20,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_20',
      knownPreexistingItemIds: ['111222333'],
      expectedListing: {
        make: 'Volkswagen',
        model: 'Nivus',
        year: '2022',
        price: 119900,
        mileage: 42000,
      },
      expectedListingTokens: ['Nivus', 'Volkswagen', '2022'],
    },
    sender,
  )
  assert.equal(restarted.stored.pendingPublishes['20'].phase, 'click_dispatched')
  assert.ok(restarted.stored.pendingPublishes['20'].knownPreexistingItemIds.includes('111222333'))
  const dupCheck = await restarted.sendMessage(
    {
      type: 'AUTOFLOW_PUBLISH_CHECK',
      jobId: 20,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_20',
    },
    sender,
  )
  assert.equal(dupCheck.ok, false)
  assert.equal(dupCheck.duplicatePrevented, true)

  // validatePendingTab preserves pendingPublishes even when content script probe fails
  await restarted.exports.validatePendingTab()
  assert.ok(
    restarted.stored.pendingPublishes['20'],
    'pendingPublishes must survive content script invalidation for redirect reconciliation',
  )

  // P0.2 Scenario 2 (Background): Click dispatched followed by GENERIC navigation to /marketplace/you/selling
  // MUST NOT confirm published=true; MUST preserve uncertainty and keep pendingPublishes for late confirmation!
  restarted.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/you/selling',
  })
  await new Promise((r) => setTimeout(r, 40))
  const genericCall = restarted.fetchCalls.find((c) => c.url.includes('/fill-result'))
  assert.ok(genericCall, 'Generic post-click navigation must report uncertain result for fencing')
  const genericBody = JSON.parse(genericCall.init.body)
  assert.equal(genericBody.published, false, 'Generic navigation MUST NEVER set published=true')
  assert.equal(genericBody.publishAttempted, true)
  assert.equal(genericBody.clickDispatched, true)
  assert.equal(genericBody.confirmationStatus, 'uncertain_generic_navigation')
  assert.equal(genericBody.listingState, 'uncertain')
  assert.equal(genericBody.resultUrl, '')
  assert.equal(genericBody.commandUid, 'cmd_pub_20')
  assert.ok(
    restarted.stored.pendingPublishes['20'],
    'Intermediate uncertain navigation MUST keep pendingPublishes for subsequent reconciliation',
  )

  // Final Contract Scenario 1 (Background): Navigation to a DIFFERENT itemId WITHOUT positive DOM
  // correlation MUST NOT mark published=true or listingState='active'!
  restarted.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/item/9988771122/',
  })
  await new Promise((r) => setTimeout(r, 40))
  const uncorrBody = JSON.parse(
    restarted.fetchCalls.filter((c) => c.url.includes('/fill-result')).at(-1).init.body,
  )
  assert.equal(
    uncorrBody.published,
    false,
    'Uncorrelated /marketplace/item/<id> navigation MUST NOT confirm published=true',
  )
  assert.equal(uncorrBody.confirmationStatus, 'uncertain_uncorrelated_listing')
  assert.equal(uncorrBody.listingState, 'uncertain')

  // Final Contract Scenario 1b: Navigation to known preexisting itemId shared from content.js -> rejected!
  restarted.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/item/111222333/',
  })
  await new Promise((r) => setTimeout(r, 40))
  const preBody = JSON.parse(
    restarted.fetchCalls.filter((c) => c.url.includes('/fill-result')).at(-1).init.body,
  )
  assert.equal(preBody.published, false)
  assert.equal(preBody.confirmationStatus, 'uncertain_preexisting_listing')

  // Final Contract Scenarios 4 & 5 (Background): Uncertain intermediate navigation followed by
  // POSITIVE verified DOM confirmation (under_review) after SW restart -> upgrades cleanly!
  const missedNavigation = structuredClone(restarted.stored)
  missedNavigation.activeAccountId = 1
  const pending = missedNavigation.pendingPublishes['20']
  pending.expectedListing = { model: 'Corolla', make: 'Toyota', year: 2024 }
  pending.clickDispatchedAt = Date.now() - 60000
  const check = () =>
    createBackgroundHarness({
      initialStorage: missedNavigation,
      observedTabUrl: 'https://www.facebook.com/marketplace/item/9988771122/',
      tabMessageHandler: (_, msg) => {
        assert.equal(msg.type, 'AUTOFLOW_VERIFY_PUBLICATION_TARGET')
        return {
          ok: true,
          confirmed: true,
          identityVerified: true,
          confirmationStatus: 'confirmed_correlated_selling_list',
          listingState: 'active',
          externalListingId: '9988771122',
          resultUrl: 'https://www.facebook.com/marketplace/item/9988771122/',
        }
      },
    })
  for (const override of [
    { phase: 'intent_persisted' },
    { accountId: 2 },
    { commandPurpose: 'draft_validation' },
    { consultations: 5 },
    { instanceId: 'different' },
    { knownPreexistingItemIds: ['9988771122'] },
  ]) {
    const blocked = check()
    Object.assign(blocked.stored.pendingPublishes['20'], override)
    await blocked.exports.consultPendingPublications()
    assert.equal(blocked.fetchCalls.length, 0)
  }
  const recovered = check()
  await recovered.exports.consultPendingPublications()
  await recovered.exports.consultPendingPublications()
  assert.equal(recovered.fetchCalls.length, 1)
  assert.ok(recovered.fetchCalls[0].url.endsWith('/fill-result'))
  assert.equal(JSON.parse(recovered.fetchCalls[0].init.body).externalListingId, '9988771122')
  const verifiedSw = createBackgroundHarness({
    initialStorage: restarted.stored,
    tabMessageHandler: (_tabId, msg) => {
      if (msg.type === 'AUTOFLOW_VERIFY_PUBLICATION_TARGET') {
        assert.ok(msg.knownPreexistingItemIds.includes('111222333'))
        assert.equal(msg.expectedListing?.model, 'Nivus')
        return {
          ok: true,
          confirmed: true,
          identityVerified: true,
          confirmationKind: 1,
          confirmationStatus: 'confirmed_under_review',
          listingState: 'under_review',
          externalListingId: '9988771122',
          resultUrl: 'https://www.facebook.com/marketplace/item/9988771122',
          matchedAttributes: ['model', 'make', 'year', 'price'],
        }
      }
      return { active: false }
    },
  })
  verifiedSw.listeners.tabUpdated(
    91,
    { status: 'complete' },
    { id: 91, url: 'https://www.facebook.com/marketplace/item/9988771122/' },
  )
  await new Promise((r) => setTimeout(r, 40))
  const verifiedCalls = verifiedSw.fetchCalls.filter((c) => c.url.includes('/fill-result'))
  assert.equal(verifiedCalls.length, 1)
  const itemBody = JSON.parse(verifiedCalls[0].init.body)
  assert.equal(itemBody.published, true)
  assert.equal(itemBody.clickDispatched, true)
  assert.equal(itemBody.externalListingId, '9988771122')
  assert.equal(itemBody.confirmationStatus, 'confirmed_under_review')
  assert.equal(
    itemBody.listingState,
    'under_review',
    'Background MUST preserve under_review instead of forcing active',
  )
  assert.equal(itemBody.externalConfirmationOrigin, 'background_tab_verified')
  assert.equal(itemBody.commandUid, 'cmd_pub_20')
  assert.equal(itemBody.instanceId, 'inst_daniel_001')
  assert.equal(itemBody.policyRevision, 6)
  assert.equal(verifiedSw.removedTabs.length, 0, 'Authorized publish tab must never be auto-closed')

  // Final Contract Scenario 6 (Background): Definitive confirmation followed by delayed uncertain
  // navigation/result (even after another SW restart!) MUST NOT overwrite or re-POST published=false!
  const postConfirmSw = createBackgroundHarness({ initialStorage: verifiedSw.stored })
  assert.ok(
    postConfirmSw.stored.confirmedPublishes['20:lease_pub_20'],
    'Definitive confirmation must persist in confirmedPublishes across SW restart',
  )
  postConfirmSw.listeners.tabUpdated(91, {
    url: 'https://www.facebook.com/marketplace/you/selling',
  })
  const lateUncertainRes = await postConfirmSw.exports.queueFillResult(20, 'tok-bg-2', {
    leaseToken: 'lease_pub_20',
    published: false,
    publishAttempted: true,
    confirmationStatus: 'uncertain_generic_navigation',
    listingState: 'uncertain',
  })
  assert.equal(lateUncertainRes.preservedConfirmed, true)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(
    postConfirmSw.fetchCalls.filter((c) => c.url.includes('/fill-result')).length,
    0,
    'Delayed uncertain result after definitive confirmation MUST NEVER POST published=false',
  )
}

// 2.3b Final Contract Scenario 5b (Background): Late AUTOFLOW_FILL_RESULT (published:true) succeeds
//      via durable pendingPublishes even if pendingJob was already cleared after SW restart!
{
  const h = createBackgroundHarness({
    initialStorage: {
      token: 'tok-bg-late-fill',
      pendingPublishes: {
        25: {
          tabId: 95,
          jobId: 25,
          accountId: 1,
          leaseToken: 'lease_pub_25',
          document: '/marketplace/create/vehicle',
          documentId: 'doc_pub_25',
          commandUid: 'cmd_pub_25',
          instanceId: 'inst_daniel_001',
          policyRevision: 6,
          phase: 'click_dispatched',
        },
      },
    },
  })
  const lateResp = await h.sendMessage(
    {
      type: 'AUTOFLOW_FILL_RESULT',
      jobId: 25,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_25',
      executionStage: 'published',
      terminalStage: 'published',
      report: {
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
        confirmationStatus: 'confirmed_correlated_selling_list',
        listingState: 'submitted',
        externalListingId: '777999555',
        resultUrl: 'https://www.facebook.com/marketplace/item/777999555',
      },
    },
    {
      tab: { id: 95, url: 'https://www.facebook.com/marketplace/you/selling' },
      frameId: 0,
      url: 'https://www.facebook.com/marketplace/you/selling',
      documentId: 'doc_pub_25',
    },
  )
  assert.equal(lateResp.ok, true)
  const sent = h.fetchCalls.find((c) => c.url.includes('/fill-result'))
  assert.ok(sent)
  const sentBody = JSON.parse(sent.init.body)
  assert.equal(sentBody.published, true)
  assert.equal(sentBody.externalListingId, '777999555')
  assert.equal(sentBody.listingState, 'submitted')
  assert.equal(sentBody.externalConfirmationOrigin, 'content_dom_correlated')
}

// 2.4 Premature tab closure during publish -> records lastPublishTabClosure and preserves pendingPublishes
{
  const h = createBackgroundHarness({
    initialStorage: {
      token: 'tok-bg-premature',
      pendingJob: {
        jobId: 21,
        accountId: 1,
        leaseToken: 'lease_pub_21',
        tabId: 92,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_21',
        commandUid: 'cmd_pub_21',
        commandPurpose: 'publish',
        executionStage: 'confirming_publication',
      },
      pendingPublishes: {
        21: {
          tabId: 92,
          jobId: 21,
          leaseToken: 'lease_pub_21',
          commandUid: 'cmd_pub_21',
          phase: 'click_dispatched',
        },
      },
    },
  })
  h.listeners.tabRemoved(92)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(h.stored.lastPublishTabClosure.jobId, 21)
  assert.equal(h.stored.lastPublishTabClosure.publishInFlight, true)
  assert.equal(h.stored.lastPublishTabClosure.reason, 'premature_tab_closed_during_publish')
  assert.ok(h.stored.pendingPublishes['21'], 'pendingPublishes must survive premature tab closure')
}

// 2.5 Communication/session drop after click -> AUTOFLOW_FILL_RESULT preserves payload in pendingResults outbox!
{
  const h = createBackgroundHarness({
    initialStorage: {
      token: '',
      refreshToken: '',
      pendingJob: {
        jobId: 22,
        accountId: 1,
        leaseToken: 'lease_pub_22',
        tabId: 93,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_22',
        commandUid: 'cmd_pub_22',
        commandPurpose: 'publish',
      },
    },
  })
  const resp = await h.sendMessage(
    {
      type: 'AUTOFLOW_FILL_RESULT',
      jobId: 22,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_pub_22',
      executionStage: 'published',
      terminalStage: 'published',
      report: {
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        published: true,
        publishAttempted: true,
        resultUrl: 'https://www.facebook.com/marketplace/item/1234567890/',
      },
    },
    {
      tab: { id: 93, url: 'https://www.facebook.com/marketplace/item/1234567890/' },
      frameId: 0,
      url: 'https://www.facebook.com/marketplace/item/1234567890/',
      documentId: 'doc_pub_22',
    },
  )
  assert.equal(resp.queuedOffline, true)
  const outboxEntry = h.stored.pendingResults['22:lease_pub_22']
  assert.ok(outboxEntry, 'Confirmed publication must be persisted in pendingResults outbox offline')
  assert.equal(outboxEntry.payload.published, true)
  assert.equal(outboxEntry.payload.terminalStage, 'published')
}

// 2.6 ACK Synchronization with Server Decision:
//   - published:true downgraded by server to awaiting_confirmation -> NOT in confirmedPublishes, pendingPublishes preserved
//   - published:true accepted as completed -> recorded in confirmedPublishes, pendingPublishes removed
//   - Ambiguous/incomplete HTTP 200 ({ ok: true } without status, or {}) -> NEVER confirms, preserves outbox & pendingPublishes
//   - Uncertain/downgraded response -> SW restart -> late confirmation accepted as completed + jobId/leaseToken isolation
{
  // (a) published:true downgraded by server to awaiting_confirmation + isolation of another job
  const downgradedSw = createBackgroundHarness({
    initialStorage: {
      token: 'tok-ack-sync',
      pendingJob: {
        jobId: 30,
        accountId: 1,
        leaseToken: 'lease_ack_30',
        tabId: 96,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_ack_30',
        commandUid: 'cmd_ack_30',
        commandPurpose: 'publish',
      },
      pendingPublishes: {
        30: {
          tabId: 96,
          jobId: 30,
          accountId: 1,
          leaseToken: 'lease_ack_30',
          document: '/marketplace/create/vehicle',
          documentId: 'doc_ack_30',
          commandUid: 'cmd_ack_30',
          phase: 'click_dispatched',
        },
        31: {
          tabId: 97,
          jobId: 31,
          accountId: 2,
          leaseToken: 'lease_ack_31',
          document: '/marketplace/create/vehicle',
          documentId: 'doc_ack_31',
          commandUid: 'cmd_ack_31',
          phase: 'click_dispatched',
        },
      },
    },
    fetchHandler: async (url) => {
      if (String(url).includes('/jobs/30/fill-result')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            status: 'awaiting_confirmation',
            reviewKind: 'publication_uncertain',
          }),
        }
      }
      if (String(url).includes('/jobs/31/fill-result')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, status: 'completed' }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
  })

  const downRes = await downgradedSw.exports.queueFillResult(30, 'tok-ack-sync', {
    leaseToken: 'lease_ack_30',
    tabId: 96,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_ack_30',
    published: true,
    publishAttempted: true,
    clickDispatched: true,
  })
  assert.equal(downRes.status, 'awaiting_confirmation')
  assert.equal(
    downgradedSw.stored.confirmedPublishes?.['30:lease_ack_30'],
    undefined,
    'Downgraded published:true MUST NOT populate confirmedPublishes',
  )
  assert.ok(
    downgradedSw.stored.pendingPublishes?.['30'],
    'Downgraded published:true MUST preserve pendingPublishes for reconciliation and anti-duplicity',
  )
  assert.equal(
    downgradedSw.stored.pendingPublishes['30'].lastServerAck?.status,
    'awaiting_confirmation',
  )
  assert.equal(downgradedSw.stored.pendingPublishes['30'].lastServerAck?.downgraded, true)
  assert.equal(
    downgradedSw.stored.pendingResults?.['30:lease_ack_30'],
    undefined,
    'Delivered downgraded attempt should not loop infinitely in pendingResults',
  )

  // Isolation: confirming job 31 as completed MUST confirm ONLY 31:lease_ack_31 and keep job 30 preserved!
  const ok31 = await downgradedSw.exports.queueFillResult(31, 'tok-ack-sync', {
    leaseToken: 'lease_ack_31',
    tabId: 97,
    document: '/marketplace/create/vehicle',
    documentId: 'doc_ack_31',
    published: true,
    publishAttempted: true,
    clickDispatched: true,
    confirmationStatus: 'confirmed_listing_url',
    listingState: 'submitted',
    externalListingId: '310000111',
    resultUrl: 'https://www.facebook.com/marketplace/item/310000111',
  })
  assert.equal(ok31.status, 'completed')
  assert.equal(
    downgradedSw.stored.confirmedPublishes?.['31:lease_ack_31']?.serverStatus,
    'completed',
  )
  assert.equal(downgradedSw.stored.pendingPublishes?.['31'], undefined)
  assert.ok(
    downgradedSw.stored.pendingPublishes?.['30'],
    'Job 30 must remain isolated and preserved',
  )
  assert.equal(downgradedSw.stored.confirmedPublishes?.['30:lease_ack_30'], undefined)

  // (b) SW restart after awaiting_confirmation -> pendingPublishes survives, duplicate click still blocked,
  //     and late correlated confirmation accepted as completed populates confirmedPublishes!
  const afterRestartSw = createBackgroundHarness({
    initialStorage: downgradedSw.stored,
    fetchHandler: async (url) => {
      if (String(url).includes('/jobs/30/fill-result')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, status: 'completed' }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
  })
  assert.ok(afterRestartSw.stored.pendingPublishes?.['30'])
  assert.equal(afterRestartSw.stored.pendingPublishes['30'].lastServerAck?.downgraded, true)
  assert.equal(afterRestartSw.stored.confirmedPublishes?.['30:lease_ack_30'], undefined)

  // Duplicate publish-started after SW restart MUST STILL be prevented!
  const dupAfterDowngrade = await afterRestartSw.sendMessage(
    {
      type: 'AUTOFLOW_PUBLISH_STARTED',
      jobId: 30,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_ack_30',
      report: { filledCount: 15, totalCount: 15 },
    },
    {
      tab: { id: 96, url: 'https://www.facebook.com/marketplace/create/vehicle' },
      frameId: 0,
      url: 'https://www.facebook.com/marketplace/create/vehicle',
      documentId: 'doc_ack_30',
    },
  )
  assert.equal(dupAfterDowngrade.ok, false)

  // Late correlated AUTOFLOW_FILL_RESULT (published:true) accepted as completed by server!
  const lateAfterRestart = await afterRestartSw.sendMessage(
    {
      type: 'AUTOFLOW_FILL_RESULT',
      jobId: 30,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_ack_30',
      executionStage: 'published',
      terminalStage: 'published',
      report: {
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
        confirmationStatus: 'confirmed_listing_url',
        listingState: 'active',
        externalListingId: '300000999',
        resultUrl: 'https://www.facebook.com/marketplace/item/300000999',
      },
    },
    {
      tab: { id: 96, url: 'https://www.facebook.com/marketplace/item/300000999' },
      frameId: 0,
      url: 'https://www.facebook.com/marketplace/item/300000999',
      documentId: 'doc_ack_30',
    },
  )
  assert.equal(lateAfterRestart.ok, true)
  assert.equal(
    afterRestartSw.stored.confirmedPublishes?.['30:lease_ack_30']?.serverStatus,
    'completed',
  )
  assert.equal(
    afterRestartSw.stored.confirmedPublishes?.['30:lease_ack_30']?.externalListingId,
    '300000999',
  )
  assert.equal(afterRestartSw.stored.pendingPublishes?.['30'], undefined)

  // (c) Ambiguous or incomplete HTTP 200 server response ({ ok: true } without status, and {})
  //     MUST NOT confirm, MUST preserve both pendingPublishes AND pendingResults!
  for (const [idx, ambiguousBody] of [
    [32, { ok: true }],
    [33, {}],
  ]) {
    const ambSw = createBackgroundHarness({
      initialStorage: {
        token: 'tok-ack-amb',
        pendingJob: {
          jobId: idx,
          accountId: 1,
          leaseToken: `lease_amb_${idx}`,
          tabId: 100 + idx,
          document: '/marketplace/create/vehicle',
          documentId: `doc_amb_${idx}`,
          commandPurpose: 'publish',
        },
        pendingPublishes: {
          [idx]: {
            tabId: 100 + idx,
            jobId: idx,
            accountId: 1,
            leaseToken: `lease_amb_${idx}`,
            document: '/marketplace/create/vehicle',
            documentId: `doc_amb_${idx}`,
            phase: 'click_dispatched',
          },
        },
      },
      fetchHandler: async () => ({
        ok: true,
        status: 200,
        json: async () => ambiguousBody,
      }),
    })
    await ambSw.exports.queueFillResult(idx, 'tok-ack-amb', {
      leaseToken: `lease_amb_${idx}`,
      tabId: 100 + idx,
      document: '/marketplace/create/vehicle',
      documentId: `doc_amb_${idx}`,
      published: true,
      publishAttempted: true,
      clickDispatched: true,
      confirmationStatus: 'confirmed_listing_url',
      listingState: 'submitted',
      externalListingId: `99000${idx}`,
      resultUrl: `https://www.facebook.com/marketplace/item/99000${idx}`,
    })
    assert.equal(
      ambSw.stored.confirmedPublishes?.[`${idx}:lease_amb_${idx}`],
      undefined,
      'HTTP 200 without explicit server status MUST NOT populate confirmedPublishes',
    )
    assert.ok(
      ambSw.stored.pendingPublishes?.[String(idx)],
      'HTTP 200 without explicit server status MUST preserve pendingPublishes',
    )
    assert.equal(ambSw.stored.pendingPublishes[String(idx)].lastServerAck?.status, 'ambiguous')
    assert.ok(
      ambSw.stored.pendingResults?.[`${idx}:lease_amb_${idx}`],
      'HTTP 200 without explicit server status MUST preserve pendingResults outbox for reconciliation',
    )
    assert.ok(ambSw.stored.pendingResults[`${idx}:lease_amb_${idx}`].ambiguousAckAt > 0)
  }
}

console.log(
  '✓ Part 2 (Background tab closure, SW restart, redirect reconciliation, premature close & offline outbox): all assertions passed.',
)

// ============================================================================
// PART 3: Full Server + Orchestrator E2E Tests
//   - Authorized publish command end-to-end (poll -> ack -> start -> publish-check -> publish-started -> fill-result)
//   - Duplicate publish-started blocked (409)
//   - Expired lease before click blocked (409)
//   - Uncertain publish fenced (no retry / no new external attempt)
//   - Job #10 historical pre-publish block classification & authorized reconciliation
//   - Pre-start expired command closes pending validation + triggers progressive backoff
//   - Divergent terminal stage persisted cleanly on central_execution_commands
//   - Critical 16 events preserved under compaction + all 10 operational phases verified
// ============================================================================

const srv = await startTestServer()
let db = null

try {
  const loginRes = await fetch(`${srv.base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: srv.email, password: srv.password }),
  })
  assert.equal(loginRes.status, 200)
  const admin = await loginRes.json()
  const token = admin.token
  const orgId = admin.user.organizationId
  const headers = { Authorization: `Bearer ${token}` }
  const call = createApiClient(srv.base, token)
  const api = (path, init = {}) => call(path.replace(/^\/api/, ''), init)
  const expectedBuild = getExpectedExtensionBuildIdentity()

  db = new DatabaseSync(join(srv.dataDir, 'autoflow.db'))
  registerSqliteFunctions(db)

  // Configure Daniel (unpaused, full) and Pai (circuit-breaker paused, full)
  const danielAcc = await api('/api/social-accounts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      userId: admin.user.id,
      label: 'Daniel',
      browserProfile: 'Profile 1',
    }),
  })
  const paiAcc = await api('/api/social-accounts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      userId: admin.user.id,
      label: 'Pai',
      browserProfile: 'Profile 2',
    }),
  })

  // Enable central autonomy (Marketplace-only test: fill_groups=0, legacy flags off before activation)
  db.prepare(
    `UPDATE organization_settings
     SET autopilot_enabled=0, auto_publish=0, auto_retry=1, require_confirmation=0,
         max_retries=3, fill_groups=0, auto_advance=1, daily_limit=30, execution_interval_minutes=0
     WHERE organization_id=?`,
  ).run(orgId)
  db.prepare(
    `UPDATE social_accounts SET execution_interval_minutes_override=0 WHERE organization_id=?`,
  ).run(orgId)

  let policy = await api('/api/operations/autonomy', { headers })
  await api('/api/extension/presence', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      accountId: danielAcc.id,
      autoRun: false,
      extensionVersion: expectedBuild.extensionVersion,
      selectorConfigVersion: expectedBuild.selectorConfigVersion,
      executionEngineVersion: expectedBuild.executionEngineVersion,
      evidenceContractVersion: expectedBuild.evidenceContractVersion,
      buildFingerprint: expectedBuild.buildFingerprint,
      autonomySync: {
        protocol: 3,
        instanceId: 'inst_daniel_pub_01',
        receivedRevision: policy.revision,
        localPause: 'none',
      },
      facebookSession: { ready: true, reason: '' },
    }),
  })
  policy = await api('/api/operations/autonomy/activate', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      expectedRevision: policy.revision,
      confirm: 'activate_managed_stopped',
    }),
  })
  policy = await api('/api/operations/autonomy', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      expectedRevision: policy.revision,
      enabled: true,
      profiles: [
        { accountId: danielAcc.id, mode: 'full' },
        { accountId: paiAcc.id, mode: 'full' },
      ],
    }),
  })
  const policyRevision = policy.revision

  async function createVehicleWithPhoto(model, photoCount = 1) {
    const v = await api('/api/vehicles', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        vehicleType: 'Carro/picape',
        year: 2023,
        make: 'Toyota',
        model,
        trim: 'XEi',
        km: 22000,
        price: 118000,
        transmission: 'Automático',
        fuelType: 'Flex',
        bodyType: 'Sedã',
        condition: 'Excelente',
        exteriorColor: 'Preto',
        interiorColor: 'Preto',
        location: 'Campinas - SP',
        description: `Toyota ${model} 2023 impecável revisado.`,
        status: 'Pronto',
      }),
    })
    for (let index = 0; index < photoCount; index++) {
      await api(`/api/vehicles/${v.id}/images`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'photo-' + index + '.jpg',
          mimeType: 'image/jpeg',
          dataBase64: jpegBase64('pub-' + model + index),
        }),
      })
    }
    const cur = await api(`/api/vehicles/${v.id}/photos/curation`, { headers })
    await api(`/api/vehicles/${v.id}/photos/selection`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        photoIds: cur.recommendation.slice(0, photoCount),
        fingerprint: cur.fingerprint,
      }),
    })
    return v.id
  }

  function enqueue(vehicleId, accountId, priority = 1) {
    const r = db
      .prepare(
        `INSERT INTO publication_jobs (organization_id, vehicle_id, social_account_id, status, queue_priority)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
      .run(orgId, vehicleId, accountId, priority)
    return Number(r.lastInsertRowid)
  }

  async function poll(accountId, instanceId, overrides = {}) {
    return api('/api/extension/commands/poll', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocol: 3,
        accountId,
        instanceId,
        policyRevision,
        receivedRevision: policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
        facebookReady: true,
        autoRun: true,
        localPause: 'none',
        ...overrides,
      }),
    })
  }

  async function startAndBind(cmd, instanceId, tabId, documentId) {
    await api(`/api/extension/commands/${cmd.commandUid}/ack`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocol: 3,
        accountId: cmd.accountId,
        instanceId,
        policyRevision: cmd.policyRevision,
        status: 'accepted',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
      }),
    })
    const started = await api(`/api/extension/commands/${cmd.commandUid}/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        protocol: 3,
        accountId: cmd.accountId,
        instanceId,
        policyRevision: cmd.policyRevision,
        reservationToken: cmd.reservationToken,
        tabId,
        document: '/marketplace/create/vehicle',
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
      }),
    })
    await api(`/api/extension/jobs/${cmd.jobId}/bind-document`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId,
        document: '/marketplace/create/vehicle',
        documentId,
        commandUid: cmd.commandUid,
        instanceId,
        policyRevision: cmd.policyRevision,
      }),
    })
    return started
  }

  // 3.1 Authorized Marketplace-only publish command E2E (poll -> ack -> start -> bind -> publish-check -> publish-started -> fill-result)
  {
    const v1 = await createVehicleWithPhoto('Corolla XEi')
    const job1 = enqueue(v1, danielAcc.id, 1)
    const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polled.decision, 'dispatched')
    assert.ok(polled.command)
    assert.equal(polled.command.jobId, job1)
    assert.equal(polled.command.autoPublish, true)
    assert.equal(polled.command.validationOnly, undefined)

    const started = await startAndBind(polled.command, 'inst_daniel_pub_01', 501, 'doc_pub_e2e_01')
    assert.equal(started.automation.autoPublish, true)
    assert.equal(started.automation.fillGroups, false)
    assert.equal(started.automation.marketplaceOnlyAuthorized, true)

    // Heartbeat at filling_location before jumping to publish
    await api(`/api/extension/jobs/${job1}/heartbeat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 501,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_e2e_01',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        stage: 'filling_location',
      }),
    })

    // The synthetic content script uses the real authorization and intent endpoints.
    const browser = createContentPublishHarness({
      buttons: [{ text: 'Publicar' }],
      onClickNavigate: 'https://www.facebook.com/marketplace/item/7766554433/',
    })
    const checkPublication = async () => {
      assert.equal(browser.getClickCount(), 0)
      const checkRes = await api(`/api/extension/jobs/${job1}/publish-check`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseToken: started.leaseToken,
          tabId: 501,
          document: '/marketplace/create/vehicle',
          documentId: 'doc_pub_e2e_01',
          commandUid: polled.command.commandUid,
          instanceId: 'inst_daniel_pub_01',
          policyRevision,
        }),
      })
      assert.equal(checkRes.ok, true)
    }

    const persistIntent = async () => {
      assert.equal(browser.getClickCount(), 0)
      const startPubRes = await api(`/api/extension/jobs/${job1}/publish-started`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseToken: started.leaseToken,
          tabId: 501,
          document: '/marketplace/create/vehicle',
          documentId: 'doc_pub_e2e_01',
          commandUid: polled.command.commandUid,
          instanceId: 'inst_daniel_pub_01',
          policyRevision,
          report: { filledCount: 15, totalCount: 15, imageCount: 1 },
        }),
      })
      assert.equal(startPubRes.ok, true)
      assert.ok(
        db.prepare('SELECT publish_attempt_at FROM publication_jobs WHERE id=?').get(job1)
          .publish_attempt_at,
      )
    }
    const publication = await browser.exports.publishListing(
      persistIntent,
      checkPublication,
      job1,
      'doc_pub_e2e_01',
      { commandUid: polled.command.commandUid, commandPurpose: 'publish' },
    )
    assert.equal(publication.clicked, true)
    assert.equal(publication.confirmed, true)
    assert.match(publication.confirmedResultUrl, /7766554433/)
    assert.equal(browser.getClickCount(), 1)

    const cmdMid = db
      .prepare('SELECT stage FROM central_execution_commands WHERE command_uid=?')
      .get(polled.command.commandUid)
    assert.equal(
      cmdMid.stage,
      'publishing',
      'publish-started must advance command stage to publishing',
    )

    // Duplicate publish-started on same lease MUST be rejected with 409!
    const dupRes = await fetch(`${srv.base}/extension/jobs/${job1}/publish-started`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 501,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_e2e_01',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })
    assert.equal(dupRes.status, 409)

    // Final confirmed publication result -> persists completed, stage='published', publication_result_persisted
    const doneRes = await api(`/api/extension/jobs/${job1}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 501,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_e2e_01',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: true,
        publishAttempted: true,
        executionStage: 'published',
        terminalStage: 'published',
        confirmationStatus: publication.confirmationStatus,
        resultUrl: publication.confirmedResultUrl,
        publishGate: { allowed: true, conditions: { autoPublish: true }, blockedReasons: [] },
        diagnostics: [
          { code: 'publish_gate_evaluated', allowed: 1, elapsedMs: 1200 },
          { code: 'publish_click_dispatched', clickDispatched: 1, elapsedMs: 1350 },
          { code: 'publication_confirmed', confirmationKind: 1, elapsedMs: 1800 },
        ],
      }),
    })
    assert.equal(doneRes.ok, true)
    assert.equal(doneRes.status, 'completed')

    const cmdAfter = db
      .prepare(
        'SELECT delivery_state, stage, decision_reason FROM central_execution_commands WHERE command_uid=?',
      )
      .get(polled.command.commandUid)
    assert.equal(cmdAfter.delivery_state, 'completed')
    const nextPoll = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.notEqual(
      nextPoll.command?.jobId,
      job1,
      'A confirmed execution must not be dispatched again',
    )
    assert.equal(
      cmdAfter.stage,
      'published',
      'Terminal stage must update from heartbeat to published',
    )

    const jobAfter = db
      .prepare('SELECT status, lease_token, result_url FROM publication_jobs WHERE id=?')
      .get(job1)
    assert.equal(jobAfter.status, 'completed')
    assert.equal(jobAfter.lease_token, null, 'No orphan lease after confirmed publish')
    assert.match(jobAfter.result_url, /7766554433/)

    const events = db
      .prepare('SELECT event_type FROM publication_job_events WHERE publication_job_id=?')
      .all(job1)
      .map((r) => r.event_type)
    for (const ev of [
      'publish_authorization_granted',
      'publish_intent_persisted',
      'publication_result_persisted',
    ]) {
      assert.ok(events.includes(ev), `Missing server event ${ev}`)
    }

    // Diagnostics & /api/publications expose publicationPhase='published_confirmed'
    const pubs = await api('/api/publications', { headers })
    const p1 = pubs.jobs.find((j) => j.id === job1)
    assert.equal(p1.publicationPhase.code, 'published_confirmed')
    assert.equal(p1.publicationPhase.clickDispatched, true)

    // Backdate completed job1 timestamps so the next isolated scenario in this test isn't blocked by operational interval
    db.prepare(
      `UPDATE publication_jobs SET started_at=datetime('now','-2 hours'), filled_at=datetime('now','-2 hours'), updated_at=datetime('now','-2 hours') WHERE id=?`,
    ).run(job1)
    db.prepare(
      `UPDATE publication_job_events SET created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job1)
    db.prepare(
      `UPDATE central_execution_commands SET started_at=datetime('now','-2 hours'), completed_at=datetime('now','-2 hours'), created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job1)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )
  }

  // 3.2 Expired lease before click -> publish-check returns 409
  {
    const v2 = await createVehicleWithPhoto('Civic EXL')
    const job2 = enqueue(v2, danielAcc.id, 1)
    const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polled.decision, 'dispatched')
    const started = await startAndBind(polled.command, 'inst_daniel_pub_01', 502, 'doc_pub_exp_02')
    db.prepare(
      `UPDATE publication_jobs SET lease_expires_at=datetime('now','-2 minutes') WHERE id=?`,
    ).run(job2)
    const checkExpired = await fetch(`${srv.base}/extension/jobs/${job2}/publish-check`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 502,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_exp_02',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })
    assert.equal(checkExpired.status, 409)
    // Clean up expired job2 so next tests start clean
    db.prepare(
      `UPDATE publication_jobs SET status='canceled', lease_token=NULL, lease_expires_at=NULL, started_at=datetime('now','-2 hours') WHERE id=?`,
    ).run(job2)
    db.prepare(
      `UPDATE publication_job_events SET created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job2)
    completeExecutionCommand(db, orgId, job2, started.leaseToken, 'expired', 'test_cleanup')
    db.prepare(
      `UPDATE central_execution_commands SET started_at=datetime('now','-2 hours'), completed_at=datetime('now','-2 hours'), created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job2)
  }

  // 3.3 Uncertain publish -> fenced in awaiting_confirmation, NEVER retried externally!
  {
    const v3 = await createVehicleWithPhoto('Tracker Premier')
    const job3 = enqueue(v3, danielAcc.id, 1)
    const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
    const started = await startAndBind(polled.command, 'inst_daniel_pub_01', 503, 'doc_pub_unc_03')
    await api(`/api/extension/jobs/${job3}/publish-started`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 503,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_unc_03',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })
    await api(`/api/extension/jobs/${job3}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 503,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_unc_03',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: false,
        publishAttempted: true,
        clickDispatched: true,
        terminalStage: 'publication_uncertain',
        flowIssues: ['O clique em Publicar foi enviado, mas o Facebook não confirmou o resultado.'],
      }),
    })
    const nextPoll = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(nextPoll.command, null)
    assert.equal(nextPoll.decision, 'blocked_unresolved_work')
    assert.equal(nextPoll.blockingJobId, job3)

    const diag = await api('/api/operations/diagnostics', { headers })
    const cmdEntry = diag.recentCommands.find((c) => c.commandUid === polled.command.commandUid)
    assert.equal(cmdEntry.stage, 'publication_uncertain')
    assert.ok(
      ['result_uncertain', 'reconciliation_required'].includes(cmdEntry.publicationPhase.code),
    )
    assert.equal(cmdEntry.publicationPhase.clickDispatched, true)
    assert.equal(cmdEntry.publicationPhase.evidence.clickProvenDispatched, true)
    assert.equal(cmdEntry.publicationPhase.evidence.externalConfirmation, 'uncertain')

    db.prepare(
      `UPDATE publication_jobs SET status='canceled', started_at=datetime('now','-2 hours'), filled_at=datetime('now','-2 hours') WHERE id=?`,
    ).run(job3)
    db.prepare(
      `UPDATE publication_job_events SET created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job3)
    db.prepare(
      `UPDATE central_execution_commands SET started_at=datetime('now','-2 hours'), completed_at=datetime('now','-2 hours'), created_at=datetime('now','-2 hours') WHERE publication_job_id=?`,
    ).run(job3)
  }

  // 3.4 Historical Job #10 reproduction: pre-publish fill_incomplete on old build -> blocked_before_publish,
  //     and authorized reconciliation via PATCH /api/publications/:id (confirmNoPublication:true) unblocks cleanly
  {
    const v10 = await createVehicleWithPhoto('Onix LTZ')
    const job10 = enqueue(v10, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs
       SET status='awaiting_confirmation', recovery_state='', recovery_attempts=0, retry_count=0,
           build_fingerprint='', publish_attempt_at=NULL, result_url=NULL,
           selector_config_version='2026.12.6',
           fill_report=?
       WHERE id=?`,
    ).run(
      JSON.stringify({
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        advanced: true,
        published: false,
        publishAttempted: false,
        groupsExpected: 20,
        groupsConfirmed: 0,
        missingGroups: ['Grupo A'],
        buildFingerprint: 'a602519ac4408bcb',
        selectorConfigVersion: '2026.12.6',
        flowIssues: [
          'A seleção de todos os grupos não foi confirmada.',
          'Publicação bloqueada porque os grupos não foram confirmados.',
        ],
      }),
      job10,
    )
    const pubs = await api('/api/publications', { headers })
    const j10View = pubs.jobs.find((j) => j.id === job10)
    assert.equal(j10View.publicationPhase.code, 'blocked_before_publish')
    assert.equal(j10View.publicationPhase.clickDispatched, false)

    // Acknowledging a pre-click failure never reconstructs missing mandatory destinations.
    await api(`/api/publications/${job10}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'pending', confirmNoPublication: true }),
    })
    const j10Row = db
      .prepare('SELECT status, retry_count FROM publication_jobs WHERE id=?')
      .get(job10)
    assert.equal(j10Row.status, 'pending')
    assert.equal(j10Row.retry_count, 1)

    const polledAfterReconcile = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polledAfterReconcile.decision, 'blocked_audience')
    assert.equal(polledAfterReconcile.command, null)
  }

  // 3.5 Pre-start expired command closes stuck 'pending' validation AND triggers progressive backoff
  {
    const vPai = await createVehicleWithPhoto('HB20 Sense')
    const jobPai = enqueue(vPai, paiAcc.id, 1)
    db.prepare(
      `UPDATE social_accounts
       SET automation_paused=1, automation_pause_source='selector_circuit_breaker',
           automation_pause_reason='Campos ausentes em 2026.12.6'
       WHERE id=?`,
    ).run(paiAcc.id)
    db.prepare(
      `INSERT INTO selector_health_events (organization_id, social_account_id, publication_job_id, selector_config_version, severe, missing_fields)
       VALUES (?, ?, ?, '2026.12.6', 1, '["Localização"]')`,
    ).run(orgId, paiAcc.id, jobPai)

    // Simulate 2 commands that expired at /ack leaving 'pending' validation rows (like #33/#35)
    for (const cmdUidStuck of ['cmd_pai_stuck_pending_01', 'cmd_pai_stuck_pending_02']) {
      db.prepare(
        `INSERT INTO central_execution_commands
         (command_uid, organization_id, social_account_id, publication_job_id,
          authorized_instance_id, authorized_session_id, authorized_user_id,
          policy_revision, autonomy_mode, auto_publish, command_purpose,
          selector_config_version, trigger_source, reservation_token,
          delivery_state, ack_state, expires_at)
         VALUES (?, ?, ?, ?, 'inst_pai_01', 1, ?, ?, 'full', 0, 'draft_validation',
          ?, 'orchestrator', ?, 'expired', 'acknowledged', datetime('now','-5 minutes'))`,
      ).run(
        cmdUidStuck,
        orgId,
        paiAcc.id,
        jobPai,
        admin.user.id,
        policyRevision,
        expectedBuild.selectorConfigVersion,
        'tok_' + cmdUidStuck,
      )
      recordDraftValidationStartedInTx(db, {
        organizationId: orgId,
        accountId: paiAcc.id,
        jobId: jobPai,
        commandUid: cmdUidStuck,
        previousSelectorVersion: '2026.12.6',
        loadedSelectorVersion: expectedBuild.selectorConfigVersion,
        extensionVersion: '0.14.0',
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
        budgetKey: functionalBuildBudgetKey(expectedBuild),
      })
    }

    // Defensive reconciliation MUST abort both stuck pending validations!
    expireStaleExecutionCommands(db, orgId)
    for (const cmdUidStuck of ['cmd_pai_stuck_pending_01', 'cmd_pai_stuck_pending_02']) {
      const valAfter = db
        .prepare(
          'SELECT status, failure_reason, failure_domain FROM selector_recovery_validations WHERE command_uid=?',
        )
        .get(cmdUidStuck)
      assert.equal(valAfter.status, 'aborted')
      assert.equal(valAfter.failure_reason, 'pre_start_command_expired')
      assert.equal(valAfter.failure_domain, 'background_dispatch')
    }

    // Budget MUST count preStartAborts=2 AND activate progressive backoff (no 2-min infinite loop!)
    const budget = validationBudgetForVersion(
      db,
      orgId,
      paiAcc.id,
      expectedBuild.selectorConfigVersion,
      Date.now(),
      functionalBuildBudgetKey(expectedBuild),
    )
    assert.equal(budget.preStartAborts, 2)
    assert.equal(budget.backoffActive, true)
    assert.ok(budget.nextEligibleAt)

    const cand = evaluateSelectorRecoveryCandidate(
      db,
      orgId,
      {
        id: paiAcc.id,
        paused: 1,
        pauseSource: 'selector_circuit_breaker',
        pauseReason: 'Campos ausentes em 2026.12.6',
        pauseSelectorVersion: '2026.12.6',
        mode: 'full',
      },
      expectedBuild.selectorConfigVersion,
      {
        quarantinedJobIds: new Set(),
        publicationDuplicateRisk: () => null,
        loadedBuild: expectedBuild,
      },
    )
    assert.equal(cand.eligible, false)
    assert.equal(cand.state, 'validation_backoff')
    assert.equal(cand.preStartAborts, 2)
  }

  // 3.6 Critical 16 publication & tab-closure events preserved through compaction + 10 phases verified
  {
    const criticalCodes = [
      'publish_gate_evaluated',
      'publish_gate_blocked',
      'publish_button_detected',
      'publish_button_unavailable',
      'publish_authorization_requested',
      'publish_authorization_granted',
      'publish_authorization_rejected',
      'publish_intent_persisted',
      'publish_click_dispatched',
      'publication_confirmed',
      'publication_uncertain',
      'publication_not_clicked',
      'publication_result_persisted',
      'execution_tab_close_requested',
      'execution_tab_closed',
      'execution_tab_close_failed',
    ]
    const sanitized = sanitizeExecutionDiagnostics(
      criticalCodes.map((code, i) => ({
        code,
        elapsedMs: i * 100,
        stage: 'publishing',
        reason: 'test_reason',
        commandPurpose: 'publish',
        commandUid: 'cmd_crit_01',
        documentId: 'doc_crit_01',
        buildFingerprint: expectedBuild.buildFingerprint,
      })),
    )
    assert.equal(sanitized.length, criticalCodes.length)

    // Even when padded with >25KB of noise diagnostics, compaction preserves critical events & publishGate!
    const noisyDiags = [
      ...sanitized,
      ...Array.from({ length: 80 }, (_, idx) => ({
        code: 'stage_checked',
        elapsedMs: 5000 + idx * 10,
        stageCode: 2,
      })),
    ]
    const compactedStr = validationEvidenceJson(
      {
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        publishGate: {
          allowed: false,
          conditions: { autoPublish: false },
          blockedReasons: ['validation_only'],
        },
        executionStage: 'groups_validating',
        terminalStage: 'groups_validating',
        groupOutcomes: Array.from({ length: 20 }, (_, i) => ({
          expected: `Grupo ${i + 1} | https://facebook.com/groups/${1000 + i}`,
          expectedGroupId: String(1000 + i),
          observedGroupId: '',
          observedName: `Grupo ${i + 1} `.repeat(4),
          status: 'identity_unobservable',
          identityMatched: false,
          availability: 'visible_without_id',
          permission: 'unknown',
          failureReason: 'no_verifiable_group_id',
        })),
        diagnostics: noisyDiags,
      },
      { expectedPhotoCount: 8 },
      { status: 'failed' },
      16_384,
    )
    assert.ok(Buffer.byteLength(compactedStr, 'utf8') <= 16_384)
    const parsed = JSON.parse(compactedStr)
    assert.ok(parsed.publishGate)
    assert.equal(parsed.terminalStage, 'groups_validating')
    assert.ok(
      Array.isArray(parsed.diagnostics) &&
        parsed.diagnostics.some((d) => d.code === 'publish_gate_evaluated'),
      'Critical publication events must be preserved during compaction',
    )

    // Verify all 10 operational phases in classifyOperationalPublicationPhase
    assert.equal(classifyOperationalPublicationPhase({ jobStatus: 'filling' }).code, 'filling')
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'filling',
        commandPurpose: 'draft_validation',
      }).code,
      'draft_validating',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'awaiting_confirmation',
        commandPurpose: 'draft_validation',
        deliveryState: 'completed',
      }).code,
      'validation_completed',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'awaiting_confirmation',
        decisionReason: 'fill_incomplete',
        fillReport: { published: false, publishAttempted: false, flowIssues: ['Grupos ausentes'] },
      }).code,
      'blocked_before_publish',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'pending',
        commandPurpose: 'publish',
        deliveryState: 'acknowledged',
      }).code,
      'publish_authorized',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'filling',
        commandStage: 'publishing',
      }).code,
      'publishing',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'filling',
        commandStage: 'confirming_publication',
        publishAttemptAt: '2026-12-07 02:00:00',
      }).code,
      'awaiting_external_confirmation',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'completed',
        fillReport: { published: true, publishAttempted: true },
      }).code,
      'published_confirmed',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'awaiting_confirmation',
        publishAttemptAt: '2026-12-07 02:00:00',
        fillReport: { published: false, publishAttempted: true, publishPhase: 'result_unknown' },
      }).code,
      'result_uncertain',
    )
    assert.equal(
      classifyOperationalPublicationPhase({
        jobStatus: 'awaiting_confirmation',
        openConflict: true,
      }).code,
      'reconciliation_required',
    )
    assert.equal(
      extractLastObservedStage(
        [{ code: 'stage_transition', stage: 'audience_ready' }, { code: 'groups_checked' }],
        'filling_location',
      ),
      'selecting_groups',
    )
  }

  // 3.7 Complement — Manual/admin confirmation vs automatic vs reconciled vs uncertain
  //     Reproduces historical Job #3 / Event #70: admin marks job 'completed' with publishAttempted=false.
  //     MUST NOT increment summary.automatic in /api/reports/performance!
  {
    const beforePerf = await api('/api/reports/performance?period=all', { headers })
    const autoBefore = Number(beforePerf.summary.automatic) || 0
    const manualBefore = Number(beforePerf.summary.manualConfirmed) || 0
    const reconciledBefore = Number(beforePerf.summary.reconciledConfirmed) || 0
    const uncertainBefore = Number(beforePerf.summary.externalUncertain) || 0

    // (a) Admin/manual confirmation (Job #3 / Event #70 pattern: publishAttempted=false, marked completed by user)
    const vManual = await createVehicleWithPhoto('Kwid Zen Manual')
    const jobManual = enqueue(vManual, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs
       SET status='awaiting_confirmation', publish_attempt_at=NULL,
           fill_report=?
       WHERE id=?`,
    ).run(
      JSON.stringify({
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: false,
        publishAttempted: false,
      }),
      jobManual,
    )
    await api(`/api/publications/${jobManual}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'completed' }),
    })

    const manualEvt = db
      .prepare(
        `SELECT event_type, created_by, details FROM publication_job_events
         WHERE publication_job_id=? AND event_type='confirmed_published' ORDER BY id DESC LIMIT 1`,
      )
      .get(jobManual)
    assert.ok(manualEvt)
    assert.equal(manualEvt.created_by, admin.user.id)
    const manualEvtDetails = JSON.parse(manualEvt.details)
    assert.equal(manualEvtDetails.confirmationSource, 'manual_admin')
    assert.equal(manualEvtDetails.automaticPublication, false)

    // (b) Late reconciliation confirmation (published:true + lateConfirmation:true)
    const vRec = await createVehicleWithPhoto('Argo Drive Reconciled')
    const jobRec = enqueue(vRec, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs
       SET status='completed', fill_report=?
       WHERE id=?`,
    ).run(
      JSON.stringify({
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        published: true,
        publishAttempted: true,
        lateConfirmation: true,
      }),
      jobRec,
    )

    // (c) External uncertain result (publishAttempted=true, published=false, awaiting_confirmation)
    const vUnc = await createVehicleWithPhoto('Cronos Incerto')
    const jobUnc = enqueue(vUnc, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs
       SET status='awaiting_confirmation', publish_attempt_at=CURRENT_TIMESTAMP,
           fill_report=?
       WHERE id=?`,
    ).run(
      JSON.stringify({
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        published: false,
        publishAttempted: true,
        publishPhase: 'result_unknown',
      }),
      jobUnc,
    )

    const afterPerf = await api('/api/reports/performance?period=all', { headers })
    assert.equal(
      Number(afterPerf.summary.automatic),
      autoBefore,
      'Manual admin confirmation, late reconciliation and uncertain result MUST NOT increment summary.automatic',
    )
    assert.equal(Number(afterPerf.summary.manualConfirmed), manualBefore + 1)
    assert.equal(Number(afterPerf.summary.reconciledConfirmed), reconciledBefore + 1)
    assert.equal(Number(afterPerf.summary.externalUncertain), uncertainBefore + 1)

    const pubs = await api('/api/publications', { headers })
    const manualPub = pubs.jobs.find((j) => j.id === jobManual)
    assert.equal(manualPub.publicationOrigin, 'manual_confirmed')
    assert.equal(manualPub.publicationPhase.clickDispatched, false)
    assert.match(manualPub.publicationPhase.reason, /administrativa\/manual/i)

    const recPub = pubs.jobs.find((j) => j.id === jobRec)
    assert.equal(recPub.publicationOrigin, 'reconciled_confirmed')
    assert.equal(recPub.publicationPhase.clickDispatched, true)

    const uncPub = pubs.jobs.find((j) => j.id === jobUnc)
    assert.equal(uncPub.publicationOrigin, 'external_uncertain')

    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'completed',
        fillReport: { published: true, publishAttempted: true },
        eventTypes: ['auto_published'],
      }),
      'automatic_confirmed',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'completed',
        fillReport: { published: false, publishAttempted: false },
        eventTypes: ['confirmed_published'],
      }),
      'manual_confirmed',
    )

    // Verify telegram-monitor source distinguishes the 3 event titles explicitly
    const telegramSource = readFileSync(
      join(process.cwd(), 'server/services/telegram-monitor.ts'),
      'utf8',
    )
    assert.match(telegramSource, /auto_published:.*Publicação automática confirmada/)
    assert.match(telegramSource, /late_publish_confirmed:.*Confirmação após reconciliação/)
    assert.match(telegramSource, /confirmed_published:.*Confirmação administrativa\/manual/)
  }

  // 3.8 P0.1 Server-side rejection of generic selling URL & unrelated listing URL already owned by another job
  {
    const vSrv = await createVehicleWithPhoto('Yaris Sedan False Confirm')
    const jobSrv = enqueue(vSrv, danielAcc.id, 1)
    // Cancel pending job10 from 3.4 so jobSrv is dispatched cleanly
    db.prepare(
      `UPDATE publication_jobs SET status='canceled' WHERE social_account_id=? AND id<>? AND status IN ('pending','filling','awaiting_confirmation')`,
    ).run(danielAcc.id, jobSrv)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )
    const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polled.decision, 'dispatched')
    assert.equal(polled.command.jobId, jobSrv)
    const started = await startAndBind(polled.command, 'inst_daniel_pub_01', 508, 'doc_pub_srv_08')
    await api(`/api/extension/jobs/${jobSrv}/publish-started`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 508,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_srv_08',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })
    // Attempt to confirm jobSrv using the listing ID '7766554433' ALREADY owned by job1 from scenario 3.1!
    const rejectUnrelated = await api(`/api/extension/jobs/${jobSrv}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 508,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_srv_08',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
        resultUrl: 'https://www.facebook.com/marketplace/item/7766554433/',
      }),
    })
    assert.equal(
      rejectUnrelated.status,
      'awaiting_confirmation',
      'Server MUST downgrade published=true when external_listing_id belongs to another job',
    )
    const srvStored = db
      .prepare('SELECT status, fill_report FROM publication_jobs WHERE id=?')
      .get(jobSrv)
    assert.equal(srvStored.status, 'awaiting_confirmation')
    assert.equal(JSON.parse(srvStored.fill_report).confirmationStatus, 'unrelated_listing_rejected')
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(jobSrv)

    // Also prove server rejects generic /marketplace/you/selling URL with published=true
    const vSrvGen = await createVehicleWithPhoto('Yaris Generic Url Reject')
    const jobSrvGen = enqueue(vSrvGen, danielAcc.id, 1)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )
    const polledGen = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polledGen.decision, 'dispatched')
    assert.equal(polledGen.command.jobId, jobSrvGen)
    const startedGen = await startAndBind(
      polledGen.command,
      'inst_daniel_pub_01',
      509,
      'doc_pub_srv_09',
    )
    await api(`/api/extension/jobs/${jobSrvGen}/publish-started`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: startedGen.leaseToken,
        tabId: 509,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_srv_09',
        commandUid: polledGen.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })
    const rejectGeneric = await api(`/api/extension/jobs/${jobSrvGen}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        leaseToken: startedGen.leaseToken,
        tabId: 509,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_pub_srv_09',
        commandUid: polledGen.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
        resultUrl: 'https://www.facebook.com/marketplace/you/selling',
      }),
    })
    assert.equal(
      rejectGeneric.status,
      'awaiting_confirmation',
      'Server MUST downgrade published=true when resultUrl is generic /marketplace/you/selling',
    )
    const srvGenStored = db
      .prepare('SELECT status, fill_report FROM publication_jobs WHERE id=?')
      .get(jobSrvGen)
    assert.equal(srvGenStored.status, 'awaiting_confirmation')
    assert.equal(
      JSON.parse(srvGenStored.fill_report).confirmationStatus,
      'uncertain_generic_navigation',
    )
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(jobSrvGen)
  }

  // 3.9 P1.1 & P1.2: Evidence semantics (publishAttemptAt != clickProvenDispatched) +
  //     all edge cases: JSON without published, invalid JSON, null properties, removed without confirmation,
  //     manual confirmation after uncertain result
  {
    // P1.1: publishAttemptAt alone MUST set intentPersisted & clickPossiblyDispatched, NOT clickProvenDispatched!
    const intentOnlyPhase = classifyOperationalPublicationPhase({
      jobStatus: 'awaiting_confirmation',
      publishAttemptAt: '2026-12-07 02:10:00',
      fillReport: { publishAttempted: true, published: false, publishPhase: 'click_pending' },
    })
    assert.equal(intentOnlyPhase.evidence.intentPersisted, true)
    assert.equal(intentOnlyPhase.evidence.clickPossiblyDispatched, true)
    assert.equal(
      intentOnlyPhase.evidence.clickProvenDispatched,
      false,
      'publishAttemptAt alone must NEVER prove clickProvenDispatched',
    )
    assert.equal(intentOnlyPhase.clickDispatched, false)
    assert.equal(intentOnlyPhase.evidence.externalConfirmation, 'uncertain')

    // P1.2 unit edge cases
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'awaiting_confirmation',
        fillReport: '{"filledCount":15}',
      }),
      'not_published',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'awaiting_confirmation',
        fillReport: '{broken-json',
      }),
      'not_published',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'awaiting_confirmation',
        fillReport: { published: null },
      }),
      'not_published',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({ jobStatus: 'removed', fillReport: null }),
      'removed_without_confirmation',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'removed',
        fillReport: '{invalid',
        manualConfirmationObserved: false,
      }),
      'removed_without_confirmation',
    )
    assert.equal(
      classifyPublicationOutcomeOrigin({
        jobStatus: 'completed',
        fillReport: { published: false, publishAttempted: true, publishPhase: 'result_unknown' },
        manualConfirmationObserved: true,
      }),
      'manual_confirmed',
    )

    // P1.2 SQL /api/reports/performance edge cases
    const perfBefore = await api('/api/reports/performance?period=all', { headers })
    const autoB = Number(perfBefore.summary.automatic) || 0
    const manB = Number(perfBefore.summary.manualConfirmed) || 0
    const remNoConfB = Number(perfBefore.summary.removedWithoutConfirmation) || 0

    // (1) removed without prior confirmation (null property JSON + invalid JSON) -> MUST NOT increment manualConfirmed or automatic!
    const vRem1 = await createVehicleWithPhoto('Mobi Removed Null Prop')
    const jRem1 = enqueue(vRem1, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs SET status='removed', fill_report='{"published":null}' WHERE id=?`,
    ).run(jRem1)

    const vRem2 = await createVehicleWithPhoto('Mobi Removed Invalid Json')
    const jRem2 = enqueue(vRem2, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs SET status='removed', fill_report='{broken' WHERE id=?`,
    ).run(jRem2)

    // (2) completed with JSON missing published property -> manualConfirmed, NEVER automatic
    const vNoPub = await createVehicleWithPhoto('Pulse Missing Published Key')
    const jNoPub = enqueue(vNoPub, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs SET status='completed', fill_report='{"filledCount":15}' WHERE id=?`,
    ).run(jNoPub)

    // (3) manual confirmation after uncertain result -> manualConfirmed, NEVER automatic
    const vManUnc = await createVehicleWithPhoto('Fastback Manual After Uncertain')
    const jManUnc = enqueue(vManUnc, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs SET status='awaiting_confirmation', publish_attempt_at=CURRENT_TIMESTAMP, fill_report=? WHERE id=?`,
    ).run(
      JSON.stringify({ publishAttempted: true, published: false, publishPhase: 'result_unknown' }),
      jManUnc,
    )
    await api(`/api/publications/${jManUnc}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'completed' }),
    })

    const perfAfter = await api('/api/reports/performance?period=all', { headers })
    assert.equal(Number(perfAfter.summary.automatic), autoB)
    assert.equal(
      Number(perfAfter.summary.manualConfirmed),
      manB + 2,
      'Only jNoPub + jManUnc count as manualConfirmed; removed without confirmation must NOT',
    )
    assert.equal(Number(perfAfter.summary.removedWithoutConfirmation), remNoConfB + 2)

    const pubsAfter = await api('/api/publications', { headers })
    assert.equal(
      pubsAfter.jobs.find((j) => j.id === jRem1).publicationOrigin,
      'removed_without_confirmation',
    )
    assert.equal(
      pubsAfter.jobs.find((j) => j.id === jRem2).publicationOrigin,
      'removed_without_confirmation',
    )
    assert.equal(pubsAfter.jobs.find((j) => j.id === jManUnc).publicationOrigin, 'manual_confirmed')
  }

  // 3.10 P1.3: Bounded same-build recovery for a technical pre-click failure.
  {
    // Clear Daniel unresolved jobs first
    db.prepare(
      `UPDATE publication_jobs SET status='canceled' WHERE social_account_id=? AND status IN ('pending','filling','awaiting_confirmation')`,
    ).run(danielAcc.id)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )
    db.prepare(
      `UPDATE organization_settings SET auto_retry=1, max_retries=3 WHERE organization_id=?`,
    ).run(orgId)

    const vAutoRec = await createVehicleWithPhoto('Corolla Cross PreClick AutoRetry')
    const jobAutoRec = enqueue(vAutoRec, danielAcc.id, 1)
    db.prepare(
      `UPDATE publication_jobs
       SET status='awaiting_confirmation', retry_count=0, max_retries=3, publish_attempt_at=NULL,
           selector_config_version=?, build_fingerprint=?,
           updated_at=datetime('now','-5 minutes'),
           fill_report=?
       WHERE id=?`,
    ).run(
      expectedBuild.selectorConfigVersion,
      expectedBuild.buildFingerprint,
      JSON.stringify({
        filledCount: 14,
        totalCount: 15,
        imageCount: 1,
        advanced: false,
        published: false,
        publishAttempted: false,
        missing: ['Localização'],
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
      }),
      jobAutoRec,
    )

    const autoPoll = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(
      autoPoll.decision,
      'dispatched',
      'Technical pre-click failures on the same build can requeue after backoff',
    )
    assert.equal(autoPoll.command.jobId, jobAutoRec)
    assert.equal(autoPoll.command.autoPublish, true)
    const rowAfterAuto = db
      .prepare('SELECT retry_count FROM publication_jobs WHERE id=?')
      .get(jobAutoRec)
    assert.equal(rowAfterAuto.retry_count, 1)

    // Now prove uncertain publish (publish_attempt_at set) is NEVER auto-requeued even after backoff!
    db.prepare(
      `UPDATE publication_jobs SET status='awaiting_confirmation', publish_attempt_at=CURRENT_TIMESTAMP,
           updated_at=datetime('now','-10 minutes'), fill_report=? WHERE id=?`,
    ).run(JSON.stringify({ publishAttempted: true, published: false }), jobAutoRec)
    db.prepare(
      `UPDATE central_execution_commands SET delivery_state='completed' WHERE publication_job_id=?`,
    ).run(jobAutoRec)
    const blockedUncertain = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(blockedUncertain.command, null)
    assert.equal(blockedUncertain.decision, 'blocked_unresolved_work')
  }

  // 3.10b Distinct episodes on Daniel: 17/20 backoff, historical 0/20 campaign, same-vehicle fencing.
  {
    const instance = 'inst_daniel_pub_01'
    db.prepare(
      "UPDATE publication_jobs SET status='canceled' WHERE social_account_id=? AND status IN ('pending','filling','awaiting_confirmation')",
    ).run(danielAcc.id)
    db.prepare('UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?').run(
      danielAcc.id,
    )
    db.prepare('UPDATE organization_settings SET fill_groups=1 WHERE organization_id=?').run(orgId)
    const job5 = enqueue(await createVehicleWithPhoto('Audiência Daniel 17 de 20'), danielAcc.id)
    const vehicle10 = await createVehicleWithPhoto('Campanha Daniel 0 de 20', 8)
    const job10 = enqueue(vehicle10, danielAcc.id)
    const related = enqueue(vehicle10, paiAcc.id)
    const campaign = Number(
      db
        .prepare(
          "INSERT INTO campaigns(organization_id,name,idempotency_key) VALUES (?,'Fixture Campanha 3','campaign-recovery-fixture')",
        )
        .run(orgId).lastInsertRowid,
    )
    db.prepare(
      "INSERT INTO campaign_jobs(organization_id,campaign_id,publication_job_id,vehicle_id,social_account_id,disposition,assigned_groups_count) VALUES (?,?,?,?,?,'created',20)",
    ).run(orgId, campaign, job10, vehicle10, danielAcc.id)
    const campaignTargets = []
    for (let index = 1; index <= 20; index++) {
      const label =
        index === 1
          ? 'Vendas e classificados de veículos de cidades vizinhas '.repeat(5).trim()
          : 'Grupo da campanha ' + index
      const key = 'campaign-recovery-' + index
      const url = 'https://www.facebook.com/groups/' + key
      const group = Number(
        db
          .prepare(
            'INSERT INTO marketplace_groups(organization_id,name,url,group_key,active,priority) VALUES (?,?,?,?,1,?)',
          )
          .run(orgId, label, url, key, index).lastInsertRowid,
      )
      const target = label + ' | ' + url
      campaignTargets.push(target)
      db.prepare(
        "INSERT INTO campaign_job_group_assignments(organization_id,campaign_id,publication_job_id,social_account_id,group_id,group_key,group_name,group_url,target_value,rank_position,status) VALUES (?,?,?,?,?,?,?,?,?,?,'released')",
      ).run(orgId, campaign, job10, danielAcc.id, group, key, label, url, target, index)
      db.prepare(
        "INSERT INTO campaign_group_reservations(organization_id,group_id,group_key,campaign_id,publication_job_id,social_account_id,status,expires_at,release_reason) VALUES (?,?,?,?,?,?,'active',datetime('now','-10 minutes'),'')",
      ).run(orgId, group, key, campaign, job10, danielAcc.id)
    }
    const otherTargets = Array.from({ length: 20 }, (_, ix) => 'Grupo de outro veículo ' + ix)
    const putHistoricalFailure = (jobId, destinations, count) => {
      const json = JSON.stringify({
        filledCount: 15,
        totalCount: 15,
        imageCount: 8,
        advanced: true,
        published: false,
        publishAttempted: false,
        groupsExpected: 20,
        groupsConfirmed: count,
        selectedGroups: destinations.slice(0, count),
        missingGroups: destinations.slice(count),
        selectorConfigVersion: '2026.12.6',
        buildFingerprint: 'a602519ac4408bcb',
      })
      db.prepare(
        "UPDATE publication_jobs SET status='awaiting_confirmation',build_fingerprint='',selector_config_version='2026.12.6',fill_report=?,recovery_attempts=0,retry_count=0 WHERE id=?",
      ).run(json, jobId)
      return json
    }
    putHistoricalFailure(job5, otherTargets, 17)
    const originalFill = putHistoricalFailure(job10, campaignTargets, 0)
    const budget = 'audience:' + audienceTargetKey(otherTargets)
    const insertAttempt = db.prepare(
      "INSERT INTO selector_recovery_validations(organization_id,social_account_id,publication_job_id,command_uid,previous_selector_version,loaded_selector_version,status,budget_key,failure_domain,completed_at) VALUES (?,?,?,?,'2026.12.6',?,'failed',?,'audience_availability',CURRENT_TIMESTAMP)",
    )
    insertAttempt.run(
      orgId,
      danielAcc.id,
      job5,
      'validation_5_backoff',
      expectedBuild.selectorConfigVersion,
      budget,
    )
    db.prepare(
      "UPDATE publication_jobs SET status='filling',lease_token='test_related_lease',lease_expires_at=datetime('now','+2 minutes') WHERE id=?",
    ).run(related)
    db.prepare('UPDATE publication_jobs SET recovery_attempts=11 WHERE id=?').run(job5)
    const conflict = await poll(danielAcc.id, instance)
    assert.equal(conflict.command, null)
    assert.match(conflict.reason, new RegExp('trabalho #' + related + ' do mesmo veículo', 'i'))
    const latestBlock = db
      .prepare(
        'SELECT details FROM central_orchestrator_decisions WHERE publication_job_id=? ORDER BY id DESC LIMIT 1',
      )
      .get(job10)
    assert.equal(JSON.parse(latestBlock.details).recoveryBlockCode, 'vehicle_execution_conflict')
    assert.equal(JSON.parse(latestBlock.details).conflictingJobId, related)
    assert.equal(conflict.decision, 'blocked_unresolved_work')
    assert.equal(JSON.parse(latestBlock.details).recoveryState, 'waiting_vehicle')
    const independent = await api('/api/publications', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        vehicleId: await createVehicleWithPhoto('Veículo independente'),
        accountId: danielAcc.id,
        audienceMode: 'marketplace_only',
      }),
    })
    const available = await poll(danielAcc.id, instance)
    assert.equal(available.command?.jobId, independent.id)
    assert.equal(available.command.commandPurpose, 'publish')
    const reserved = await startAndBind(available.command, instance, 509, 'doc_independent')
    assert.equal(reserved.automation.marketplaceOnlyAuthorized, true)
    assert.equal(reserved.automation.autoPublish, true)
    assert.equal(
      db.prepare('SELECT recovery_attempts n FROM publication_jobs WHERE id=?').get(job10).n,
      0,
    )
    assert.equal(
      db.prepare('SELECT recovery_state s FROM publication_jobs WHERE id=?').get(job10).s,
      '',
    )
    // End the independent fixture before releasing the competing lease.
    db.prepare(
      "UPDATE publication_jobs SET status='canceled',lease_token=NULL,lease_expires_at=NULL WHERE id=?",
    ).run(independent.id)
    expireStaleExecutionCommands(db, orgId)
    db.prepare('UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?').run(
      danielAcc.id,
    )
    assert.equal(
      readJobAudiencePlan(db, orgId, danielAcc.id, job10).targetKey,
      audienceTargetKey(campaignTargets),
    )
    db.prepare(
      "UPDATE publication_jobs SET status='pending',lease_token=NULL,lease_expires_at=NULL WHERE id=?",
    ).run(related)
    insertAttempt.run(orgId, danielAcc.id, job5, 'validation_5_exhausted', '2026.12.6', budget)
    db.prepare(
      "UPDATE social_accounts SET automation_paused=1,automation_pause_source='selector_circuit_breaker',automation_pause_reason='Possível mudança no formulário do Facebook',automation_pause_selector_version='2026.12.1' WHERE id=?",
    ).run(danielAcc.id)

    const candidate = await poll(danielAcc.id, instance)
    assert.equal(candidate.command?.jobId, job10)
    assert.equal(candidate.command.commandPurpose, 'draft_validation')
    assert.equal(candidate.command.autoPublish, false)
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) count FROM campaign_group_reservations WHERE publication_job_id=? AND status='expired'",
        )
        .get(job10).count,
      20,
    )
    const documentId = 'doc_campaign_recovery_10'
    const started = await startAndBind(candidate.command, instance, 510, documentId)
    assert.deepEqual(started.automation.targetGroups, campaignTargets)
    assert.equal(started.vehicle.images.length, 8)
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) count FROM campaign_group_reservations WHERE publication_job_id=? AND status='active'",
        )
        .get(job10).count,
      0,
    )

    await api('/api/extension/presence', {
      method: 'POST',
      body: JSON.stringify({ accountId: danielAcc.id, autoRun: false }),
    })
    await poll(danielAcc.id, instance, { autoRun: true, hasPendingWork: true })
    const current = await api('/api/operations/diagnostics')
    const profile = current.profiles.find((item) => item.accountId === danielAcc.id)
    assert.equal(profile.recovery.state, 'validating')
    assert.equal(profile.consumerTelemetry.source, 'central_policy_application')
    assert.equal(
      profile.consumerTelemetry.advisorySamples.find((sample) => sample.source === 'presence')
        .autoRun,
      false,
    )
    assert.equal(
      profile.consumerTelemetry.advisorySamples.find((sample) => sample.source === 'commands_poll')
        .autoRun,
      true,
    )
    assert.equal(current.autonomy.revision, policyRevision)

    const readonlyDb = new DatabaseSync(join(srv.dataDir, 'autoflow.db'), { readOnly: true })
    try {
      registerSqliteFunctions(readonlyDb)
      readonlyDb.exec('PRAGMA query_only=ON')
      const diagnostics = consolidatedOperationalDiagnostics(readonlyDb, orgId)
      assert.equal(diagnostics.readOnly, true)
      const historical = diagnostics.jobs.blockingJobs.find((job) => job.jobId === job10)
      assert.equal(historical.failureBuild.buildFingerprint, 'a602519ac4408bcb')
      assert.equal(readonlyDb.prepare('SELECT total_changes() count').get().count, 0)
    } finally {
      readonlyDb.close()
    }

    const report = {
      leaseToken: started.leaseToken,
      tabId: 510,
      document: '/marketplace/create/vehicle',
      commandUid: candidate.command.commandUid,
      instanceId: instance,
      policyRevision,
      documentId,
      selectorConfigVersion: expectedBuild.selectorConfigVersion,
      buildFingerprint: expectedBuild.buildFingerprint,
      fields: AUTOMOBILE_REQUIRED_FIELDS.map((key) => ({ key, ok: true })),
      filledCount: 15,
      totalCount: 15,
      imageCount: 8,
      advanced: true,
      published: false,
      publishAttempted: false,
      selectedGroups: [],
      missingGroups: campaignTargets,
      groupOutcomes: campaignTargets.map((expected) => ({
        expected,
        status: 'not_found',
        availability: 'not_visible_or_unavailable',
        permission: 'unknown',
      })),
      draftValidation: {
        fieldsConfirmed: 15,
        fieldsTotal: 15,
        locationOk: true,
        optionsOk: true,
        dependenciesOk: true,
        photosOk: true,
        nativeFormValid: true,
        formInvalidCount: 0,
        groupsStageRecognized: true,
        groupsExpected: 20,
        groupsConfirmed: 0,
        groupsUnavailable: campaignTargets,
        audienceStage: {
          state: 'audience_ready',
          stable: true,
          controlsConfirmed: true,
          stabilityObservations: 3,
          hasGroupControls: 1,
          transitionPending: false,
        },
        locationEvidence: {
          controlFound: true,
          matched: true,
          invalid: false,
          listOpen: false,
          listBusy: false,
          nativeValid: 2,
          proofState: 2,
          geoKind: 1,
          matchMode: 1,
        },
        photoEvidence: {
          expectedCount: 8,
          selectedCount: 8,
          acceptedCount: 8,
          verified: true,
          inputFound: true,
          uploadCompleted: true,
          uploadMode: 'individual',
          completedImageCount: 8,
          pendingImageCount: 0,
          currentInputFileCount: 1,
          cumulativeSelectedCount: 8,
          cumulativeAcceptedCount: 8,
          executionBinding: { jobId: job10, commandUid: candidate.command.commandUid, documentId },
        },
      },
    }
    // Even an omitted validationOnly flag cannot turn this authorized draft into a publish.
    const result = await api(`/api/extension/jobs/${job10}/fill-result`, {
      method: 'PATCH',
      body: JSON.stringify(report),
    })
    assert.equal(result.draftValidation.passed, false)
    assert.equal(result.draftValidation.photosOk, true)
    assert.equal(result.draftValidation.groupsStageRecognized, true)
    assert.equal(result.draftValidation.failureDomain, 'audience_availability')
    assert.equal(result.draftValidation.circuitBreakerClosed, true)
    assert.equal(
      db
        .prepare('SELECT automation_paused paused FROM social_accounts WHERE id=?')
        .get(danielAcc.id).paused,
      0,
    )
    const job = db
      .prepare(
        'SELECT fill_report report,retry_count retries,publish_attempt_at attempted FROM publication_jobs WHERE id=?',
      )
      .get(job10)
    assert.equal(job.report, originalFill)
    assert.equal(job.retries, 0)
    assert.equal(job.attempted, null)
    const later = await poll(danielAcc.id, instance)
    assert.equal(later.command, null)
    assert.match(later.reason, new RegExp('#' + job10))

    // Pai/Mãe had pending work after a draft failed. Closing a selector pause
    // must not turn such a pending job into an authorized publish.
    db.prepare("UPDATE publication_jobs SET status='pending' WHERE id=?").run(job10)
    const pendingWithoutAudience = await poll(danielAcc.id, instance)
    assert.equal(pendingWithoutAudience.command, null)
    assert.equal(pendingWithoutAudience.decision, 'blocked_audience')

    // A later form failure contains no positive proof about the previously missing groups.
    const technicalFailure = db
      .prepare(
        `INSERT INTO selector_recovery_validations (
           organization_id,social_account_id,publication_job_id,command_uid,
           previous_selector_version,loaded_selector_version,execution_engine_version,
           evidence_contract_version,build_fingerprint,status,failure_domain,failure_reason
         )
         SELECT organization_id,social_account_id,publication_job_id,?,
                previous_selector_version,loaded_selector_version,execution_engine_version,
                evidence_contract_version,build_fingerprint,'failed','engine',
                'Validação nativa do formulário não confirmada'
         FROM selector_recovery_validations
         WHERE command_uid=?`,
      )
      .run('campaign_10_later_form_failure', candidate.command.commandUid)
    const afterTechnicalFailure = await poll(danielAcc.id, instance)
    assert.equal(
      afterTechnicalFailure.command,
      null,
      'A later form failure cannot reopen automatic publication',
    )
    assert.equal(afterTechnicalFailure.decision, 'blocked_audience')
    // Continue the timeout and availability scenario using the original audience episode.
    db.prepare('DELETE FROM selector_recovery_validations WHERE id=?').run(
      technicalFailure.lastInsertRowid,
    )
    db.prepare("UPDATE publication_jobs SET status='awaiting_confirmation' WHERE id=?").run(job10)

    db.prepare(
      "UPDATE selector_recovery_validations SET completed_at=datetime('now','-26 hours') WHERE command_uid=?",
    ).run(candidate.command.commandUid)
    // A later started validation can time out before observing any group.
    const second = await poll(danielAcc.id, instance)
    assert.equal(second.command?.jobId, job10)
    await startAndBind(second.command, instance, 511, 'doc_campaign_timeout_10')
    db.prepare(
      "UPDATE publication_jobs SET execution_stage='groups_validating',execution_stage_updated_at=datetime('now','-10 minutes'),lease_expires_at=datetime('now','-1 minute') WHERE id=?",
    ).run(job10)
    expireStaleExecutionCommands(db, orgId)
    const readValidation = db.prepare(
      'SELECT status,failure_reason reason,evidence_json evidence FROM selector_recovery_validations WHERE command_uid=?',
    )
    const timedOut = readValidation.get(second.command.commandUid)
    assert.equal(timedOut.status, 'aborted')
    assert.equal(timedOut.reason, 'draft_validation_stage_timeout')
    const timeoutEvidence = JSON.parse(timedOut.evidence)
    assert.equal(
      timeoutEvidence.failureDomain ?? timeoutEvidence.technicalFailures?.failureDomain,
      'engine',
    )
    assert.equal(timeoutEvidence.groupOutcomes, undefined)
    const readRecoveryBudget = () =>
      validationBudgetForVersion(
        db,
        orgId,
        danielAcc.id,
        expectedBuild.selectorConfigVersion,
        Date.now(),
        'audience:' + audienceTargetKey(campaignTargets),
        job10,
      )
    assert.equal(readRecoveryBudget().attempts, 2)
    assert.equal(readRecoveryBudget().preStartAborts, 0)
    // A misleading legacy reason must not override the command's recorded start.
    const setTimeoutReason = db.prepare(
      'UPDATE selector_recovery_validations SET failure_reason=? WHERE command_uid=?',
    )
    setTimeoutReason.run('pre_start_command_expired', second.command.commandUid)
    assert.equal(readRecoveryBudget().attempts, 2)
    assert.equal(readRecoveryBudget().preStartAborts, 0)
    setTimeoutReason.run(timedOut.reason, second.command.commandUid)
    assert.equal((await poll(danielAcc.id, instance)).command, null)
    db.prepare(
      "UPDATE selector_recovery_validations SET completed_at=datetime('now','-25 hours') WHERE command_uid=?",
    ).run(second.command.commandUid)
    const firstGroup = db
      .prepare(
        "SELECT id FROM marketplace_groups WHERE organization_id=? AND group_key='campaign-recovery-1'",
      )
      .get(orgId).id
    const observation = db.prepare(
      'INSERT INTO marketplace_group_profiles(organization_id,group_id,social_account_id,availability_status,last_collected_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP)',
    )
    const eligibility = () =>
      evaluateSelectorRecoveryCandidate(
        db,
        orgId,
        { id: danielAcc.id, paused: 0, mode: 'full' },
        expectedBuild.selectorConfigVersion,
        {
          quarantinedJobIds: new Set(),
          publicationDuplicateRisk: () => null,
          loadedBuild: expectedBuild,
        },
      )
    observation.run(orgId, firstGroup, paiAcc.id, 'available')
    assert.equal(eligibility().eligible, false)
    observation.run(orgId, firstGroup, danielAcc.id, 'available')
    const observationTime = db.prepare(
      'UPDATE marketplace_group_profiles SET last_collected_at=? WHERE organization_id=? AND social_account_id=? AND group_id=?',
    )
    observationTime.run(
      new Date(Date.now() - 25.5 * 3600000).toISOString(),
      orgId,
      danielAcc.id,
      firstGroup,
    )
    assert.equal(eligibility().eligible, false)
    observationTime.run(new Date().toISOString(), orgId, danielAcc.id, firstGroup)
    assert.equal(eligibility().jobId, job10)
    db.prepare(
      "UPDATE marketplace_group_profiles SET availability_status='restricted' WHERE organization_id=? AND social_account_id=? AND group_id=?",
    ).run(orgId, danielAcc.id, firstGroup)
    assert.equal(
      readJobAudiencePlan(db, orgId, danielAcc.id, job10).restriction,
      'required_target_unavailable',
    )
    db.prepare(
      "UPDATE marketplace_group_profiles SET availability_status='available' WHERE organization_id=? AND social_account_id=? AND group_id=?",
    ).run(orgId, danielAcc.id, firstGroup)

    // Confirm all targets and inspect the persisted outcome for the label that exceeded 240 chars.
    assert.ok(campaignTargets[0].length > 240)
    const scheduledAt = new Date(Date.now() + 120 * 60_000).toISOString()
    db.prepare("UPDATE publication_jobs SET status='pending',scheduled_at=? WHERE id=?").run(
      scheduledAt,
      job10,
    )

    const budgetBeforeTimeout = readRecoveryBudget()
    const unstarted = await poll(danielAcc.id, instance)
    assert.equal(unstarted.command?.jobId, job10)
    assert.equal(unstarted.command.commandPurpose, 'draft_validation')
    const ackContext = {
      protocol: 3,
      accountId: danielAcc.id,
      instanceId: instance,
      policyRevision,
      ...expectedBuild,
    }
    const ackPath = `/api/extension/commands/${unstarted.command.commandUid}/ack`
    await api(ackPath, {
      method: 'POST',
      body: JSON.stringify({ ...ackContext, status: 'accepted' }),
    })
    await api(ackPath, {
      method: 'POST',
      body: JSON.stringify({
        ...ackContext,
        status: 'rejected',
        reason: 'marketplace_form_timeout',
      }),
    })
    const timedOutBeforeStart = db
      .prepare(
        'SELECT started_at startedAt,decision_reason reason FROM central_execution_commands WHERE command_uid=?',
      )
      .get(unstarted.command.commandUid)
    assert.equal(timedOutBeforeStart.startedAt, null)
    assert.equal(timedOutBeforeStart.reason, 'marketplace_form_timeout')
    const budgetAfterTimeout = readRecoveryBudget()
    assert.equal(budgetAfterTimeout.attempts, budgetBeforeTimeout.attempts)
    assert.equal(budgetAfterTimeout.preStartAborts, budgetBeforeTimeout.preStartAborts + 1)

    const third = await poll(danielAcc.id, instance)
    assert.equal(third.command?.jobId, job10)
    assert.equal(third.command.commandPurpose, 'draft_validation')
    const thirdUid = third.command.commandUid
    const thirdDocument = 'doc_campaign_long_label_10'
    const thirdStarted = await startAndBind(third.command, instance, 512, thirdDocument)
    const confirmedReport = {
      ...report,
      commandUid: thirdUid,
      leaseToken: thirdStarted.leaseToken,
      documentId: thirdDocument,
      tabId: 512,
      selectedGroups: campaignTargets,
      missingGroups: [],
      groupOutcomes: campaignTargets.map((expected) => {
        const id = canonicalGroupTarget(expected).slice(3)
        return {
          expected,
          expectedGroupId: id,
          observedGroupId: id,
          observedName: 'Rótulo no formulário',
          status: 'confirmed',
          identityMatched: true,
          availability: 'selected',
          permission: 'allowed',
        }
      }),
      draftValidation: {
        ...report.draftValidation,
        groupsSelectionComplete: true,
        groupsConfirmed: 20,
        groupsUnavailable: [],
        photoEvidence: {
          ...report.draftValidation.photoEvidence,
          executionBinding: { jobId: job10, commandUid: thirdUid, documentId: thirdDocument },
        },
      },
    }
    const validated = await api(`/api/extension/jobs/${job10}/fill-result`, {
      method: 'PATCH',
      body: JSON.stringify(confirmedReport),
    })
    assert.equal(validated.draftValidation.passed, true, validated.draftValidation.failureReason)
    const saved = readValidation.get(thirdUid)
    const retained = JSON.parse(saved.evidence)
    const firstOutcome = retained.groupOutcomes[0]
    assert.equal(
      firstOutcome.targetKey || canonicalGroupTarget(firstOutcome.expected),
      'id:campaign-recovery-1',
    )
    assert.equal(firstOutcome.observedGroupId, 'campaign-recovery-1')
    assert.equal(firstOutcome.identityMethod, 'id')
    assert.ok(Buffer.byteLength(saved.evidence) <= 16384)
    assert.equal(jobHasUnresolvedAudienceValidation(db, orgId, danielAcc.id, job10), false)
    const afterScheduledValidation = db
      .prepare('SELECT status,scheduled_at scheduledAt FROM publication_jobs WHERE id=?')
      .get(job10)
    assert.equal(afterScheduledValidation.status, 'pending')
    assert.equal(
      afterScheduledValidation.scheduledAt,
      scheduledAt,
      'Draft recovery must preserve the schedule',
    )
    const pollBeforeSchedule = await poll(danielAcc.id, instance)
    assert.equal(pollBeforeSchedule.command, null)
    assert.equal(pollBeforeSchedule.nextScheduledAt, scheduledAt)

    db.prepare('UPDATE organization_settings SET fill_groups=0 WHERE organization_id=?').run(orgId)
    assert.equal(readJobAudiencePlan(db, orgId, danielAcc.id, job10).restriction, 'groups_disabled')
    db.prepare("UPDATE publication_jobs SET status='canceled' WHERE id IN (?,?,?)").run(
      job5,
      job10,
      related,
    )
  }

  {
    const name = 'Classificados do Vale'
    const requiredTargets = [
      name,
      name + ' | https://www.facebook.com/groups/classificados-do-vale',
    ]
    db.prepare('UPDATE organization_settings SET fill_groups=1 WHERE organization_id=?').run(orgId)
    createMarketplaceGroupService(db).replaceMarketplaceGroups(orgId, requiredTargets)
    const jobId = enqueue(await createVehicleWithPhoto('Grupo homônimo'), danielAcc.id)
    const plan = readJobAudiencePlan(db, orgId, danielAcc.id, jobId)
    assert.ok(requiredTargets.every((target) => plan.requiredTargets.includes(target)))
    assert.equal(plan.restriction, 'ambiguous_required_targets')
    const blocked = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(blocked.decision, 'blocked_audience')
    assert.equal(blocked.command, null)
    assert.match(blocked.reason, /Classificados do Vale/)
    assert.equal(
      db.prepare('SELECT status FROM publication_jobs WHERE id=?').get(jobId).status,
      'pending',
    )
    db.prepare('UPDATE organization_settings SET fill_groups=0 WHERE organization_id=?').run(orgId)
    db.prepare("UPDATE publication_jobs SET status='canceled' WHERE id=?").run(jobId)
  }

  // 3.11 Final External Confirmation Contract (Server E2E):
  //   - Rejects published=true without positive external evidence (absence of uncertainty != proof)
  //   - Rejects bare navigation (confirmed_listing_url_navigation) and contradictory attempt/state/ID
  //   - Uncertain result followed by legitimate late positive confirmation -> reconciles to completed
  //   - Definitive confirmation followed by delayed uncertain result -> preserves completed idempotently
  {
    db.prepare(
      `UPDATE publication_jobs SET status='canceled' WHERE social_account_id=? AND status IN ('pending','filling','awaiting_confirmation')`,
    ).run(danielAcc.id)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )

    const runFreshJob = async (name, tabId, docId, payloadOverrides) => {
      const vId = await createVehicleWithPhoto(name)
      const jId = enqueue(vId, danielAcc.id, 1)
      db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
        danielAcc.id,
      )
      const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
      assert.equal(polled.decision, 'dispatched')
      assert.equal(polled.command.jobId, jId)
      const started = await startAndBind(polled.command, 'inst_daniel_pub_01', tabId, docId)
      await api(`/api/extension/jobs/${jId}/publish-started`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseToken: started.leaseToken,
          tabId,
          document: '/marketplace/create/vehicle',
          documentId: docId,
          commandUid: polled.command.commandUid,
          instanceId: 'inst_daniel_pub_01',
          policyRevision,
        }),
      })
      const base = {
        leaseToken: started.leaseToken,
        tabId,
        document: '/marketplace/create/vehicle',
        documentId: docId,
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
        extensionVersion: '0.14.0',
        selectorConfigVersion: expectedBuild.selectorConfigVersion,
        executionEngineVersion: expectedBuild.executionEngineVersion,
        evidenceContractVersion: expectedBuild.evidenceContractVersion,
        buildFingerprint: expectedBuild.buildFingerprint,
        filledCount: 15,
        totalCount: 15,
        imageCount: 1,
        advanced: true,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
      }
      const res = await api(`/api/extension/jobs/${jId}/fill-result`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ ...base, ...payloadOverrides }),
      })
      return { jId, started, polled, res, base }
    }

    // (a) Modern build sends published=true WITHOUT URL, listingId or confirmationStatus -> downgraded!
    const noEvidence = await runFreshJob('Kicks No Evidence', 520, 'doc_fc_01', {})
    assert.equal(noEvidence.res.status, 'awaiting_confirmation')
    assert.equal(
      JSON.parse(
        db.prepare('SELECT fill_report FROM publication_jobs WHERE id=?').get(noEvidence.jId)
          .fill_report,
      ).confirmationStatus,
      'uncertain_insufficient_evidence',
    )
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(noEvidence.jId)

    // (b) Bare navigation confirmationStatus='confirmed_listing_url_navigation' -> downgraded!
    const bareNav = await runFreshJob('Kicks Bare Nav', 521, 'doc_fc_02', {
      confirmationStatus: 'confirmed_listing_url_navigation',
      listingState: 'active',
      resultUrl: 'https://www.facebook.com/marketplace/item/666111222/',
    })
    assert.equal(bareNav.res.status, 'awaiting_confirmation')
    assert.equal(
      JSON.parse(
        db.prepare('SELECT fill_report FROM publication_jobs WHERE id=?').get(bareNav.jId)
          .fill_report,
      ).confirmationStatus,
      'uncertain_uncorrelated_navigation',
    )
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(bareNav.jId)

    // (c) Contradictory under_review + listingState='active' -> downgraded!
    const contraState = await runFreshJob('Kicks Contra State', 522, 'doc_fc_03', {
      confirmationStatus: 'confirmed_under_review',
      listingState: 'active',
      externalListingId: '666111333',
      resultUrl: 'https://www.facebook.com/marketplace/item/666111333/',
    })
    assert.equal(contraState.res.status, 'awaiting_confirmation')
    assert.equal(
      JSON.parse(
        db.prepare('SELECT fill_report FROM publication_jobs WHERE id=?').get(contraState.jId)
          .fill_report,
      ).confirmationStatus,
      'uncertain_contradictory_state',
    )
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(contraState.jId)

    // (d) Conflicting externalListingId vs resultUrl -> downgraded!
    const conflictId = await runFreshJob('Kicks Conflict Id', 523, 'doc_fc_04', {
      confirmationStatus: 'confirmed_listing_url',
      listingState: 'submitted',
      externalListingId: '666111444',
      resultUrl: 'https://www.facebook.com/marketplace/item/666111555/',
    })
    assert.equal(conflictId.res.status, 'awaiting_confirmation')
    assert.equal(
      JSON.parse(
        db.prepare('SELECT fill_report FROM publication_jobs WHERE id=?').get(conflictId.jId)
          .fill_report,
      ).confirmationStatus,
      'uncertain_conflicting_listing_id',
    )
    db.prepare(`UPDATE publication_jobs SET status='canceled' WHERE id=?`).run(conflictId.jId)

    // (e) Uncertain intermediate result followed by legitimate late positive confirmation (under_review)
    //     -> reconciles cleanly to completed; THEN delayed uncertain result -> preserves completed!
    const uncFirst = await runFreshJob('Nivus Late Reconcile', 524, 'doc_fc_05', {
      published: false,
      publishAttempted: true,
      clickDispatched: true,
      confirmationStatus: 'uncertain_generic_navigation',
      listingState: 'uncertain',
    })
    assert.equal(uncFirst.res.status, 'awaiting_confirmation')

    const lateConfirmed = await api(`/api/extension/jobs/${uncFirst.jId}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        ...uncFirst.base,
        published: true,
        publishAttempted: true,
        clickDispatched: true,
        confirmationStatus: 'confirmed_under_review',
        listingState: 'under_review',
        externalListingId: '666222888',
        externalConfirmationOrigin: 'background_tab_verified',
        resultUrl: 'https://www.facebook.com/marketplace/item/666222888',
      }),
    })
    assert.equal(lateConfirmed.status, 'completed')
    const afterLateRow = db
      .prepare('SELECT status, result_url, fill_report FROM publication_jobs WHERE id=?')
      .get(uncFirst.jId)
    assert.equal(afterLateRow.status, 'completed')
    assert.equal(afterLateRow.result_url, 'https://www.facebook.com/marketplace/item/666222888')
    assert.equal(JSON.parse(afterLateRow.fill_report).listingState, 'under_review')

    // Delayed uncertain result arriving AFTER definitive confirmation MUST NOT overwrite completed!
    const delayedUnc = await api(`/api/extension/jobs/${uncFirst.jId}/fill-result`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        ...uncFirst.base,
        published: false,
        publishAttempted: true,
        clickDispatched: true,
        confirmationStatus: 'uncertain_generic_navigation',
        listingState: 'uncertain',
        resultUrl: '',
      }),
    })
    assert.equal(delayedUnc.ok, true)
    assert.equal(delayedUnc.status, 'completed')
    assert.equal(delayedUnc.preservedConfirmedPublication, true)
    const afterDelayedRow = db
      .prepare('SELECT status, result_url, fill_report FROM publication_jobs WHERE id=?')
      .get(uncFirst.jId)
    assert.equal(afterDelayedRow.status, 'completed')
    assert.equal(afterDelayedRow.result_url, 'https://www.facebook.com/marketplace/item/666222888')
    assert.equal(JSON.parse(afterDelayedRow.fill_report).published, true)
  }

  // 3.12 Real Background <-> Real HTTP Server Integration for ACK Synchronization:
  //      background.js sends published:true without external proof -> real server downgrades to
  //      HTTP 200 awaiting_confirmation -> background preserves pendingPublishes across SW restart
  //      and NEVER populates confirmedPublishes -> later correlated published:true is accepted by
  //      real server as completed -> ONLY THEN background records confirmedPublishes & clears pendingPublishes!
  {
    db.prepare(
      `UPDATE publication_jobs SET status='canceled' WHERE social_account_id=? AND status IN ('pending','filling','awaiting_confirmation')`,
    ).run(danielAcc.id)
    db.prepare(`UPDATE social_accounts SET next_publication_allowed_at=NULL WHERE id=?`).run(
      danielAcc.id,
    )
    const vAck = await createVehicleWithPhoto('Nivus Real Ack Sync')
    const jAck = enqueue(vAck, danielAcc.id, 1)
    const polled = await poll(danielAcc.id, 'inst_daniel_pub_01')
    assert.equal(polled.decision, 'dispatched')
    assert.equal(polled.command.jobId, jAck)
    const started = await startAndBind(polled.command, 'inst_daniel_pub_01', 530, 'doc_ack_real_01')
    await api(`/api/extension/jobs/${jAck}/publish-started`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseToken: started.leaseToken,
        tabId: 530,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_ack_real_01',
        commandUid: polled.command.commandUid,
        instanceId: 'inst_daniel_pub_01',
        policyRevision,
      }),
    })

    const realServerFetch = async (url, init) => {
      const targetUrl = String(url).replace('http://127.0.0.1:3333/api', srv.base)
      return fetch(targetUrl, init)
    }

    const bgBeforeRestart = createBackgroundHarness({
      initialStorage: {
        token,
        instanceId: 'inst_daniel_pub_01',
        pendingJob: {
          jobId: jAck,
          accountId: danielAcc.id,
          leaseToken: started.leaseToken,
          tabId: 530,
          document: '/marketplace/create/vehicle',
          documentId: 'doc_ack_real_01',
          commandUid: polled.command.commandUid,
          instanceId: 'inst_daniel_pub_01',
          policyRevision,
          commandPurpose: 'publish',
        },
        pendingPublishes: {
          [jAck]: {
            tabId: 530,
            jobId: jAck,
            accountId: danielAcc.id,
            leaseToken: started.leaseToken,
            document: '/marketplace/create/vehicle',
            documentId: 'doc_ack_real_01',
            commandUid: polled.command.commandUid,
            instanceId: 'inst_daniel_pub_01',
            policyRevision,
            phase: 'click_dispatched',
          },
        },
      },
      fetchHandler: realServerFetch,
    })

    // Step 1: Send published:true WITHOUT external evidence -> real server returns HTTP 200 awaiting_confirmation
    const realDowngraded = await bgBeforeRestart.exports.queueFillResult(jAck, token, {
      leaseToken: started.leaseToken,
      tabId: 530,
      document: '/marketplace/create/vehicle',
      documentId: 'doc_ack_real_01',
      commandUid: polled.command.commandUid,
      instanceId: 'inst_daniel_pub_01',
      policyRevision,
      extensionVersion: '0.14.0',
      selectorConfigVersion: expectedBuild.selectorConfigVersion,
      executionEngineVersion: expectedBuild.executionEngineVersion,
      evidenceContractVersion: expectedBuild.evidenceContractVersion,
      buildFingerprint: expectedBuild.buildFingerprint,
      filledCount: 15,
      totalCount: 15,
      imageCount: 1,
      advanced: true,
      published: true,
      publishAttempted: true,
      clickDispatched: true,
    })
    assert.equal(realDowngraded.ok, true)
    assert.equal(realDowngraded.status, 'awaiting_confirmation')
    assert.equal(
      bgBeforeRestart.stored.confirmedPublishes?.[`${jAck}:${started.leaseToken}`],
      undefined,
      'Real server downgrade MUST NOT mark confirmedPublishes in background',
    )
    assert.ok(
      bgBeforeRestart.stored.pendingPublishes?.[String(jAck)],
      'Real server downgrade MUST preserve pendingPublishes in background',
    )
    assert.equal(
      bgBeforeRestart.stored.pendingPublishes[String(jAck)].lastServerAck?.downgraded,
      true,
    )

    // Step 2: Simulate SW restart and deliver legitimate late correlated confirmation to real server!
    const bgAfterRestart = createBackgroundHarness({
      initialStorage: bgBeforeRestart.stored,
      fetchHandler: realServerFetch,
    })
    const lateRealResp = await bgAfterRestart.sendMessage(
      {
        type: 'AUTOFLOW_FILL_RESULT',
        jobId: jAck,
        document: '/marketplace/create/vehicle',
        documentId: 'doc_ack_real_01',
        executionStage: 'published',
        terminalStage: 'published',
        report: {
          selectorConfigVersion: expectedBuild.selectorConfigVersion,
          executionEngineVersion: expectedBuild.executionEngineVersion,
          evidenceContractVersion: expectedBuild.evidenceContractVersion,
          buildFingerprint: expectedBuild.buildFingerprint,
          filledCount: 15,
          totalCount: 15,
          imageCount: 1,
          advanced: true,
          published: true,
          publishAttempted: true,
          clickDispatched: true,
          confirmationStatus: 'confirmed_listing_url',
          listingState: 'active',
          externalListingId: '666999444',
          resultUrl: 'https://www.facebook.com/marketplace/item/666999444',
        },
      },
      {
        tab: { id: 530, url: 'https://www.facebook.com/marketplace/item/666999444' },
        frameId: 0,
        url: 'https://www.facebook.com/marketplace/item/666999444',
        documentId: 'doc_ack_real_01',
      },
    )
    assert.equal(lateRealResp.ok, true)
    assert.equal(lateRealResp.data?.status, 'completed')
    assert.equal(
      bgAfterRestart.stored.confirmedPublishes?.[`${jAck}:${started.leaseToken}`]?.serverStatus,
      'completed',
    )
    assert.equal(bgAfterRestart.stored.pendingPublishes?.[String(jAck)], undefined)
    const dbRowAck = db
      .prepare('SELECT status, result_url FROM publication_jobs WHERE id=?')
      .get(jAck)
    assert.equal(dbRowAck.status, 'completed')
    assert.equal(dbRowAck.result_url, 'https://www.facebook.com/marketplace/item/666999444')
  }

  console.log(
    '✓ Part 3 (Full Server + Orchestrator E2E, P0.1/P0.2/P0.3/P1.1/P1.2/P1.3 & Final External Confirmation Contract): all assertions passed.',
  )
  console.log('ALL FINAL PUBLICATION CYCLE TESTS PASSED!')
} finally {
  if (db) db.close()
  await srv.close()
}
