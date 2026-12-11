import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const selectorConfigSource = await readFile(
  new URL('../extension/selector-config.js', import.meta.url),
  'utf8',
)
const contentSource = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8')
const backgroundSource = await readFile(
  new URL('../extension/background.js', import.meta.url),
  'utf8',
)
const step1Html = await readFile(
  new URL('./fixtures/marketplace-step1-vehicle-pt-BR.html', import.meta.url),
  'utf8',
)
const step2Html = await readFile(
  new URL('./fixtures/marketplace-step2-audience-pt-BR.html', import.meta.url),
  'utf8',
)

// 1. Validate sanitized HTML fixtures and selector-config stage metadata.
{
  const cfgCtx = {}
  vm.runInNewContext(selectorConfigSource, cfgCtx)
  const cfg = cfgCtx.AUTOFLOW_SELECTOR_CONFIG
  assert.ok(cfg?.stages?.details?.advanceButton?.['pt-BR']?.includes('avançar'))
  assert.equal(cfg?.stages?.groups?.stepParam, 'audience')
  assert.ok(cfg?.stages?.groups?.headings?.['pt-BR']?.includes('anunciar em mais locais'))
  assert.ok(cfg?.stages?.groups?.publishButton?.['pt-BR']?.includes('postar'))
  assert.equal(cfg?.stages?.groups?.maxGroups, 20)

  // Fixtures must remain sanitized (no personal tokens, cookies, or obfuscated FB class chains).
  for (const [name, html] of [
    ['step1', step1Html],
    ['step2', step2Html],
  ]) {
    assert.ok(
      !/\bx1[a-z0-9]{5,}\b/i.test(html),
      `${name} fixture must avoid dynamic FB CSS classes`,
    )
    assert.ok(!/c_user|xs=|fr=/.test(html), `${name} fixture must not contain session identifiers`)
  }
  assert.match(step1Html, /aria-label="Avançar"/)
  assert.match(step1Html, /aria-label="Avançar foto"/)
  assert.match(step1Html, /role="banner"/)
  assert.match(step2Html, /Anunciar em mais locais/)
  assert.match(step2Html, /até 20 grupos/)
  assert.match(step2Html, /aria-label="Postar"/)
  assert.match(step2Html, /Ocultar dos amigos/)
  console.log('✓ Fixtures sanitizadas (Etapas 1 e 2) e metadados de etapas validados.')
}

// Minimal DOM tree implementation supporting selector matching, closest(),
// attributes, layout boxes, computed styles, and interactive click handlers.
class FakeInputElement {
  get value() {
    return this._value ?? ''
  }
  set value(v) {
    this._value = String(v ?? '')
  }
  get files() {
    return this._files ?? []
  }
  set files(v) {
    this._files = v
  }
}
class FakeSelectElement {
  constructor(attrs = {}, options = {}) {
    return Object.setPrototypeOf(
      new FakeElement('select', attrs, options),
      FakeSelectElement.prototype,
    )
  }
}
class FakeTextAreaElement {
  get value() {
    return this._value ?? ''
  }
  set value(v) {
    this._value = String(v ?? '')
  }
}

class FakeElement {
  constructor(tag, attrs = {}, options = {}) {
    this.nodeType = 1
    this.tagName = String(tag || 'DIV').toUpperCase()
    this.attrs = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]))
    this.children = []
    this.parentElement = null
    this._text = options.text ?? ''
    this.rect = options.rect || { left: 20, top: 620, width: 140, height: 38 }
    this.style = {
      display: options.display || 'block',
      visibility: options.visibility || 'visible',
      pointerEvents: options.pointerEvents || 'auto',
    }
    this.disabled = Boolean(options.disabled)
    this.readOnly = Boolean(options.readOnly)
    this.checked = Boolean(options.checked)
    this.multiple = Boolean(options.multiple)
    this._value = String(options.value ?? '')
    this._files = []
    this.selectedOptions = options.selectedOptions || []
    this.validity = options.validity || { valid: true }
    this.scrollTop = 0
    this.scrollHeight = options.scrollHeight ?? 0
    this.clientHeight = options.clientHeight ?? 0
    this.clicks = 0
    this.events = []
    this.onClick = options.onClick || null
    this.onInput = options.onInput || null
    this.onChange = options.onChange || null
    this.onBlur = options.onBlur || null
    this.onFocus = options.onFocus || null
    this.labels = options.labels || []
    this._id = this.attrs.get('id') || ''
    this._doc = options.doc || null
  }
  get childNodes() {
    return this.children
  }
  get isConnected() {
    if (this.tagName === 'BODY') return true
    let parent = this.parentElement
    while (parent) {
      if (parent.tagName === 'BODY') return true
      parent = parent.parentElement
    }
    return false
  }
  get options() {
    return this.children.filter((c) => c.tagName === 'OPTION')
  }
  get files() {
    return this._files
  }
  set files(v) {
    this._files = v
  }
  get value() {
    return this._value
  }
  set value(v) {
    this._value = String(v ?? '')
  }
  get id() {
    return this.attrs.get('id') || this._id || ''
  }
  set id(v) {
    this._id = String(v)
    this.attrs.set('id', String(v))
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
    return this
  }
  appendChild(node) {
    this.append(node)
    return node
  }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
    this.parentElement = null
  }
  getAttribute(name) {
    const key = String(name || '').toLowerCase()
    return this.attrs.has(key) ? this.attrs.get(key) : null
  }
  setAttribute(name, value) {
    this.attrs.set(String(name || '').toLowerCase(), String(value))
  }
  removeAttribute(name) {
    this.attrs.delete(String(name || '').toLowerCase())
  }
  get textContent() {
    if (!this.children.length) return this._text
    return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ')
  }
  set textContent(v) {
    this._text = String(v ?? '')
  }
  get innerText() {
    if (this.style.display === 'none' || this.style.visibility === 'hidden') return ''
    if (this.attrs.has('hidden')) return ''
    if (!this.children.length) return this._text
    return [this._text, ...this.children.map((c) => c.innerText)].filter(Boolean).join('\n')
  }
  getBoundingClientRect() {
    if (this.style.display === 'contents')
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    const { left, top, width, height } = this.rect
    return { left, top, width, height, right: left + width, bottom: top + height }
  }
  contains(target) {
    let cur = target
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }
  matches(selector) {
    return selector
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .some((part) => matchSimpleSelector(this, part))
  }
  closest(selector) {
    if (this.matches(selector)) return this
    let cur = this.parentElement
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }
  focus() {
    if (this._doc) this._doc.activeElement = this
    this.events.push('focus')
    this.onFocus?.(this)
  }
  blur() {
    if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null
    this.events.push('blur')
    this.onBlur?.(this)
  }
  scrollIntoView() {}
  dispatchEvent(ev) {
    this.events.push(ev?.type || 'event')
    if (ev?.type === 'input') this.onInput?.(this, ev)
    if (ev?.type === 'change') this.onChange?.(this, ev)
    if (ev?.type === 'blur') this.onBlur?.(this, ev)
  }
  click() {
    this.clicks++
    this.onClick?.(this)
  }
}

class FakeCheckboxInput extends FakeElement {
  constructor(attrs = {}, options = {}) {
    super('input', { type: 'checkbox', ...attrs }, options)
  }
}
Object.setPrototypeOf(FakeCheckboxInput.prototype, FakeElement.prototype)
Object.setPrototypeOf(FakeSelectElement.prototype, FakeElement.prototype)

function matchSimpleSelector(el, raw) {
  let sel = raw.trim()
  if (!sel) return false
  if (sel.startsWith('#')) return el.id === sel.slice(1)
  if (sel.includes(':invalid')) {
    const base = sel.replace(':invalid', '')
    return (!base || matchSimpleSelector(el, base)) && el.validity?.valid === false
  }
  const notMatches = [...sel.matchAll(/:not\(([^)]+)\)/g)].map((m) => m[1])
  sel = sel.replace(/:not\([^)]+\)/g, '')
  for (const neg of notMatches) {
    if (matchSimpleSelector(el, neg)) return false
  }
  const attrMatches = [...sel.matchAll(/\[([^\]=*~^$]+)(?:(\*?=)"([^"]*)")?\]/g)]
  const tagPart = sel.replace(/\[[^\]]+\]/g, '').trim()
  if (tagPart && tagPart !== '*' && el.tagName !== tagPart.toUpperCase()) return false
  for (const [, name, op, val] of attrMatches) {
    const actual = el.getAttribute(name)
    if (op === '=') {
      if (actual !== val) return false
    } else if (op === '*=') {
      if (!actual || !actual.includes(val)) return false
    } else {
      if (actual === null) return false
    }
  }
  return true
}

