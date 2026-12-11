import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const selectorConfigSource = await readFile(
  new URL('../extension/selector-config.js', import.meta.url),
  'utf8',
)
const geoCatalogSource = await readFile(
  new URL('../extension/geo-catalog.js', import.meta.url),
  'utf8',
)
const contentSource = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8')
const realLocationFixture = await readFile(
  new URL('./fixtures/marketplace-real-location-pt-BR.html', import.meta.url),
  'utf8',
)
const realVehicleFormFixture = await readFile(
  new URL('./fixtures/marketplace-real-vehicle-form-pt-BR.html', import.meta.url),
  'utf8',
)

// ---------------------------------------------------------------------------
// 1. Validate sanitized real-DOM fixtures (02/12/2026 production collection)
// ---------------------------------------------------------------------------
{
  for (const [name, html] of [
    ['real-location', realLocationFixture],
    ['real-vehicle-form', realVehicleFormFixture],
  ]) {
    assert.ok(
      !/\bx1[a-z0-9]{5,}\b/i.test(html),
      `${name} fixture must not contain obfuscated Facebook CSS classes`,
    )
    assert.ok(!/c_user|xs=|fr=|datr=/.test(html), `${name} fixture must not contain cookies/tokens`)
  }
  assert.match(realLocationFixture, /aria-label="Localização"/)
  assert.match(realLocationFixture, /role="combobox"/)
  assert.match(realLocationFixture, /aria-autocomplete="list"/)
  assert.match(realLocationFixture, /<ul[^>]*role="listbox"[^>]*aria-busy="false"/)
  assert.match(realLocationFixture, /<li role="option">/)
  assert.match(realLocationFixture, /<div role="none" tabindex="-1">/)
  assert.match(realLocationFixture, /<div role="option">/)
  assert.match(realLocationFixture, /Criciuma, ES · 4\.969 número/)
  assert.match(realLocationFixture, /<span>Criciúma<\/span>\s*<span>Cidade<\/span>/)
  assert.match(realLocationFixture, /Criciúma, PR · 1\.227 número/)
  assert.match(realLocationFixture, /Insira uma localização válida\./)
  assert.match(realLocationFixture, /A entrada Localização é válida\./)

  assert.match(realVehicleFormFixture, /<label[^>]*role="combobox"/)
  assert.match(realVehicleFormFixture, /Transmissão manual/)
  assert.match(realVehicleFormFixture, /Transmissão automática/)
  assert.equal((realVehicleFormFixture.match(/>Gasolina</g) || []).length, 2)
  const makeListboxMatch = realVehicleFormFixture.match(
    /<div id="lb-make"[\s\S]*?<\/div>\s*\n\s*<label>/,
  )
  assert.ok(makeListboxMatch, 'real vehicle form fixture must contain lb-make')
  assert.equal(
    (makeListboxMatch[0].match(/role="option"/g) || []).length,
    69,
    'real vehicle form fixture must contain all 69 observed manufacturer options',
  )
  console.log('✓ Cenário 1: Fixtures sanitizadas baseadas no DOM real (02/12/2026) validadas.')
}

// ---------------------------------------------------------------------------
// Lightweight DOM harness supporting addEventListener/removeEventListener,
// nested role="option", dynamic IDs, aria-busy, <label role="combobox">,
// input.files vs accepted photo counter, and full fill() execution.
// ---------------------------------------------------------------------------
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
class FakeSelectElement {}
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
    this.rect = options.rect || { left: 20, top: 200, width: 300, height: 36 }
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
    this.listeners = new Map()
    this.onClick = options.onClick || null
    this.onInput = options.onInput || null
    this.onChange = options.onChange || null
    this.onBlur = options.onBlur || null
    this.labels = options.labels || []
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
  get value() {
    return this._value
  }
  set value(v) {
    this._value = String(v ?? '')
  }
  get files() {
    return this._files
  }
  set files(v) {
    this._files = v
  }
  get id() {
    return this.attrs.get('id') || ''
  }
  set id(v) {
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
    if (this.style?.display === 'none' || this.attrs?.has('hidden')) {
      return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
    }
    let cur = this.parentElement
    while (cur) {
      if (cur.style?.display === 'none' || cur.attrs?.has('hidden')) {
        return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
      }
      cur = cur.parentElement
    }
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
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    this.listeners.set(
      type,
      list.filter((item) => item !== fn),
    )
  }
  focus() {
    if (this._doc) this._doc.activeElement = this
    this.events.push('focus')
  }
  blur() {
    if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null
    this.events.push('blur')
    this.onBlur?.(this)
    for (const fn of [...(this.listeners.get('blur') || [])]) fn({ type: 'blur', target: this })
  }
  scrollIntoView() {}
  dispatchEvent(ev) {
    const type = ev?.type || 'event'
    this.events.push(type)
    if (type === 'input') this.onInput?.(this, ev)
    if (type === 'change') this.onChange?.(this, ev)
    if (type === 'blur') this.onBlur?.(this, ev)
    for (const fn of [...(this.listeners.get(type) || [])]) fn(ev)
  }
  click() {
    this.clicks++
    this.onClick?.(this)
    for (const fn of [...(this.listeners.get('click') || [])]) fn({ type: 'click', target: this })
  }
}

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

