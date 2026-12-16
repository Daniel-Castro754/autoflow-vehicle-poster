// Synthetic Marketplace DOM harness shared by regression suites. Extracted from
// tests/marketplace-real-dom-validation.mjs (sanitized structures of the real form, no
// Facebook data). Runs extension/content.js in a VM with a deterministic clock.
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const selectorConfigSource = await readFile(
  new URL('../../extension/selector-config.js', import.meta.url),
  'utf8',
)
const geoCatalogSource = await readFile(
  new URL('../../extension/geo-catalog.js', import.meta.url),
  'utf8',
)
const contentSource = await readFile(new URL('../../extension/content.js', import.meta.url), 'utf8')

export class FakeInputElement {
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
export class FakeSelectElement {}
export class FakeTextAreaElement {
  get value() {
    return this._value ?? ''
  }
  set value(v) {
    this._value = String(v ?? '')
  }
}

export class FakeElement {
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

export function createRealDomHarness(
  initialUrl = 'https://www.facebook.com/marketplace/create/vehicle',
  { geoCatalog = true } = {},
) {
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
  if (geoCatalog) vm.runInNewContext(geoCatalogSource, context)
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
    selectExactDropdownOption,
    committedDropdownState,
    makeFormCandidates,
    modelContradictsMake,
    assessMakeModelCompatibility,
    duplicatesProvenEquivalent,
    inspectMarketplaceStage,
    marketplaceStage,
    advanceToGroups,
    classifyLocationSuggestion,
    locationInputMatches,
    groupTarget,
    groupCheckboxes,
    selectConfiguredGroups,
    collectAudienceGroupsMetadata,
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
export function makeNestedLocationOption(title, subtitle, onSelect = null) {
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