function createContentHarness(initialUrl = 'https://www.facebook.com/marketplace/create/vehicle') {
  const urlObj = new URL(initialUrl)
  const location = {
    get href() {
      return urlObj.href
    },
    get pathname() {
      return urlObj.pathname
    },
    get search() {
      return urlObj.search
    },
    setUrl(next) {
      const parsed = new URL(next, 'https://www.facebook.com')
      urlObj.href = parsed.href
    },
  }
  const body = new FakeElement('body', {}, { rect: { left: 0, top: 0, width: 1280, height: 900 } })
  const document = {
    documentElement: { lang: 'pt-BR' },
    title: 'Marketplace — Veículo à venda | Facebook',
    body,
    activeElement: null,
    scrollingElement: body,
    querySelectorAll: (s) => body.querySelectorAll(s),
    querySelector: (s) => body.querySelector(s),
    getElementById: (id) => body.querySelector(`#${id}`),
    createElement: (tag) => new FakeElement(tag),
  }
  let clock = 0
  let stepHooks = []
  const runtimeMessages = []
  const context = {
    window: { innerWidth: 1280, innerHeight: 900 },
    document,
    location,
    navigator: { language: 'pt-BR' },
    URLSearchParams,
    URL,
    Date: { now: () => clock },
    Event,
    InputEvent: class InputEvent {
      constructor(type, init = {}) {
        this.type = type
        Object.assign(this, init)
      }
    },
    DataTransfer: class DataTransfer {
      constructor() {
        this.files = []
        this.items = { add: (file) => this.files.push(file) }
      }
    },
    File,
    Uint8Array,
    atob,
    MouseEvent: class MouseEvent {
      constructor(type, init = {}) {
        this.type = type
        Object.assign(this, init)
      }
    },
    PointerEvent: class PointerEvent {
      constructor(type, init = {}) {
        this.type = type
        Object.assign(this, init)
      }
    },
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) {
        this.type = type
        Object.assign(this, init)
      }
    },
    HTMLInputElement: FakeInputElement,
    HTMLSelectElement: FakeSelectElement,
    HTMLTextAreaElement: FakeTextAreaElement,
    getComputedStyle: (el) => el.style,
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn) => {
      fn()
      return 1
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    chrome: {
      storage: { local: { get: (_k, cb) => cb?.({}) } },
      runtime: {
        id: 'test-extension',
        onMessage: { addListener: () => {} },
        sendMessage: (msg, cb) => {
          runtimeMessages.push(msg)
          if (msg?.type === 'AUTOFLOW_FETCH_IMAGE') {
            cb?.({
              ok: true,
              dataBase64: Buffer.from('fake-jpeg').toString('base64'),
              mimeType: 'image/jpeg',
            })
            return
          }
          cb?.({ ok: true })
        },
      },
    },
  }
  context.globalThis = context

  // Inject selector config first, then load content.js with exported test hooks
  // (using a fast simulated clock inside waitForDom/sleep so timeout tests are deterministic and instant).
  vm.runInNewContext(selectorConfigSource, context)
  const patchedContent = contentSource
    .replace(
      'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
      'const sleep = async (ms) => { __advanceClock(ms) }',
    )
    .replace(
      '  function waitForDom(test, timeout = 20000, pollInterval = 350) {',
      `  async function waitForDom(test, timeout = 20000, pollInterval = 350) {
    const end = Date.now() + timeout
    while (Date.now() <= end) {
      __tickHooks()
      const current = test()
      if (current) return current
      __advanceClock(Math.min(100, pollInterval))
    }
    return null
  }
  function __unusedWaitForDom(test, timeout = 20000, pollInterval = 350) {`,
    )
    .replace(
      '  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {',
      `  globalThis.__api = {
    actionButton,
    inspectActionButton,
    controlEnabled,
    marketplaceSessionStatus,
    marketplaceStage,
    inspectMarketplaceStage,
    advanceToGroups,
    formValidationIssues,
    findField,
    selectOrFill,
    fill,
    locationTarget,
    locationMatches,
    locationOptionMatches,
    locationCityOnlyMatches,
    locationInvalid,
    inspectLocationState,
    locationConfirmed,
    selectLocation,
    groupRow,
    groupCheckboxes,
    countSelectedGroups,
    selectConfiguredGroups,
    detectPublicationConfirmation,
    publishListing,
  }
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {`,
    )
  context.__tickHooks = () => {
    for (const hook of stepHooks) hook(clock)
  }
  context.__advanceClock = (ms) => {
    clock += ms
    context.__tickHooks()
  }
  vm.runInNewContext(patchedContent, context)
  return {
    api: context.__api,
    body,
    document,
    location,
    runtimeMessages,
    getClock: () => clock,
    resetClock: () => {
      clock = 0
    },
    onTick: (fn) => {
      stepHooks.push(fn)
    },
    clearHooks: () => {
      stepHooks = []
    },
  }
}

function buildStage1Dom(
  body,
  { advanceDisabled = false, omitAdvance = false, onAdvance = null } = {},
) {
  body.children = []
  const banner = new FakeElement(
    'div',
    { role: 'banner' },
    { rect: { left: 0, top: 0, width: 1280, height: 52 } },
  )
  banner.append(
    new FakeElement(
      'div',
      { role: 'button', 'aria-label': 'Publicar', tabindex: '0' },
      { text: 'Publicar', rect: { left: 1000, top: 8, width: 90, height: 34 } },
    ),
    new FakeElement(
      'div',
      { role: 'button', 'aria-label': 'Postar', tabindex: '0' },
      { text: 'Postar', rect: { left: 1100, top: 8, width: 90, height: 34 } },
    ),
  )

  const main = new FakeElement(
    'main',
    { role: 'main' },
    { rect: { left: 0, top: 56, width: 360, height: 820 } },
  )
  main.append(
    new FakeElement(
      'h1',
      {},
      { text: 'Veículo à venda', rect: { left: 16, top: 72, width: 300, height: 32 } },
    ),
  )
  main.append(
    new FakeElement(
      'input',
      { type: 'file' },
      { rect: { left: 16, top: 120, width: 200, height: 32 } },
    ),
  )
  const footer = new FakeElement(
    'div',
    { id: 'stage1-footer' },
    { rect: { left: 16, top: 760, width: 320, height: 48 } },
  )
  let advanceBtn = null
  if (!omitAdvance) {
    advanceBtn = new FakeElement(
      'div',
      {
        id: 'btn-advance',
        role: 'button',
        'aria-label': 'Avançar',
        'aria-disabled': String(advanceDisabled),
        tabindex: advanceDisabled ? '-1' : '0',
      },
      {
        text: 'Avançar',
        rect: { left: 20, top: 766, width: 310, height: 38 },
        onClick: onAdvance,
      },
    )
    footer.append(advanceBtn)
  }
  main.append(footer)

  // Distractor photo carousel arrow inside preview pane (right side).
  const preview = new FakeElement(
    'aside',
    {},
    { rect: { left: 420, top: 56, width: 800, height: 820 } },
  )
  const carouselNext = new FakeElement(
    'div',
    { role: 'button', 'aria-label': 'Avançar foto', tabindex: '0' },
    { text: 'Avançar', rect: { left: 980, top: 300, width: 42, height: 42 } },
  )
  preview.append(carouselNext)

  // AutoFlow own notice (must always be excluded).
  const notice = new FakeElement(
    'div',
    { id: 'autoflow-notice' },
    { text: 'Publicação confirmada.', rect: { left: 860, top: 740, width: 360, height: 120 } },
  )
  body.append(banner, main, preview, notice)
  return { banner, main, footer, advanceBtn, carouselNext }
}

function buildStage2Dom(
  body,
  document,
  location,
  {
    publishDisabled = false,
    omitPublish = false,
    omitGroups = false,
    groupCount = 4,
    preCheckedIndexes = [],
    onPublish = null,
    limitCap = 20,
  } = {},
) {
  location.setUrl('https://www.facebook.com/marketplace/create/vehicle?step=audience')
  document.title = 'Marketplace — Anunciar em mais locais | Facebook'
  body.children = []

  const banner = new FakeElement(
    'div',
    { role: 'banner' },
    { rect: { left: 0, top: 0, width: 1280, height: 52 } },
  )
  banner.append(
    new FakeElement(
      'div',
      { role: 'button', 'aria-label': 'Postar', tabindex: '0' },
      { text: 'Postar', rect: { left: 1120, top: 8, width: 84, height: 34 } },
    ),
  )

  const main = new FakeElement(
    'main',
    { role: 'main' },
    { rect: { left: 0, top: 56, width: 380, height: 820 } },
  )
  main.append(
    new FakeElement(
      'h1',
      {},
      { text: 'Anunciar em mais locais', rect: { left: 16, top: 72, width: 340, height: 30 } },
    ),
  )
  const counterEl = new FakeElement(
    'p',
    { id: 'group-limit-hint' },
    {
      text: `Você pode anunciar em até 20 grupos. Selecionados: ${preCheckedIndexes.length}/20`,
      rect: { left: 16, top: 108, width: 340, height: 24 },
    },
  )
  main.append(counterEl)

  // Non-group controls that must be ignored completely.
  const switchRow = new FakeElement(
    'div',
    {},
    { text: 'Ocultar dos amigos', rect: { left: 16, top: 140, width: 340, height: 36 } },
  )
  const hideSwitch = new FakeElement(
    'div',
    { role: 'switch', 'aria-checked': 'false', 'aria-label': 'Ocultar dos amigos' },
    { rect: { left: 320, top: 146, width: 24, height: 24 } },
  )
  switchRow.append(hideSwitch)

  const decoyCheckboxRow = new FakeElement(
    'div',
    {},
    { text: 'Ocultar dos amigos', rect: { left: 16, top: 180, width: 340, height: 36 } },
  )
  const hideCheckbox = new FakeElement(
    'div',
    { role: 'checkbox', 'aria-checked': 'false', 'aria-label': 'Ocultar dos amigos' },
    { rect: { left: 320, top: 186, width: 24, height: 24 } },
  )
  decoyCheckboxRow.append(hideCheckbox)
  main.append(switchRow, decoyCheckboxRow)

  const groupsList = new FakeElement(
    'div',
    { id: 'groups-container' },
    { rect: { left: 16, top: 224, width: 340, height: 420 }, scrollHeight: 420, clientHeight: 420 },
  )
  const groupCheckboxes = []
  const refreshCap = () => {
    const checkedTotal = groupCheckboxes.filter(
      (cb) => cb.getAttribute('aria-checked') === 'true',
    ).length
    counterEl.textContent = `Você pode anunciar em até 20 grupos. Selecionados: ${checkedTotal}/20`
    for (const cb of groupCheckboxes) {
      if (cb.getAttribute('aria-checked') !== 'true') {
        cb.setAttribute('aria-disabled', checkedTotal >= limitCap ? 'true' : 'false')
      }
    }
  }
  const addGroupRow = (i) => {
    const slug = `grupo-veiculos-${i}`
    const name = `Grupo Veículos ${i}`
    const row = new FakeElement(
      'div',
      { 'data-group-id': slug },
      { rect: { left: 20, top: 230 + i * 44, width: 320, height: 40 } },
    )
    row.append(
      new FakeElement(
        'a',
        { href: `https://www.facebook.com/groups/${slug}` },
        { text: name, rect: { left: 24, top: 234 + i * 44, width: 240, height: 24 } },
      ),
    )
    const preChecked = preCheckedIndexes.includes(i)
    const cb = new FakeElement(
      'div',
      {
        role: 'checkbox',
        'aria-checked': String(preChecked),
        'aria-disabled': 'false',
        'aria-label': name,
      },
      {
        rect: { left: 300, top: 236 + i * 44, width: 24, height: 24 },
        onClick: (self) => {
          if (self.getAttribute('aria-disabled') === 'true') return
          const next = self.getAttribute('aria-checked') !== 'true'
          self.setAttribute('aria-checked', String(next))
          refreshCap()
        },
      },
    )
    row.append(cb)
    groupsList.append(row)
    groupCheckboxes.push(cb)
  }
  if (!omitGroups) {
    for (let i = 1; i <= groupCount; i++) addGroupRow(i)
    refreshCap()
  }
  main.append(groupsList)

  const footer = new FakeElement(
    'div',
    { id: 'stage2-footer' },
    { rect: { left: 16, top: 760, width: 340, height: 48 } },
  )
  const decoyNotNow = new FakeElement(
    'div',
    { role: 'button', 'aria-label': 'Não postar agora', tabindex: '0' },
    { text: 'Não postar agora', rect: { left: 20, top: 766, width: 140, height: 36 } },
  )
  footer.append(decoyNotNow)
  let publishBtn = null
  if (!omitPublish) {
    publishBtn = new FakeElement(
      'div',
      {
        id: 'btn-publish',
        role: 'button',
        'aria-label': 'Postar',
        'aria-disabled': String(publishDisabled),
        tabindex: publishDisabled ? '-1' : '0',
      },
      {
        text: 'Postar',
        rect: { left: 200, top: 766, width: 150, height: 38 },
        onClick: onPublish,
      },
    )
    footer.append(publishBtn)
  }
  main.append(footer)
  body.append(banner, main)
  return {
    main,
    groupsList,
    groupCheckboxes,
    hideSwitch,
    hideCheckbox,
    footer,
    publishBtn,
    addGroupRow,
    refreshCap,
  }
}