function createRealDomHarness(initialUrl = 'https://www.facebook.com/marketplace/create/vehicle') {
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
      urlObj.href = new URL(next, 'https://www.facebook.com').href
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
  let hooks = []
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
        id: 'real-dom-test-ext',
        onMessage: { addListener: () => {} },
        sendMessage: (msg, cb) => {
          runtimeMessages.push(msg)
          if (msg?.type === 'AUTOFLOW_FETCH_IMAGE') {
            cb?.({
              ok: true,
              dataBase64: Buffer.from('real-dom-jpg').toString('base64'),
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
  vm.runInNewContext(selectorConfigSource, context)
  vm.runInNewContext(geoCatalogSource, context)
  const patched = contentSource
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
    observeControl,
    findField,
    findTransmissionControl,
    transmissionObservation,
    selectCustom,
    selectOrFill,
    uploadImages,
    photoCount,
    inspectPhotoUploadState,
    fill,
    locationTarget,
    extractDistinctLocationSuggestions,
    evaluateLocationSuggestions,
    inspectLocationNativeValidation,
    inspectLocationState,
    inspectLocationDetails,
    locationConfirmed,
    selectLocation,
  }
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {`,
    )
  context.__tickHooks = () => {
    for (const fn of hooks) fn(clock)
  }
  context.__advanceClock = (ms) => {
    clock += ms
    context.__tickHooks()
  }
  vm.runInNewContext(patched, context)
  return {
    api: context.__api,
    body,
    document,
    location,
    runtimeMessages,
    getClock: () => clock,
    onTick: (fn) => hooks.push(fn),
    clearHooks: () => {
      hooks = []
    },
  }
}

// Helper: builds an exact real-DOM Facebook location suggestion:
// <li role="option"><div role="none" tabindex="-1"><div role="option"><span>title</span><span>subtitle</span></div></div></li>
function makeNestedLocationOption(title, subtitle, onSelect = null) {
  const li = new FakeElement(
    'li',
    { role: 'option' },
    { rect: { left: 16, top: 240, width: 320, height: 42 } },
  )
  const noneDiv = new FakeElement(
    'div',
    { role: 'none', tabindex: '-1' },
    { rect: { left: 16, top: 240, width: 320, height: 42 } },
  )
  const innerOpt = new FakeElement(
    'div',
    { role: 'option' },
    {
      rect: { left: 16, top: 240, width: 320, height: 42 },
      onClick: () => onSelect?.(title, subtitle),
    },
  )
  const spanTitle = new FakeElement(
    'span',
    {},
    { text: title, rect: { left: 20, top: 244, width: 280, height: 16 } },
  )
  const spanSub = new FakeElement(
    'span',
    {},
    { text: subtitle, rect: { left: 20, top: 260, width: 280, height: 16 } },
  )
  innerOpt.append(spanTitle, spanSub)
  noneDiv.append(innerOpt)
  li.append(noneDiv)
  return { li, innerOpt }
}

// ---------------------------------------------------------------------------
// 2. Nested role="option", variable suggestion order, dynamic IDs,
//    city without visible UF ("Criciúma — Cidade") vs other-state addresses
// ---------------------------------------------------------------------------
{
  const realEntries = [
    ['Criciuma, ES', 'Criciuma, ES · 4.969 número'],
    ['Criciúma', 'Cidade'],
    ['Criciúma, PR', 'Criciúma, PR · 1.227 número'],
  ]
  const permutations = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]

  for (let p = 0; p < permutations.length; p++) {
    const h = createRealDomHarness()
    const listId = `_r_dyn_loc_list_${p}_`
    const errId = `_r_dyn_loc_err_${p}_`
    const okId = `_r_dyn_loc_ok_${p}_`
    const main = new FakeElement('main', { role: 'main' })
    const errSpan = new FakeElement(
      'span',
      { id: errId, hidden: '' },
      { display: 'none', text: 'Insira uma localização válida.' },
    )
    const okSpan = new FakeElement(
      'span',
      { id: okId, hidden: '' },
      { display: 'none', text: 'A entrada Localização é válida.' },
    )
    const ul = new FakeElement(
      'ul',
      {
        id: listId,
        role: 'listbox',
        'aria-busy': 'false',
        'aria-label': '3 pesquisas sugeridas',
        hidden: '',
      },
      { display: 'none' },
    )
    let innerClicks = 0
    const locInput = new FakeElement(
      'input',
      {
        type: 'text',
        role: 'combobox',
        'aria-label': 'Localização',
        'aria-autocomplete': 'list',
        autocomplete: 'off',
        'aria-expanded': 'false',
        'aria-controls': listId,
      },
      {
        value: '',
        doc: h.document,
        onInput: (el) => {
          el.setAttribute('aria-expanded', 'true')
          el.setAttribute('aria-invalid', 'true')
          el.setAttribute('aria-describedby', errId)
          errSpan.removeAttribute('hidden')
          errSpan.style.display = 'block'
          okSpan.setAttribute('hidden', '')
          okSpan.style.display = 'none'
          ul.removeAttribute('hidden')
          ul.style.display = 'block'
          ul.children = []
          for (const idx of permutations[p]) {
            const [title, sub] = realEntries[idx]
            const { li } = makeNestedLocationOption(title, sub, (pickedTitle) => {
              innerClicks++
              el.value = pickedTitle
              el.setAttribute('aria-expanded', 'false')
              el.removeAttribute('aria-invalid')
              el.setAttribute('aria-describedby', okId)
              errSpan.setAttribute('hidden', '')
              errSpan.style.display = 'none'
              okSpan.removeAttribute('hidden')
              okSpan.style.display = 'block'
              ul.setAttribute('hidden', '')
              ul.style.display = 'none'
            })
            ul.append(li)
          }
        },
      },
    )
    main.append(locInput, errSpan, okSpan, ul)
    h.body.append(main)

    const target = h.api.locationTarget('Criciúma - SC')
    const proof = {}
    const inspection = {}
    const ok = await h.api.selectLocation(['Localização'], target, proof, {
      inspectionSink: inspection,
    })
    assert.equal(ok, true, `Permutation ${p} must select Criciúma — Cidade`)
    assert.equal(innerClicks, 1)
    assert.equal(locInput.value, 'Criciúma')
    assert.equal(
      inspection.suggestionCount,
      3,
      'Nested role="option" MUST NOT double-count (3, not 6)',
    )
    assert.equal(inspection.cityOptionCount, 1)
    assert.equal(inspection.addressOptionCount, 2)
    assert.equal(inspection.locationGeoKind, 3, 'Unique IBGE city UF verified')
    assert.equal(inspection.locationNativeValid, 2, 'Explicit positive validation confirmed')
    const details = { ...h.api.inspectLocationDetails(['Localização'], target, proof) }
    assert.equal(details.ok, true)
    assert.equal(details.matchMode, 2)
    assert.equal(details.nativeValid, 2)
    assert.equal(details.invalid, 0)
  }
  console.log(
    '✓ Cenário 2: Deduplicação de role="option" aninhados, ordem variável (6 permutações), IDs dinâmicos e distinção Cidade vs Endereço.',
  )
}

// ---------------------------------------------------------------------------
// 3. Loading list (aria-busy="true") & closed list handling
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const okSpan = new FakeElement(
    'span',
    { id: 'ok-busy', hidden: '' },
    { display: 'none', text: 'A entrada Localização é válida.' },
  )
  const ul = new FakeElement(
    'ul',
    { id: 'lb-busy', role: 'listbox', 'aria-busy': 'true', hidden: '' },
    { display: 'none' },
  )
  let clickedAt = null
  let readyAt = null
  const locInput = new FakeElement(
    'input',
    {
      type: 'text',
      role: 'combobox',
      'aria-label': 'Localização',
      'aria-controls': 'lb-busy',
      'aria-expanded': 'false',
    },
    {
      value: '',
      doc: h.document,
      onInput: (el) => {
        el.setAttribute('aria-expanded', 'true')
        ul.setAttribute('aria-busy', 'true')
        ul.removeAttribute('hidden')
        ul.style.display = 'block'
        const start = h.getClock()
        const { li } = makeNestedLocationOption('Criciúma', 'Cidade', () => {
          clickedAt = h.getClock()
          el.value = 'Criciúma'
          el.setAttribute('aria-expanded', 'false')
          el.setAttribute('aria-describedby', 'ok-busy')
          okSpan.removeAttribute('hidden')
          okSpan.style.display = 'block'
          ul.setAttribute('hidden', '')
          ul.style.display = 'none'
        })
        ul.children = [li]
        h.onTick((now) => {
          if (now >= start + 900 && ul.getAttribute('aria-busy') === 'true') {
            readyAt = now
            ul.setAttribute('aria-busy', 'false')
          }
        })
      },
    },
  )
  main.append(locInput, okSpan, ul)
  h.body.append(main)

  const target = h.api.locationTarget('Criciúma - SC')
  const proof = {}
  assert.equal(await h.api.selectLocation(['Localização'], target, proof), true)
  assert.ok(
    readyAt !== null && clickedAt >= readyAt + 350,
    'Must wait for aria-busy="false" + stability before clicking',
  )

  // Closed list (never opens): must fail closed with listbox_missing (code 4)
  const hClosed = createRealDomHarness()
  const mainClosed = new FakeElement('main', { role: 'main' })
  const closedInput = new FakeElement(
    'input',
    { type: 'text', role: 'combobox', 'aria-label': 'Localização', 'aria-expanded': 'false' },
    { value: '', doc: hClosed.document },
  )
  mainClosed.append(closedInput)
  hClosed.body.append(mainClosed)
  const failClosed = {}
  assert.equal(
    await hClosed.api.selectLocation(['Localização'], target, {}, { failureSink: failClosed }),
    false,
  )
  assert.equal(failClosed.code, 4)
  console.log(
    '✓ Cenário 3: Lista carregando (aria-busy="true") aguardada e lista fechada rejeitada.',
  )
}

// ---------------------------------------------------------------------------
// 4. Typed city without validation + Native validation ("A entrada Localização é válida.")
//    with wrong state ("Criciúma, PR") MUST NEVER pass geographic verification!
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const errSpan = new FakeElement(
    'span',
    { id: 'desc-err' },
    { text: 'Insira uma localização válida.' },
  )
  const okSpan = new FakeElement(
    'span',
    { id: 'desc-ok', hidden: '' },
    { display: 'none', text: 'A entrada Localização é válida.' },
  )
  const locInput = new FakeElement(
    'input',
    {
      type: 'text',
      role: 'combobox',
      'aria-label': 'Localização',
      'aria-invalid': 'true',
      'aria-expanded': 'false',
      'aria-describedby': 'desc-err',
    },
    { value: 'Criciuma', doc: h.document },
  )
  main.append(locInput, errSpan, okSpan)
  h.body.append(main)

  const targetSC = h.api.locationTarget('Criciúma - SC')

  // 4A: Typed city without selection -> aria-invalid="true" + error describedby -> REJECTED
  const unvalidated = { ...h.api.inspectLocationDetails(['Localização'], targetSC, {}) }
  assert.equal(unvalidated.ok, false)
  assert.equal(unvalidated.invalid, 1)
  assert.equal(unvalidated.nativeValid, 0)

  // 4B: Absence of aria-invalid + positive describedby WITHOUT geographic proof -> STILL REJECTED!
  locInput.removeAttribute('aria-invalid')
  locInput.value = 'Criciúma'
  errSpan.setAttribute('hidden', '')
  errSpan.style.display = 'none'
  okSpan.removeAttribute('hidden')
  okSpan.style.display = 'block'
  locInput.setAttribute('aria-describedby', 'desc-ok')
  const noProof = { ...h.api.inspectLocationDetails(['Localização'], targetSC, {}) }
  assert.equal(noProof.nativeValid, 2)
  assert.equal(
    noProof.ok,
    false,
    'Absence of aria-invalid + positive text MUST NOT prove geography without proof',
  )

  // 4C: Real production evidence: "Criciúma, PR" ACCEPTED by Facebook native validator -> STILL REJECTED for SC!
  locInput.value = 'Criciúma, PR'
  const wrongStateNativeOk = { ...h.api.inspectLocationDetails(['Localização'], targetSC, true) }
  assert.equal(wrongStateNativeOk.nativeValid, 2)
  assert.equal(
    wrongStateNativeOk.ok,
    false,
    'Criciúma, PR accepted by form MUST be rejected for Criciúma - SC',
  )

  // 4D: Target "Criciúma - PR" must NOT select "Criciúma — Cidade" (which is uniquely SC!) or PR address!
  const ul = new FakeElement('ul', { id: 'lb-pr', role: 'listbox', 'aria-busy': 'false' })
  ul.append(
    makeNestedLocationOption('Criciúma', 'Cidade').li,
    makeNestedLocationOption('Criciúma, PR', 'Criciúma, PR · 1.227 número').li,
  )
  main.append(ul)
  const evalPR = h.api.evaluateLocationSuggestions(ul, h.api.locationTarget('Criciúma - PR'), {
    queryCarriesState: false,
  })
  assert.equal(
    evalPR.matched.length,
    0,
    'Must reject SC-unique city and PR address when target is Criciúma - PR',
  )
  console.log(
    '✓ Cenário 4: Cidade digitada sem seleção e "Criciúma, PR" aceita pelo formulário são rejeitadas pela validação geográfica independente.',
  )
}

// ---------------------------------------------------------------------------
// 5. Ambiguous locations (homonymous city "Cascavel" without UF + duplicate city options)
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const ul = new FakeElement('ul', { id: 'lb-amb', role: 'listbox', 'aria-busy': 'false' })
  ul.append(makeNestedLocationOption('Cascavel', 'Cidade').li)
  const targetCascavelPR = h.api.locationTarget('Cascavel - PR')

  // Unqualified query "Cascavel" -> homonymous city without visible UF MUST be rejected!
  const unqualified = h.api.evaluateLocationSuggestions(ul, targetCascavelPR, {
    queryCarriesState: false,
  })
  assert.equal(unqualified.matched.length, 0)
  assert.equal(unqualified.rejectReason, 'ambiguous_city_without_uf')

  // State-qualified query "Cascavel, Paraná" is NOT proof: the selected option itself shows no
  // UF and Cascavel exists in PR and CE (IBGE). A UF typed in the query never substitutes the
  // UF of the option Facebook actually selects (homonym hardening, selectors 2026.12.5).
  const qualified = h.api.evaluateLocationSuggestions(ul, targetCascavelPR, {
    queryCarriesState: true,
  })
  assert.equal(qualified.matched.length, 0)
  assert.equal(qualified.rejectReason, 'ambiguous_city_without_uf')

  // Two "Cidade" options with same name -> never selected, even with a state-qualified query.
  ul.append(makeNestedLocationOption('Cascavel', 'Cidade').li)
  const dupCities = h.api.evaluateLocationSuggestions(ul, targetCascavelPR, {
    queryCarriesState: true,
  })
  assert.equal(dupCities.matched.length, 0)
  console.log(
    '✓ Cenário 5: Localidades ambíguas (homônimos sem UF e cidades duplicadas) bloqueadas com segurança.',
  )
}

// ---------------------------------------------------------------------------
// 6. Proof invalidation when location is altered after positive validation
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const okSpan = new FakeElement(
    'span',
    { id: 'ok-edit' },
    { text: 'A entrada Localização é válida.' },
  )
  const ul = new FakeElement(
    'ul',
    { id: 'lb-edit', role: 'listbox', 'aria-busy': 'false', hidden: '' },
    { display: 'none' },
  )
  const locInput = new FakeElement(
    'input',
    {
      type: 'text',
      role: 'combobox',
      'aria-label': 'Localização',
      'aria-controls': 'lb-edit',
      'aria-expanded': 'false',
    },
    {
      value: '',
      doc: h.document,
      onInput: (el) => {
        if (el.value === 'Criciúma' && ul.children.length === 0) {
          el.setAttribute('aria-expanded', 'true')
          ul.removeAttribute('hidden')
          ul.style.display = 'block'
          ul.append(
            makeNestedLocationOption('Criciúma', 'Cidade', () => {
              el.value = 'Criciúma'
              el.setAttribute('aria-expanded', 'false')
              el.setAttribute('aria-describedby', 'ok-edit')
              ul.setAttribute('hidden', '')
              ul.style.display = 'none'
            }).li,
          )
        }
      },
    },
  )
  main.append(locInput, okSpan, ul)
  h.body.append(main)

  const target = h.api.locationTarget('Criciúma - SC')
  const proof = {}
  assert.equal(await h.api.selectLocation(['Localização'], target, proof), true)
  assert.equal(h.api.locationConfirmed(['Localização'], target, proof), true)

  // Now simulate external edit AFTER validation (even keeping text "Criciúma"!)
  locInput.dispatchEvent({ type: 'input' })
  assert.equal(
    proof.verified,
    false,
    'External edit must immediately invalidate previous locationProof',
  )
  assert.equal(proof.invalidatedByEdit, true)
  assert.equal(h.api.locationConfirmed(['Localização'], target, proof), false)
  console.log(
    '✓ Cenário 6: Alteração posterior da localização invalida imediatamente a evidência anterior.',
  )
}

// ---------------------------------------------------------------------------
// 7. <label role="combobox">, empty label false-positive rejection,
//    duplicate "Gasolina", "Transmissão manual" / "Transmissão automática" & aria-selected="true"
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })

  // 7A: Empty Fabricante <label role="combobox"> showing only its own label "Fabricante"
  const emptyMake = new FakeElement(
    'label',
    { role: 'combobox', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' },
    { rect: { left: 16, top: 100, width: 300, height: 36 } },
  )
  emptyMake.append(new FakeElement('span', {}, { text: 'Fabricante' }))
  main.append(emptyMake)
  h.body.append(main)

  const obsEmpty = h.api.observeControl(emptyMake, ['fabricante', 'marca'])
  assert.equal(obsEmpty.found, true)
  assert.equal(
    obsEmpty.hasValue,
    false,
    'Empty <label role="combobox"> showing own label must be detected as empty',
  )
  assert.equal(
    obsEmpty.matches('Fabricante'),
    false,
    'Own label text must NEVER cause a false positive',
  )

  // 7B: Duplicate "Gasolina" options in Combustível <label role="combobox">
  const lbFuel = new FakeElement(
    'div',
    { id: 'lb-fuel-dup', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const fuelValSpan = new FakeElement('span', {}, { text: '' })
  const fuelCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-fuel-dup',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        lbFuel.removeAttribute('hidden')
        lbFuel.style.display = 'block'
      },
    },
  )
  fuelCombo.append(new FakeElement('span', {}, { text: 'Combustível' }), fuelValSpan)
  for (let i = 0; i < 2; i++) {
    const opt = new FakeElement(
      'div',
      { role: 'option', 'aria-selected': 'false' },
      {
        text: 'Gasolina',
        onClick: (self) => {
          self.setAttribute('aria-selected', 'true')
          fuelValSpan.textContent = 'Gasolina'
          fuelCombo.setAttribute('aria-expanded', 'false')
          lbFuel.setAttribute('hidden', '')
          lbFuel.style.display = 'none'
        },
      },
    )
    lbFuel.append(opt)
  }
  main.append(fuelCombo, lbFuel)

  let dupTelemetry = null
  const fuelOk = await h.api.selectCustom(['combustivel'], 'Gasolina', {
    onDuplicate: (info) => {
      dupTelemetry = info
    },
  })
  assert.equal(fuelOk, true)
  assert.equal(dupTelemetry?.duplicateOptionCount, 2)
  assert.equal(dupTelemetry?.matched, 1)

  // 7C: Ambiguous DIFFERENT fuzzy options MUST fail closed (never guess first option)
  const lbAmb = new FakeElement(
    'div',
    { id: 'lb-amb-combo', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const ambCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-amb-combo',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        lbAmb.removeAttribute('hidden')
        lbAmb.style.display = 'block'
      },
    },
  )
  ambCombo.append(new FakeElement('span', {}, { text: 'Estilo da carroceria' }))
  let ambClicks = 0
  lbAmb.append(
    new FakeElement(
      'div',
      { role: 'option' },
      { text: 'SUV compacto', onClick: () => ambClicks++ },
    ),
    new FakeElement('div', { role: 'option' }, { text: 'SUV cupê', onClick: () => ambClicks++ }),
  )
  main.append(ambCombo, lbAmb)
  assert.equal(await h.api.selectCustom(['estilo da carroceria'], 'SUV'), false)
  assert.equal(ambClicks, 0, 'Conflicting fuzzy options must NEVER auto-pick the first item')

  // 7D: Real Câmbio <label role="combobox"> with "Transmissão manual" and "Transmissão automática"
  const lbTrans = new FakeElement(
    'div',
    { id: 'lb-trans-real', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const transValSpan = new FakeElement('span', {}, { text: '' })
  const transCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-trans-real',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        lbTrans.removeAttribute('hidden')
        lbTrans.style.display = 'block'
      },
    },
  )
  transCombo.append(new FakeElement('span', {}, { text: 'Câmbio' }), transValSpan)
  for (const label of ['Transmissão manual', 'Transmissão automática']) {
    const li = new FakeElement('li', { role: 'option', 'aria-selected': 'false' })
    const inner = new FakeElement(
      'div',
      { role: 'option', 'aria-selected': 'false' },
      {
        text: label,
        onClick: (self) => {
          self.setAttribute('aria-selected', 'true')
          li.setAttribute('aria-selected', 'true')
          transValSpan.textContent = label
          transCombo.setAttribute('aria-expanded', 'false')
          lbTrans.setAttribute('hidden', '')
          lbTrans.style.display = 'none'
        },
      },
    )
    li.append(inner)
    lbTrans.append(li)
  }
  main.append(transCombo, lbTrans)

  assert.equal(h.api.findTransmissionControl(), transCombo)
  assert.equal(
    await h.api.selectCustom(['cambio'], 'Automático', { strictTransmission: true }),
    true,
  )
  assert.equal(h.api.transmissionObservation(transCombo), 'automatic')
  console.log(
    '✓ Cenário 7: <label role="combobox">, falso positivo de rótulo vazio, Gasolina duplicada, ambiguidade e Transmissão automática/manual validados.',
  )
}

// ---------------------------------------------------------------------------
// 8. Selected files in <input type="file"> MUST NOT be treated as accepted photos
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const counter = new FakeElement('div', {}, { text: 'Fotos · 0/20' })
  const wrap = new FakeElement('label', {}, { text: 'Upload de fotos' })
  const fileInput = new FakeElement(
    'input',
    { type: 'file', accept: 'image/*' },
    { multiple: true },
  )
  // Simulate Facebook accepting file selection in input.files WITHOUT incrementing "Fotos · 0/20"!
  wrap.append(fileInput)
  main.append(counter, wrap)
  h.body.append(main)

  const traceEvents = []
  const accepted = await h.api.uploadImages(
    [{ url: 'http://127.0.0.1:3333/photo-stuck.jpg', name: 'stuck.jpg' }],
    (code, details) => traceEvents.push({ code, ...details }),
  )
  assert.equal(fileInput.files.length, 1, 'File was selected in <input type="file">')
  assert.equal(accepted, 0, 'Selected files without accepted photo counter MUST return 0')
  assert.ok(
    traceEvents.some(
      (e) => e.code === 'photo_accept_timeout' && e.count === 0 && e.selectedCount === 1,
    ),
    'Diagnostics must differentiate selectedCount=1 from accepted count=0',
  )
  console.log(
    '✓ Cenário 8: Arquivos selecionados no INPUT diferenciados de fotografias efetivamente aceitas pelo Facebook.',
  )
}

// ---------------------------------------------------------------------------
// 9 & 10. Full real-DOM form simulation:
//   - Case A: Empty Descrição with ENABLED Avançar MUST block Avançar (0 clicks) & Postar (0 clicks)!
//   - Case B: Tipo de veículo switches Fabricante from combobox -> INPUT, clears Fabricante & Modelo,
//             duplicate "Gasolina", "Transmissão automática", nested "Criciúma — Cidade" + positive
//             validation -> recovers and completes full autonomous mode ('full') preserving all fields!
// ---------------------------------------------------------------------------
function buildRealMarketplaceFlow(
  h,
  { rejectDescription = false, switchMakeToInputAfterType = true, onStage2 = null } = {},
) {
  h.body.children = []
  let photoAcceptedCount = 0
  let typeSelections = 0
  const main = new FakeElement('main', { role: 'main' })
  const h1 = new FakeElement('h1', {}, { text: 'Veículo à venda' })
  const photoCounter = new FakeElement('div', {}, { text: 'Fotos · 0/20' })
  const photoWrap = new FakeElement('label', {}, { text: 'Upload de fotos' })
  const fileInput = new FakeElement(
    'input',
    { type: 'file', accept: 'image/*' },
    {
      multiple: true,
      onChange: () => {
        photoAcceptedCount++
        photoCounter.textContent = `Fotos · ${photoAcceptedCount}/20`
      },
    },
  )
  photoWrap.append(fileInput)
  const form = new FakeElement('form', { id: 'real-form' })

  const state = {
    mileageVal: '',
    locationValid: false,
    makeInputEl: null,
    modelInputEl: null,
    advanceBtn: null,
  }

  const refreshAdvance = () => {
    // Exact production evidence: empty Quilometragem blocks Avançar, empty Descrição does NOT!
    const enabled = Boolean(state.mileageVal && state.locationValid)
    state.advanceBtn.setAttribute('aria-disabled', enabled ? 'false' : 'true')
    state.advanceBtn.setAttribute('tabindex', enabled ? '0' : '-1')
  }

  const createLabelCombo = (id, labelText, optionLabels, onPick = null) => {
    const lb = new FakeElement('div', { id, role: 'listbox', hidden: '' }, { display: 'none' })
    const valSpan = new FakeElement('span', {}, { text: '' })
    const combo = new FakeElement(
      'label',
      {
        role: 'combobox',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
        'aria-controls': id,
      },
      {
        onClick: (self) => {
          self.setAttribute('aria-expanded', 'true')
          lb.removeAttribute('hidden')
          lb.style.display = 'block'
        },
      },
    )
    combo.append(new FakeElement('span', {}, { text: labelText }), valSpan)
    for (const optText of optionLabels) {
      const opt = new FakeElement(
        'div',
        { role: 'option', 'aria-selected': 'false' },
        {
          text: optText,
          onClick: (self) => {
            for (const c of lb.children) c.setAttribute('aria-selected', 'false')
            self.setAttribute('aria-selected', 'true')
            valSpan.textContent = optText
            combo.setAttribute('aria-expanded', 'false')
            lb.setAttribute('hidden', '')
            lb.style.display = 'none'
            onPick?.(optText)
          },
        },
      )
      lb.append(opt)
    }
    return { combo, lb, valSpan }
  }

  const makeSlot = new FakeElement('div', { id: 'make-slot' })
  const makeInitialCombo = createLabelCombo('lb-make-init', 'Fabricante', ['Toyota', 'Honda'])
  makeSlot.append(makeInitialCombo.combo, makeInitialCombo.lb)

  const modelLabel = new FakeElement('label', {})
  modelLabel.append(new FakeElement('span', {}, { text: 'Modelo' }))
  const modelInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  modelLabel.append(modelInput)
  state.modelInputEl = modelInput

  const typeCombo = createLabelCombo(
    'lb-vtype',
    'Tipo de veículo',
    ['Carro/picape', 'Motocicleta'],
    () => {
      typeSelections++
      if (switchMakeToInputAfterType) {
        // Dynamic structure mutation: Fabricante changes from <label role="combobox"> to <input type="text">
        // and clears Fabricante + Modelo!
        makeSlot.children = []
        const makeLbl = new FakeElement('label', {})
        makeLbl.append(new FakeElement('span', {}, { text: 'Fabricante' }))
        const makeInp = new FakeElement('input', { type: 'text' }, { doc: h.document })
        makeLbl.append(makeInp)
        makeSlot.append(makeLbl)
        state.makeInputEl = makeInp
        modelInput.value = ''
      }
    },
  )

  const yearCombo = createLabelCombo('lb-year', 'Ano', ['2024', '2023'])

  const mileageLabel = new FakeElement('label', {})
  mileageLabel.append(new FakeElement('span', {}, { text: 'Quilometragem' }))
  const mileageInput = new FakeElement(
    'input',
    { type: 'text' },
    {
      doc: h.document,
      onInput: (el) => {
        state.mileageVal = el.value
        refreshAdvance()
      },
    },
  )
  mileageLabel.append(mileageInput)

  const priceLabel = new FakeElement('label', {})
  priceLabel.append(new FakeElement('span', {}, { text: 'Preço' }))
  const priceInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  priceLabel.append(priceInput)

  const transCombo = createLabelCombo('lb-trans', 'Câmbio', [
    'Transmissão manual',
    'Transmissão automática',
  ])
  const fuelCombo = createLabelCombo('lb-fuel', 'Combustível', [
    'Gasolina',
    'Gasolina',
    'Flex',
    'Diesel',
  ])
  const bodyCombo = createLabelCombo('lb-body', 'Estilo da carroceria', ['Sedã', 'SUV'])
  const condCombo = createLabelCombo('lb-cond', 'Condição do veículo', ['Excelente', 'Bom'])
  const extCombo = createLabelCombo('lb-ext', 'Cor externa', ['Prateado', 'Preto'])
  const intCombo = createLabelCombo('lb-int', 'Cor interna', ['Preto', 'Cinza'])

  const descLabel = new FakeElement('label', {})
  descLabel.append(new FakeElement('span', {}, { text: 'Descrição' }))
  const descArea = new FakeElement(
    'textarea',
    {},
    {
      doc: h.document,
      onInput: (el) => {
        if (rejectDescription) el.value = ''
      },
    },
  )
  descLabel.append(descArea)

  const locErr = new FakeElement(
    'span',
    { id: 'real-loc-err', hidden: '' },
    { display: 'none', text: 'Insira uma localização válida.' },
  )
  const locOk = new FakeElement(
    'span',
    { id: 'real-loc-ok', hidden: '' },
    { display: 'none', text: 'A entrada Localização é válida.' },
  )
  const locUl = new FakeElement(
    'ul',
    {
      id: 'real-loc-ul',
      role: 'listbox',
      'aria-busy': 'false',
      'aria-label': '3 pesquisas sugeridas',
      hidden: '',
    },
    { display: 'none' },
  )
  const locInput = new FakeElement(
    'input',
    {
      type: 'text',
      role: 'combobox',
      'aria-label': 'Localização',
      'aria-autocomplete': 'list',
      autocomplete: 'off',
      'aria-expanded': 'false',
      'aria-controls': 'real-loc-ul',
    },
    {
      value: 'Criciúma',
      doc: h.document,
      onInput: (el) => {
        const val = el.value.trim()
        state.locationValid = false
        refreshAdvance()
        el.setAttribute('aria-invalid', 'true')
        el.setAttribute('aria-describedby', 'real-loc-err')
        locErr.removeAttribute('hidden')
        locErr.style.display = 'block'
        locOk.setAttribute('hidden', '')
        locOk.style.display = 'none'
        if (val === 'Criciúma, SC') {
          el.setAttribute('aria-expanded', 'false')
          locUl.setAttribute('hidden', '')
          locUl.style.display = 'none'
          locUl.children = []
          return
        }
        if (val === 'Criciúma') {
          el.setAttribute('aria-expanded', 'true')
          locUl.removeAttribute('hidden')
          locUl.style.display = 'block'
          locUl.children = []
          const entries = [
            ['Criciuma, ES', 'Criciuma, ES · 4.969 número'],
            ['Criciúma, PR', 'Criciúma, PR · 1.227 número'],
            ['Criciúma', 'Cidade'],
          ]
          for (const [t, s] of entries) {
            const { li } = makeNestedLocationOption(t, s, (picked) => {
              el.value = picked
              el.setAttribute('aria-expanded', 'false')
              el.removeAttribute('aria-invalid')
              el.setAttribute('aria-describedby', 'real-loc-ok')
              locErr.setAttribute('hidden', '')
              locErr.style.display = 'none'
              locOk.removeAttribute('hidden')
              locOk.style.display = 'block'
              locUl.setAttribute('hidden', '')
              locUl.style.display = 'none'
              state.locationValid = true
              refreshAdvance()
            })
            locUl.append(li)
          }
        }
      },
    },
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
      rect: { left: 20, top: 760, width: 300, height: 38 },
      onClick: () => {
        if (advanceBtn.getAttribute('aria-disabled') === 'true') return
        onStage2?.()
      },
    },
  )
  state.advanceBtn = advanceBtn

  form.append(
    typeCombo.combo,
    typeCombo.lb,
    yearCombo.combo,
    yearCombo.lb,
    makeSlot,
    modelLabel,
    mileageLabel,
    priceLabel,
    transCombo.combo,
    transCombo.lb,
    fuelCombo.combo,
    fuelCombo.lb,
    bodyCombo.combo,
    bodyCombo.lb,
    condCombo.combo,
    condCombo.lb,
    extCombo.combo,
    extCombo.lb,
    intCombo.combo,
    intCombo.lb,
    descLabel,
    locInput,
    locErr,
    locOk,
    locUl,
    advanceBtn,
  )
  main.append(h1, photoCounter, photoWrap, form)
  h.body.append(main)
  return {
    state,
    mileageInput,
    priceInput,
    modelInput,
    locInput,
    getTypeSelections: () => typeSelections,
  }
}

const fullRealTask = (jobId) => ({
  jobId,
  document: '/marketplace/create/vehicle',
  documentId: `real-doc-${jobId}`,
  vehicle: {
    vehicleType: 'Carro/picape',
    year: 2024,
    make: 'Toyota',
    model: 'Corolla XEi 2.0',
    km: 42000,
    price: 124900,
    transmission: 'Automático',
    fuelType: 'Gasolina',
    bodyType: 'Sedã',
    condition: 'Excelente',
    exteriorColor: 'Prateado',
    interiorColor: 'Preto',
    description: 'Revisado em concessionária, único dono.',
    location: 'Criciúma - SC',
    images: [{ url: 'http://127.0.0.1:3333/real-photo.jpg', name: 'carro.jpg' }],
  },
  automation: {
    autoAdvance: true,
    fillGroups: false,
    autoPublish: true,
  },
})

// Case A: Empty Descrição does NOT disable Avançar, yet AutoFlow MUST block Avançar & Postar!
{
  const h = createRealDomHarness()
  const flow = buildRealMarketplaceFlow(h, { rejectDescription: true })
  await h.api.fill(fullRealTask(801))

  const res = h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(res)
  assert.equal(
    flow.state.advanceBtn.getAttribute('aria-disabled'),
    'false',
    'FB keeps Avançar enabled with empty Descrição',
  )
  assert.equal(
    flow.state.advanceBtn.clicks,
    0,
    'AutoFlow MUST NOT click Avançar when Descrição is empty',
  )
  assert.equal(res.report.advanced, false)
  assert.equal(res.report.published, false)
  assert.ok(res.report.missing.includes('Descrição'))
  assert.ok(res.report.diagnostics.some((d) => d.code === 'field_preflight_blocked'))
  console.log(
    '✓ Cenário 9: Botão Avançar habilitado com Descrição vazia NÃO autoriza avanço (field_preflight_blocked, 0 cliques).',
  )
}

// Case B: Full real-DOM autonomous flow (dynamic Fabricante combobox->INPUT, duplicate Gasolina,
// Transmissão automática, nested Criciúma—Cidade with positive validation, Stage 2 -> Postar)
{
  const h = createRealDomHarness()
  let publishBtn = null
  const flow = buildRealMarketplaceFlow(h, {
    rejectDescription: false,
    switchMakeToInputAfterType: true,
    onStage2: () => {
      h.location.setUrl('https://www.facebook.com/marketplace/create/vehicle?step=audience')
      h.document.title = 'Marketplace — Anunciar em mais locais | Facebook'
      h.body.children = []
      const main2 = new FakeElement('main', { role: 'main' })
      main2.append(new FakeElement('h1', {}, { text: 'Anunciar em mais locais' }))
      publishBtn = new FakeElement(
        'div',
        {
          id: 'btn-publish',
          role: 'button',
          'aria-label': 'Postar',
          'aria-disabled': 'false',
          tabindex: '0',
        },
        {
          text: 'Postar',
          rect: { left: 20, top: 760, width: 200, height: 38 },
          onClick: () => {
            h.location.setUrl('https://www.facebook.com/marketplace/item/2026120299/')
            main2.append(
              new FakeElement(
                'h1',
                {},
                { text: '2024 Toyota Corolla XEi 2.0 R$ 124.900 42.000 km Ativo' },
              ),
            )
          },
        },
      )
      main2.append(publishBtn)
      h.body.append(main2)
    },
  })

  await h.api.fill(fullRealTask(802))

  const res = h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(res)
  const report = res.report
  assert.equal(
    report.filledCount,
    15,
    `Expected 15/15 fields, missing: ${report.missing.join(', ')}`,
  )
  assert.deepEqual([...report.missing], [])
  assert.equal(
    flow.state.makeInputEl?.value,
    'Toyota',
    'Fabricante switched to INPUT and preserved',
  )
  assert.equal(flow.modelInput.value, 'Corolla XEi 2.0', 'Modelo preserved after Tipo de veículo')
  assert.equal(flow.mileageInput.value, '42000', 'Quilometragem preserved')
  assert.equal(flow.priceInput.value, '124900', 'Preço preserved')
  assert.equal(flow.locInput.value, 'Criciúma', 'Localização Criciúma—Cidade confirmed')
  assert.equal(flow.getTypeSelections(), 1, 'Tipo de veículo must not be needlessly re-selected')
  assert.equal(report.advanced, true)
  assert.equal(report.published, true)
  assert.equal(publishBtn.clicks, 1)
  assert.ok(
    report.diagnostics.some(
      (d) =>
        d.code === 'location_suggestions_inspected' &&
        d.suggestionCount === 3 &&
        d.cityOptionCount === 1 &&
        d.addressOptionCount === 2 &&
        d.locationGeoKind === 3 &&
        d.locationNativeValid === 2,
    ),
    'Must record structured real-DOM location inspection diagnostics',
  )
  assert.ok(
    report.diagnostics.some(
      (d) =>
        d.code === 'duplicate_option_resolved' && d.duplicateOptionCount === 2 && d.matched === 1,
    ),
    'Must record duplicate Gasolina resolution diagnostics',
  )
  console.log(
    '✓ Cenário 10: Fluxo completo em modo Full com DOM real (Fabricante combobox->INPUT, Gasolina duplicada, Transmissão automática, Criciúma—Cidade, Etapa 2 e Postar).',
  )
}

// ---------------------------------------------------------------------------
// 11. Explicit 3-layer observeControl (identity, observed, validity) &
//     all 6 false-positive rejection classes
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const makeLabels = ['fabricante', 'marca', 'make']

  // 1) label_only (even when a hidden child carries the expected value!)
  const labelOnly = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'false' })
  labelOnly.append(
    new FakeElement('span', {}, { text: 'Fabricante' }),
    new FakeElement('span', { hidden: '' }, { display: 'none', text: 'Honda' }),
  )
  // 2) placeholder_only ("Fabricante\nSelecione")
  const placeholderOnly = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'false' })
  placeholderOnly.append(
    new FakeElement('span', {}, { text: 'Fabricante' }),
    new FakeElement('span', {}, { text: 'Selecione' }),
  )
  // 3) still_expanded (aria-expanded="true")
  const stillExpanded = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'true' })
  stillExpanded.append(
    new FakeElement('span', {}, { text: 'Fabricante' }),
    new FakeElement('span', {}, { text: 'Honda' }),
  )
  // 4) embedded_options (visible role="listbox" / role="option" inside trigger)
  const embeddedOpts = new FakeElement('div', { role: 'combobox', 'aria-expanded': 'false' })
  const embeddedList = new FakeElement('div', { role: 'listbox' })
  embeddedList.append(new FakeElement('div', { role: 'option' }, { text: 'Honda' }))
  embeddedOpts.append(new FakeElement('span', {}, { text: 'Honda' }), embeddedList)
  // 5) hidden_text_only (empty innerText, non-empty hidden textContent)
  const hiddenOnly = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'false' })
  hiddenOnly.append(new FakeElement('span', { hidden: '' }, { display: 'none', text: 'Honda' }))
  // 6) invalid_control (aria-invalid="true" even when text matches)
  const invalidCtrl = new FakeElement('label', {
    role: 'combobox',
    'aria-expanded': 'false',
    'aria-invalid': 'true',
  })
  invalidCtrl.append(
    new FakeElement('span', {}, { text: 'Fabricante' }),
    new FakeElement('span', {}, { text: 'Honda' }),
  )
  // Valid committed combobox
  const validCtrl = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'false' })
  validCtrl.append(
    new FakeElement('span', {}, { text: 'Fabricante' }),
    new FakeElement('span', {}, { text: 'Honda' }),
  )

  main.append(
    labelOnly,
    placeholderOnly,
    stillExpanded,
    embeddedOpts,
    hiddenOnly,
    invalidCtrl,
    validCtrl,
  )
  h.body.append(main)

  const cases = [
    [labelOnly, 'label_only', 1, 'label_combobox'],
    [placeholderOnly, 'placeholder_only', 2, 'label_combobox'],
    [stillExpanded, 'still_expanded', 3, 'label_combobox'],
    [embeddedOpts, 'embedded_options', 4, 'custom_combobox'],
    [hiddenOnly, 'hidden_text_only', 5, 'label_combobox'],
    [invalidCtrl, 'invalid_control', 6, 'label_combobox'],
  ]
  for (const [el, reason, code, expectedKind] of cases) {
    const obs = h.api.observeControl(el, makeLabels)
    assert.equal(obs.identity.controlKind, expectedKind, `${reason} controlKind`)
    assert.equal(obs.matches('Honda'), false, `${reason} MUST NEVER match`)
    assert.equal(obs.falsePositiveReason, reason, `Expected falsePositiveReason=${reason}`)
    assert.equal(obs.falsePositiveCode, code, `Expected falsePositiveCode=${code}`)
    assert.equal(obs.validity.valid, false, `${reason} validity.valid must be false`)
    assert.equal(obs.validity.falsePositiveCode, code)
  }

  const good = h.api.observeControl(validCtrl, makeLabels)
  assert.equal(good.identity.controlKind, 'label_combobox')
  assert.equal(good.observed.hasValue, true)
  assert.equal(good.validity.valid, true)
  assert.equal(good.falsePositiveCode, 0)
  assert.equal(good.matches('Honda'), true)
  console.log(
    '✓ Cenário 11: Separação em 3 camadas (identity/observed/validity) e bloqueio das 6 classes de falso positivo.',
  )
}

// ---------------------------------------------------------------------------
// 12. Duplicate identical "Gasolina" options: Option #1 closes menu without
//     committing -> selectCustom re-opens listbox and selects Option #2 cleanly
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  let openCount = 0
  let opt1Clicks = 0
  let opt2Clicks = 0
  const fuelValSpan = new FakeElement('span', {}, { text: '' })
  const fuelLbId = '_r_dup_reopen_fuel_'
  const fuelCombo = new FakeElement('label', {
    role: 'combobox',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': fuelLbId,
  })
  fuelCombo.append(new FakeElement('span', {}, { text: 'Combustível' }), fuelValSpan)

  let currentListbox = null
  const mountFreshListbox = () => {
    if (currentListbox) currentListbox.remove()
    const lb = new FakeElement('div', { id: fuelLbId, role: 'listbox', 'aria-busy': 'false' })
    const g1 = new FakeElement(
      'div',
      { role: 'option', 'aria-selected': 'false' },
      {
        text: 'Gasolina',
        onClick: () => {
          opt1Clicks++
          // Option #1 closes and unmounts the listbox WITHOUT committing!
          fuelCombo.setAttribute('aria-expanded', 'false')
          lb.remove()
          currentListbox = null
        },
      },
    )
    const g2 = new FakeElement(
      'div',
      { role: 'option', 'aria-selected': 'false' },
      {
        text: 'Gasolina',
        onClick: () => {
          opt2Clicks++
          g2.setAttribute('aria-selected', 'true')
          fuelValSpan.textContent = 'Gasolina'
          fuelCombo.setAttribute('aria-expanded', 'false')
          lb.remove()
          currentListbox = null
        },
      },
    )
    lb.append(g1, g2)
    currentListbox = lb
    main.append(lb)
  }

  fuelCombo.onClick = () => {
    openCount++
    fuelCombo.setAttribute('aria-expanded', 'true')
    mountFreshListbox()
  }
  main.append(fuelCombo)
  h.body.append(main)

  const dupEvents = []
  const ok = await h.api.selectCustom(['combustivel', 'fuel'], 'Gasolina', {
    onDuplicate: (info) => dupEvents.push({ ...info }),
  })
  assert.equal(
    ok,
    true,
    'selectCustom must recover by re-opening and selecting duplicate Option #2',
  )
  assert.equal(openCount, 2, 'Must open initially and re-open once after Option #1 closed menu')
  assert.equal(opt1Clicks, 1)
  assert.equal(opt2Clicks, 1)
  assert.equal(fuelValSpan.textContent, 'Gasolina')
  assert.deepEqual(dupEvents, [{ duplicateOptionCount: 2, matched: 1 }])

  // Bounded failure when BOTH identical options refuse to commit (max 2 clicks, never infinite loop)
  const hFail = createRealDomHarness()
  const mainFail = new FakeElement('main', { role: 'main' })
  let failOpens = 0
  let failOptClicks = 0
  const failLbId = '_r_dup_fail_fuel_'
  const failCombo = new FakeElement('label', {
    role: 'combobox',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': failLbId,
  })
  failCombo.append(new FakeElement('span', {}, { text: 'Combustível' }))
  let failLb = null
  failCombo.onClick = () => {
    failOpens++
    failCombo.setAttribute('aria-expanded', 'true')
    if (failLb) failLb.remove()
    failLb = new FakeElement('div', { id: failLbId, role: 'listbox', 'aria-busy': 'false' })
    for (let i = 0; i < 2; i++) {
      failLb.append(
        new FakeElement(
          'div',
          { role: 'option' },
          {
            text: 'Gasolina',
            onClick: () => {
              failOptClicks++
              failCombo.setAttribute('aria-expanded', 'false')
              failLb.remove()
              failLb = null
            },
          },
        ),
      )
    }
    mainFail.append(failLb)
  }
  mainFail.append(failCombo)
  hFail.body.append(mainFail)
  const failEvents = []
  const failOk = await hFail.api.selectCustom(['combustivel'], 'Gasolina', {
    onDuplicate: (info) => failEvents.push({ ...info }),
  })
  assert.equal(failOk, false)
  assert.equal(failOpens, 2)
  assert.equal(
    failOptClicks,
    2,
    'Must stay strictly bounded to 2 attempts when both duplicates fail',
  )
  assert.deepEqual(failEvents, [{ duplicateOptionCount: 2, matched: 0 }])
  console.log(
    '✓ Cenário 12: Duplicata idêntica (Gasolina) reabre listbox quando Opção #1 falha e limita tentativas ao máximo de 2.',
  )
}

// ---------------------------------------------------------------------------
// 13. <label role="combobox"><span>Câmbio</span><span>Selecione</span></label>
//     found by findTransmissionControl(), rejects placeholder, selects once
// ---------------------------------------------------------------------------
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const transValSpan = new FakeElement('span', {}, { text: 'Selecione' })
  const transLbId = '_r_trans_placeholder_'
  const transCombo = new FakeElement('label', {
    role: 'combobox',
    'aria-haspopup': 'listbox',
    'aria-expanded': 'false',
    'aria-controls': transLbId,
  })
  transCombo.append(new FakeElement('span', {}, { text: 'Câmbio' }), transValSpan)
  const transLb = new FakeElement(
    'div',
    { id: transLbId, role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  for (const label of ['Transmissão manual', 'Transmissão automática']) {
    const opt = new FakeElement(
      'div',
      { role: 'option', 'aria-selected': 'false' },
      {
        text: label,
        onClick: () => {
          transValSpan.textContent = label
          opt.setAttribute('aria-selected', 'true')
          transCombo.setAttribute('aria-expanded', 'false')
          transLb.setAttribute('hidden', '')
          transLb.style.display = 'none'
        },
      },
    )
    transLb.append(opt)
  }
  transCombo.onClick = () => {
    transCombo.setAttribute('aria-expanded', 'true')
    transLb.removeAttribute('hidden')
    transLb.style.display = 'block'
  }
  main.append(transCombo, transLb)
  h.body.append(main)

  assert.equal(
    h.api.findTransmissionControl(),
    transCombo,
    '<label role="combobox"> with Selecione placeholder must be identified',
  )
  assert.equal(h.api.transmissionObservation(transCombo), '', 'Placeholder must not confirm câmbio')
  const beforeObs = h.api.observeControl(transCombo, ['cambio', 'transmissao'])
  assert.equal(beforeObs.falsePositiveReason, 'placeholder_only')
  assert.equal(beforeObs.falsePositiveCode, 2)

  assert.equal(
    await h.api.selectCustom(['cambio', 'transmissao'], 'Manual', { strictTransmission: true }),
    true,
  )
  assert.equal(h.api.transmissionObservation(transCombo), 'manual')
  const clicksAfterFirst = transCombo.clicks
  assert.equal(clicksAfterFirst, 1)
  // Second call MUST skip without re-clicking the already-valid combobox!
  assert.equal(
    await h.api.selectCustom(['cambio', 'transmissao'], 'Manual', { strictTransmission: true }),
    true,
  )
  assert.equal(
    transCombo.clicks,
    clicksAfterFirst,
    'Already-selected Câmbio must not be re-clicked',
  )
  console.log(
    '✓ Cenário 13: <label role="combobox"> com placeholder Selecione reconhecido para Câmbio, confirmado e sem cliques repetidos.',
  )
}

// ---------------------------------------------------------------------------
// 14. Cascading dependent-field recovery after Tipo de veículo changes mid-flow
//     + inspectPhotoUploadState blocking Avançar when input.files > 0 & 0/20
// ---------------------------------------------------------------------------
{
  // Part A: Tipo de veículo fails initially (stays label-only -> field_false_positive_detected),
  // then succeeds in recovery Round 1 while clearing Fabricante (combobox->INPUT) & Modelo,
  // immediately revalidating and refilling ONLY cleared dependents without re-clicking untouched fields!
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  main.append(new FakeElement('h1', {}, { text: 'Veículo para venda' }))
  const photoCounter = new FakeElement('span', {}, { text: 'Fotos · 0/20' })
  const photoWrap = new FakeElement('div', {}, { text: 'Upload de fotos' })
  const fileInput = new FakeElement(
    'input',
    { type: 'file', accept: 'image/*' },
    {
      multiple: true,
      onChange: () => {
        photoCounter.textContent = 'Fotos · 1/20'
      },
    },
  )
  photoWrap.append(fileInput)
  const form = new FakeElement('form')

  const mkSimpleCombo = (id, labelText, opts, onPick = null) => {
    const valSpan = new FakeElement('span', {}, { text: '' })
    const lbId = `_r_casc_${id}`
    const combo = new FakeElement('label', {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': lbId,
    })
    combo.append(new FakeElement('span', {}, { text: labelText }), valSpan)
    const lb = new FakeElement(
      'div',
      { id: lbId, role: 'listbox', hidden: '' },
      { display: 'none' },
    )
    for (const optLabel of opts) {
      const opt = new FakeElement(
        'div',
        { role: 'option', 'aria-selected': 'false' },
        {
          text: optLabel,
          onClick: () => {
            const allow = onPick ? onPick(optLabel) : true
            if (allow !== false) {
              valSpan.textContent = optLabel
              opt.setAttribute('aria-selected', 'true')
            }
            combo.setAttribute('aria-expanded', 'false')
            lb.setAttribute('hidden', '')
            lb.style.display = 'none'
          },
        },
      )
      lb.append(opt)
    }
    combo.onClick = () => {
      combo.setAttribute('aria-expanded', 'true')
      lb.removeAttribute('hidden')
      lb.style.display = 'block'
    }
    return { combo, lb, valSpan }
  }

  let typeAttempt = 0
  const makeSlot = new FakeElement('div')
  const initialMakeCombo = mkSimpleCombo('make', 'Fabricante', ['Toyota', 'Honda'])
  makeSlot.append(initialMakeCombo.combo, initialMakeCombo.lb)
  let switchedMakeInput = null
  const modelInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  const modelLabel = new FakeElement('label')
  modelLabel.append(new FakeElement('span', {}, { text: 'Modelo' }), modelInput)
  const mileageInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  const mileageLabel = new FakeElement('label')
  mileageLabel.append(new FakeElement('span', {}, { text: 'Quilometragem' }), mileageInput)
  const priceInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  const priceLabel = new FakeElement('label')
  priceLabel.append(new FakeElement('span', {}, { text: 'Preço' }), priceInput)
  const descInput = new FakeElement('textarea', {}, { doc: h.document })
  const descLabel = new FakeElement('label')
  descLabel.append(new FakeElement('span', {}, { text: 'Descrição' }), descInput)

  const typeCombo = mkSimpleCombo('type', 'Tipo de veículo', ['Carro/picape', 'Moto'], () => {
    typeAttempt++
    if (typeAttempt <= 2) return false // Both attempts inside initial step() drop selection -> stays label-only!
    // Recovery Round 1 succeeds and triggers Facebook cascade: replaces Fabricante combobox with empty INPUT and clears Modelo!
    makeSlot.children = []
    switchedMakeInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
    const makeLbl = new FakeElement('label')
    makeLbl.append(new FakeElement('span', {}, { text: 'Fabricante' }), switchedMakeInput)
    makeSlot.append(makeLbl)
    modelInput.value = ''
    return true
  })
  const yearCombo = mkSimpleCombo('year', 'Ano', ['2024', '2023'])
  const transCombo = mkSimpleCombo('trans', 'Câmbio', [
    'Transmissão manual',
    'Transmissão automática',
  ])
  const fuelCombo = mkSimpleCombo('fuel', 'Combustível', ['Gasolina', 'Flex'])
  const bodyCombo = mkSimpleCombo('body', 'Carroceria', ['Sedã', 'Hatch'])
  const condCombo = mkSimpleCombo('cond', 'Condição do veículo', ['Excelente', 'Muito boa'])
  const extCombo = mkSimpleCombo('ext', 'Cor externa', ['Prateado', 'Preto'])
  const intCombo = mkSimpleCombo('int', 'Cor interna', ['Preto', 'Cinza'])

  const locListId = '_r_casc_loc_'
  const locOkId = '_r_casc_loc_ok_'
  const locOk = new FakeElement(
    'span',
    { id: locOkId, hidden: '' },
    { display: 'none', text: 'A entrada Localização é válida.' },
  )
  const locUl = new FakeElement(
    'ul',
    { id: locListId, role: 'listbox', 'aria-busy': 'false', hidden: '' },
    { display: 'none' },
  )
  const locInput = new FakeElement(
    'input',
    {
      type: 'text',
      role: 'combobox',
      'aria-label': 'Localização',
      'aria-autocomplete': 'list',
      'aria-expanded': 'false',
      'aria-controls': locListId,
    },
    {
      doc: h.document,
      onInput: (el) => {
        el.setAttribute('aria-expanded', 'true')
        locUl.removeAttribute('hidden')
        locUl.style.display = 'block'
        locUl.children = []
        const { li } = makeNestedLocationOption('Criciúma', 'Cidade', () => {
          el.value = 'Criciúma'
          el.setAttribute('aria-expanded', 'false')
          el.removeAttribute('aria-invalid')
          el.setAttribute('aria-describedby', locOkId)
          locOk.removeAttribute('hidden')
          locOk.style.display = 'block'
          locUl.setAttribute('hidden', '')
          locUl.style.display = 'none'
        })
        locUl.append(li)
      },
    },
  )

  form.append(
    typeCombo.combo,
    typeCombo.lb,
    yearCombo.combo,
    yearCombo.lb,
    makeSlot,
    modelLabel,
    mileageLabel,
    priceLabel,
    transCombo.combo,
    transCombo.lb,
    fuelCombo.combo,
    fuelCombo.lb,
    bodyCombo.combo,
    bodyCombo.lb,
    condCombo.combo,
    condCombo.lb,
    extCombo.combo,
    extCombo.lb,
    intCombo.combo,
    intCombo.lb,
    descLabel,
    locInput,
    locOk,
    locUl,
  )
  main.append(photoCounter, photoWrap, form)
  h.body.append(main)

  const cascadeTask = fullRealTask(803)
  cascadeTask.automation.autoAdvance = false
  cascadeTask.automation.autoPublish = false
  await h.api.fill(cascadeTask)

  const resA = h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(resA)
  assert.equal(
    resA.report.filledCount,
    15,
    `Cascade recovery must reach 15/15, missing: ${resA.report.missing.join(', ')}`,
  )
  assert.equal(switchedMakeInput?.value, 'Toyota', 'Recreated Fabricante INPUT must be filled')
  assert.equal(modelInput.value, 'Corolla XEi 2.0', 'Cleared Modelo must be refilled in same pass')
  assert.equal(yearCombo.combo.clicks, 1, 'Untouched valid Ano must NOT be re-clicked')
  assert.equal(transCombo.combo.clicks, 1, 'Untouched valid Câmbio must NOT be re-clicked')
  assert.equal(fuelCombo.combo.clicks, 1, 'Untouched valid Combustível must NOT be re-clicked')
  assert.ok(
    resA.report.diagnostics.some(
      (d) =>
        d.code === 'field_false_positive_detected' &&
        d.fieldCode === 1 &&
        d.falsePositiveCode === 1,
    ),
    'Initial label-only Tipo de veículo must emit field_false_positive_detected (fieldCode=1, falsePositiveCode=1)',
  )

  // Part B: inspectPhotoUploadState + live preflight blocking when Facebook drops accepted photos to 0/20
  // while input.files still has selected files and Avançar is enabled!
  const hPhoto = createRealDomHarness()
  const flowPhoto = buildRealMarketplaceFlow(hPhoto, { rejectDescription: false })
  // Override photo counter so upload initially accepts 1/20, then Facebook drops it to 0/20 before Avançar!
  const counterEl = hPhoto.body
    .querySelectorAll('div,span')
    .find((el) => /^Fotos\s*·\s*\d+\/20$/i.test(el.textContent.trim()))
  const fileEl = hPhoto.body.querySelector('input[type="file"]')
  assert.ok(counterEl && fileEl)
  const origOnChange = fileEl.onChange
  fileEl.onChange = (el) => {
    origOnChange?.(el)
    const droppedAt = hPhoto.getClock() + 650
    // Simulate Facebook silently reverting accepted counter back to 0/20 after initial accept while input.files remains populated!
    hPhoto.onTick((now) => {
      if (now >= droppedAt && counterEl.textContent === 'Fotos · 1/20') {
        counterEl.textContent = 'Fotos · 0/20'
      }
    })
  }
  await hPhoto.api.fill(fullRealTask(804))

  const photoState = { ...hPhoto.api.inspectPhotoUploadState(1) }
  assert.equal(photoState.inputFound, true)
  assert.equal(photoState.selectedFileCount, 1, 'File input still holds 1 selected file')
  assert.equal(photoState.acceptedPhotoCount, 0, 'Facebook accepted photo counter is 0/20')
  assert.equal(photoState.verified, false, 'Selected file without accepted photo MUST NOT verify')

  const resB = hPhoto.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')
  assert.ok(resB)
  assert.equal(
    flowPhoto.state.advanceBtn.clicks,
    0,
    'Avançar MUST be blocked with 0 clicks when accepted photo count dropped to 0/20',
  )
  assert.equal(resB.report.advanced, false)
  assert.ok(resB.report.missing.includes('Fotos'))
  assert.ok(
    resB.report.diagnostics.some(
      (d) =>
        d.code === 'field_false_positive_detected' &&
        d.fieldCode === 15 &&
        d.falsePositiveCode === 5,
    ),
    'Selected files with 0 accepted photos must emit field_false_positive_detected (fieldCode=15, falsePositiveCode=5)',
  )
  assert.ok(
    resB.report.diagnostics.some(
      (d) => d.code === 'field_preflight_blocked' && d.selectedCount === 1,
    ),
    'field_preflight_blocked must include selectedCount metadata',
  )
  console.log(
    '✓ Cenário 14: Recuperação em cascata após Tipo de veículo (sem cliques repetidos) e bloqueio ao vivo de fotos selecionadas vs aceitas (0/20).',
  )
}