// ---------------------------------------------------------------------------
// Test 1: Recognition of Avançar (chrome exclusion, carousel exclusion, display:contents, aria-labelledby)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const { advanceBtn, carouselNext } = buildStage1Dom(h.body)
  // Banner has "Publicar" & "Postar", AutoFlow notice has "Publicação confirmada.",
  // yet Stage 1 MUST be classified as 'details' (never false 'groups' or 'published').
  assert.equal(h.api.marketplaceStage(), 'details')
  const found = h.api.actionButton(['Avançar', 'Next'], true)
  assert.equal(found, advanceBtn, 'Must choose Stage 1 Avançar over preview carousel Avançar foto')
  assert.notEqual(found, carouselNext)

  // Test display:contents wrapper + aria-labelledby
  advanceBtn.style.display = 'contents'
  advanceBtn.removeAttribute('aria-label')
  advanceBtn.textContent = ''
  const labelSpan = new FakeElement(
    'span',
    { id: 'next-btn-label' },
    { text: 'Avançar', rect: { left: 20, top: 766, width: 310, height: 38 } },
  )
  advanceBtn.append(labelSpan)
  advanceBtn.setAttribute('aria-labelledby', 'next-btn-label')
  assert.equal(h.api.actionButton(['Avançar', 'Next'], true), advanceBtn)
  console.log(
    '✓ Cenário 1: Reconhecimento do botão Avançar (aria-label, aria-labelledby, display:contents e exclusão de chrome/carrossel).',
  )
}

// ---------------------------------------------------------------------------
// Test 2: Recognition of Postar (exact match, rejecting "Não postar agora" & banner)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const { publishBtn } = buildStage2Dom(h.body, h.document, h.location)
  const stageInfo = h.api.inspectMarketplaceStage()
  assert.equal(stageInfo.stage, 'groups')
  assert.equal(stageInfo.urlMatched, 1)
  assert.equal(stageInfo.headingMatched, 1)
  assert.equal(stageInfo.buttonState, 2)
  assert.equal(h.api.actionButton(['Postar', 'Publicar', 'Publish'], true), publishBtn)

  // Removing real Postar leaves only "Não postar agora" and banner "Postar" -> must return null.
  publishBtn.remove()
  assert.equal(h.api.actionButton(['Postar', 'Publicar', 'Publish'], true), null)
  console.log(
    '✓ Cenário 2: Reconhecimento do botão Postar e etapa ?step=audience + Anunciar em mais locais.',
  )
}

// ---------------------------------------------------------------------------
// Test 3: Temporarily disabled buttons (Avançar and Postar enabling dynamically)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const diagnostics = []
  const { advanceBtn } = buildStage1Dom(h.body, {
    advanceDisabled: true,
    onAdvance: () => buildStage2Dom(h.body, h.document, h.location, { publishDisabled: true }),
  })
  advanceBtn.style.pointerEvents = 'none'
  assert.equal(h.api.controlEnabled(advanceBtn), false)
  assert.equal(h.api.inspectActionButton(['Avançar', 'Next'], true).state, 'disabled')

  h.onTick((clock) => {
    if (clock >= 1200 && advanceBtn.getAttribute('aria-disabled') === 'true') {
      advanceBtn.setAttribute('aria-disabled', 'false')
      advanceBtn.setAttribute('tabindex', '0')
      advanceBtn.style.pointerEvents = 'auto'
    }
  })

  const advanced = await h.api.advanceToGroups(null, async () => true, {
    trace: (code, details) => diagnostics.push({ code, ...details }),
  })
  assert.equal(advanced, true)
  assert.equal(advanceBtn.clicks, 1)
  assert.equal(h.location.search, '?step=audience')
  assert.ok(diagnostics.some((d) => d.code === 'advance_button_checked' && d.buttonState === 1))
  assert.ok(diagnostics.some((d) => d.code === 'advance_button_checked' && d.buttonState === 2))
  assert.ok(
    diagnostics.some(
      (d) =>
        d.code === 'stage_checked' &&
        d.stageCode === 2 &&
        d.urlMatched === 1 &&
        d.headingMatched === 1,
    ),
  )

  // Now Stage 2 Postar starts disabled and enables asynchronously at +1500ms.
  const publishBtn = h.document.getElementById('btn-publish')
  publishBtn.onClick = () => {
    h.location.setUrl('https://www.facebook.com/marketplace/item/4455667788/')
  }
  const pubStart = h.getClock()
  h.onTick((clock) => {
    if (clock >= pubStart + 1500 && publishBtn.getAttribute('aria-disabled') === 'true') {
      publishBtn.setAttribute('aria-disabled', 'false')
      publishBtn.setAttribute('tabindex', '0')
    }
  })
  const pubResult = await h.api.publishListing(
    async () => {},
    async () => {},
    101,
    'doc-101',
    {
      executionDocument: '/marketplace/create/vehicle',
      trace: (code, details) => diagnostics.push({ code, ...details }),
    },
  )
  assert.equal(pubResult.clicked, true)
  assert.equal(pubResult.confirmed, true)
  assert.equal(pubResult.confirmationKind, 1)
  assert.equal(publishBtn.clicks, 1)
  assert.ok(diagnostics.some((d) => d.code === 'publish_button_checked' && d.buttonState === 1))
  assert.ok(diagnostics.some((d) => d.code === 'publish_button_checked' && d.buttonState === 2))
  console.log(
    '✓ Cenário 3: Botões temporariamente desabilitados (Avançar e Postar) aguardados e acionados 1 vez.',
  )
}

// ---------------------------------------------------------------------------
// Test 4: Dynamically rendered buttons (inserted asynchronously into DOM)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const { footer } = buildStage1Dom(h.body, { omitAdvance: true })
  assert.equal(h.api.inspectActionButton(['Avançar', 'Next'], true).state, 'missing')
  let dynamicAdvance = null
  let stage2Mounted = false
  let dynamicPublish = null

  h.onTick((clock) => {
    if (clock >= 800 && !dynamicAdvance) {
      dynamicAdvance = new FakeElement(
        'div',
        { id: 'btn-advance', role: 'button', 'aria-label': 'Avançar', tabindex: '0' },
        {
          text: 'Avançar',
          rect: { left: 20, top: 766, width: 310, height: 38 },
          onClick: () => {
            // Stage 2 initially mounts URL without heading/button; renders async 700ms later.
            h.location.setUrl('https://www.facebook.com/marketplace/create/vehicle?step=audience')
            h.body.children = []
            const transitionAt = h.getClock()
            h.onTick((now) => {
              if (now >= transitionAt + 700 && !stage2Mounted) {
                stage2Mounted = true
                const s2 = buildStage2Dom(h.body, h.document, h.location, { omitPublish: true })
                const mountAt = h.getClock()
                h.onTick((later) => {
                  if (later >= mountAt + 600 && !dynamicPublish) {
                    dynamicPublish = new FakeElement(
                      'div',
                      { id: 'btn-publish', role: 'button', 'aria-label': 'Postar', tabindex: '0' },
                      {
                        text: 'Postar',
                        rect: { left: 200, top: 766, width: 150, height: 38 },
                        onClick: () => {
                          h.location.setUrl('https://www.facebook.com/marketplace/you/selling')
                          s2.main.append(
                            new FakeElement(
                              'a',
                              { href: '/marketplace/item/102999888' },
                              { text: 'Toyota Corolla 2024' },
                            ),
                          )
                        },
                      },
                    )
                    s2.footer.append(dynamicPublish)
                  }
                })
              }
            })
          },
        },
      )
      footer.append(dynamicAdvance)
    }
  })

  assert.equal(await h.api.advanceToGroups(null, async () => true), true)
  assert.equal(dynamicAdvance.clicks, 1)
  assert.equal(h.api.marketplaceStage(), 'groups')

  const pub = await h.api.publishListing(
    async () => {},
    async () => {},
    102,
    'doc-102',
    {
      executionDocument: '/marketplace/create/vehicle',
      expectedListingTokens: ['Toyota', 'Corolla', '2024'],
    },
  )
  assert.equal(pub.clicked, true)
  assert.equal(pub.confirmed, true)
  assert.equal(pub.confirmationKind, 2)
  assert.equal(dynamicPublish.clicks, 1)
  console.log(
    '✓ Cenário 4: Renderização dinâmica assíncrona dos botões Avançar e Postar e transição assíncrona.',
  )
}

// ---------------------------------------------------------------------------
// Test 5: Flexible location recognition + pre-populated location + strict negative guards
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const target = h.api.locationTarget('Criciúma / SC')
  assert.equal(target?.city, 'criciuma')
  assert.equal(target?.code, 'sc')
  assert.equal(h.api.locationTarget('Criciúma, Estado de Santa Catarina, Brasil')?.code, 'sc')
  assert.equal(h.api.locationTarget('Criciúma, SC · 65 km')?.code, 'sc')
  assert.equal(h.api.locationTarget('Criciúma'), null)

  for (const valid of [
    'Criciúma, SC',
    'Criciúma, Santa Catarina, Brasil',
    'Criciúma, Santa Catarina, Brazil',
    'Criciúma, SC, Brasil',
    'Criciúma, Estado de Santa Catarina',
    'Criciúma, SC · Raio de 65 km',
    'Criciúma, Santa Catarina\nCidade',
    'Criciúma, SC 88801-000',
  ]) {
    assert.equal(
      h.api.locationMatches(valid, target),
      true,
      `Should accept valid location: ${valid}`,
    )
  }
  for (const invalid of [
    'Criciúma, Paraná',
    'Criciúma',
    'Nova Criciúma, SC',
    'Criciúma do Sul, SC',
    'Florianópolis, SC',
  ]) {
    assert.equal(
      h.api.locationMatches(invalid, target),
      false,
      `Should reject invalid location: ${invalid}`,
    )
  }

  // Pre-populated matching location must be accepted without overwriting.
  h.body.children = []
  const main = new FakeElement(
    'main',
    { role: 'main' },
    { rect: { left: 0, top: 56, width: 360, height: 800 } },
  )
  const locInput = new FakeElement(
    'input',
    { 'aria-label': 'Localização', 'aria-expanded': 'false' },
    {
      value: 'Criciúma, Santa Catarina · Raio de 65 km',
      rect: { left: 16, top: 140, width: 300, height: 36 },
    },
  )
  main.append(locInput)
  h.body.append(main)
  assert.equal(await h.api.selectLocation(['Localização'], target), true)
  assert.equal(locInput.events.length, 0, 'Pre-populated valid location must not be retyped')

  // Invalid location (aria-invalid="true") must still be rejected.
  locInput.setAttribute('aria-invalid', 'true')
  assert.equal(h.api.locationConfirmed(['Localização'], target, true), false)
  console.log(
    '✓ Cenário 5: Localização flexível (sufixos, estado, raio, pré-preenchida) com rejeição estrita de erros.',
  )
}

// ---------------------------------------------------------------------------
// Test 6: Authorized group selection, non-group toggle exclusion & 20-group limit
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  // 22 groups available; group #1 already pre-checked; group #22 is unrelated.
  const s2 = buildStage2Dom(h.body, h.document, h.location, {
    groupCount: 23,
    preCheckedIndexes: [1],
    limitCap: 20,
  })
  // Non-group switches/checkboxes ("Ocultar dos amigos") must NOT appear in groupCheckboxes().
  assert.equal(s2.hideSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(s2.hideCheckbox.getAttribute('aria-checked'), 'false')
  assert.equal(h.api.groupCheckboxes().includes(s2.hideSwitch), false)
  assert.equal(h.api.groupCheckboxes().includes(s2.hideCheckbox), false)

  // Configure 22 authorized groups (mix of URL|Name and Name-only, plus duplicate of group #1).
  const configured = [
    'Grupo Veículos 1 | https://www.facebook.com/groups/grupo-veiculos-1',
    'Outro rótulo | https://www.facebook.com/groups/grupo-veiculos-1/', // same ID
    ...Array.from({ length: 21 }, (_, idx) => {
      const n = idx + 2
      return n % 2 === 0
        ? `Grupo Veículos ${n} | https://www.facebook.com/groups/grupo-veiculos-${n}`
        : `Grupo Veículos ${n}`
    }),
  ]
  const res = await h.api.selectConfiguredGroups(configured)
  assert.equal(res.selected.length, 20, 'Must enforce Facebook 20-group limit cleanly')
  assert.equal(res.missing.length, 0)
  assert.equal(res.existingSelected, 1)
  assert.equal(res.selectedCount, 20)
  // Pre-checked group #1 must NOT have been clicked (stays checked without toggling off).
  assert.equal(s2.groupCheckboxes[0].clicks, 0)
  assert.equal(s2.groupCheckboxes[0].getAttribute('aria-checked'), 'true')
  // Group #21..#23 and "Ocultar dos amigos" must remain unchecked.
  assert.equal(s2.groupCheckboxes[20].getAttribute('aria-checked'), 'false')
  assert.equal(s2.hideSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(s2.hideCheckbox.getAttribute('aria-checked'), 'false')

  // Also test hitting 20-group cap when 2 unrelated groups are already pre-checked.
  const hCap = createContentHarness()
  buildStage2Dom(hCap.body, hCap.document, hCap.location, {
    groupCount: 22,
    preCheckedIndexes: [21, 22],
    limitCap: 20,
  })
  const targets20 = Array.from({ length: 20 }, (_, i) => `Grupo Veículos ${i + 1}`)
  const capRes = await hCap.api.selectConfiguredGroups(targets20)
  assert.equal(capRes.selected.length, 18)
  assert.equal(capRes.missing.length, 2)
  assert.equal(capRes.limitReached, true)
  assert.equal(capRes.selectedCount, 20)
  console.log(
    '✓ Cenário 6: Seleção de grupos autorizados, exclusão de "Ocultar dos amigos" e respeito ao limite de 20 grupos.',
  )
}

// ---------------------------------------------------------------------------
// Test 7: Navigation failure (stays on Step 1 with validation errors / human challenge)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const diagnostics = []
  const { main, advanceBtn } = buildStage1Dom(h.body, {
    onAdvance: () => {
      // Simulate Facebook refusing navigation and displaying validation errors.
      const errInput = new FakeElement(
        'input',
        { 'aria-invalid': 'true' },
        { validity: { valid: false }, rect: { left: 16, top: 200, width: 300, height: 36 } },
      )
      const alert = new FakeElement(
        'div',
        { role: 'alert' },
        {
          text: 'Preencha todos os campos obrigatórios.',
          rect: { left: 16, top: 700, width: 300, height: 32 },
        },
      )
      main.append(errInput, alert)
    },
  })
  let repairCalls = 0
  const ok = await h.api.advanceToGroups(
    async () => {
      repairCalls++
      return false
    },
    async () => true,
    { trace: (code, details) => diagnostics.push({ code, ...details }) },
  )
  assert.equal(ok, false)
  assert.equal(advanceBtn.clicks, 1)
  assert.equal(repairCalls, 1)
  assert.equal(h.api.formValidationIssues(), 2)
  assert.equal(h.api.marketplaceStage(), 'details')

  // Security challenge during transition must abort immediately without repair retries.
  const hChallenge = createContentHarness()
  buildStage1Dom(hChallenge.body, {
    onAdvance: () => {
      hChallenge.body.append(
        new FakeElement(
          'div',
          {},
          { text: 'Confirme que você é humano — verificação de segurança' },
        ),
      )
    },
  })
  let challengeRepairs = 0
  const challengeOk = await hChallenge.api.advanceToGroups(
    async () => {
      challengeRepairs++
      return true
    },
    async () => true,
  )
  assert.equal(challengeOk, false)
  assert.equal(challengeRepairs, 0, 'Human challenge must abort immediately without retrying')
  console.log(
    '✓ Cenário 7: Falha de navegação (validação nativa e desafio de segurança) bloqueia avanço com diagnóstico.',
  )
}

// ---------------------------------------------------------------------------
// Test 8: Prevention of repeated publish clicks & orchestrator pre-publish check enforcement
// ---------------------------------------------------------------------------
{
  const h = createContentHarness()
  const diagnostics = []
  const { publishBtn } = buildStage2Dom(h.body, h.document, h.location, {
    // Clicking Postar produces neither redirect nor confirmation banner (uncertain outcome).
    onPublish: () => {},
  })

  // First: orchestrator rejection (checkPermission throws) -> 0 clicks + AUTOFLOW_PUBLISH_ABORTED.
  const denied = await h.api.publishListing(
    async () => {},
    async () => {
      throw new Error('Perfil pausado pela política central.')
    },
    201,
    'doc-201',
    { executionDocument: '/marketplace/create/vehicle' },
  )
  assert.equal(denied.clicked, false)
  assert.equal(publishBtn.clicks, 0)
  assert.ok(h.runtimeMessages.some((m) => m.type === 'AUTOFLOW_PUBLISH_ABORTED' && m.jobId === 201))

  // Second: allowed publish -> exactly 1 click, uncertain outcome (timeout).
  const firstAttempt = await h.api.publishListing(
    async () => {},
    async () => {},
    202,
    'doc-202',
    {
      executionDocument: '/marketplace/create/vehicle',
      trace: (code, details) => diagnostics.push({ code, ...details }),
    },
  )
  assert.equal(firstAttempt.clicked, true)
  assert.equal(firstAttempt.confirmed, false)
  assert.equal(firstAttempt.confirmationKind, 0)
  assert.equal(publishBtn.clicks, 1)

  // Third: attempting to publish the SAME job again MUST be blocked with 0 extra clicks!
  const duplicateAttempt = await h.api.publishListing(
    async () => {},
    async () => {},
    202,
    'doc-202',
    {
      executionDocument: '/marketplace/create/vehicle',
      trace: (code, details) => diagnostics.push({ code, ...details }),
    },
  )
  assert.equal(duplicateAttempt.clicked, false)
  assert.equal(duplicateAttempt.duplicatePrevented, true)
  assert.equal(publishBtn.clicks, 1, 'Publish click must NEVER be repeated for the same execution')
  assert.ok(diagnostics.some((d) => d.code === 'publish_duplicate_prevented'))
  console.log(
    '✓ Cenário 8: Prevenção de cliques repetidos em Postar e respeito às validações do orquestrador.',
  )
}

// ---------------------------------------------------------------------------
// Test 9: Publication confirmation variants + background.js SPA redirect acceptance/rejection
// ---------------------------------------------------------------------------
{
  // 9A: Confirmation banner without URL redirect -> confirmationKind = 3.
  const hBanner = createContentHarness()
  const { main } = buildStage2Dom(hBanner.body, hBanner.document, hBanner.location, {
    onPublish: () => {
      main.append(
        new FakeElement('div', {}, { text: 'Seu classificado foi publicado no Marketplace.' }),
      )
    },
  })
  const bannerRes = await hBanner.api.publishListing(
    async () => {},
    async () => {},
    301,
    'doc-301',
  )
  assert.equal(bannerRes.clicked, true)
  assert.equal(bannerRes.confirmed, true)
  assert.equal(bannerRes.confirmationKind, 3)

  // 9B: Error banner ("Não foi possível publicar") MUST NOT confirm publication even if text appears.
  const hErr = createContentHarness()
  const s2Err = buildStage2Dom(hErr.body, hErr.document, hErr.location, {
    onPublish: () => {
      s2Err.main.append(
        new FakeElement(
          'div',
          { role: 'alert' },
          { text: 'Não foi possível publicar seu anúncio agora.' },
        ),
      )
    },
  })
  const errRes = await hErr.api.publishListing(
    async () => {},
    async () => {},
    302,
    'doc-302',
  )
  assert.equal(errRes.clicked, true)
  assert.equal(errRes.confirmed, false)
  assert.equal(errRes.confirmationKind, 0)

  // 9C: Verify extension/background.js senderMatchesExecution allows SPA post-publish paths
  // ONLY for matching tabId + frameId=0 + documentId + facebook.com, rejecting foreign paths/tabs.
  const senderStart = backgroundSource.indexOf('function isPostPublishMarketplacePath(')
  const senderEnd = backgroundSource.indexOf('function removePendingPublish(', senderStart)
  assert(senderStart >= 0 && senderEnd > senderStart)
  const bgCtx = { URL }
  vm.runInNewContext(
    backgroundSource.slice(senderStart, senderEnd) +
      '\nthis.matches = senderMatchesExecution; this.isPostPublish = isPostPublishMarketplacePath',
    bgCtx,
  )
  const job = { tabId: 7, document: '/marketplace/create/vehicle', documentId: 'doc-abc-123' }
  const makeSender = (url, overrides = {}) => ({
    tab: { id: 7 },
    frameId: 0,
    url,
    documentId: 'doc-abc-123',
    ...overrides,
  })
  assert.equal(
    bgCtx.matches(
      makeSender('https://www.facebook.com/marketplace/create/vehicle?step=audience'),
      job,
    ),
    true,
  )
  assert.equal(
    bgCtx.matches(
      makeSender('https://www.facebook.com/marketplace/item/123456789/'),
      job,
      true,
      false,
    ),
    false,
    'Non-result messages must stay scoped to /marketplace/create/vehicle',
  )
  assert.equal(
    bgCtx.matches(
      makeSender('https://www.facebook.com/marketplace/item/123456789/'),
      job,
      true,
      true,
    ),
    true,
    'AUTOFLOW_FILL_RESULT must accept same-document SPA redirect to /marketplace/item/*',
  )
  assert.equal(
    bgCtx.matches(makeSender('https://www.facebook.com/marketplace/you/selling'), job, true, true),
    true,
    'AUTOFLOW_FILL_RESULT must accept same-document SPA redirect to /marketplace/you/selling',
  )
  assert.equal(
    bgCtx.matches(
      makeSender('https://www.facebook.com/marketplace/you/selling', { documentId: 'doc-other' }),
      job,
      true,
      true,
    ),
    false,
    'Different documentId must always be rejected',
  )
  assert.equal(
    bgCtx.matches(makeSender('https://www.facebook.com/marketplace/inbox'), job, true, true),
    false,
    'Unrelated Marketplace paths must always be rejected',
  )
  assert.equal(
    bgCtx.matches(makeSender('https://evil.example/marketplace/item/123'), job, true, true),
    false,
    'Non-Facebook hosts must always be rejected',
  )
  console.log(
    '✓ Cenário 9: Confirmação confiável da publicação (/item/*, /you/selling, banner, erro) e segurança SPA no background.js.',
  )
}

// ---------------------------------------------------------------------------
// Test 10: Regressão conclusiva de produção — "Criciúma - SC" -> seleção
// "Criciúma, Santa Catarina" -> exibição simplificada "Criciúma" -> Etapa 2 -> Postar
// ---------------------------------------------------------------------------
{
  const h = createContentHarness('https://www.facebook.com/marketplace/create/vehicle')
  const diagnostics = []
  const trace = (code, details = {}) => diagnostics.push({ code, ...details })
  const target = h.api.locationTarget('Criciúma - SC')
  assert.equal(target?.city, 'criciuma')
  assert.equal(target?.code, 'sc')

  let stage2 = null
  const stage1 = buildStage1Dom(h.body, {
    advanceDisabled: true,
    onAdvance: () => {
      stage2 = buildStage2Dom(h.body, h.document, h.location, {
        groupCount: 4,
        onPublish: () => {
          h.location.setUrl('https://www.facebook.com/marketplace/item/777888999/')
        },
      })
    },
  })

  // Real Facebook DOM pattern: input opens listbox with city+state options,
  // and after clicking "Criciúma, Santa Catarina", displays ONLY "Criciúma",
  // closes the listbox, and enables the "Avançar" button.
  const listbox = new FakeElement(
    'div',
    { id: 'loc-options', role: 'listbox', hidden: '' },
    { display: 'none', rect: { left: 16, top: 180, width: 300, height: 120 } },
  )
  const locInput = new FakeElement(
    'input',
    {
      'aria-label': 'Localização',
      'aria-controls': 'loc-options',
      'aria-expanded': 'false',
    },
    {
      value: '',
      rect: { left: 16, top: 140, width: 300, height: 36 },
      onInput: (el) => {
        el.setAttribute('aria-expanded', 'true')
        listbox.removeAttribute('hidden')
        listbox.style.display = 'block'
        listbox.children = []
        const rightOpt = new FakeElement(
          'div',
          { role: 'option' },
          {
            text: 'Criciúma, Santa Catarina',
            rect: { left: 16, top: 184, width: 300, height: 32 },
            onClick: () => {
              // Exact production behavior: input displays simplified city-only "Criciúma".
              el.value = 'Criciúma'
              el.setAttribute('aria-expanded', 'false')
              listbox.setAttribute('hidden', '')
              listbox.style.display = 'none'
              stage1.advanceBtn.setAttribute('aria-disabled', 'false')
              stage1.advanceBtn.setAttribute('tabindex', '0')
            },
          },
        )
        const wrongOpt = new FakeElement(
          'div',
          { role: 'option' },
          {
            text: 'Criciúma, Paraná',
            rect: { left: 16, top: 218, width: 300, height: 32 },
          },
        )
        listbox.append(rightOpt, wrongOpt)
      },
    },
  )
  stage1.main.append(locInput, listbox)

  // Negative check BEFORE selection: simplified "Criciúma" without proof MUST be rejected.
  locInput.value = 'Criciúma'
  assert.equal(h.api.locationConfirmed(['Localização'], target, false), false)
  assert.equal(h.api.locationConfirmed(['Localização'], target, true), false)
  assert.deepEqual(
    { ...h.api.inspectLocationState(['Localização'], target, {}) },
    { ok: false, controlFound: 1, invalid: 0, matchMode: 0, proofState: 0 },
  )

  // Real selection flow: even starting from city-only "Criciúma", selectLocation proves
  // "Criciúma, Santa Catarina" from the autocomplete and accepts the simplified "Criciúma".
  const locationProof = {}
  const selected = await h.api.selectLocation(['Localização'], target, locationProof)
  assert.equal(selected, true)
  assert.equal(locInput.value, 'Criciúma')
  assert.equal(locationProof.verified, true)
  assert.equal(locationProof.source, 'option_selected')
  assert.equal(locationProof.city, 'criciuma')
  assert.equal(locationProof.code, 'sc')

  // Revalidation right before Avançar MUST succeed with matchMode=2 and proofState=2.
  const stateBeforeAdvance = {
    ...h.api.inspectLocationState(['Localização'], target, locationProof),
  }
  assert.deepEqual(stateBeforeAdvance, {
    ok: true,
    controlFound: 1,
    invalid: 0,
    matchMode: 2,
    proofState: 2,
  })

  // Negative guard: if the displayed value drifts or becomes invalid right before advancing,
  // revalidation MUST block Avançar with zero clicks!
  locInput.value = 'Criciúma, Paraná'
  assert.equal(h.api.locationConfirmed(['Localização'], target, locationProof), false)
  const blockedAdvance = await h.api.advanceToGroups(
    null,
    async () => h.api.locationConfirmed(['Localização'], target, locationProof),
    { trace },
  )
  assert.equal(blockedAdvance, false)
  assert.equal(stage1.advanceBtn.clicks, 0)

  // Restore valid simplified "Criciúma" (still backed by locationProof) and complete full autonomous flow!
  locInput.value = 'Criciúma'
  const advanced = await h.api.advanceToGroups(
    null,
    async () => {
      const state = h.api.inspectLocationState(['Localização'], target, locationProof)
      trace('location_checked', {
        controlFound: state.controlFound,
        matched: state.ok ? 1 : 0,
        locationMatchMode: state.matchMode,
        locationProofState: state.proofState,
        locationInvalid: state.invalid,
      })
      return state.ok
    },
    { trace },
  )
  assert.equal(advanced, true)
  assert.equal(stage1.advanceBtn.clicks, 1)
  assert.equal(h.api.marketplaceStage(), 'groups')
  assert.ok(stage2, 'Stage 2 (?step=audience) must mount after Avançar')
  assert.ok(
    diagnostics.some(
      (d) =>
        d.code === 'location_checked' &&
        d.matched === 1 &&
        d.locationMatchMode === 2 &&
        d.locationProofState === 2 &&
        d.locationInvalid === 0,
    ),
  )
  assert.ok(diagnostics.some((d) => d.code === 'advance_button_checked' && d.buttonState === 2))

  // Stage 2: select authorized groups and simulate publication.
  const groupsRes = await h.api.selectConfiguredGroups([
    'Grupo Veículos 1 | https://www.facebook.com/groups/grupo-veiculos-1',
    'Grupo Veículos 2',
  ])
  assert.equal(groupsRes.selected.length, 2)
  assert.equal(groupsRes.missing.length, 0)

  const pubRes = await h.api.publishListing(
    async () => {},
    async () => {},
    401,
    'doc-401',
    { executionDocument: '/marketplace/create/vehicle', trace },
  )
  assert.equal(pubRes.clicked, true)
  assert.equal(pubRes.confirmed, true)
  assert.equal(pubRes.confirmationKind, 1)
  assert.equal(stage2.publishBtn.clicks, 1)
  assert.match(h.location.href, /\/marketplace\/item\/777888999\/$/)
  console.log(
    '✓ Cenário 10: Regressão de produção (Criciúma - SC -> Criciúma, Santa Catarina -> exibição Criciúma -> Etapa 2 -> Postar).',
  )
}

// Helper to build a realistic full Facebook Marketplace Stage 1 vehicle form for full fill() E2E tests.
function buildRealisticVehicleStage1(
  h,
  {
    asyncHydrationAfterVehicleType = false,
    makeEnabledAfterYear = false,
    modelMountedAfterMake = false,
    resetMileageOnce = false,
    locationBehavior = 'reject_city_uf_then_recover_portal', // 'reject_city_uf_then_recover_portal' | 'persistent_invalid' | 'ambiguous'
    onAdvanceToStage2 = null,
  } = {},
) {
  h.body.children = []
  let photoCounter = 0
  let mileageResetDone = false
  let yearSelectClicks = 0
  let locationSearchCount = 0
  const locationQueriesSeen = []

  // Global Facebook top banner with global search combobox (must NEVER trigger ready or be hijacked!).
  const banner = new FakeElement(
    'div',
    { role: 'banner' },
    { rect: { left: 0, top: 0, width: 1280, height: 52 } },
  )
  const globalSearch = new FakeElement(
    'input',
    {
      role: 'combobox',
      'aria-label': 'Pesquisar no Facebook',
      placeholder: 'Pesquisar no Facebook',
    },
    { rect: { left: 80, top: 8, width: 240, height: 34 }, doc: h.document },
  )
  banner.append(globalSearch)

  const main = new FakeElement(
    'main',
    { role: 'main' },
    { rect: { left: 0, top: 56, width: 380, height: 840 } },
  )
  const heading = new FakeElement(
    'h1',
    {},
    { text: 'Veículo à venda', rect: { left: 16, top: 72, width: 320, height: 30 } },
  )
  const photoCounterLabel = new FakeElement(
    'div',
    {},
    { text: 'Fotos · 0/20', rect: { left: 16, top: 106, width: 220, height: 22 } },
  )
  const photoWrap = new FakeElement(
    'label',
    {},
    { text: 'Upload de fotos', rect: { left: 16, top: 130, width: 260, height: 34 } },
  )
  const fileInput = new FakeElement(
    'input',
    { type: 'file', accept: 'image/*' },
    {
      multiple: true,
      rect: { left: 16, top: 132, width: 200, height: 28 },
      onChange: () => {
        photoCounter++
        photoCounterLabel.textContent = `Fotos · ${photoCounter}/20`
      },
    },
  )
  photoWrap.append(fileInput)

  const form = new FakeElement(
    'form',
    { id: 'vehicle-form' },
    { rect: { left: 16, top: 170, width: 340, height: 640 } },
  )

  const makeSelect = (id, labelText, optionsList, top, onSelectChange = null) => {
    const group = new FakeElement('div', {}, { rect: { left: 16, top, width: 320, height: 46 } })
    const lbl = new FakeElement(
      'label',
      { for: id },
      { text: labelText, rect: { left: 16, top, width: 320, height: 18 } },
    )
    const sel = new FakeSelectElement(
      { id, 'aria-label': labelText },
      {
        rect: { left: 16, top: top + 18, width: 320, height: 26 },
        doc: h.document,
        onClick: () => {
          if (id === 'field-year') yearSelectClicks++
        },
        onChange: (self) => {
          const matched = self.options.find((opt) => opt.value === self.value)
          self.selectedOptions = matched ? [matched] : []
          onSelectChange?.(self)
        },
      },
    )
    sel.append(new FakeElement('option', { value: '' }, { text: 'Selecione', value: '' }))
    for (const [val, txt] of optionsList) {
      sel.append(new FakeElement('option', { value: val }, { text: txt, value: val }))
    }
    group.append(lbl, sel)
    return { group, sel }
  }

  // Comet-style <label><span>Label</span><div><input /></div></label> with NO aria-label on <input>!
  const makeCometInput = (
    labelText,
    top,
    { tag = 'input', disabled = false, onBlur = null } = {},
  ) => {
    const labelWrap = new FakeElement(
      'label',
      {},
      { rect: { left: 16, top, width: 320, height: 46 } },
    )
    const span = new FakeElement(
      'span',
      {},
      { text: labelText, rect: { left: 16, top, width: 320, height: 16 } },
    )
    const innerDiv = new FakeElement(
      'div',
      {},
      { rect: { left: 16, top: top + 16, width: 320, height: 28 } },
    )
    const input = new FakeElement(tag, tag === 'input' ? { type: 'text' } : {}, {
      disabled,
      rect: { left: 16, top: top + 16, width: 320, height: 28 },
      doc: h.document,
      onBlur,
    })
    innerDiv.append(input)
    labelWrap.append(span, innerDiv)
    return { wrap: labelWrap, input }
  }

  const controls = {}
  let detailsMounted = false
  let modelMounted = false

  // Floating portal listbox attached to document.body (NO aria-controls on location input!).
  const portalListbox = new FakeElement(
    'div',
    { id: 'fb-location-portal', role: 'listbox', hidden: '' },
    { display: 'none', rect: { left: 16, top: 680, width: 320, height: 96 } },
  )

  const locErrorEl = new FakeElement(
    'div',
    { id: 'loc-error', role: 'alert', hidden: '' },
    {
      display: 'none',
      text: 'Insira uma localização válida',
      rect: { left: 16, top: 642, width: 320, height: 20 },
    },
  )

  let locationEntityBound = false
  const showLocError = () => {
    locErrorEl.removeAttribute('hidden')
    locErrorEl.style.display = 'block'
    controls.locationInput?.setAttribute('aria-invalid', 'true')
    controls.locationInput?.setAttribute('aria-errormessage', 'loc-error')
  }
  const clearLocError = () => {
    locErrorEl.setAttribute('hidden', '')
    locErrorEl.style.display = 'none'
    controls.locationInput?.removeAttribute('aria-invalid')
    controls.locationInput?.removeAttribute('aria-errormessage')
  }

  const mountModelField = () => {
    if (modelMounted) return
    modelMounted = true
    const model = makeCometInput('Modelo', 312)
    controls.modelInput = model.input
    controls.modelSlot.append(model.wrap)
  }

  const mountVehicleDetails = () => {
    if (detailsMounted) return
    detailsMounted = true

    const year = makeSelect(
      'field-year',
      'Ano',
      [
        ['2023', '2023'],
        ['2024', '2024'],
      ],
      220,
      () => {
        if (makeEnabledAfterYear && controls.makeInput) {
          const changedAt = h.getClock()
          h.onTick((now) => {
            if (now >= changedAt + 300) controls.makeInput.disabled = false
          })
        }
      },
    )
    controls.yearSelect = year.sel

    const make = makeCometInput('Fabricante', 266, {
      disabled: makeEnabledAfterYear,
      onBlur: () => {
        if (modelMountedAfterMake && controls.makeInput.value) {
          const filledAt = h.getClock()
          h.onTick((now) => {
            if (now >= filledAt + 250) mountModelField()
          })
        }
      },
    })
    controls.makeInput = make.input

    const modelSlot = new FakeElement(
      'div',
      {},
      { rect: { left: 16, top: 312, width: 320, height: 46 } },
    )
    controls.modelSlot = modelSlot
    if (!modelMountedAfterMake) mountModelField()

    const mileage = makeCometInput('Quilometragem', 358)
    controls.mileageInput = mileage.input

    const price = makeCometInput('Preço', 404, {
      onBlur: () => {
        // Simulate a transient React re-render wiping Quilometragem right after Preço is filled!
        if (resetMileageOnce && !mileageResetDone && controls.mileageInput) {
          mileageResetDone = true
          controls.mileageInput.value = ''
        }
      },
    })
    controls.priceInput = price.input

    const transmission = makeSelect(
      'field-transmission',
      'Câmbio',
      [
        ['automatic', 'Automático'],
        ['manual', 'Manual'],
      ],
      450,
    )
    controls.transmissionSelect = transmission.sel

    const fuel = makeSelect(
      'field-fuel',
      'Combustível',
      [
        ['flex', 'Flex'],
        ['gasoline', 'Gasolina'],
      ],
      496,
    )
    const body = makeSelect(
      'field-body',
      'Estilo da carroceria',
      [
        ['suv', 'SUV'],
        ['sedan', 'Sedã'],
      ],
      542,
    )
    const condition = makeSelect(
      'field-condition',
      'Condição do veículo',
      [
        ['excellent', 'Excelente'],
        ['good', 'Bom'],
      ],
      588,
    )
    const extColor = makeSelect(
      'field-ext-color',
      'Cor externa',
      [
        ['silver', 'Prateado'],
        ['black', 'Preto'],
      ],
      634,
    )
    const intColor = makeSelect(
      'field-int-color',
      'Cor interna',
      [
        ['black', 'Preto'],
        ['gray', 'Cinza'],
      ],
      680,
    )
    const desc = makeCometInput('Descrição', 726, { tag: 'textarea' })
    controls.descInput = desc.input

    // Location wrapper with pre-populated "Criciúma" (exact production initial state!).
    const locWrap = new FakeElement(
      'div',
      {},
      { rect: { left: 16, top: 600, width: 320, height: 64 } },
    )
    const locLabel = new FakeElement(
      'label',
      {},
      { rect: { left: 16, top: 600, width: 320, height: 42 } },
    )
    locLabel.append(
      new FakeElement(
        'span',
        {},
        { text: 'Localização', rect: { left: 16, top: 600, width: 320, height: 16 } },
      ),
    )
    const locInput = new FakeElement(
      'input',
      { type: 'text', role: 'combobox', 'aria-expanded': 'false' },
      {
        value: 'Criciúma',
        rect: { left: 16, top: 616, width: 320, height: 26 },
        doc: h.document,
        onInput: (el) => {
          const val = String(el.value || '').trim()
          locationEntityBound = false
          if (!val) {
            portalListbox.setAttribute('hidden', '')
            portalListbox.style.display = 'none'
            portalListbox.children = []
            el.setAttribute('aria-expanded', 'false')
            return
          }
          // Count full query submissions (not intermediate char-by-char prefixes)
          if (val === 'Criciúma, SC' || val === 'Criciúma' || val === 'Criciúma, Santa Catarina') {
            locationSearchCount++
            locationQueriesSeen.push(val)
          }
          if (locationBehavior === 'persistent_invalid') {
            // Facebook ALWAYS rejects location with "Insira uma localização válida" (no usable suggestions).
            portalListbox.setAttribute('hidden', '')
            portalListbox.style.display = 'none'
            portalListbox.children = []
            el.setAttribute('aria-expanded', 'false')
            showLocError()
            return
          }
          if (locationBehavior === 'ambiguous') {
            el.setAttribute('aria-expanded', 'true')
            portalListbox.removeAttribute('hidden')
            portalListbox.style.display = 'block'
            portalListbox.children = [
              new FakeElement(
                'div',
                { role: 'option' },
                {
                  text: 'Criciúma, Santa Catarina',
                  rect: { left: 16, top: 682, width: 320, height: 30 },
                },
              ),
              new FakeElement(
                'div',
                { role: 'option' },
                {
                  text: 'Criciúma, Santa Catarina, Brasil',
                  rect: { left: 16, top: 714, width: 320, height: 30 },
                },
              ),
            ]
            return
          }
          // Production bug reproduction:
          // Typing "Criciúma, SC" fails to open suggestions and leaves Facebook rejecting it with "Insira uma localização válida"!
          if (val === 'Criciúma, SC') {
            portalListbox.setAttribute('hidden', '')
            portalListbox.style.display = 'none'
            portalListbox.children = []
            el.setAttribute('aria-expanded', 'false')
            showLocError()
            return
          }
          // Clearing and typing "Criciúma" (or "Criciúma, Santa Catarina") opens Facebook's floating portal listbox!
          if (val === 'Criciúma' || val === 'Criciúma, Santa Catarina') {
            el.setAttribute('aria-expanded', 'true')
            portalListbox.removeAttribute('hidden')
            portalListbox.style.display = 'block'
            portalListbox.children = [
              new FakeElement(
                'div',
                { role: 'option' },
                {
                  text: 'Criciúma, Santa Catarina',
                  rect: { left: 16, top: 682, width: 320, height: 30 },
                  onClick: () => {
                    locationEntityBound = true
                    el.value = 'Criciúma'
                    el.setAttribute('aria-expanded', 'false')
                    portalListbox.setAttribute('hidden', '')
                    portalListbox.style.display = 'none'
                    clearLocError()
                    controls.advanceBtn.setAttribute('aria-disabled', 'false')
                    controls.advanceBtn.setAttribute('tabindex', '0')
                  },
                },
              ),
              new FakeElement(
                'div',
                { role: 'option' },
                {
                  text: 'Criciúma, Paraná',
                  rect: { left: 16, top: 714, width: 320, height: 30 },
                },
              ),
            ]
          }
        },
        onBlur: () => {
          if (!locationEntityBound) showLocError()
        },
      },
    )
    locLabel.append(locInput)
    locWrap.append(locLabel, locErrorEl)
    controls.locationInput = locInput

    form.append(
      year.group,
      make.wrap,
      modelSlot,
      mileage.wrap,
      price.wrap,
      transmission.group,
      fuel.group,
      body.group,
      condition.group,
      extColor.group,
      intColor.group,
      desc.wrap,
      locWrap,
    )
  }

  const vehicleType = makeSelect(
    'field-vehicle-type',
    'Tipo de veículo',
    [
      ['car', 'Carro/picape'],
      ['moto', 'Motocicleta'],
    ],
    172,
    () => {
      if (asyncHydrationAfterVehicleType) {
        const pickedAt = h.getClock()
        h.onTick((now) => {
          if (now >= pickedAt + 700) mountVehicleDetails()
        })
      }
    },
  )
  controls.vehicleTypeSelect = vehicleType.sel
  form.append(vehicleType.group)

  const footer = new FakeElement(
    'div',
    { id: 'stage1-footer' },
    { rect: { left: 16, top: 780, width: 320, height: 48 } },
  )
  const advanceBtn = new FakeElement(
    'div',
    {
      id: 'btn-advance',
      role: 'button',
      'aria-label': 'Avançar',
      'aria-disabled': 'true',
      tabindex: '-1',
    },
    {
      text: 'Avançar',
      rect: { left: 20, top: 786, width: 310, height: 38 },
      onClick: () => {
        if (advanceBtn.getAttribute('aria-disabled') === 'true') return
        onAdvanceToStage2?.()
      },
    },
  )
  controls.advanceBtn = advanceBtn
  footer.append(advanceBtn)
  main.append(heading, photoCounterLabel, photoWrap, form, footer)
  h.body.append(banner, main, portalListbox)

  if (!asyncHydrationAfterVehicleType) mountVehicleDetails()

  return {
    banner,
    main,
    form,
    controls,
    getYearSelectClicks: () => yearSelectClicks,
    getLocationSearchCount: () => locationSearchCount,
    getLocationQueriesSeen: () => [...locationQueriesSeen],
  }
}

const sampleVehicleTask = (jobId) => ({
  jobId,
  document: '/marketplace/create/vehicle',
  documentId: `doc-${jobId}`,
  vehicle: {
    vehicleType: 'Carro/picape',
    year: 2024,
    make: 'Toyota',
    model: 'Corolla XEi 2.0',
    km: 45000,
    price: 129900,
    transmission: 'Automático',
    fuelType: 'Flex',
    bodyType: 'Sedã',
    condition: 'Excelente',
    exteriorColor: 'Prateado',
    interiorColor: 'Preto',
    description: 'Veículo revisado com procedência.',
    location: 'Criciúma - SC',
    images: [{ url: 'http://127.0.0.1:3333/photo-1.jpg', name: 'foto-1.jpg' }],
  },
  automation: {
    autoAdvance: true,
    fillGroups: true,
    targetGroups: ['Grupo Veículos 1', 'Grupo Veículos 2'],
    autoPublish: true,
  },
})

// ---------------------------------------------------------------------------
// Test 11: Regressão produção — "Criciúma, SC" rejeitado com "Insira uma localização válida"
// -> recuperação automática limitada limpa campo, digita "Criciúma", seleciona no portal -> publica em Full
// ---------------------------------------------------------------------------
{
  const h = createContentHarness('https://www.facebook.com/marketplace/create/vehicle')
  let stage2 = null
  const env = buildRealisticVehicleStage1(h, {
    locationBehavior: 'reject_city_uf_then_recover_portal',
    onAdvanceToStage2: () => {
      stage2 = buildStage2Dom(h.body, h.document, h.location, {
        groupCount: 3,
        onPublish: () => {
          h.location.setUrl('https://www.facebook.com/marketplace/item/888999111/')
          stage2.main.append(
            new FakeElement(
              'h1',
              {},
              { text: '2024 Toyota Corolla XEi 2.0 R$ 129.900 45.000 km Ativo' },
            ),
          )
        },
      })
    },
  })

  const task = sampleVehicleTask(501)
  await h.api.fill(task)

  const resultMsg = h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(resultMsg, 'fill() must report AUTOFLOW_FILL_RESULT')
  const report = resultMsg.report
  assert.equal(report.filledCount, 15, 'All 14 fields + Fotos must be confirmed after recovery')
  assert.equal(report.totalCount, 15)
  assert.deepEqual([...report.missing], [])
  assert.equal(report.advanced, true)
  assert.equal(report.published, true)
  assert.equal(report.groupsExpected, 2)
  assert.equal(report.groupsConfirmed, 2)
  assert.deepEqual([...report.groupsUnavailable], [])
  assert.equal(report.groupOutcomes.length, 2, 'Normal execution must expose per-group outcomes')
  assert.deepEqual(
    JSON.parse(JSON.stringify(report.groupOutcomes.map((outcome) => outcome.status))),
    ['confirmed', 'confirmed'],
  )
  assert.equal(env.controls.advanceBtn.clicks, 1)
  assert.equal(stage2.publishBtn.clicks, 1)
  assert.ok(
    env.getLocationQueriesSeen().includes('Criciúma, SC') &&
      env.getLocationQueriesSeen().includes('Criciúma'),
    'Must attempt recovery with alternate query after Criciúma, SC rejection',
  )
  assert.ok(
    report.diagnostics.some(
      (d) =>
        d.code === 'location_recovery_attempted' &&
        d.index === 1 &&
        d.matched === 1 &&
        d.locationMatchMode === 2 &&
        d.locationProofState === 2 &&
        d.locationInvalid === 0,
    ),
    'Diagnostics must record bounded location recovery evidence',
  )
  console.log(
    '✓ Cenário 11: Regressão "Criciúma, SC" rejeitado ("Insira uma localização válida") recuperado via portal e publicado em modo Full.',
  )
}

// ---------------------------------------------------------------------------
// Test 12: Bloqueio de segurança estrito — "Insira uma localização válida" persistente e ambiguidade
// ---------------------------------------------------------------------------
{
  // 12A: Persistent native validation rejection must NEVER accept "Criciúma, SC", respect retry cap, and block Avançar/Postar.
  const hInvalid = createContentHarness('https://www.facebook.com/marketplace/create/vehicle')
  const envInvalid = buildRealisticVehicleStage1(hInvalid, {
    locationBehavior: 'persistent_invalid',
  })
  const taskInvalid = sampleVehicleTask(502)
  await hInvalid.api.fill(taskInvalid)

  const invalidMsg = hInvalid.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(invalidMsg)
  assert.equal(invalidMsg.report.advanced, false)
  assert.equal(invalidMsg.report.published, false)
  assert.equal(invalidMsg.report.publishAttempted, false)
  assert.ok(invalidMsg.report.missing.includes('Localização'))
  assert.equal(
    envInvalid.controls.advanceBtn.clicks,
    0,
    'Avançar must NEVER be clicked when location is invalid',
  )
  assert.ok(
    new Set(envInvalid.getLocationQueriesSeen()).size <= 3,
    `Bounded distinct location queries exceeded: ${envInvalid.getLocationQueriesSeen().join(' | ')}`,
  )
  const recoveryEvents = invalidMsg.report.diagnostics.filter(
    (d) => d.code === 'location_recovery_attempted',
  )
  assert.equal(recoveryEvents.length, 2, 'Must run at most 2 bounded recovery attempts (3 total)')
  assert.ok(
    invalidMsg.report.diagnostics.some(
      (d) =>
        d.code === 'location_checked' &&
        d.matched === 0 &&
        d.locationInvalid === 1 &&
        d.locationFailureCode === 8,
    ),
    'Diagnostics must report native_validation_rejected (code 8) and locationInvalid=1',
  )

  // 12B: Ambiguous duplicate city+state options MUST NOT retry and MUST block Avançar.
  const hAmb = createContentHarness('https://www.facebook.com/marketplace/create/vehicle')
  const envAmb = buildRealisticVehicleStage1(hAmb, {
    locationBehavior: 'ambiguous',
  })
  const taskAmb = sampleVehicleTask(503)
  await hAmb.api.fill(taskAmb)

  const ambMsg = hAmb.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(ambMsg)
  assert.equal(ambMsg.report.advanced, false)
  assert.equal(ambMsg.report.published, false)
  assert.equal(envAmb.controls.advanceBtn.clicks, 0)
  assert.equal(
    ambMsg.report.diagnostics.filter((d) => d.code === 'location_recovery_attempted').length,
    0,
    'Ambiguous duplicate location options must NEVER trigger recovery retries',
  )
  assert.ok(
    ambMsg.report.diagnostics.some(
      (d) => d.code === 'location_checked' && d.matched === 0 && d.locationFailureCode === 6,
    ),
  )
  console.log(
    '✓ Cenário 12: Bloqueio estrito para "Insira uma localização válida" persistente (com limite de tentativas) e ambiguidade.',
  )
}

// ---------------------------------------------------------------------------
// Test 13: Regressão produção — Banner global + carregamento assíncrono + dependências Ano/Fabricante/Modelo
// + reset transitório de Quilometragem + <label> Comet sem aria-label (sem sequestrar combobox vizinho)
// ---------------------------------------------------------------------------
{
  const h = createContentHarness('https://www.facebook.com/marketplace/create/vehicle')

  // 13A: Page shell has ONLY Facebook's global banner search combobox before Marketplace form loads.
  h.body.children = []
  const bannerOnly = new FakeElement(
    'div',
    { role: 'banner' },
    { rect: { left: 0, top: 0, width: 1280, height: 52 } },
  )
  bannerOnly.append(
    new FakeElement(
      'input',
      { role: 'combobox', 'aria-label': 'Pesquisar no Facebook' },
      { rect: { left: 80, top: 8, width: 240, height: 34 } },
    ),
  )
  h.body.append(bannerOnly)
  assert.equal(
    h.api.marketplaceSessionStatus().ready,
    false,
    'Global Facebook search combobox in banner must NOT mark Marketplace vehicle form ready',
  )
  assert.equal(
    h.api.marketplaceStage(),
    'unknown',
    'Stage must stay unknown while only banner search combobox exists',
  )

  // 13B: Realistic async form hydration + field dependencies + transient Quilometragem wipe.
  let stage2 = null
  const env = buildRealisticVehicleStage1(h, {
    asyncHydrationAfterVehicleType: true,
    makeEnabledAfterYear: true,
    modelMountedAfterMake: true,
    resetMileageOnce: true,
    locationBehavior: 'reject_city_uf_then_recover_portal',
    onAdvanceToStage2: () => {
      stage2 = buildStage2Dom(h.body, h.document, h.location, {
        groupCount: 2,
        onPublish: () => {
          h.location.setUrl('https://www.facebook.com/marketplace/item/999000222/')
          stage2.main.append(
            new FakeElement(
              'h1',
              {},
              { text: '2024 Toyota Corolla XEi 2.0 R$ 129.900 45.000 km Ativo' },
            ),
          )
        },
      })
    },
  })
  assert.equal(h.api.marketplaceSessionStatus().ready, true)
  assert.equal(h.api.marketplaceStage(), 'details')

  const task = sampleVehicleTask(504)
  await h.api.fill(task)

  const msg = h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(msg)
  const report = msg.report
  assert.equal(
    report.filledCount,
    15,
    'All 15 items (Fabricante, Modelo, Quilometragem, Localização, Fotos) must be confirmed',
  )
  assert.deepEqual([...report.missing], [])
  assert.equal(env.controls.makeInput.value, 'Toyota')
  assert.equal(env.controls.modelInput.value, 'Corolla XEi 2.0')
  assert.equal(env.controls.mileageInput.value, '45000')
  assert.equal(env.controls.locationInput.value, 'Criciúma')
  assert.equal(
    env.getYearSelectClicks(),
    0,
    'selectOrFill on Fabricante/Modelo must NEVER hijack the adjacent Ano combobox',
  )
  assert.ok(
    report.diagnostics.some((d) => d.code === 'form_hydrated' && d.matched === 1),
    'Must record form_hydrated evidence after Tipo de veículo',
  )
  assert.ok(
    report.diagnostics.some((d) => d.code === 'fields_revalidated'),
    'Must record real DOM revalidation evidence',
  )
  assert.ok(
    report.diagnostics.some((d) => d.code === 'field_recovery_attempted' && d.count === 14),
    'Must record bounded automatic recovery restoring transiently wiped Quilometragem',
  )
  assert.equal(report.advanced, true)
  assert.equal(report.published, true)
  assert.equal(stage2.publishBtn.clicks, 1)
  console.log(
    '✓ Cenário 13: Regressão carregamento assíncrono, dependências (Tipo -> Ano -> Fabricante -> Modelo), recuperação de Quilometragem e isolamento do banner.',
  )
}
