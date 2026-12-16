;(function () {
  if (window.__autoflowLoaded) return
  window.__autoflowLoaded = true

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const randomDelay = (min, max) => sleep(min + Math.random() * (max - min))
  const EXECUTION_ENGINE_VERSION = '2026.12.4'
  const EVIDENCE_CONTRACT_VERSION = '2026.12.4'
  const buildInfo = globalThis.AUTOFLOW_EXTENSION_BUILD || null
  const selectorConfig = globalThis.AUTOFLOW_SELECTOR_CONFIG || {
    version: 'embedded',
    fallbackLocale: 'pt-BR',
    supportedLocales: ['pt-BR', 'en-US'],
    aliases: {},
    fields: {},
  }
  const MAX_MARKETPLACE_GROUPS = Number(selectorConfig.stages?.groups?.maxGroups) || 20
  function detectPageLocale() {
    const declared = String(
      document.documentElement?.lang || globalThis.navigator?.language || '',
    ).toLowerCase()
    if (declared.startsWith('es')) return 'es-ES'
    if (declared.startsWith('en')) return 'en-US'
    if (declared.startsWith('pt')) return 'pt-BR'
    const sample = String(document.body?.innerText || '')
      .slice(0, 6000)
      .toLowerCase()
    if (/\b(precio|ubicaci[oó]n|kilometraje|descripci[oó]n)\b/.test(sample)) return 'es-ES'
    if (/\b(price|location|mileage|description)\b/.test(sample)) return 'en-US'
    return selectorConfig.fallbackLocale || 'pt-BR'
  }
  const pageLocale = detectPageLocale()
  function fieldLabels(fieldName, fallback = []) {
    const spec = selectorConfig.fields?.[fieldName]
    const localized = spec?.labels?.[pageLocale] || []
    const fallbackLocalized = spec?.labels?.[selectorConfig.fallbackLocale] || []
    const allKnown = Object.values(spec?.labels || {}).flat()
    return [
      ...new Set([...localized, ...fallbackLocalized, ...allKnown, ...fallback].filter(Boolean)),
    ]
  }
  function stageLabels(stageName, property, fallback = []) {
    const map = selectorConfig.stages?.[stageName]?.[property]
    const localized = map?.[pageLocale] || []
    const fallbackLocalized = map?.[selectorConfig.fallbackLocale] || []
    const allKnown = map && typeof map === 'object' ? Object.values(map).flat() : []
    return [
      ...new Set([...localized, ...fallbackLocalized, ...allKnown, ...fallback].filter(Boolean)),
    ]
  }
  // Marcado por fillText/selectCustom quando o controle não é localizado no DOM (diferente
  // de "localizado, mas o valor não confirmou") — usado por step() para sinalizar possível
  // mudança de layout do Facebook em vez de um problema pontual de dados do veículo.
  let lastFieldNotFound = false
  const normalize = (value) =>
    String(value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
  const elementRect = (element) => {
    const box = element?.getBoundingClientRect?.()
    if (box && box.width > 0 && box.height > 0) return box
    if (
      element &&
      typeof getComputedStyle === 'function' &&
      getComputedStyle(element).display === 'contents'
    ) {
      for (const child of element.children || []) {
        const childBox = child.getBoundingClientRect?.()
        if (childBox && childBox.width > 0 && childBox.height > 0) return childBox
      }
    }
    return box || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
  const visible = (element) => {
    if (!element) return false
    if (element.closest?.('[hidden],[inert]')) return false
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : null
    if (style && (style.visibility === 'hidden' || style.display === 'none')) return false
    const box = elementRect(element)
    return box.width > 0 && box.height > 0
  }
  const ALL_FIELD_CONTROLS =
    'input:not([type="file"]):not([type="hidden"]),textarea,[contenteditable="true"],[role="textbox"],select,[role="combobox"],[aria-haspopup="listbox"]'
  const TEXT_FIELD_CONTROLS =
    'input:not([type="file"]):not([type="hidden"]),textarea,[contenteditable="true"],[role="textbox"]'
  const CHROME_EXCLUSION_SELECTOR =
    '[role="banner"],[role="navigation"],#autoflow-notice,#autoflow-start-error'

  const stripLabelSuffix = (value) =>
    normalize(value)
      .replace(/(?: obrigatorio| required| opcional| optional)+$/, '')
      .trim()

  const isChromeElement = (element) => Boolean(element?.closest?.(CHROME_EXCLUSION_SELECTOR))

  const isGlobalSearchControl = (element) => {
    if (!element) return false
    const raw = normalize(
      [
        element.getAttribute?.('aria-label'),
        element.getAttribute?.('placeholder'),
        element.getAttribute?.('name'),
      ]
        .filter(Boolean)
        .join(' '),
    )
    return /\b(?:pesquisar no facebook|search facebook|buscar en facebook|pesquisar no marketplace|search marketplace)\b/.test(
      raw,
    )
  }

  function cleanLabelElementText(labelEl) {
    if (!labelEl) return ''
    if (!labelEl.childNodes || !labelEl.childNodes.length) return String(labelEl.textContent || '')
    const parts = []
    const walk = (node) => {
      if (!node) return
      if (node.nodeType === 3) {
        const chunk = String(node.textContent || '').trim()
        if (chunk) parts.push(chunk)
        return
      }
      if (node.nodeType !== 1) return
      const tag = String(node.tagName || '').toUpperCase()
      if (['INPUT', 'SELECT', 'OPTION', 'TEXTAREA', 'SCRIPT', 'STYLE', 'SVG'].includes(tag)) return
      const role = node.getAttribute?.('role')
      if (role === 'option' || role === 'listbox' || node.getAttribute?.('aria-hidden') === 'true')
        return
      for (const child of node.childNodes || []) walk(child)
    }
    walk(labelEl)
    return parts.length ? parts.join(' ') : String(labelEl.textContent || '')
  }

  function elementOwnLabelTexts(element) {
    if (!element) return []
    const labelledBy = String(element.getAttribute?.('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => cleanLabelElementText(document.getElementById?.(id)))
    let ownForLabel = ''
    if (element.id && typeof document.querySelector === 'function') {
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(element.id)
          : String(element.id).replace(/"/g, '\\"')
      ownForLabel = cleanLabelElementText(document.querySelector(`label[for="${escapedId}"]`))
    }
    const associatedLabels = []
    const addSafeLabel = (labelNode) => {
      if (!labelNode || associatedLabels.includes(labelNode)) return
      if (
        typeof labelNode.querySelectorAll === 'function' &&
        labelNode.querySelectorAll(ALL_FIELD_CONTROLS).length > 1
      )
        return
      associatedLabels.push(labelNode)
    }
    if (element.labels) {
      for (const lbl of element.labels) addSafeLabel(lbl)
    }
    const closestLabel = element.closest?.('label')
    if (closestLabel) addSafeLabel(closestLabel)
    return [
      element.getAttribute?.('aria-label'),
      element.getAttribute?.('placeholder'),
      element.getAttribute?.('name'),
      element.getAttribute?.('data-testid'),
      ownForLabel,
      ...labelledBy,
      ...associatedLabels.map(cleanLabelElementText),
    ].filter(Boolean)
  }

  const exactOrPrefix = (text, key) =>
    text === key || text.startsWith(key + ' ') || text.endsWith(' ' + key)
  const fuzzyMatch = (text, value) => {
    const a = normalize(text),
      b = normalize(value)
    if (!a || !b) return false
    if (a === b || a.includes(b)) return true
    if (b.includes(a) && a.length >= 4 && a.length / b.length >= 0.6) return true
    const tokens = b.split(' ').filter((token) => token.length > 2)
    return tokens.length > 0 && tokens.every((token) => a.includes(token))
  }

  const aliases = {
    'carro caminhonete': ['Carro/picape', 'Carro/Caminhonete'],
    'carro picape': ['Carro/picape', 'Carro/Caminhonete'],
    'outro veiculo': ['Outro'],
    hatch: ['Hatchback', 'Hatch'],
    perua: ['Perua/Station wagon', 'Perua'],
    automatico: ['Automático'],
    prateado: ['Prateado', 'Prata'],
    ...(selectorConfig.aliases || {}),
  }
  function valuesFor(value) {
    const key = normalize(value)
    return aliases[key] || [String(value)]
  }

  function controlDisabled(element) {
    return Boolean(
      !element ||
      element.disabled ||
      element.getAttribute?.('aria-disabled') === 'true' ||
      element.getAttribute?.('data-disabled') === 'true' ||
      element.closest?.('[aria-disabled="true"],[inert]'),
    )
  }

  function controlInvalid(element) {
    if (!element) return true
    if (element.validity?.valid === false) return true
    try {
      if (typeof element.matches === 'function' && element.matches(':invalid')) return true
    } catch {
      /* mock DOM sem :invalid */
    }
    if (
      element.getAttribute?.('aria-invalid') === 'true' ||
      element.getAttribute?.('data-invalid') === 'true' ||
      element.closest?.('[aria-invalid="true"],[data-invalid="true"]')
    )
      return true
    return false
  }

  function resetReactValueTracker(input, previousValue, nextValue) {
    if (!input?._valueTracker || typeof input._valueTracker.setValue !== 'function') return
    input._valueTracker.setValue(
      previousValue !== nextValue
        ? String(previousValue ?? '')
        : nextValue === ''
          ? '__reset__'
          : '',
    )
  }

  function dispatchReactInput(input, value, inputType = 'insertText') {
    if (typeof InputEvent === 'function') {
      input.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: false,
          inputType,
          data: inputType === 'deleteContentBackward' ? null : String(value),
        }),
      )
      return
    }
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function setNative(input, value, { blurAfter = true } = {}) {
    const proto =
      typeof HTMLTextAreaElement === 'function' && input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    const next = String(value)
    const prev = String(input.value ?? '')
    input.focus?.()
    resetReactValueTracker(input, prev, next)
    if (setter) setter.call(input, next)
    else input.value = next
    if (typeof KeyboardEvent === 'function')
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true }))
    dispatchReactInput(input, next, next ? 'insertText' : 'deleteContentBackward')
    input.dispatchEvent(new Event('change', { bubbles: true }))
    if (typeof KeyboardEvent === 'function')
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true }))
    if (blurAfter) {
      if (typeof input.blur === 'function') input.blur()
      else input.dispatchEvent(new Event('blur', { bubbles: true }))
    }
  }

  async function typeLikeHuman(input, value, { blurAfter = true } = {}) {
    if (!input || input.disabled || input.readOnly) return false
    const proto =
      typeof HTMLTextAreaElement === 'function' && input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (!setter) return false
    const text = String(value)
    input.focus?.()
    resetReactValueTracker(input, String(input.value ?? ''), '')
    setter.call(input, '')
    dispatchReactInput(input, '', 'deleteContentBackward')
    let current = ''
    for (const character of text) {
      if (typeof KeyboardEvent === 'function')
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: character, bubbles: true, cancelable: true }),
        )
      const prev = String(input.value ?? '')
      current += character
      resetReactValueTracker(input, prev, current)
      setter.call(input, current)
      dispatchReactInput(input, character, 'insertText')
      if (typeof KeyboardEvent === 'function')
        input.dispatchEvent(new KeyboardEvent('keyup', { key: character, bubbles: true }))
      await randomDelay(18, 58)
    }
    input.dispatchEvent(new Event('change', { bubbles: true }))
    if (blurAfter) {
      if (typeof input.blur === 'function') input.blur()
      else input.dispatchEvent(new Event('blur', { bubbles: true }))
    }
    return true
  }

  function isNumericExpectation(normalizedValue) {
    const stripped = normalizedValue.replace(/\b(?:r|rs|brl|km|mi)\b/g, '').trim()
    return Boolean(stripped) && /^[0-9\s]+$/.test(stripped)
  }

  function valueMatches(actual, expected) {
    const current = normalize(actual),
      wanted = normalize(expected)
    if (!current || !wanted) return false
    if (isNumericExpectation(wanted)) {
      const currentDigits = current.replace(/\D/g, ''),
        wantedDigits = wanted.replace(/\D/g, '')
      if (wantedDigits.length > 0 && currentDigits.length > 0) return currentDigits === wantedDigits
    }
    return valuesFor(expected).some((candidate) => fuzzyMatch(current, candidate))
  }

  const UNSELECTED_PLACEHOLDERS = new Set([
    'selecione',
    'selecionar',
    'selecione uma opcao',
    'escolher',
    'escolha',
    'escolha uma opcao',
    'select',
    'select an option',
    'select option',
    'choose',
    'selecciona',
    'seleccionar',
    'elegir',
    'nenhum',
    'none',
  ])

  const FALSE_POSITIVE_CODES = {
    label_only: 1,
    placeholder_only: 2,
    still_expanded: 3,
    embedded_options: 4,
    hidden_text_only: 5,
    invalid_control: 6,
  }

  function classifyStrippedText(rawValue, labels = []) {
    let text = normalize(rawValue).replace(/(?: obrigatorio| required| opcional| optional)+$/, '')
    if (!text) return { value: '', reason: '' }
    const keys = [...new Set((labels || []).map(normalize).filter(Boolean))].sort(
      (a, b) => b.length - a.length,
    )
    let hadLabelPrefix = false
    let stripped = true
    while (stripped && text) {
      stripped = false
      for (const key of keys) {
        if (text === key) return { value: '', reason: 'label_only' }
        if (text.startsWith(key + ' ')) {
          text = text.slice(key.length + 1).trim()
          hadLabelPrefix = true
          stripped = true
          break
        }
      }
    }
    text = text.replace(/(?: obrigatorio| required| opcional| optional)+$/, '').trim()
    if (!text) return { value: '', reason: hadLabelPrefix ? 'label_only' : '' }
    if (UNSELECTED_PLACEHOLDERS.has(text)) return { value: '', reason: 'placeholder_only' }
    return { value: text, reason: '' }
  }

  function stripControlLabelPrefix(rawValue, labels = []) {
    return classifyStrippedText(rawValue, labels).value
  }

  function isDirectValueControl(element) {
    if (!element) return false
    if (
      (typeof HTMLInputElement === 'function' && element instanceof HTMLInputElement) ||
      (typeof HTMLTextAreaElement === 'function' && element instanceof HTMLTextAreaElement) ||
      (typeof HTMLSelectElement === 'function' && element instanceof HTMLSelectElement)
    )
      return true
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName)
  }

  function controlValueCandidates(element, labels = []) {
    if (!element) return []
    if (
      (typeof HTMLSelectElement === 'function' && element instanceof HTMLSelectElement) ||
      element?.tagName === 'SELECT'
    ) {
      const selected = element.selectedOptions?.[0]
      if (selected && selected.value === '') return []
      return [selected?.textContent, element.value]
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
        .filter((v) => !UNSELECTED_PLACEHOLDERS.has(normalize(v)))
    }
    if (
      (typeof HTMLInputElement === 'function' && element instanceof HTMLInputElement) ||
      (typeof HTMLTextAreaElement === 'function' && element instanceof HTMLTextAreaElement) ||
      element?.tagName === 'INPUT' ||
      element?.tagName === 'TEXTAREA'
    ) {
      const val = element.value !== undefined && element.value !== null ? String(element.value) : ''
      if (!val.trim() || UNSELECTED_PLACEHOLDERS.has(normalize(val))) return []
      return [val]
    }
    // Prefer visible innerText over textContent so hidden descendants never create false positives.
    const visibleText = element.innerText !== undefined ? element.innerText : element.textContent
    const raw = [
      ...new Set(
        [
          element.getAttribute?.('aria-valuetext'),
          element.getAttribute?.('data-value'),
          visibleText,
        ].filter((v) => v !== undefined && v !== null && String(v).trim() !== ''),
      ),
    ]
    if (!labels || !labels.length)
      return raw.filter((item) => !UNSELECTED_PLACEHOLDERS.has(normalize(item)))
    return [...new Set(raw.map((item) => stripControlLabelPrefix(item, labels)).filter(Boolean))]
  }

  function observeControl(element, labels = []) {
    if (!element) {
      return {
        found: false,
        expanded: false,
        disabled: false,
        invalid: true,
        observedValues: [],
        hasValue: false,
        falsePositiveReason: '',
        falsePositiveCode: 0,
        identity: { found: false, tagName: '', role: '', controlKind: 'missing', direct: false },
        observed: {
          values: [],
          hasValue: false,
          expanded: false,
          hasEmbeddedOptions: false,
          hiddenTextOnly: false,
        },
        validity: {
          disabled: false,
          invalid: true,
          valid: false,
          falsePositiveReason: '',
          falsePositiveCode: 0,
        },
        matches: () => false,
      }
    }
    const tagName = String(element.tagName || '').toUpperCase()
    const role = String(element.getAttribute?.('role') || '').toLowerCase()
    const direct = isDirectValueControl(element)
    const controlKind =
      tagName === 'SELECT'
        ? 'select'
        : tagName === 'TEXTAREA'
          ? 'textarea'
          : tagName === 'INPUT'
            ? role === 'combobox' || Boolean(element.getAttribute?.('aria-autocomplete'))
              ? 'input_combobox'
              : 'input'
            : role === 'combobox' || element.getAttribute?.('aria-haspopup') === 'listbox'
              ? tagName === 'LABEL'
                ? 'label_combobox'
                : 'custom_combobox'
              : 'other'
    const expanded = element.getAttribute?.('aria-expanded') === 'true'
    const disabled =
      typeof controlDisabled === 'function' ? controlDisabled(element) : Boolean(element.disabled)
    const invalid =
      typeof controlInvalid === 'function'
        ? controlInvalid(element)
        : Boolean(
            element.getAttribute?.('aria-invalid') === 'true' ||
            element.getAttribute?.('data-invalid') === 'true' ||
            element.validity?.valid === false,
          )
    const embeddedOptionEls =
      !direct && typeof element.querySelectorAll === 'function'
        ? [...element.querySelectorAll('[role="option"],[role="listbox"]')].filter((el) =>
            typeof visible === 'function' ? visible(el) : true,
          )
        : !direct &&
            typeof element.querySelector === 'function' &&
            element.querySelector('[role="option"],[role="listbox"]')
          ? [element.querySelector('[role="option"],[role="listbox"]')]
          : []
    const hasEmbeddedOptions = embeddedOptionEls.length > 0
    const ariaValueText = String(element.getAttribute?.('aria-valuetext') || '').trim()
    const dataValue = String(element.getAttribute?.('data-value') || '').trim()
    const hiddenTextOnly =
      !direct &&
      element.innerText !== undefined &&
      String(element.innerText).trim() === '' &&
      !ariaValueText &&
      !dataValue &&
      String(element.textContent || '').trim() !== ''
    // Open comboboxes, embedded option lists, and hidden-only text are never committed values.
    const blockedObservation = (expanded && !direct) || hasEmbeddedOptions || hiddenTextOnly
    const observedValues = blockedObservation ? [] : controlValueCandidates(element, labels)

    let placeholderOnly = false
    let labelOnly = false
    if (!blockedObservation && !observedValues.length) {
      if (
        (typeof HTMLSelectElement === 'function' && element instanceof HTMLSelectElement) ||
        tagName === 'SELECT'
      ) {
        const selected = element.selectedOptions?.[0]
        if (
          selected &&
          (selected.value === '' || UNSELECTED_PLACEHOLDERS.has(normalize(selected.textContent)))
        )
          placeholderOnly = true
      } else if (direct) {
        const rawInput =
          element.value !== undefined && element.value !== null ? String(element.value).trim() : ''
        if (rawInput && UNSELECTED_PLACEHOLDERS.has(normalize(rawInput))) placeholderOnly = true
      } else {
        const visibleText =
          element.innerText !== undefined ? element.innerText : element.textContent
        const rawSources = [ariaValueText, dataValue, visibleText].filter(
          (v) => v !== undefined && v !== null && String(v).trim() !== '',
        )
        for (const source of rawSources) {
          const classified = classifyStrippedText(source, labels)
          if (classified.reason === 'placeholder_only') placeholderOnly = true
          else if (classified.reason === 'label_only') labelOnly = true
        }
      }
    }

    const falsePositiveReason = invalid
      ? 'invalid_control'
      : expanded && !direct
        ? 'still_expanded'
        : hasEmbeddedOptions
          ? 'embedded_options'
          : hiddenTextOnly
            ? 'hidden_text_only'
            : placeholderOnly
              ? 'placeholder_only'
              : labelOnly
                ? 'label_only'
                : ''
    const falsePositiveCode = FALSE_POSITIVE_CODES[falsePositiveReason] || 0
    const valid = !invalid && !disabled && !blockedObservation && !falsePositiveCode

    return {
      found: true,
      expanded,
      disabled,
      invalid,
      observedValues,
      hasValue: observedValues.length > 0,
      falsePositiveReason,
      falsePositiveCode,
      identity: {
        found: true,
        tagName,
        role,
        controlKind,
        direct,
      },
      observed: {
        values: observedValues,
        hasValue: observedValues.length > 0,
        expanded,
        hasEmbeddedOptions,
        hiddenTextOnly,
      },
      validity: {
        disabled,
        invalid,
        valid,
        falsePositiveReason,
        falsePositiveCode,
      },
      matches: (expected) =>
        Boolean(
          !invalid &&
          !blockedObservation &&
          observedValues.some((candidate) => valueMatches(candidate, expected)),
        ),
    }
  }

  function controlMatchesValue(element, expected, labels = []) {
    return observeControl(element, labels).matches(expected)
  }

  async function confirmField(labels, value, selector) {
    return Boolean(
      await waitForDom(() => {
        const current = findField(labels, selector)
        return current && controlMatchesValue(current, value, labels)
      }, 2200),
    )
  }

  function rootScope() {
    const mainsAndForms = [...document.querySelectorAll('[role="main"],form')].filter(visible)
    const populated = mainsAndForms.find((element) =>
      [...element.querySelectorAll(ALL_FIELD_CONTROLS)].some(
        (control) => !isChromeElement(control) && !isGlobalSearchControl(control),
      ),
    )
    if (populated) return populated
    const main = mainsAndForms.find((element) => element.getAttribute?.('role') === 'main')
    return main || document.body
  }

  function labelNodes(labels) {
    const keys = labels.map(normalize).filter(Boolean)
    return [...rootScope().querySelectorAll('label,span,div')]
      .filter((element) => {
        if (!visible(element)) return false
        if (
          isChromeElement(element) ||
          element.closest?.('[role="option"],[role="listbox"],[aria-hidden="true"]')
        )
          return false
        if (
          typeof element.querySelectorAll === 'function' &&
          element.querySelectorAll(ALL_FIELD_CONTROLS).length > 1
        )
          return false
        const text = stripLabelSuffix(cleanLabelElementText(element))
        if (!text || text.length > 80) return false
        return keys.some((key) => exactOrPrefix(text, key))
      })
      .sort((a, b) => String(a.textContent).length - String(b.textContent).length)
  }

  function commonAncestorBonus(label, control) {
    let node = label
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      if (node.contains(control)) return 320 - depth * 30
    }
    return 0
  }

  function controlHasOwnExplicitLabel(control) {
    const own = elementOwnLabelTexts(control)
      .map(stripLabelSuffix)
      .filter((text) => text && text.length <= 80)
    return own.length > 0
  }

  function matchScoreForTexts(texts, keys) {
    let best = 0
    for (const raw of texts) {
      const cleaned = stripLabelSuffix(raw)
      if (!cleaned || cleaned.length > 100) continue
      for (const key of keys) {
        if (cleaned === key) best = Math.max(best, 3)
        else if (exactOrPrefix(cleaned, key)) best = Math.max(best, 2)
        else if (cleaned.includes(key)) best = Math.max(best, 1)
      }
    }
    return best
  }

  function findField(labels, selector, { allowHidden = false } = {}) {
    const root = rootScope()
    const keys = labels.map(normalize).filter(Boolean)
    const controls = [...root.querySelectorAll(selector)].filter(
      (element) =>
        (allowHidden || visible(element)) &&
        !isChromeElement(element) &&
        !isGlobalSearchControl(element),
    )
    if (!controls.length) return null

    // Tier 1: Direct own attributes, label[for], aria-labelledby, or enclosing single-control <label>.
    let directBest = null
    let directScore = 0
    for (const control of controls) {
      const score = matchScoreForTexts(elementOwnLabelTexts(control), keys)
      if (score > directScore) {
        directBest = control
        directScore = score
      }
    }
    if (directBest && directScore >= 2) return directBest

    // Tier 2: Compact single-control wrapper (up to depth 8, matching Facebook Comet field cards).
    const allRootControls = [...root.querySelectorAll(ALL_FIELD_CONTROLS)].filter(
      (element) =>
        (allowHidden || visible(element)) &&
        !isChromeElement(element) &&
        !isGlobalSearchControl(element),
    )
    let wrapperBest = null
    let wrapperScore = 0
    for (const control of controls) {
      let node = control.parentElement
      for (let depth = 0; node && node !== root && depth < 8; depth++, node = node.parentElement) {
        const contained = allRootControls.filter((item) => node.contains(item))
        if (contained.length !== 1) break
        const wrapperLabels = [...node.querySelectorAll('label,span,div')].filter(
          (label) =>
            (allowHidden || visible(label)) &&
            !label.closest?.('[role="option"],[role="listbox"],[aria-hidden="true"]') &&
            !isChromeElement(label),
        )
        const textScore = matchScoreForTexts(
          wrapperLabels.map((label) => cleanLabelElementText(label)),
          keys,
        )
        if (textScore >= 2) {
          const total = textScore * 100 - depth * 6
          if (total > wrapperScore) {
            wrapperBest = control
            wrapperScore = total
          }
          break
        }
      }
    }
    if (wrapperBest) return wrapperBest
    if (directBest) return directBest

    // Tier 3: Safe geometric fallback ONLY for unlabeled controls (never hijack another labeled field).
    const labelsFound = labelNodes(labels)
    if (!labelsFound.length) return null
    let best = null,
      bestScore = -Infinity
    for (const control of controls) {
      if (controlHasOwnExplicitLabel(control)) continue
      const controlBox = elementRect(control)
      for (const label of labelsFound) {
        const labelBox = elementRect(label)
        const ancestor = commonAncestorBonus(label, control)
        const horizontalGap = Math.max(
          0,
          Math.max(labelBox.left - controlBox.right, controlBox.left - labelBox.right),
        )
        const verticalGap = Math.max(
          0,
          controlBox.top - labelBox.bottom,
          labelBox.top - controlBox.bottom,
        )
        if (verticalGap >= 90) continue
        if (!ancestor && verticalGap >= 48) continue
        const sameColumn = horizontalGap < Math.max(35, controlBox.width * 0.4)
        const score = ancestor + (sameColumn ? 160 : 0) - horizontalGap * 1.5 - verticalGap * 2.5
        if (score > bestScore) {
          best = control
          bestScore = score
        }
      }
    }
    return bestScore > 60 ? best : null
  }

  async function waitField(labels, selector, options, attempts = 24) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const field = findField(labels, selector, options)
      if (field && !controlDisabled(field)) return field
      await sleep(250)
    }
    return findField(labels, selector, options)
  }

  async function fillText(
    labels,
    value,
    { humanTyping = false, blurAfter = true, skipIfMatched = false } = {},
  ) {
    if (value === undefined || value === null || value === '') return false
    const element = await waitField(labels, TEXT_FIELD_CONTROLS)
    if (!element) {
      lastFieldNotFound = true
      return false
    }
    if (controlDisabled(element) || element.readOnly) return false
    if (skipIfMatched && observeControl(element, labels).matches(value)) return true
    element.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    await sleep(180)
    const isInputOrTextarea =
      (typeof HTMLInputElement === 'function' && element instanceof HTMLInputElement) ||
      (typeof HTMLTextAreaElement === 'function' && element instanceof HTMLTextAreaElement) ||
      element.tagName === 'INPUT' ||
      element.tagName === 'TEXTAREA'
    const rawValue =
      (element.type === 'number' || element.getAttribute?.('type') === 'number') &&
      isNumericExpectation(normalize(value))
        ? String(value).replace(/\D/g, '')
        : String(value)
    if (isInputOrTextarea) {
      if (humanTyping) {
        await typeLikeHuman(element, rawValue, { blurAfter })
        if (await confirmField(labels, value, TEXT_FIELD_CONTROLS)) return true
      }
      setNative(element, rawValue, { blurAfter })
      if (await confirmField(labels, value, TEXT_FIELD_CONTROLS)) return true
      element.focus?.()
      element.select?.()
      if (typeof document.execCommand === 'function')
        document.execCommand('insertText', false, rawValue)
      dispatchReactInput(element, rawValue, 'insertText')
      element.dispatchEvent(new Event('change', { bubbles: true }))
      if (blurAfter) element.blur?.()
    } else {
      element.focus?.()
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false)
        document.execCommand('insertText', false, rawValue)
      } else {
        element.textContent = rawValue
      }
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
      if (blurAfter) element.dispatchEvent(new Event('blur', { bubbles: true }))
    }
    return confirmField(labels, value, TEXT_FIELD_CONTROLS)
  }

  function dedupeTopLevelOptions(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return []
    const all = [...root.querySelectorAll(selector)].filter(visible)
    const set = new Set(all)
    return all.filter((el) => {
      let cur = el.parentElement
      while (cur && cur !== root) {
        if (set.has(cur)) return false
        cur = cur.parentElement
      }
      return true
    })
  }

  function optionClickTarget(optionEl) {
    if (!optionEl || typeof optionEl.querySelectorAll !== 'function') return optionEl
    const nested = [...optionEl.querySelectorAll('[role="option"]')].filter(visible)
    return nested.length ? nested[nested.length - 1] : optionEl
  }

  function optionIsSelected(optionEl) {
    if (!optionEl) return false
    const check = (el) =>
      el?.getAttribute?.('aria-selected') === 'true' ||
      el?.getAttribute?.('aria-checked') === 'true'
    if (check(optionEl)) return true
    const inner = optionClickTarget(optionEl)
    if (inner && inner !== optionEl && check(inner)) return true
    const parentOpt = optionEl.parentElement?.closest?.('[role="option"]')
    return Boolean(parentOpt && check(parentOpt))
  }

  function listboxIsBusy(list) {
    if (!list) return false
    if (list.getAttribute?.('aria-busy') === 'true') return true
    return [...(list.querySelectorAll?.('[role="progressbar"],[aria-busy="true"]') || [])].some(
      (el) =>
        visible(el) &&
        (el.getAttribute?.('role') === 'progressbar' || el.getAttribute?.('aria-busy') === 'true'),
    )
  }

  function optionCandidates(trigger) {
    const controlledIds = String(
      trigger.getAttribute?.('aria-controls') || trigger.getAttribute?.('aria-owns') || '',
    )
      .split(/\s+/)
      .filter(Boolean)
    const controlledRoots = controlledIds
      .map((id) => document.getElementById(id))
      .filter((el) => el && visible(el))
    if (!controlledRoots.length && trigger.getAttribute?.('aria-expanded') === 'false') return []
    const roots = controlledRoots.length
      ? controlledRoots
      : [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(visible)
    if (roots.some(listboxIsBusy)) return []
    const roleOptions = roots.flatMap((root) =>
      dedupeTopLevelOptions(root, '[role="option"],[role="menuitemradio"],[role="menuitem"]'),
    )
    if (roleOptions.length) return roleOptions
    return dedupeTopLevelOptions(
      document.body || document,
      '[role="option"],[role="menuitemradio"]',
    )
  }

  function scrollOpenList(trigger) {
    const controlledId =
      trigger.getAttribute?.('aria-controls') || trigger.getAttribute?.('aria-owns')
    const controlled = controlledId ? document.getElementById(controlledId) : null
    const host =
      controlled || [...document.querySelectorAll('[role="listbox"]')].filter(visible).at(-1)
    if (!host) return false
    const scrollable = [host, ...host.querySelectorAll('div')]
      .filter((element) => element.scrollHeight > element.clientHeight + 8)
      .sort((a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight))[0]
    if (!scrollable) return false
    const before = scrollable.scrollTop
    scrollable.scrollTop = Math.min(
      scrollable.scrollHeight,
      scrollable.scrollTop + Math.max(120, scrollable.clientHeight * 0.75),
    )
    scrollable.dispatchEvent(new Event('scroll', { bubbles: true }))
    return scrollable.scrollTop !== before
  }

  const transmissionSelector =
    'select,[role="combobox"],[aria-haspopup="listbox"],input[aria-autocomplete]'
  const transmissionLabelPrefix =
    /^(?:(?:tipo de |tipo da |type of )?(?:cambio|transmissao|transmission type|transmission|transmision))(?: |$)/

  function transmissionKind(value) {
    let text = normalize(value)
    // The accessible name and selected value may both repeat the field label.
    text = text.replace(/(?: obrigatorio| required| opcional| optional)$/, '')
    while (transmissionLabelPrefix.test(text)) text = text.replace(transmissionLabelPrefix, '')
    if (['automatico', 'automatica', 'automatic', 'automatic transmission'].includes(text))
      return 'automatic'
    if (['manual', 'manual transmission'].includes(text)) return 'manual'
    return ''
  }

  const transmissionPlaceholderSuffix =
    /^(?:selecione|selecionar|selecione uma opcao|escolher|escolha|escolha uma opcao|select|select an option|select option|choose|selecciona|seleccionar|elegir|nenhum|none)$/

  function transmissionLabel(value) {
    const text = normalize(value).replace(/(?: obrigatorio| required| opcional| optional)$/, '')
    const rest = text.replace(transmissionLabelPrefix, '').trim()
    return (
      text === 'transmissiontype' ||
      (transmissionLabelPrefix.test(text) &&
        (!rest || transmissionPlaceholderSuffix.test(rest) || Boolean(transmissionKind(text))))
    )
  }

  function transmissionLabelReferences(control) {
    return String(control.getAttribute?.('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent || '')
  }

  function findTransmissionControl() {
    const root = rootScope()
    const controls = [...root.querySelectorAll(transmissionSelector)].filter(visible)
    const directlyLabeled = controls.filter((control) =>
      [
        control.getAttribute('aria-label'),
        control.getAttribute('name'),
        ...(control.labels ? [...control.labels].map((label) => label.textContent) : []),
        ...(control.tagName === 'LABEL'
          ? [
              control.innerText || control.textContent,
              String(control.innerText || control.textContent || '')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find(Boolean) || '',
              ...(typeof control.querySelectorAll === 'function'
                ? [...control.querySelectorAll('span,div')]
                    .filter(
                      (el) =>
                        visible(el) &&
                        !el.closest?.('[role="option"],[role="listbox"],[aria-hidden="true"]'),
                    )
                    .map((el) => el.innerText || el.textContent)
                : []),
            ]
          : []),
        ...transmissionLabelReferences(control),
      ].some(transmissionLabel),
    )
    if (directlyLabeled.length) return directlyLabeled.length === 1 ? directlyLabeled[0] : null
    // A compact field wrapper with one control and an exact label is evidence.
    // Do not use a label from a distant preview or nearest-control geometry.
    const candidates = controls.filter((control) => {
      let node = control
      for (let depth = 0; node && node !== root && depth < 4; depth++, node = node.parentElement) {
        const contained = controls.filter((item) => node.contains(item))
        if (contained.length !== 1) break
        const labels = [...node.querySelectorAll('label,span,div')].filter(
          (label) =>
            visible(label) &&
            !label.closest('[role="option"],[role="listbox"],[aria-hidden="true"]') &&
            transmissionLabel(label.textContent),
        )
        if (labels.length) return true
      }
      return false
    })
    return candidates.length === 1 ? candidates[0] : null
  }

  function transmissionObservation(control) {
    if (!control || control.getAttribute?.('aria-expanded') === 'true') return ''
    let evidence
    if (control instanceof HTMLSelectElement) {
      const selected = [...(control.selectedOptions || [])]
      if (selected.length !== 1) return ''
      evidence = [selected[0].textContent, selected[0].value]
    } else if (control instanceof HTMLInputElement) {
      // Typed text alone in an editable autocomplete is not a selection.
      const committed = control.readOnly || control.getAttribute('aria-readonly') === 'true'
      if (!committed) return ''
      evidence = [control.value, control.getAttribute('aria-valuetext')]
    } else {
      // An open dropdown or option list is not a selected value.
      if (control.querySelector?.('[role="option"],[role="listbox"]')) return ''
      evidence = [
        control.getAttribute('aria-valuetext'),
        control.getAttribute('data-value'),
        control.getAttribute('aria-label'),
        ...transmissionLabelReferences(control),
        control.innerText,
      ]
      // Avoid using hidden textContent to establish a positive result.
      // Still reject contradictory content when both values are present.
      if (!control.innerText) return ''
    }
    const recognized = new Set(evidence.map(transmissionKind).filter(Boolean))
    // Multiple choices, or an explicit conflicting value, must fail closed.
    const combined = normalize(evidence.filter(Boolean).join(' '))
    if (/\b(?:automatico|automatica|automatic)\b/.test(combined) && /\bmanual\b/.test(combined))
      return 'conflict'
    if (recognized.size > 1) return 'conflict'
    return [...recognized][0] || ''
  }

  function transmissionConfirmed(control, value) {
    const wanted = transmissionKind(value)
    return Boolean(wanted && transmissionObservation(control) === wanted)
  }

  async function confirmTransmission(_labels, value) {
    return Boolean(
      await waitForDom(() => {
        const control = findTransmissionControl()
        return control && transmissionConfirmed(control, value)
      }, 2200),
    )
  }

  async function waitTransmissionControl() {
    return waitForDom(findTransmissionControl, 6000)
  }

  function transmissionOptions(trigger) {
    const ids = String(
      trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns') || '',
    )
      .split(/\s+/)
      .filter(Boolean)
    const controlled = ids
      .map((id) => document.getElementById(id))
      .filter((el) => el && visible(el))
    const roots = controlled.length
      ? controlled
      : trigger.getAttribute('aria-expanded') === 'true'
        ? [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(visible)
        : []
    if (roots.length !== 1 || listboxIsBusy(roots[0])) return []
    return dedupeTopLevelOptions(
      roots[0],
      '[role="option"],[role="menuitemradio"],[role="menuitem"]',
    )
  }

  function resolveDropdownOption(
    options,
    wanted,
    { strictTransmission = false, rawValue = '' } = {},
  ) {
    const enabled = options.filter((opt) => opt.getAttribute?.('aria-disabled') !== 'true')
    const optionText = (opt) => opt.innerText || opt.textContent || ''
    const exactMatches = enabled.filter((option) =>
      strictTransmission
        ? Boolean(
            transmissionKind(rawValue) &&
            transmissionKind(optionText(option)) === transmissionKind(rawValue),
          )
        : wanted.some((candidate) => normalize(optionText(option)) === normalize(candidate)),
    )
    if (exactMatches.length === 1) {
      return { status: 'matched', matches: exactMatches, duplicateCount: 0 }
    }
    if (exactMatches.length > 1) {
      const distinctLabels = new Set(exactMatches.map((opt) => normalize(optionText(opt))))
      if (distinctLabels.size === 1) {
        // Platform-identical duplicate options (e.g. Facebook PT-BR listing "Gasolina" twice):
        // prefer any option already marked aria-selected="true", otherwise try deterministically.
        const sorted = [...exactMatches].sort(
          (a, b) => Number(optionIsSelected(b)) - Number(optionIsSelected(a)),
        )
        return {
          status: 'duplicate_identical',
          matches: sorted,
          duplicateCount: exactMatches.length,
        }
      }
      return { status: 'ambiguous', matches: [], duplicateCount: exactMatches.length }
    }
    if (strictTransmission) {
      return { status: 'none', matches: [], duplicateCount: 0 }
    }
    const fuzzyMatches = enabled.filter((option) =>
      wanted.some((candidate) => fuzzyMatch(optionText(option), candidate)),
    )
    if (fuzzyMatches.length === 1) {
      return { status: 'matched', matches: fuzzyMatches, duplicateCount: 0 }
    }
    if (fuzzyMatches.length > 1) {
      const distinctLabels = new Set(fuzzyMatches.map((opt) => normalize(optionText(opt))))
      if (distinctLabels.size === 1) {
        const sorted = [...fuzzyMatches].sort(
          (a, b) => Number(optionIsSelected(b)) - Number(optionIsSelected(a)),
        )
        return {
          status: 'duplicate_identical',
          matches: sorted,
          duplicateCount: fuzzyMatches.length,
        }
      }
      return { status: 'ambiguous', matches: [], duplicateCount: fuzzyMatches.length }
    }
    return { status: 'none', matches: [], duplicateCount: 0 }
  }

  // -------------------------------------------------------------------------
  // Manufacturer equivalence and strict dropdown selection.
  //
  // The registered make is never replaced by an approximate or unrelated option. Only the
  // registered name itself (ignoring case, accents, hyphens and spacing) or a legitimate
  // equivalent declared in selector-config.js (e.g. "Caoa Chery" -> "Chery",
  // "VW - Volkswagen" -> "Volkswagen", "GM - Chevrolet" -> "Chevrolet") may be selected, and an
  // equivalent is used only when the exact registered name is absent from the whole list.
  // -------------------------------------------------------------------------
  const SELECTION_CODES = Object.freeze({
    confirmed: 1,
    option_unavailable: 2,
    ambiguous: 3,
    still_expanded: 4,
    not_committed: 5,
    control_not_found: 6,
    disabled: 7,
    dependency_unmet: 8,
    list_not_opened: 9,
    identity_conflict: 10,
  })
  // Failures that a new attempt in the same execution cannot fix (data/catalog mismatch).
  const TERMINAL_SELECTION_CODES = new Set([
    SELECTION_CODES.option_unavailable,
    SELECTION_CODES.ambiguous,
    SELECTION_CODES.identity_conflict,
  ])
  // Verified equivalences only. Every target below is an option actually offered by the real
  // Marketplace manufacturer list (69 options observed on 2026-12-05) and names the SAME
  // manufacturer as the registered name. Reverse or speculative aliases ("Chery" -> "CAOA Chery",
  // "Volkswagen" -> "VW", "Chevrolet" -> "GM", GWM / Great Wall) are NOT verified: those names
  // do not exist in the observed list, and "GM" is a corporation, not the Chevrolet brand. They
  // can only be added to selector-config.js together with evidence from a real list.
  const DEFAULT_MAKE_EQUIVALENCES = {
    'caoa chery': ['Chery'],
    vw: ['Volkswagen'],
    'vw volkswagen': ['Volkswagen'],
    gm: ['Chevrolet'],
    'gm chevrolet': ['Chevrolet'],
    mercedes: ['Mercedes-Benz'],
    'mb mercedes benz': ['Mercedes-Benz'],
  }
  // Leading model tokens that unmistakably identify another manufacturer. Used ONLY as a negative
  // heuristic to stop an equivalent from being applied to a vehicle whose model text names a
  // different manufacturer. It can never prove that a model belongs to a make: no make/model
  // catalog is available to the extension, so a model that is not contradicted is simply
  // "not proven incompatible" (see assessMakeModelCompatibility).
  const KNOWN_MAKE_NAMES = [
    'alfa romeo',
    'audi',
    'bmw',
    'byd',
    'caoa chery',
    'chevrolet',
    'chery',
    'chrysler',
    'citroen',
    'dodge',
    'fiat',
    'ford',
    'gm',
    'gwm',
    'honda',
    'hyundai',
    'jac',
    'jaguar',
    'jeep',
    'kia',
    'land rover',
    'lexus',
    'mercedes benz',
    'mercedes',
    'mini',
    'mitsubishi',
    'nissan',
    'peugeot',
    'porsche',
    'ram',
    'renault',
    'subaru',
    'suzuki',
    'toyota',
    'volkswagen',
    'volvo',
    'vw',
  ]
  const compactName = (value) => normalize(value).replace(/ /g, '')
  const sameName = (a, b) => {
    const left = compactName(a)
    return Boolean(left) && left === compactName(b)
  }

  function makeFormCandidates(registeredMake) {
    const registered = String(registeredMake ?? '').trim()
    if (!registered) return []
    const configured = selectorConfig.makeEquivalences || {}
    const key = normalize(registered)
    const equivalents = [
      ...(Array.isArray(configured[key]) ? configured[key] : []),
      ...(DEFAULT_MAKE_EQUIVALENCES[key] || []),
    ]
    const out = [{ name: registered, kind: 0 }]
    for (const name of equivalents) {
      if (!out.some((item) => sameName(item.name, name))) out.push({ name, kind: 1 })
    }
    return out
  }

  // Verified equivalents of one name (registered or offered), in both directions of the
  // verified table, so a model naming any verified spelling of the same make is accepted.
  function verifiedMakeSpellings(name) {
    const key = normalize(name)
    if (!key) return []
    const configured = selectorConfig.makeEquivalences || {}
    const forward = [
      ...(Array.isArray(configured[key]) ? configured[key] : []),
      ...(DEFAULT_MAKE_EQUIVALENCES[key] || []),
    ]
    const table = { ...DEFAULT_MAKE_EQUIVALENCES, ...configured }
    const reverse = Object.entries(table)
      .filter(([, targets]) => Array.isArray(targets) && targets.some((t) => sameName(t, name)))
      .map(([from]) => from)
    return [name, ...forward, ...reverse]
  }

  // Textual make/model check. Limitation (registered in every report): this only detects a model
  // text that explicitly names ANOTHER known manufacturer ("Chevrolet Onix" for a Volkswagen). It
  // never proves compatibility: `compatibilityProven` is always false.
  function assessMakeModelCompatibility(model, acceptedNames) {
    const base = {
      contradiction: false,
      conflictingMake: '',
      method: 'leading_make_token',
      compatibilityProven: false,
      limitation: 'textual_check_only',
    }
    const text = normalize(model)
    if (!text) return { ...base, method: 'none' }
    const accepted = new Set(
      (Array.isArray(acceptedNames) ? acceptedNames : [])
        .flatMap((name) => verifiedMakeSpellings(name))
        .map(compactName),
    )
    const conflicting = KNOWN_MAKE_NAMES.find(
      (make) => (text === make || text.startsWith(make + ' ')) && !accepted.has(compactName(make)),
    )
    return conflicting ? { ...base, contradiction: true, conflictingMake: conflicting } : base
  }

  function modelContradictsMake(model, acceptedNames) {
    return assessMakeModelCompatibility(model, acceptedNames).contradiction
  }

  function optionLabelText(option) {
    return String(option?.innerText || option?.textContent || '').trim()
  }

  function dropdownHostFor(trigger) {
    if (!trigger) return null
    const ids = String(
      trigger.getAttribute?.('aria-controls') || trigger.getAttribute?.('aria-owns') || '',
    )
      .split(/\s+/)
      .filter(Boolean)
    const controlled = ids
      .map((id) => document.getElementById(id))
      .filter((el) => el && visible(el))
    if (controlled.length) return controlled[0]
    if (trigger.getAttribute?.('aria-expanded') === 'false') return null
    const lists = [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(visible)
    return lists.length ? lists[lists.length - 1] : null
  }

  function dropdownScroller(host) {
    if (!host) return null
    return (
      [host, ...(host.querySelectorAll?.('div') || [])]
        .filter((element) => element.scrollHeight > element.clientHeight + 8)
        .sort((a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight))[0] ||
      null
    )
  }

  function dropdownOptions(host) {
    return dedupeTopLevelOptions(host, '[role="option"],[role="menuitemradio"],[role="menuitem"]')
  }

  // Committed value of a dropdown, read from the control itself (never from list options).
  function committedDropdownState(labels, selector, candidates) {
    const control = findField(labels, selector)
    if (!control) return { found: false, ok: false, expanded: false, observed: '', candidate: null }
    const obs = observeControl(control, labels)
    const observed = obs.observedValues.map((value) => String(value).trim()).filter(Boolean)
    const candidate = obs.validity.valid
      ? candidates.find((item) => observed.some((value) => sameName(value, item.name))) || null
      : null
    return {
      found: true,
      ok: Boolean(candidate),
      expanded: obs.expanded,
      falsePositiveCode: obs.falsePositiveCode,
      controlKind: obs.identity.controlKind,
      // Observed values are label-stripped and normalized; when one equals a candidate, report
      // the candidate's catalog spelling so the diagnostic reads like the form.
      observed: candidate ? candidate.name : observed[0] || '',
      candidate,
    }
  }

  // Explicit identity attributes an option may carry. Identical visible labels are treated as
  // the same option ONLY when every duplicate carries the same non-empty value for one of them
  // (e.g. two <option value="chery">). The real Marketplace list exposes only id / role /
  // aria-selected, so its duplicates can never be proven equivalent.
  const OPTION_IDENTITY_ATTRIBUTES = [
    'value',
    'data-value',
    'data-key',
    'data-id',
    'data-option-value',
  ]
  function optionIdentityTokens(option) {
    const tokens = {}
    for (const attribute of OPTION_IDENTITY_ATTRIBUTES) {
      const raw = option?.getAttribute?.(attribute)
      const value = raw === null || raw === undefined ? '' : String(raw).trim()
      if (value) tokens[attribute] = value
    }
    return tokens
  }
  // `tokenList` is a list of token objects, one per duplicate. Duplicates are proven equivalent
  // ONLY when at least one explicit identity attribute is present and identical across ALL
  // duplicates AND no explicit identity attribute conflicts or is asymmetrically missing.
  function duplicatesProvenEquivalent(tokenList) {
    if (tokenList.length < 2) return true
    const hasConflict = OPTION_IDENTITY_ATTRIBUTES.some((attribute) => {
      const values = tokenList.map((tokens) => tokens[attribute]).filter(Boolean)
      return values.length > 0 && (values.length !== tokenList.length || new Set(values).size > 1)
    })
    if (hasConflict) return false
    return OPTION_IDENTITY_ATTRIBUTES.some(
      (attribute) =>
        tokenList.every((tokens) => Boolean(tokens[attribute])) &&
        new Set(tokenList.map((tokens) => tokens[attribute])).size === 1,
    )
  }
  // Position metrics of a row inside the scrolled list (survives recreated virtual rows).
  function optionRowMetrics(option, scroller) {
    const id = String(option?.getAttribute?.('id') || option?.id || '').trim()
    const rect = option?.getBoundingClientRect?.()
    if (!rect || !(rect.height > 0)) return { id, pos: null, height: 0 }
    const base = scroller?.getBoundingClientRect?.()?.top || 0
    return { id, pos: rect.top - base + (scroller?.scrollTop || 0), height: rect.height }
  }

  async function selectExactDropdownOption(labels, candidates, options = {}) {
    const started = Date.now()
    const selector = options.selector || ALL_FIELD_CONTROLS
    const result = {
      ok: false,
      code: 0,
      optionCount: 0,
      scrollCount: 0,
      equivalenceKind: 0,
      listOpen: false,
      controlKind: '',
      chosenName: '',
      observed: '',
      approximateCount: 0,
      duplicateCount: 0,
      durationMs: 0,
    }
    // The committed value must be the exact option that was intended, with the list closed.
    const committedClosedIs = (candidate) => {
      const state = committedDropdownState(labels, selector, candidates)
      return Boolean(state.ok && !state.expanded && sameName(state.candidate.name, candidate.name))
    }
    const finish = (code, patch = {}, intendedCandidate = null) => {
      const state = committedDropdownState(labels, selector, candidates)
      let finalCode = code
      if (
        finalCode === SELECTION_CODES.confirmed &&
        (!state.ok ||
          state.expanded ||
          (intendedCandidate && !sameName(state.candidate.name, intendedCandidate.name)))
      ) {
        finalCode = state.expanded ? SELECTION_CODES.still_expanded : SELECTION_CODES.not_committed
      }
      Object.assign(result, patch, {
        code: finalCode,
        ok: finalCode === SELECTION_CODES.confirmed,
        listOpen: Boolean(state.expanded),
        observed: state.observed,
        controlKind: state.controlKind || result.controlKind,
        durationMs: Date.now() - started,
      })
      if (result.ok && state.candidate) {
        result.chosenName = state.candidate.name
        result.equivalenceKind = state.candidate.kind
      }
      return result
    }
    if (!candidates.length) return finish(SELECTION_CODES.option_unavailable)
    const trigger = await waitField(labels, selector, undefined, 12)
    if (!trigger) {
      lastFieldNotFound = true
      return finish(SELECTION_CODES.control_not_found)
    }
    if (controlDisabled(trigger)) return finish(SELECTION_CODES.disabled)
    const already = committedDropdownState(labels, selector, candidates)
    if (already.ok && !already.expanded) {
      // An equivalent already showing is still subject to the identity check.
      if (
        already.candidate.kind > 0 &&
        options.identityCheck &&
        !options.identityCheck(already.candidate)
      )
        return finish(SELECTION_CODES.identity_conflict)
      return finish(SELECTION_CODES.confirmed, {}, already.candidate)
    }

    const isNativeSelect =
      (typeof HTMLSelectElement === 'function' && trigger instanceof HTMLSelectElement) ||
      trigger.tagName === 'SELECT'
    if (isNativeSelect) {
      const nativeOptions = trigger.options
        ? [...trigger.options]
        : [...(trigger.querySelectorAll?.('option') || [])]
      result.optionCount = nativeOptions.length
      const nativeHits = candidates
        .map((candidate) => ({
          candidate,
          matches: nativeOptions.filter(
            (item) => !item.disabled && sameName(item.textContent, candidate.name),
          ),
        }))
        .filter((hit) => hit.matches.length)
      // The exact registered name wins; equivalents are considered only when it is absent, and
      // two different equivalents present at once cannot be told apart.
      const exactHit = nativeHits.find((hit) => hit.candidate.kind === 0)
      const pool = exactHit ? [exactHit] : nativeHits
      if (!pool.length) return finish(SELECTION_CODES.option_unavailable)
      if (pool.length > 1) return finish(SELECTION_CODES.ambiguous, { duplicateCount: pool.length })
      const { candidate, matches } = pool[0]
      // Identical labels are ambiguous unless every duplicate carries the same explicit identity.
      if (matches.length > 1 && !duplicatesProvenEquivalent(matches.map(optionIdentityTokens)))
        return finish(SELECTION_CODES.ambiguous, { duplicateCount: matches.length })
      if (candidate.kind > 0 && options.identityCheck && !options.identityCheck(candidate))
        return finish(SELECTION_CODES.identity_conflict)
      result.duplicateCount = matches.length > 1 ? matches.length : 0
      const chosen = matches[0]
      trigger.value = chosen.getAttribute?.('value') ?? chosen.value
      if (Array.isArray(trigger.selectedOptions)) trigger.selectedOptions = [chosen]
      trigger.dispatchEvent(new Event('input', { bubbles: true }))
      trigger.dispatchEvent(new Event('change', { bubbles: true }))
      trigger.dispatchEvent(new Event('blur', { bubbles: true }))
      const confirmed = await waitForDom(() => committedClosedIs(candidate), 1500)
      return finish(
        confirmed ? SELECTION_CODES.confirmed : SELECTION_CODES.not_committed,
        {},
        candidate,
      )
    }

    const isEditableInput =
      ((typeof HTMLInputElement === 'function' && trigger instanceof HTMLInputElement) ||
        trigger.tagName === 'INPUT') &&
      !trigger.readOnly
    trigger.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    const announcesList = (control) =>
      control.getAttribute?.('role') === 'combobox' ||
      Boolean(control.getAttribute?.('aria-autocomplete')) ||
      control.getAttribute?.('aria-haspopup') === 'listbox' ||
      Boolean(control.getAttribute?.('aria-controls') || control.getAttribute?.('aria-owns'))
    const previousLists = [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(
      visible,
    )
    const currentTrigger = () => findField(labels, selector) || trigger
    if (isEditableInput) setNative(trigger, candidates[0].name, { blurAfter: false })
    else firePointerClick(trigger)
    const freeText = isEditableInput && !announcesList(trigger)
    const host = await waitForDom(
      () => {
        const control = currentTrigger()
        const found = freeText
          ? [...document.querySelectorAll('[role="listbox"],[role="menu"]')].find(
              (el) => visible(el) && !previousLists.includes(el),
            )
          : dropdownHostFor(control)
        return found && !listboxIsBusy(found) ? found : null
      },
      freeText ? 900 : 2500,
    )
    if (!host) {
      if (!freeText) return finish(SELECTION_CODES.list_not_opened)
      // Plain text manufacturer field: the registered name itself is typed (equivalents only
      // apply to names offered by the form) and confirmed from the control's final value.
      const control = currentTrigger()
      control.blur?.()
      const confirmed = await waitForDom(() => committedClosedIs(candidates[0]), 1500)
      return finish(
        confirmed ? SELECTION_CODES.confirmed : SELECTION_CODES.not_committed,
        {},
        candidates[0],
      )
    }

    const seen = new Set()
    const approximate = new Set()
    const closeList = async () => {
      const control = currentTrigger()
      if (typeof KeyboardEvent === 'function')
        control.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
        )
      await waitForDom(() => currentTrigger().getAttribute?.('aria-expanded') !== 'true', 800)
    }
    // Click the option that exactly matches `candidate` and confirm the committed value.
    const commit = async (option, candidate) => {
      if (candidate.kind > 0 && options.identityCheck && !options.identityCheck(candidate)) {
        await closeList()
        return SELECTION_CODES.identity_conflict
      }
      const target = optionClickTarget(option)
      target.scrollIntoView?.({ block: 'nearest', behavior: 'auto' })
      firePointerClick(target)
      const confirmed = await waitForDom(() => committedClosedIs(candidate), 2500)
      if (confirmed) return SELECTION_CODES.confirmed
      // The list can stay open when the click landed on a wrapper: one keyboard commit on the
      // same exact option, then judge only the control's final state. The option is chosen only
      // when exactly one currently listed option carries the intended label (or every duplicate
      // is proven to be the same option); a first-match guess among duplicates is never made.
      const freshMatches = dropdownOptions(dropdownHostFor(currentTrigger())).filter(
        (item) =>
          item.getAttribute?.('aria-disabled') !== 'true' &&
          sameName(optionLabelText(item), candidate.name),
      )
      if (
        freshMatches.length > 1 &&
        !duplicatesProvenEquivalent(freshMatches.map(optionIdentityTokens))
      ) {
        result.duplicateCount = Math.max(result.duplicateCount, freshMatches.length)
        await closeList()
        return SELECTION_CODES.ambiguous
      }
      const fresh = freshMatches.length >= 1 ? freshMatches[0] : null
      if (fresh && typeof KeyboardEvent === 'function') {
        const inner = optionClickTarget(fresh)
        inner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        inner.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
        if (await waitForDom(() => committedClosedIs(candidate), 1500))
          return SELECTION_CODES.confirmed
      }
      const state = committedDropdownState(labels, selector, candidates)
      if (state.expanded) await closeList()
      return state.expanded ? SELECTION_CODES.still_expanded : SELECTION_CODES.not_committed
    }
    const resetScroll = () => {
      const scroller = dropdownScroller(dropdownHostFor(currentTrigger()))
      if (scroller && scroller.scrollTop > 0) {
        scroller.scrollTop = 0
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      }
    }
    // Scan the whole (possibly long, virtualized or progressively loaded) list. Options are
    // re-queried every window, so recreated or reordered elements are never clicked stale.
    // `collect` walks the entire list WITHOUT stopping at the first match and reports how many
    // distinct rows carry a wanted label (so duplicates are never resolved by `find()` luck).
    const scan = async (wanted, { collect = false } = {}) => {
      resetScroll()
      let stalled = 0
      const scanSeen = new Set()
      const rows = []
      let maxSnapshot = 0
      const rowReport = () => ({
        exhausted: true,
        rowCount: Math.max(rows.length, maxSnapshot),
        tokens: rows.map((entry) => entry.tokens),
        singleOption: rows.length === 1 ? rows[0].option || null : null,
        singleCandidate: rows.length === 1 ? rows[0].candidate || null : null,
      })
      for (let windowIndex = 0; windowIndex < 120; windowIndex++) {
        if (Date.now() - started > 25000) return { timedOut: true }
        const host = dropdownHostFor(currentTrigger())
        if (!host) return { closed: true }
        if (listboxIsBusy(host)) {
          await waitForDom(() => !listboxIsBusy(dropdownHostFor(currentTrigger())), 1500)
          continue
        }
        const visibleOptions = dropdownOptions(host).filter(
          (item) => item.getAttribute?.('aria-disabled') !== 'true',
        )
        const scroller = dropdownScroller(host)
        const beforeScan = scanSeen.size
        for (const item of visibleOptions) {
          const text = optionLabelText(item)
          if (!text) continue
          const compact = compactName(text)
          seen.add(compact)
          scanSeen.add(compact)
          if (fuzzyMatch(text, candidates[0].name)) approximate.add(compact)
        }
        if (collect) {
          const hits = visibleOptions.filter((item) =>
            wanted.some((candidate) => sameName(optionLabelText(item), candidate.name)),
          )
          maxSnapshot = Math.max(maxSnapshot, hits.length)
          const matchedInWindow = new Set()
          for (const item of hits) {
            const metrics = optionRowMetrics(item, scroller)
            const existing = rows.find((entry) => {
              if (matchedInWindow.has(entry)) return false
              if (entry.id && metrics.id) return entry.id === metrics.id
              if (entry.pos !== null && metrics.pos !== null) {
                const tol = Math.max(entry.height, metrics.height) * 0.9
                return Math.abs(entry.pos - metrics.pos) < tol
              }
              return false
            })
            if (existing) {
              matchedInWindow.add(existing)
            } else {
              const matchedCandidate =
                wanted.find((candidate) => sameName(optionLabelText(item), candidate.name)) ||
                wanted[0]
              const entry = {
                ...metrics,
                tokens: optionIdentityTokens(item),
                option: item,
                candidate: matchedCandidate,
              }
              rows.push(entry)
              matchedInWindow.add(entry)
            }
          }
        } else {
          for (const candidate of wanted) {
            const matches = visibleOptions.filter((item) =>
              sameName(optionLabelText(item), candidate.name),
            )
            if (!matches.length) continue
            if (
              matches.length > 1 &&
              !duplicatesProvenEquivalent(matches.map(optionIdentityTokens))
            ) {
              return { ambiguous: true, duplicateCount: matches.length, candidate }
            }
            return { option: matches[0], candidate }
          }
        }
        const previousTop = scroller ? scroller.scrollTop : 0
        if (scroller) {
          scroller.scrollTop = Math.min(
            scroller.scrollHeight,
            scroller.scrollTop + Math.max(120, scroller.clientHeight * 0.75),
          )
          scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
          result.scrollCount++
        }
        const moved = Boolean(scroller && scroller.scrollTop !== previousTop)
        // Wait for virtualized rows or lazily loaded options to render, bounded.
        await waitForDom(() => {
          const next = dropdownOptions(dropdownHostFor(currentTrigger()) || host)
          return next.some((item) => !scanSeen.has(compactName(optionLabelText(item))))
        }, 450)
        if (!moved && scanSeen.size === beforeScan) {
          stalled++
          if (stalled >= 2) return collect ? rowReport() : { exhausted: true }
        } else stalled = 0
      }
      return collect ? rowReport() : { exhausted: true }
    }
    // Resolve one wanted candidate to a single, unambiguous option and commit it. Several rows
    // with the same label are refused unless they are proven to be the same option.
    const resolveAndCommit = async (wanted) => {
      const census = await scan(wanted, { collect: true })
      result.optionCount = Math.max(result.optionCount, seen.size)
      if (census.timedOut || census.closed) return { census }
      if (!census.rowCount) return { census }
      if (census.rowCount > 1 && !duplicatesProvenEquivalent(census.tokens)) {
        result.duplicateCount = census.rowCount
        await closeList()
        return { census, code: SELECTION_CODES.ambiguous }
      }
      result.duplicateCount = census.rowCount > 1 ? census.rowCount : 0
      // Avoid a redundant second full-list scan when the unique option is still connected and visible.
      if (
        census.rowCount === 1 &&
        census.singleOption &&
        census.singleCandidate &&
        census.singleOption.isConnected !== false &&
        visible(census.singleOption)
      ) {
        return {
          census,
          candidate: census.singleCandidate,
          code: await commit(census.singleOption, census.singleCandidate),
        }
      }
      const located = await scan(wanted)
      if (located.ambiguous) {
        result.duplicateCount = Math.max(result.duplicateCount, located.duplicateCount || 0)
        await closeList()
        return { census, code: SELECTION_CODES.ambiguous }
      }
      if (!located.option) {
        await closeList()
        return { census, code: SELECTION_CODES.not_committed }
      }
      return {
        census,
        candidate: located.candidate,
        code: await commit(located.option, located.candidate),
      }
    }

    // Pass 1: exact registered name anywhere in the list; equivalents only noted.
    const exact = candidates.filter((item) => item.kind === 0)
    const equivalents = candidates.filter((item) => item.kind > 0)
    const first = await resolveAndCommit(exact)
    const outcome = { optionCount: seen.size, approximateCount: approximate.size }
    if (first.code)
      return finish(first.code, { ...outcome, optionCount: seen.size }, first.candidate || null)
    if (first.census.timedOut || first.census.closed) {
      if (first.census.timedOut) await closeList()
      return finish(
        first.census.closed ? SELECTION_CODES.list_not_opened : SELECTION_CODES.option_unavailable,
        outcome,
      )
    }
    // Pass 2: a legitimate equivalent that is present in the catalog actually offered. Two
    // different equivalents present at once cannot be told apart, so that is ambiguous.
    const presentEquivalents = equivalents.filter((item) => seen.has(compactName(item.name)))
    if (presentEquivalents.length > 1) {
      result.duplicateCount = presentEquivalents.length
      await closeList()
      return finish(SELECTION_CODES.ambiguous, {
        optionCount: seen.size,
        approximateCount: approximate.size,
      })
    }
    if (presentEquivalents.length === 1) {
      const second = await resolveAndCommit(presentEquivalents)
      if (second.code)
        return finish(
          second.code,
          { optionCount: seen.size, approximateCount: approximate.size },
          second.candidate || null,
        )
    }
    await closeList()
    return finish(
      approximate.size > 1 ? SELECTION_CODES.ambiguous : SELECTION_CODES.option_unavailable,
      { optionCount: seen.size, approximateCount: approximate.size },
    )
  }

  async function selectCustom(
    labels,
    value,
    { strictTransmission = false, skipIfMatched = false, onDuplicate = null } = {},
  ) {
    if (value === undefined || value === null || value === '') return false
    const trigger = strictTransmission
      ? await waitTransmissionControl()
      : await waitField(labels, transmissionSelector)
    if (!trigger) {
      lastFieldNotFound = true
      return false
    }
    if (controlDisabled(trigger)) return false
    const wanted = valuesFor(value)
    const verify = strictTransmission ? confirmTransmission : confirmField
    if (strictTransmission && transmissionConfirmed(trigger, value)) return true
    if (skipIfMatched && !strictTransmission && observeControl(trigger, labels).matches(value))
      return true
    const isNativeSelect =
      (typeof HTMLSelectElement === 'function' && trigger instanceof HTMLSelectElement) ||
      trigger.tagName === 'SELECT'
    if (isNativeSelect) {
      const optionList = trigger.options
        ? [...trigger.options]
        : [...(trigger.querySelectorAll?.('option') || [])]
      const option = optionList.find((item) =>
        strictTransmission
          ? Boolean(
              transmissionKind(value) &&
              transmissionKind(item.textContent) === transmissionKind(value),
            )
          : wanted.some((candidate) => fuzzyMatch(item.textContent, candidate)),
      )
      if (!option) return false
      trigger.value = option.value
      if (Array.isArray(trigger.selectedOptions)) trigger.selectedOptions = [option]
      trigger.dispatchEvent(new Event('input', { bubbles: true }))
      trigger.dispatchEvent(new Event('change', { bubbles: true }))
      trigger.dispatchEvent(new Event('blur', { bubbles: true }))
      return verify(labels, value, transmissionSelector)
    }
    trigger.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    await sleep(180)
    if (typeof firePointerClick === 'function') firePointerClick(trigger)
    else trigger.click()
    await sleep(420)
    let stalledScrolls = 0
    let duplicateReported = false
    for (let attempt = 0; attempt < 48; attempt++) {
      const options = strictTransmission ? transmissionOptions(trigger) : optionCandidates(trigger)
      const resolved = resolveDropdownOption(options, wanted, {
        strictTransmission,
        rawValue: value,
      })
      if (resolved.status === 'ambiguous') break
      if (resolved.matches.length) {
        const maxTry =
          resolved.status === 'duplicate_identical' ? Math.min(2, resolved.matches.length) : 1
        let activeTrigger = trigger
        for (let candIdx = 0; candIdx < maxTry; candIdx++) {
          let candidateOption = resolved.matches[candIdx]
          if (candIdx > 0) {
            activeTrigger =
              (strictTransmission
                ? findTransmissionControl()
                : findField(labels, transmissionSelector)) || trigger
            const needsReopen =
              activeTrigger.getAttribute?.('aria-expanded') !== 'true' ||
              !candidateOption?.isConnected ||
              !visible(candidateOption)
            if (needsReopen) {
              if (typeof firePointerClick === 'function') firePointerClick(activeTrigger)
              else activeTrigger.click()
              await sleep(360)
            }
            const refreshedOptions = strictTransmission
              ? transmissionOptions(activeTrigger)
              : optionCandidates(activeTrigger)
            const refreshedResolved = resolveDropdownOption(refreshedOptions, wanted, {
              strictTransmission,
              rawValue: value,
            })
            if (refreshedResolved.status === 'ambiguous') break
            candidateOption = refreshedResolved.matches[candIdx] || refreshedResolved.matches[0]
            if (!candidateOption) break
          }
          const targetNode = optionClickTarget(candidateOption)
          targetNode.scrollIntoView?.({ block: 'nearest', behavior: 'auto' })
          firePointerClick(targetNode)
          await sleep(420)
          const confirmed = await verify(labels, value, transmissionSelector)
          if (confirmed) {
            if (resolved.status === 'duplicate_identical' && !duplicateReported)
              onDuplicate?.({ duplicateOptionCount: resolved.duplicateCount, matched: 1 })
            return true
          }
          const currentTrigger =
            (strictTransmission
              ? findTransmissionControl()
              : findField(labels, transmissionSelector)) || activeTrigger
          const closedAfterSelect = currentTrigger.getAttribute?.('aria-expanded') !== 'true'
          if (
            !strictTransmission &&
            closedAfterSelect &&
            optionIsSelected(candidateOption) &&
            controlMatchesValue(currentTrigger, value, labels)
          ) {
            if (resolved.status === 'duplicate_identical' && !duplicateReported)
              onDuplicate?.({ duplicateOptionCount: resolved.duplicateCount, matched: 1 })
            return true
          }
          if (strictTransmission && closedAfterSelect && resolved.status !== 'duplicate_identical')
            break
          if (resolved.status !== 'duplicate_identical') break
        }
        if (resolved.status === 'duplicate_identical' && !duplicateReported) {
          duplicateReported = true
          onDuplicate?.({ duplicateOptionCount: resolved.duplicateCount, matched: 0 })
        }
        if (resolved.status === 'duplicate_identical') break
        if (trigger.getAttribute?.('aria-expanded') !== 'true') break
      }
      if (!strictTransmission && attempt > 0 && attempt % 2 === 0) {
        const moved = scrollOpenList(trigger)
        if (options.length > 0 && !moved) {
          stalledScrolls++
          if (stalledScrolls >= 3) break
        } else {
          stalledScrolls = 0
        }
      }
      await sleep(140)
    }
    if (typeof KeyboardEvent === 'function')
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
      )
    const isInputTrigger =
      (typeof HTMLInputElement === 'function' && trigger instanceof HTMLInputElement) ||
      trigger.tagName === 'INPUT'
    if (!strictTransmission && isInputTrigger && !trigger.readOnly) {
      setNative(trigger, wanted[0], { blurAfter: false })
      await sleep(500)
      const filteredOptions = optionCandidates(trigger)
      const resolvedFiltered = resolveDropdownOption(filteredOptions, wanted, {
        strictTransmission: false,
        rawValue: value,
      })
      if (resolvedFiltered.matches.length) {
        firePointerClick(optionClickTarget(resolvedFiltered.matches[0]))
        await sleep(320)
      } else if (resolvedFiltered.status !== 'ambiguous' && typeof KeyboardEvent === 'function') {
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }),
        )
        trigger.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }),
        )
        trigger.dispatchEvent(
          new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }),
        )
      }
      if (await verify(labels, value, transmissionSelector)) return true
    }
    return false
  }

  async function selectOrFill(
    labels,
    value,
    { humanTyping = false, skipIfMatched = false, onDuplicate = null } = {},
  ) {
    if (value === undefined || value === null || value === '') return false
    const control = await waitField(labels, ALL_FIELD_CONTROLS)
    if (!control) {
      lastFieldNotFound = true
      return false
    }
    if (controlDisabled(control)) return false
    if (skipIfMatched && observeControl(control, labels).matches(value)) return true
    const isInputLike =
      (typeof HTMLInputElement === 'function' && control instanceof HTMLInputElement) ||
      (typeof HTMLTextAreaElement === 'function' && control instanceof HTMLTextAreaElement) ||
      control.tagName === 'INPUT' ||
      control.tagName === 'TEXTAREA' ||
      control.getAttribute?.('contenteditable') === 'true' ||
      control.getAttribute?.('role') === 'textbox'
    const isSelectLike =
      (typeof HTMLSelectElement === 'function' && control instanceof HTMLSelectElement) ||
      control.tagName === 'SELECT' ||
      control.getAttribute?.('role') === 'combobox' ||
      control.getAttribute?.('aria-haspopup') === 'listbox' ||
      Boolean(control.getAttribute?.('aria-autocomplete'))

    // Pure dropdown/select (e.g. <select> or <label role="combobox"> or <div role="combobox">): never try fillText first.
    if (isSelectLike && (!isInputLike || control.readOnly)) {
      return selectCustom(labels, value, { skipIfMatched, onDuplicate })
    }

    // Editable <input> (plain text OR editable combobox/autocomplete): fill directly first
    // so we never hijack a neighboring combobox (like Ano or Localização) or waste 6s timing out.
    const previousLists = [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(
      visible,
    )
    const filled = await fillText(labels, value, { humanTyping, blurAfter: false, skipIfMatched })
    if (filled) {
      const findSuggestion = () => {
        const current = findField(labels, ALL_FIELD_CONTROLS)
        const controlledIds = String(
          current?.getAttribute?.('aria-controls') || current?.getAttribute?.('aria-owns') || '',
        )
          .split(/\s+/)
          .filter(Boolean)
        const controlledRoots = controlledIds
          .map((id) => document.getElementById?.(id))
          .filter((el) => el && visible(el))
        const roots = controlledRoots.length
          ? controlledRoots
          : [...document.querySelectorAll('[role="listbox"],[role="menu"]')].filter(
              (el) => visible(el) && !previousLists.includes(el),
            )
        if (roots.some(listboxIsBusy)) return null
        const suggestions = roots.flatMap((root) =>
          dedupeTopLevelOptions(root, '[role="option"],[role="menuitemradio"]'),
        )
        const resolved = resolveDropdownOption(suggestions, valuesFor(value), {
          strictTransmission: false,
          rawValue: value,
        })
        return resolved.matches.length ? optionClickTarget(resolved.matches[0]) : null
      }
      const match = await waitForDom(findSuggestion, isSelectLike ? 1200 : 350)
      if (match) {
        firePointerClick(match)
        await sleep(320)
      } else {
        const current = findField(labels, ALL_FIELD_CONTROLS)
        current?.blur?.()
        await sleep(120)
      }
      if (await confirmField(labels, value, ALL_FIELD_CONTROLS)) return true
    }

    if (isSelectLike) {
      return selectCustom(labels, value, { onDuplicate })
    }
    return false
  }

  // Geographic autocomplete requires a selected city/state, not just typed text.
  const brazilStates = {
    ac: 'acre',
    al: 'alagoas',
    ap: 'amapa',
    am: 'amazonas',
    ba: 'bahia',
    ce: 'ceara',
    df: 'distrito federal',
    es: 'espirito santo',
    go: 'goias',
    ma: 'maranhao',
    mt: 'mato grosso',
    ms: 'mato grosso do sul',
    mg: 'minas gerais',
    pa: 'para',
    pb: 'paraiba',
    pr: 'parana',
    pe: 'pernambuco',
    pi: 'piaui',
    rj: 'rio de janeiro',
    rn: 'rio grande do norte',
    rs: 'rio grande do sul',
    ro: 'rondonia',
    rr: 'roraima',
    sc: 'santa catarina',
    sp: 'sao paulo',
    se: 'sergipe',
    to: 'tocantins',
  }
  const DEFAULT_UNIQUE_BRAZIL_CITIES = {
    ararangua: 'sc',
    'balneario camboriu': 'sc',
    'belo horizonte': 'mg',
    blumenau: 'sc',
    brusque: 'sc',
    campinas: 'sp',
    chapeco: 'sc',
    'cocal do sul': 'sc',
    criciuma: 'sc',
    curitiba: 'pr',
    florianopolis: 'sc',
    forquilhinha: 'sc',
    icara: 'sc',
    imbituba: 'sc',
    itajai: 'sc',
    'jaragua do sul': 'sc',
    joinville: 'sc',
    lages: 'sc',
    laguna: 'sc',
    londrina: 'pr',
    maringa: 'pr',
    'morro da fumaca': 'sc',
    orleans: 'sc',
    palhoca: 'sc',
    'porto alegre': 'rs',
    sideropolis: 'sc',
    sombrio: 'sc',
    tubarao: 'sc',
    urussanga: 'sc',
  }
  const DEFAULT_AMBIGUOUS_BRAZIL_CITIES = [
    'agua branca',
    'belem',
    'boa vista',
    'bom jesus',
    'bonito',
    'campo grande',
    'cascavel',
    'cruzeiro',
    'itabaiana',
    'nova veneza',
    'palmas',
    'palmeira',
    'santa cruz',
    'santa maria',
    'santa rita',
    'santa rosa',
    'santarem',
    'sao jose',
    'toledo',
    'valenca',
    'viana',
    'vicosa',
    'vitoria',
  ]
  const brazilStateNamesSorted = Object.entries(brazilStates).sort(
    (a, b) => b[1].length - a[1].length,
  )

  // Official IBGE municipality catalog (extension/geo-catalog.js): normalized name -> UFs.
  let officialGeoCatalogRef = undefined
  let officialGeoIndexCache = null
  function officialGeoIndex() {
    const catalog = typeof globalThis !== 'undefined' ? globalThis.AUTOFLOW_GEO_CATALOG : null
    if (catalog === officialGeoCatalogRef) return officialGeoIndexCache
    officialGeoCatalogRef = catalog
    if (!catalog?.byState || typeof catalog.byState !== 'object') {
      officialGeoIndexCache = null
      return null
    }
    const index = new Map()
    for (const [uf, names] of Object.entries(catalog.byState)) {
      for (const name of String(names || '').split('|')) {
        if (!name) continue
        if (!index.has(name)) index.set(name, new Set())
        index.get(name).add(uf)
      }
    }
    officialGeoIndexCache = index.size > 5000 ? index : null
    return officialGeoIndexCache
  }

  // null = no official catalog loaded; otherwise the set of UFs where the municipality exists.
  function officialCityStates(normalizedCity) {
    const index = officialGeoIndex()
    if (!index) return null
    return index.get(normalizedCity) || new Set()
  }

  function knownUniqueBrazilCityState(normalizedCity) {
    if (!normalizedCity) return ''
    const official = officialCityStates(normalizedCity)
    if (official) return official.size === 1 ? [...official][0] : ''
    const configured =
      typeof globalThis !== 'undefined'
        ? globalThis.AUTOFLOW_SELECTOR_CONFIG?.locationGeo?.knownUniqueBrazilCities
        : null
    if (configured && Object.prototype.hasOwnProperty.call(configured, normalizedCity))
      return configured[normalizedCity]
    return Object.prototype.hasOwnProperty.call(DEFAULT_UNIQUE_BRAZIL_CITIES, normalizedCity)
      ? DEFAULT_UNIQUE_BRAZIL_CITIES[normalizedCity]
      : ''
  }

  function isAmbiguousBrazilCity(normalizedCity) {
    if (!normalizedCity) return false
    const official = officialCityStates(normalizedCity)
    if (official) return official.size > 1
    const configured =
      typeof globalThis !== 'undefined'
        ? globalThis.AUTOFLOW_SELECTOR_CONFIG?.locationGeo?.ambiguousBrazilCities
        : null
    if (Array.isArray(configured) && configured.includes(normalizedCity)) return true
    return DEFAULT_AMBIGUOUS_BRAZIL_CITIES.includes(normalizedCity)
  }

  function resolveAriaIds(element, attrName) {
    if (!element || typeof document?.getElementById !== 'function') return []
    return String(element.getAttribute?.(attrName) || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id))
      .filter(Boolean)
  }

  function ariaNodeNotHidden(node) {
    if (!node) return false
    if (node.getAttribute?.('hidden') !== null && node.getAttribute?.('hidden') !== undefined)
      return false
    if (node.closest?.('[hidden],[inert]')) return false
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(node)
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
    } else if (
      node.style &&
      (node.style.display === 'none' || node.style.visibility === 'hidden')
    ) {
      return false
    }
    return true
  }

  function locationTarget(value) {
    const cleaned = String(value || '')
      .replace(/\s*[·•]\s*.*$/, '')
      .replace(/\s*\(\s*[^)]*\s*\)\s*/g, ' ')
      .trim()
    const parts = cleaned
      .split(/\s*,\s*|\s+[-–—/]\s+|\s*\/\s*/)
      .map((part) => part.trim())
      .filter(Boolean)
    while (parts.length > 2 && ['brasil', 'brazil', 'br'].includes(normalize(parts.at(-1))))
      parts.pop()
    if (parts.length !== 2) return null
    const city = normalize(parts[0])
    const state = normalize(parts[1]).replace(/^(?:estado de|state of)\s+/, '')
    const code = Object.keys(brazilStates).find(
      (key) => key === state || brazilStates[key] === state,
    )
    return city && code ? { query: parts[0], city, code, state: brazilStates[code] } : null
  }

  function cleanLocationText(value) {
    const raw = String(value || '')
      .replace(/\s*[·•]\s*(?:raio\s+de\s+)?\d+\s*(?:km|mi)\b.*$/gim, '')
      .replace(/\b\d{5}-?\d{3}\b/g, ' ')
      .replace(/^\s*(?:localiza[cç][aã]o|location|ubicaci[oó]n)\s*:?\s*/i, '')
    return normalize(raw)
      .replace(/\b(?:municipio|cidade|city|town)\s+(?:de|em|of|in)\s+/g, '')
      .replace(/\b(?:estado de|state of)\s+/g, '')
      .replace(
        /(?: (?:brasil|brazil|br|cidade|city|municipio|town|ciudad|raio de \d+ km|\d+ km|\d+ mi))+$/g,
        '',
      )
      .trim()
  }

  function locationMatches(value, target) {
    if (!target) return false
    const actual = cleanLocationText(value)
    return (
      actual === target.city + ' ' + target.code ||
      actual === target.city + ' ' + target.state ||
      actual === target.city + ' ' + target.code + ' ' + target.state ||
      actual === target.city + ' ' + target.state + ' ' + target.code
    )
  }

  function locationOptionMatches(value, target) {
    return locationMatches(value, target)
  }

  function locationCityOnlyMatches(value, target) {
    if (!target) return false
    return cleanLocationText(value) === target.city
  }

  const LOCATION_ADDRESS_PATTERN =
    /[·•]\s*[\d.,]+\s*(?:n[uú]meros?|numbers?|enderecos?|endere[cç]os?|addresses?)\b|\b\d{1,5}(?:[.,]\d{3})?\s+n[uú]meros?\b|\b(?:rua|avenida|av\.|rodovia|estrada|travessa|alameda|largo|pra[cç]a|bairro|street|road|avenue|neighborhood|address|calle|direcci[oó]n)\b/i
  const LOCATION_CITY_SUBTITLE_PATTERN = /^(?:cidade|city|munic[ií]pio|municipio|town|ciudad)\b/i

  function extractBrazilStateFromText(rawText) {
    const text = String(rawText || '')
    if (!text.trim()) return ''
    const normFull = normalize(text)
    for (const [code, fullName] of brazilStateNamesSorted) {
      if (new RegExp(`(?:^| )${fullName}(?: |$)`).test(normFull)) return code
    }
    // Only read 2-letter UF codes in explicit delimited state positions (e.g. "Criciuma, ES",
    // "Criciúma - SC", "Criciúma, PR · 1.227 número", "Criciúma, SC, Brasil").
    const segments = text
      .split(/\r?\n|[·•]/)
      .map((s) => s.trim())
      .filter(Boolean)
    for (const segment of segments) {
      const parts = segment
        .split(/\s*,\s*|\s+[-–—/]\s+|\s*\/\s*/)
        .map((p) => normalize(p))
        .filter(Boolean)
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i].replace(/^(?:estado de|state of)\s+/, '')
        if (Object.prototype.hasOwnProperty.call(brazilStates, part)) return part
      }
    }
    return ''
  }

  function isAddressSuggestionText(title, subtitle, rawText) {
    const combined = [title, subtitle, rawText].filter(Boolean).join(' ')
    if (LOCATION_ADDRESS_PATTERN.test(combined)) return true
    const normSub = normalize(subtitle)
    return /\b\d+\s+numero\b/.test(normSub)
  }

  function dedupeTopLevelLocationOptions(list) {
    if (!list || typeof list.querySelectorAll !== 'function') return []
    const all = [...list.querySelectorAll('[role="option"]')].filter(visible)
    const set = new Set(all)
    return all.filter((el) => {
      let cur = el.parentElement
      while (cur && cur !== list) {
        if (set.has(cur)) return false
        cur = cur.parentElement
      }
      return true
    })
  }

  function extractDistinctLocationSuggestions(list) {
    const topLevel = dedupeTopLevelLocationOptions(list)
    return topLevel.map((container) => {
      const nestedOpts =
        typeof container.querySelectorAll === 'function'
          ? [...container.querySelectorAll('[role="option"]')].filter(visible)
          : []
      const clickTarget = nestedOpts.length ? nestedOpts[nestedOpts.length - 1] : container
      const leafSpans =
        typeof clickTarget.querySelectorAll === 'function'
          ? [...clickTarget.querySelectorAll('span')]
              .filter(
                (sp) =>
                  visible(sp) &&
                  sp.getAttribute?.('aria-hidden') !== 'true' &&
                  ![...(sp.querySelectorAll?.('span') || [])].some(visible),
              )
              .map((sp) => String(sp.innerText || sp.textContent || '').trim())
              .filter(Boolean)
          : []
      let title
      let subtitle = ''
      if (leafSpans.length >= 2) {
        title = leafSpans[0]
        subtitle = leafSpans.slice(1).join(' ')
      } else if (leafSpans.length === 1) {
        title = leafSpans[0]
      } else {
        const rawLines = String(
          clickTarget.innerText ||
            container.innerText ||
            clickTarget.textContent ||
            container.textContent ||
            '',
        )
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
        title = rawLines[0] || ''
        subtitle = rawLines.slice(1).join(' ')
      }
      const rawText = [title, subtitle].filter(Boolean).join(' ')
      const disabled =
        container.getAttribute?.('aria-disabled') === 'true' ||
        clickTarget.getAttribute?.('aria-disabled') === 'true'
      return {
        container,
        clickTarget,
        title,
        subtitle,
        rawText,
        disabled,
      }
    })
  }

  // Geographic proof for a city suggestion is derived ONLY from what Facebook shows in the option
  // itself plus the official IBGE catalog (extension/geo-catalog.js). The text this extension
  // typed (a query that carries the UF) and the input's previous value are never proof of what
  // Facebook selected, so a city shown without UF is accepted solely when the official catalog
  // knows the municipality in exactly one UF and it is the registered one. When the catalog is
  // absent or does not recognise the municipality the result is a conservative rejection.
  function classifyLocationSuggestion(item, target) {
    if (!item || !target) {
      return {
        kind: 'other',
        observedState: '',
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'invalid',
      }
    }
    if (item.disabled) {
      return {
        kind: 'other',
        observedState: '',
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'disabled',
      }
    }
    const title = String(item.title || '').trim()
    const subtitle = String(item.subtitle || '').trim()
    const rawText = String(item.rawText || [title, subtitle].filter(Boolean).join(' ')).trim()
    const observedState =
      extractBrazilStateFromText(title) ||
      extractBrazilStateFromText(subtitle) ||
      extractBrazilStateFromText(rawText)
    const isAddress = isAddressSuggestionText(title, subtitle, rawText)
    if (isAddress) {
      return {
        kind: 'address',
        observedState,
        matchesTarget: false,
        geoKind: 0,
        rejectReason:
          observedState && observedState !== target.code
            ? 'address_wrong_state'
            : 'address_not_city',
      }
    }
    const subtitleIsCity = LOCATION_CITY_SUBTITLE_PATTERN.test(subtitle)
    const explicitMatches =
      locationOptionMatches(rawText, target) || locationOptionMatches(title, target)
    const cityTitleOnly = locationCityOnlyMatches(title, target)
    const isCityKind = Boolean(
      subtitleIsCity || explicitMatches || (observedState && cityTitleOnly),
    )
    if (!isCityKind) {
      // Distinguish wrong-state non-address cities (e.g. "Criciúma, Paraná") cleanly.
      const cityPrefix = cleanLocationText(title.split(/[,–—/-]/)[0] || title)
      if (observedState && observedState !== target.code && cityPrefix === target.city) {
        return {
          kind: 'city',
          observedState,
          matchesTarget: false,
          geoKind: 0,
          rejectReason: 'wrong_state',
        }
      }
      return {
        kind: 'other',
        observedState,
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'not_city',
      }
    }
    if (observedState && observedState !== target.code) {
      return {
        kind: 'city',
        observedState,
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'wrong_state',
      }
    }
    const officialStates = officialCityStates(target.city)
    if (explicitMatches) {
      // Positive evidence also requires the official catalog (when present) to recognise this
      // municipality in the registered UF; an unknown or wrong-UF city is rejected conservatively.
      if (officialStates && !officialStates.has(target.code)) {
        return {
          kind: 'city',
          observedState: target.code,
          matchesTarget: false,
          geoKind: 0,
          rejectReason: officialStates.size === 0 ? 'city_not_in_catalog' : 'city_not_in_state',
        }
      }
      return {
        kind: 'city',
        observedState: target.code,
        matchesTarget: true,
        geoKind: 1, // explicit_city_state
        rejectReason: '',
      }
    }
    // City suggestion WITHOUT visible UF (real FB DOM: title="Criciúma", subtitle="Cidade").
    if (!cityTitleOnly) {
      return {
        kind: 'city',
        observedState: '',
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'city_mismatch',
      }
    }
    const uniqueUf = knownUniqueBrazilCityState(target.city)
    if (uniqueUf && uniqueUf !== target.code) {
      return {
        kind: 'city',
        observedState: uniqueUf,
        matchesTarget: false,
        geoKind: 0,
        rejectReason: 'wrong_state_inferred',
      }
    }
    const reject = (rejectReason) => ({
      kind: 'city',
      observedState: '',
      matchesTarget: false,
      geoKind: 0,
      rejectReason,
    })
    // No official catalog loaded: nothing verifiable exists for a UF-less city. Homonyms known
    // from the static fallback lists keep their dedicated reason; everything else is simply
    // unverifiable. Never accepted.
    if (!officialStates)
      return reject(
        isAmbiguousBrazilCity(target.city)
          ? 'ambiguous_city_without_uf'
          : 'geo_catalog_unavailable',
      )
    // The catalog does not recognise this municipality at all.
    if (officialStates.size === 0) return reject('city_not_in_catalog')
    // Homonyms (e.g. Nova Veneza SC/GO, Palmas TO/PR) always need the UF in the selected option
    // itself; a UF typed in the query is not proof of what Facebook selected.
    if (officialStates.size > 1) return reject('ambiguous_city_without_uf')
    if (!officialStates.has(target.code)) return reject('city_not_in_state')
    return {
      kind: 'city',
      observedState: target.code,
      matchesTarget: true,
      geoKind: 3, // unique_city_uf (official catalog)
      rejectReason: '',
    }
  }

  function locationListBusy(list) {
    if (!list) return false
    if (list.getAttribute?.('aria-busy') === 'true') return true
    return [...(list.querySelectorAll?.('[role="progressbar"],[aria-busy="true"]') || [])].some(
      (el) =>
        visible(el) &&
        (el.getAttribute?.('role') === 'progressbar' || el.getAttribute?.('aria-busy') === 'true'),
    )
  }

  function evaluateLocationSuggestions(list, target) {
    if (!list) {
      return {
        listFound: false,
        listBusy: false,
        distinctCount: 0,
        cityOptionCount: 0,
        addressOptionCount: 0,
        items: [],
        matched: [],
        ambiguous: false,
        rejectReason: 'listbox_missing',
      }
    }
    if (locationListBusy(list)) {
      return {
        listFound: true,
        listBusy: true,
        distinctCount: 0,
        cityOptionCount: 0,
        addressOptionCount: 0,
        items: [],
        matched: [],
        ambiguous: false,
        rejectReason: 'list_busy',
      }
    }
    const rawItems = extractDistinctLocationSuggestions(list)
    const classified = rawItems.map((item) => ({
      ...item,
      classification: classifyLocationSuggestion(item, target),
    }))
    const cityOptionCount = classified.filter(
      (entry) => entry.classification.kind === 'city',
    ).length
    const addressOptionCount = classified.filter(
      (entry) => entry.classification.kind === 'address',
    ).length
    const matched = classified.filter((entry) => entry.classification.matchesTarget)
    const sameCityItems = classified.filter(
      (entry) =>
        entry.classification.kind === 'city' &&
        (locationCityOnlyMatches(entry.title, target) ||
          cleanLocationText(entry.title.split(/[,–—/-]/)[0] || entry.title) === target.city),
    )
    const ambiguous =
      matched.length > 1 ||
      (matched.length === 1 && matched[0].classification.geoKind !== 1 && sameCityItems.length > 1)
    let rejectReason = ''
    if (ambiguous) rejectReason = 'ambiguous_options'
    else if (!matched.length) {
      const geoReasonOrder = [
        'ambiguous_city_without_uf',
        'geo_catalog_unavailable',
        'city_not_in_catalog',
        'city_not_in_state',
        'wrong_state_inferred',
        'unverified_uf',
      ]
      const geoReject = geoReasonOrder.find((reason) =>
        classified.some((e) => e.classification.rejectReason === reason),
      )
      if (geoReject) rejectReason = geoReject
      else if (addressOptionCount > 0 && cityOptionCount === 0)
        rejectReason = 'address_only_options'
      else rejectReason = 'no_matching_option'
    }
    return {
      listFound: true,
      listBusy: false,
      distinctCount: classified.length,
      cityOptionCount,
      addressOptionCount,
      items: classified,
      matched: ambiguous ? [] : matched,
      ambiguous,
      rejectReason,
    }
  }

  // Stale or contradictory bound metadata (e.g. an old aria-valuetext/data-value left by a
  // previous selection, or one naming another UF/city) invalidates any location evidence.
  function locationMetadataContradicts(input, target) {
    if (!input || !target) return false
    const values = [input.getAttribute?.('aria-valuetext'), input.getAttribute?.('data-value')]
      .map((value) => String(value ?? '').trim())
      .filter((value) => /[a-z]/i.test(value))
    return values.some((value) => {
      const state = extractBrazilStateFromText(value)
      if (state && state !== target.code) return true
      const cityPart = cleanLocationText(value.split(/[,–—/]|\s-\s/)[0] || value)
      return Boolean(cityPart) && cityPart !== target.city && !locationMatches(value, target)
    })
  }

  function locationInputMatches(input, target) {
    if (!input || !target) return false
    if (locationMetadataContradicts(input, target)) return false
    if (locationMatches(input.value, target)) return true
    const rawValue = normalize(input.value)
    if (!rawValue || !(rawValue === target.city || rawValue.startsWith(target.city + ' ')))
      return false
    const describedBy = resolveAriaIds(input, 'aria-describedby')
      .filter(ariaNodeNotHidden)
      .map((node) => node.textContent)
    const altValues = [
      input.getAttribute?.('aria-valuetext'),
      input.getAttribute?.('data-value'),
      ...describedBy,
    ].filter(Boolean)
    return altValues.some((candidate) => locationMatches(candidate, target))
  }

  function locationProofValid(input, target, proof) {
    if (!input || !target || !proof || typeof proof !== 'object') return false
    if (proof.verified !== true || proof.invalidatedByEdit === true) return false
    if (proof.source !== 'option_selected' && proof.source !== 'prepopulated_full') return false
    if (proof.city !== target.city || proof.code !== target.code) return false
    if (proof.input && proof.input !== input) return false
    return true
  }

  // Returns:
  // 0 = displayed value not matched for target
  // 1 = full city+state displayed in input or bound attributes
  // 2 = simplified city-only displayed (e.g. "Criciúma"), backed by proven option_selected geographic evidence
  // 3 = pre-populated full city+state preserved without retyping
  function locationDisplayedMatchMode(input, target, selection) {
    if (!input || !target) return 0
    if (locationMetadataContradicts(input, target)) return 0
    const proofValid = locationProofValid(input, target, selection)
    if (locationInputMatches(input, target)) {
      return proofValid && selection.source === 'prepopulated_full' ? 3 : 1
    }
    if (
      proofValid &&
      selection.source === 'option_selected' &&
      locationCityOnlyMatches(input.value, target)
    ) {
      return 2
    }
    return 0
  }

  function clearLocationProof(proofSink) {
    if (!proofSink || typeof proofSink !== 'object') return
    if (typeof proofSink._detachInvalidator === 'function') {
      try {
        proofSink._detachInvalidator()
      } catch {
        /* listener já removido */
      }
    }
    for (const key of Object.keys(proofSink)) delete proofSink[key]
  }

  function storeLocationProof(proofSink, proof) {
    if (!proofSink || typeof proofSink !== 'object') return
    clearLocationProof(proofSink)
    if (proof && typeof proof === 'object') Object.assign(proofSink, proof)
  }

  function bindLocationProofInvalidator(input, proofObj) {
    if (!input || !proofObj || typeof input.addEventListener !== 'function') return
    const onExternalEdit = () => {
      proofObj.invalidatedByEdit = true
      proofObj.verified = false
      if (typeof input.removeEventListener === 'function')
        input.removeEventListener('input', onExternalEdit)
    }
    input.addEventListener('input', onExternalEdit)
    proofObj._detachInvalidator = () => {
      if (typeof input.removeEventListener === 'function')
        input.removeEventListener('input', onExternalEdit)
    }
  }

  function findLocationInput(labels) {
    const root = rootScope()
    const keys = labels.map(normalize)
    const exact = (value) =>
      keys.includes(normalize(value).replace(/ (?:obrigatorio|required|opcional|optional)$/, ''))
    const inputs = [
      ...root.querySelectorAll('input:not([type="file"]):not([type="hidden"])'),
    ].filter(
      (input) =>
        visible(input) &&
        !input.closest?.(
          '[role="banner"],[role="navigation"],#autoflow-notice,#autoflow-start-error',
        ),
    )
    const direct = inputs.filter((input) => {
      const closestLabel = input.closest?.('label')
      const enclosingLabelText =
        closestLabel &&
        (!closestLabel.querySelectorAll ||
          closestLabel.querySelectorAll('input:not([type="file"]):not([type="hidden"])').length <=
            1)
          ? closestLabel.textContent
          : ''
      return [
        input.getAttribute('aria-label'),
        input.getAttribute('placeholder'),
        input.getAttribute('name'),
        ...(input.labels ? [...input.labels].map((label) => label.textContent) : []),
        enclosingLabelText,
        ...resolveAriaIds(input, 'aria-labelledby').map((node) => node.textContent),
      ].some(exact)
    })
    if (direct.length) return direct.length === 1 ? direct[0] : null
    const wrapped = inputs.filter((input) => {
      let node = input.parentElement
      for (let depth = 0; node && node !== root && depth < 8; depth++, node = node.parentElement) {
        if (inputs.filter((item) => node.contains(item)).length !== 1) break
        if (
          [...node.querySelectorAll('label,span,div')].some(
            (label) =>
              visible(label) &&
              !label.closest('[role="option"],[role="listbox"],[aria-hidden="true"]') &&
              exact(label.textContent),
          )
        )
          return true
      }
      return false
    })
    return wrapped.length === 1 ? wrapped[0] : null
  }

  const LOCATION_INVALID_PATTERN =
    /(?:insira|digite|selecione|informe|escolha) uma localizacao valida|localizacao invalida|selecione uma localizacao na lista|insira uma cidade valida|enter a valid location|select a valid location|invalid location|please enter a valid location|introduce una ubicacion valida|selecciona una ubicacion valida|ubicacion no valida/
  const LOCATION_POSITIVE_VALIDATION_PATTERN =
    /(?:a entrada )?localizacao e valida|localizacao valida|location input is valid|valid location|la entrada ubicacion es valida|ubicacion valida/

  function inspectLocationNativeValidation(input) {
    if (!input) {
      return {
        invalid: true,
        hasPositiveDescribedBy: false,
        hasErrorDescribedBy: false,
        nativeValidationState: 0,
      }
    }
    const describedNodes = resolveAriaIds(input, 'aria-describedby').filter(ariaNodeNotHidden)
    const errorNodes = resolveAriaIds(input, 'aria-errormessage').filter(ariaNodeNotHidden)
    let hasPositiveDescribedBy = false
    let hasErrorDescribedBy = false
    for (const node of [...errorNodes, ...describedNodes]) {
      const text = normalize(node.innerText || node.textContent)
      if (!text) continue
      if (LOCATION_INVALID_PATTERN.test(text)) {
        hasErrorDescribedBy = true
      } else if (LOCATION_POSITIVE_VALIDATION_PATTERN.test(text)) {
        hasPositiveDescribedBy = true
      } else if (node.getAttribute?.('role') === 'alert') {
        hasErrorDescribedBy = true
      }
    }
    const invalid = locationInvalid(input) || hasErrorDescribedBy
    const nativeValidationState = invalid ? 0 : hasPositiveDescribedBy ? 2 : 1
    return {
      invalid,
      hasPositiveDescribedBy,
      hasErrorDescribedBy,
      nativeValidationState,
    }
  }

  function locationInvalid(input) {
    if (!input || input.validity?.valid === false) return true
    try {
      if (typeof input.matches === 'function' && input.matches(':invalid')) return true
    } catch {
      /* mock DOM sem :invalid */
    }
    if (
      input.getAttribute?.('aria-invalid') === 'true' ||
      input.getAttribute?.('data-invalid') === 'true' ||
      input.closest?.('[aria-invalid="true"],[data-invalid="true"]')
    )
      return true
    const linkedNodes = [
      ...resolveAriaIds(input, 'aria-errormessage'),
      ...resolveAriaIds(input, 'aria-describedby'),
    ]
    for (const node of linkedNodes) {
      if (!ariaNodeNotHidden(node)) continue
      const linkedText = normalize(node.innerText || node.textContent)
      if (!linkedText) continue
      if (LOCATION_INVALID_PATTERN.test(linkedText)) return true
      if (
        node.getAttribute?.('role') === 'alert' &&
        !LOCATION_POSITIVE_VALIDATION_PATTERN.test(linkedText)
      )
        return true
    }
    const root = rootScope()
    if (input.parentElement && typeof input.parentElement.querySelectorAll === 'function') {
      let node = input.parentElement
      for (let depth = 0; node && node !== root && depth < 6; depth++, node = node.parentElement) {
        const containedInputs = [
          ...(node.querySelectorAll?.('input:not([type="file"]):not([type="hidden"])') || []),
        ].filter(visible)
        if (containedInputs.length !== 1) break
        const wrapperAlerts = [...(node.querySelectorAll?.('[role="alert"]') || [])].filter(
          (el) => visible(el) && !el.closest?.('#autoflow-notice,#autoflow-start-error'),
        )
        if (
          wrapperAlerts.some((el) => {
            const txt = normalize(el.innerText || el.textContent)
            return txt.length > 0 && !LOCATION_POSITIVE_VALIDATION_PATTERN.test(txt)
          })
        )
          return true
        if (LOCATION_INVALID_PATTERN.test(normalize(node.innerText || node.textContent)))
          return true
      }
    }
    const message = normalize(root?.innerText || '')
    if (LOCATION_INVALID_PATTERN.test(message)) return true
    const pageAlerts = [...(document.querySelectorAll?.('[role="alert"]') || [])].filter(
      (el) => visible(el) && !el.closest?.('#autoflow-notice,#autoflow-start-error'),
    )
    return pageAlerts.some((el) =>
      LOCATION_INVALID_PATTERN.test(normalize(el.innerText || el.textContent)),
    )
  }

  function locationList(input, previous) {
    const comboWrapper = input.closest?.('[role="combobox"]')
    const controlledNodes = [
      ...resolveAriaIds(input, 'aria-controls'),
      ...resolveAriaIds(input, 'aria-owns'),
      ...(comboWrapper ? resolveAriaIds(comboWrapper, 'aria-controls') : []),
      ...(comboWrapper ? resolveAriaIds(comboWrapper, 'aria-owns') : []),
    ]
    for (const controlled of controlledNodes) {
      if (controlled && visible(controlled)) {
        if (locationListBusy(controlled)) return controlled
        const hasVisibleOptions = [
          ...(controlled.querySelectorAll?.('[role="option"]') || []),
        ].some(visible)
        if (hasVisibleOptions) return controlled
        const otherPortals = [...(document.querySelectorAll?.('[role="listbox"]') || [])].filter(
          (el) =>
            el !== controlled &&
            visible(el) &&
            !previous.includes(el) &&
            [...(el.querySelectorAll?.('[role="option"]') || [])].some(visible),
        )
        if (otherPortals.length === 1) return otherPortals[0]
        return controlled
      }
    }
    const expanded =
      input.getAttribute?.('aria-expanded') === 'true' ||
      comboWrapper?.getAttribute?.('aria-expanded') === 'true'
    const focused = typeof document !== 'undefined' && document.activeElement === input
    if (!focused && !expanded) return null
    const allLists = [
      ...(document.querySelectorAll?.('[role="listbox"],[role="menu"]') || []),
    ].filter(visible)
    const freshWithOptions = allLists.filter(
      (el) =>
        !previous.includes(el) &&
        (locationListBusy(el) ||
          [...(el.querySelectorAll?.('[role="option"]') || [])].some(visible)),
    )
    if (freshWithOptions.length === 1) return freshWithOptions[0]
    const listboxes = allLists.filter((el) => el.getAttribute?.('role') !== 'menu')
    return listboxes.length === 1 && (expanded || !previous.includes(listboxes[0]))
      ? listboxes[0]
      : null
  }

  function inspectLocationDetails(labels, target, selection) {
    const input = findLocationInput(labels)
    if (!input) {
      return {
        ok: false,
        controlFound: 0,
        invalid: 0,
        matchMode: 0,
        proofState: 0,
        nativeValid: 0,
        geoKind: 0,
        listOpen: false,
        listBusy: false,
      }
    }
    const nativeInfo = inspectLocationNativeValidation(input)
    const invalid = nativeInfo.invalid
    const visibleLists = [...(document.querySelectorAll?.('[role="listbox"]') || [])].filter(
      visible,
    )
    const comboWrapper = input.closest?.('[role="combobox"]')
    const activeList = locationList(input, visibleLists)
    const listOpen =
      input.getAttribute?.('aria-expanded') === 'true' ||
      comboWrapper?.getAttribute?.('aria-expanded') === 'true' ||
      Boolean(activeList)
    const listBusy = Boolean(activeList && locationListBusy(activeList))
    const proofValid = locationProofValid(input, target, selection)
    const proofState = proofValid ? (selection.source === 'option_selected' ? 2 : 1) : 0
    const rawMatchMode = locationDisplayedMatchMode(input, target, selection)
    const hasSelectionEvidence = Boolean(
      selection === true ? rawMatchMode === 1 : proofValid && rawMatchMode > 0,
    )
    // When Facebook's native validator emitted describedby validation during selection,
    // require explicit positive validation (e.g. "A entrada Localização é válida.") if present.
    const positiveSatisfied =
      !selection?.requirePositiveValidation ||
      nativeInfo.nativeValidationState === 2 ||
      (nativeInfo.nativeValidationState === 1 &&
        resolveAriaIds(input, 'aria-describedby').filter(ariaNodeNotHidden).length === 0)
    const matchMode = hasSelectionEvidence && !listOpen && positiveSatisfied ? rawMatchMode : 0
    const ok = Boolean(
      !invalid && !listOpen && !listBusy && hasSelectionEvidence && positiveSatisfied,
    )
    const geoKind =
      proofValid && Number.isSafeInteger(selection.geoKind)
        ? selection.geoKind
        : rawMatchMode === 1 || rawMatchMode === 3
          ? 1
          : 0
    return {
      ok,
      controlFound: 1,
      invalid: invalid ? 1 : 0,
      matchMode,
      proofState,
      nativeValid: nativeInfo.nativeValidationState,
      geoKind,
      listOpen,
      listBusy,
    }
  }

  function inspectLocationState(labels, target, selection) {
    const details = inspectLocationDetails(labels, target, selection)
    return {
      ok: details.ok,
      controlFound: details.controlFound,
      invalid: details.invalid,
      matchMode: details.matchMode,
      proofState: details.proofState,
    }
  }

  function locationConfirmed(labels, target, selected) {
    return inspectLocationState(labels, target, selected).ok
  }

  function locationQueryCandidates(target, initialInputValue = '') {
    if (!target) return []
    const cityOnly = target.query
    const cityCode = `${target.query}, ${target.code.toUpperCase()}`
    const stateTitle = target.state
      .split(' ')
      .map((word) => (word.length > 2 ? word[0].toUpperCase() + word.slice(1) : word))
      .join(' ')
    const cityState = `${target.query}, ${stateTitle}`
    const ordered =
      normalize(initialInputValue) === normalize(target.query)
        ? [cityCode, cityOnly, cityState]
        : [cityOnly, cityState, cityCode]
    return [...new Set(ordered)]
  }

  async function selectLocation(labels, target, proofSink = null, options = {}) {
    clearLocationProof(proofSink)
    const {
      allowPrepopulated = true,
      clearFirst = false,
      typeCharByChar = false,
      queryOverride = '',
      failureSink = null,
      inspectionSink = null,
    } = options || {}
    const recordFailure = (code, reason) => {
      if (failureSink && typeof failureSink === 'object') {
        failureSink.code = code
        failureSink.reason = reason
      }
    }
    const recordInspection = (patch) => {
      if (inspectionSink && typeof inspectionSink === 'object') {
        Object.assign(inspectionSink, patch)
      }
    }
    recordFailure(0, '')
    recordInspection({
      controlFound: 0,
      listFound: 0,
      listBusy: 0,
      suggestionCount: 0,
      cityOptionCount: 0,
      addressOptionCount: 0,
      locationGeoKind: 0,
      locationNativeValid: 0,
      locationFailureCode: 0,
    })
    if (!target) {
      recordFailure(1, 'invalid_target')
      recordInspection({ locationFailureCode: 1 })
      return false
    }
    const input = await waitForDom(() => findLocationInput(labels), 6000)
    if (!input) {
      lastFieldNotFound = true
      recordFailure(1, 'not_found')
      recordInspection({ locationFailureCode: 1 })
      return false
    }
    recordInspection({ controlFound: 1 })
    if (hasHumanChallenge()) {
      recordFailure(3, 'challenge')
      recordInspection({ locationFailureCode: 3 })
      return false
    }
    if (input.disabled || input.readOnly) {
      recordFailure(2, 'disabled_or_readonly')
      recordInspection({ locationFailureCode: 2 })
      return false
    }
    const previous = [
      ...(document.querySelectorAll?.('[role="listbox"],[role="menu"]') || []),
    ].filter(visible)
    const initialNative = inspectLocationNativeValidation(input)
    // Preserve a valid pre-populated location already bound by Facebook ONLY on the
    // untouched first pass when reliable city+state evidence is present and no error is shown.
    if (
      allowPrepopulated !== false &&
      !initialNative.invalid &&
      input.getAttribute?.('aria-expanded') !== 'true' &&
      !locationList(input, previous) &&
      // The visible value itself must carry city + UF: bound attributes alone may be stale.
      locationMatches(input.value, target) &&
      locationInputMatches(input, target)
    ) {
      const prepopProof = {
        verified: true,
        source: 'prepopulated_full',
        city: target.city,
        code: target.code,
        state: target.state,
        geoKind: 1,
        input,
        selectedOptionText: normalize(input.value),
      }
      storeLocationProof(proofSink, prepopProof)
      if (proofSink && typeof proofSink === 'object') bindLocationProofInvalidator(input, proofSink)
      recordInspection({
        locationGeoKind: 1,
        locationNativeValid: initialNative.nativeValidationState,
        locationFailureCode: 0,
      })
      return true
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!setter) {
      recordFailure(2, 'no_setter')
      recordInspection({ locationFailureCode: 2 })
      return false
    }
    input.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    input.focus?.()
    if (clearFirst) {
      if (input._valueTracker && typeof input._valueTracker.setValue === 'function')
        input._valueTracker.setValue(String(input.value || '') || '__reset__')
      setter.call(input, '')
      if (typeof InputEvent === 'function') {
        input.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            cancelable: false,
            inputType: 'deleteContentBackward',
            data: null,
          }),
        )
      } else {
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await sleep(180)
    }
    const queryText =
      queryOverride ||
      (normalize(input.value) === normalize(target.query)
        ? target.query + ', ' + target.code.toUpperCase()
        : target.query)
    if (typeCharByChar) {
      let typed = ''
      for (const ch of queryText) {
        if (hasHumanChallenge()) {
          recordFailure(3, 'challenge')
          recordInspection({ locationFailureCode: 3 })
          return false
        }
        const prevVal = String(input.value || '')
        typed += ch
        if (input._valueTracker && typeof input._valueTracker.setValue === 'function')
          input._valueTracker.setValue(prevVal !== typed ? prevVal : '')
        if (typeof KeyboardEvent === 'function')
          input.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }))
        setter.call(input, typed)
        if (typeof InputEvent === 'function') {
          input.dispatchEvent(
            new InputEvent('input', {
              bubbles: true,
              cancelable: false,
              inputType: 'insertText',
              data: ch,
            }),
          )
        } else {
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        if (typeof KeyboardEvent === 'function')
          input.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }))
        await sleep(35)
      }
    } else {
      if (input._valueTracker && typeof input._valueTracker.setValue === 'function')
        input._valueTracker.setValue('')
      setter.call(input, queryText)
      if (typeof KeyboardEvent === 'function')
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified', bubbles: true }))
      if (typeof InputEvent === 'function') {
        input.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            cancelable: false,
            inputType: 'insertText',
            data: queryText,
          }),
        )
      } else {
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      if (typeof KeyboardEvent === 'function')
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true }))
    }

    let sawListbox = false
    let sawBusy = false
    let sawAmbiguous = false
    let lastEval = null
    const evaluateCurrent = () => {
      const current = findLocationInput(labels)
      const list = current && locationList(current, previous)
      const evaluated = evaluateLocationSuggestions(list, target)
      if (evaluated.listFound) sawListbox = true
      if (evaluated.listBusy) sawBusy = true
      if (evaluated.ambiguous) sawAmbiguous = true
      if (evaluated.listFound) lastEval = evaluated
      return evaluated
    }
    // Wait for aria-busy="false" and one stable unambiguous matching city suggestion;
    // never pick the first suggestion blindly or count nested role="option" twice.
    let candidateNode = null
    let candidateEntry = null
    let stableSince = 0
    const stable = await waitForDom(() => {
      if (hasHumanChallenge()) return null
      const evaluated = evaluateCurrent()
      if (evaluated.listBusy) {
        candidateNode = null
        candidateEntry = null
        stableSince = Date.now()
        return null
      }
      const entry = evaluated.matched.length === 1 ? evaluated.matched[0] : null
      const node = entry ? entry.container : null
      if (node !== candidateNode) {
        candidateNode = node
        candidateEntry = entry
        stableSince = Date.now()
      }
      return entry && Date.now() - stableSince >= 350 ? candidateEntry : null
    }, 8000)

    const currentBeforeSelect = findLocationInput(labels)
    const searchNative = inspectLocationNativeValidation(currentBeforeSelect || input)
    recordInspection({
      listFound: sawListbox ? 1 : 0,
      listBusy: lastEval?.listBusy ? 1 : 0,
      suggestionCount: Math.min(50, lastEval?.distinctCount || 0),
      cityOptionCount: Math.min(50, lastEval?.cityOptionCount || 0),
      addressOptionCount: Math.min(50, lastEval?.addressOptionCount || 0),
      locationNativeValid: searchNative.nativeValidationState,
    })

    if (!stable || hasHumanChallenge()) {
      let failCode = 5
      let failReason = 'no_matching_option'
      if (hasHumanChallenge()) {
        failCode = 3
        failReason = 'challenge'
      } else if (sawAmbiguous) {
        failCode = 6
        failReason = 'ambiguous_options'
      } else if (!sawListbox || (sawBusy && lastEval?.listBusy)) {
        failCode = 4
        failReason = sawBusy && lastEval?.listBusy ? 'list_busy_timeout' : 'listbox_missing'
      } else if (lastEval?.rejectReason === 'address_only_options') {
        failCode = 9
        failReason = 'address_only_options'
      } else if (
        lastEval?.rejectReason === 'ambiguous_city_without_uf' ||
        lastEval?.rejectReason === 'geo_catalog_unavailable' ||
        lastEval?.rejectReason === 'city_not_in_catalog' ||
        lastEval?.rejectReason === 'city_not_in_state' ||
        lastEval?.rejectReason === 'wrong_state_inferred' ||
        lastEval?.rejectReason === 'unverified_uf'
      ) {
        failCode = 10
        failReason = lastEval.rejectReason
      }
      recordFailure(failCode, failReason)
      recordInspection({ locationFailureCode: failCode })
      return false
    }
    const finalCheck = evaluateCurrent()
    if (
      finalCheck.listBusy ||
      finalCheck.ambiguous ||
      finalCheck.matched.length !== 1 ||
      finalCheck.matched[0].container !== stable.container
    ) {
      const failCode = finalCheck.ambiguous ? 6 : 5
      recordFailure(failCode, finalCheck.ambiguous ? 'ambiguous_options' : 'no_matching_option')
      recordInspection({ locationFailureCode: failCode })
      return false
    }
    const chosen = finalCheck.matched[0]
    const hadDescribedByErrorDuringSearch = searchNative.hasErrorDescribedBy
    const proof = {
      verified: true,
      source: 'option_selected',
      city: target.city,
      code: target.code,
      state: target.state,
      geoKind: chosen.classification.geoKind,
      requirePositiveValidation: hadDescribedByErrorDuringSearch,
      input: findLocationInput(labels) || input,
      selectedOptionText: normalize(chosen.rawText),
    }
    const targetToClick = chosen.clickTarget || chosen.container
    if (typeof firePointerClick === 'function') {
      firePointerClick(targetToClick)
    } else {
      if (typeof targetToClick.dispatchEvent === 'function' && typeof MouseEvent === 'function') {
        targetToClick.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true }),
        )
        targetToClick.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
      }
      targetToClick.click()
    }
    // Allow the selection acknowledgement and positive native validation
    // ("A entrada Localização é válida.") to arrive after clicking the suggestion.
    const confirmSelected = () => {
      if (hasHumanChallenge()) return false
      const current = findLocationInput(labels)
      if (current && proof.input && proof.input !== current && proof.input.isConnected === false)
        proof.input = current
      return locationConfirmed(labels, target, proof)
    }
    if (!(await waitForDom(confirmSelected, 6000))) {
      const current = findLocationInput(labels)
      const postNative = inspectLocationNativeValidation(current)
      const failCode = hasHumanChallenge() ? 3 : postNative.invalid ? 8 : 7
      recordFailure(
        failCode,
        failCode === 3
          ? 'challenge'
          : failCode === 8
            ? 'native_validation_rejected'
            : 'unconfirmed_after_click',
      )
      recordInspection({
        locationNativeValid: postNative.nativeValidationState,
        locationFailureCode: failCode,
      })
      return false
    }
    const currentBeforeBlur = findLocationInput(labels)
    if (
      currentBeforeBlur &&
      typeof document !== 'undefined' &&
      document.activeElement === currentBeforeBlur &&
      typeof currentBeforeBlur.blur === 'function'
    ) {
      currentBeforeBlur.blur()
    }
    await sleep(350)
    if (!confirmSelected()) {
      const current = findLocationInput(labels)
      const postNative = inspectLocationNativeValidation(current)
      const failCode = hasHumanChallenge() ? 3 : postNative.invalid ? 8 : 7
      recordFailure(
        failCode,
        failCode === 3
          ? 'challenge'
          : failCode === 8
            ? 'native_validation_rejected'
            : 'unconfirmed_after_click',
      )
      recordInspection({
        locationNativeValid: postNative.nativeValidationState,
        locationFailureCode: failCode,
      })
      return false
    }
    const confirmedInput = findLocationInput(labels) || input
    const postNative = inspectLocationNativeValidation(confirmedInput)
    storeLocationProof(proofSink, proof)
    if (proofSink && typeof proofSink === 'object') {
      bindLocationProofInvalidator(confirmedInput, proofSink)
    }
    recordInspection({
      locationGeoKind: proof.geoKind,
      locationNativeValid: postNative.nativeValidationState,
      locationFailureCode: 0,
    })
    return true
  }

  function contextError(error) {
    return /Extension context invalidated/i.test(error?.message || '')
      ? Object.assign(new Error('Extensão recarregada. Reabra a aba do Marketplace.'), {
          code: 'CONTEXT_INVALIDATED',
        })
      : error
  }
  const RUNTIME_MESSAGE_TIMEOUT_MS = 45_000
  function runtimeMessage(message, timeoutMs = RUNTIME_MESSAGE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        fn(value)
      }
      try {
        if (!chrome.runtime?.id)
          throw Object.assign(new Error('Extensão recarregada.'), { code: 'CONTEXT_INVALIDATED' })
        chrome.runtime.sendMessage(message, (response) => {
          try {
            const error = chrome.runtime.lastError
            if (error) return finish(reject, contextError(new Error(error.message)))
            if (!response?.ok)
              return finish(reject, new Error(response?.error || 'Falha na extensão.'))
            finish(resolve, response)
          } catch (error) {
            finish(reject, contextError(error))
          }
        })
        if (!settled && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return
            settled = true
            reject(
              Object.assign(new Error('Tempo limite ao aguardar resposta da extensão.'), {
                code: 'RUNTIME_MESSAGE_TIMEOUT',
              }),
            )
          }, timeoutMs)
        }
      } catch (error) {
        finish(reject, contextError(error))
      }
    })
  }
  let currentExecutionStage = 'initializing'
  let executionCancelled = false
  let executionCancelReason = ''
  let activeStageFlusher = null
  const CRITICAL_STAGE_FLUSH_SET = new Set([
    'filling_fields',
    'advance_dispatched',
    'audience_loading',
    'audience_mounted',
    'filling_location',
    'uploading_photos',
    'recovering_fields',
    'advancing_stage',
    'audience_ready',
    'selecting_groups',
    'groups_validating',
    'publishing',
    'confirming_publication',
  ])
  function setExecutionStage(stage) {
    if (typeof stage === 'string' && /^[a-z0-9_-]{1,40}$/.test(stage)) {
      const changed = currentExecutionStage !== stage
      currentExecutionStage = stage
      if (
        changed &&
        CRITICAL_STAGE_FLUSH_SET.has(stage) &&
        typeof activeStageFlusher === 'function'
      ) {
        activeStageFlusher(stage)
      }
    }
  }
  function startExecutionActivity(task) {
    executionCancelled = false
    executionCancelReason = ''
    if (!task?.jobId || !task.documentId) return () => {}
    const executionDocument = task.document || location.pathname
    const startedAt = Date.now()
    const deadlineMs = task.maxExecutionDeadlineAt ? Date.parse(task.maxExecutionDeadlineAt) : NaN
    const maxDurationMs = Number.isFinite(deadlineMs)
      ? Math.max(60_000, deadlineMs - startedAt)
      : 14 * 60 * 1000
    let stopped = false
    let lastFlushedStage = ''
    const ping = (explicitStage) => {
      if (stopped) return
      if (Date.now() - startedAt >= maxDurationMs) {
        stopped = true
        executionCancelled = true
        executionCancelReason = 'execution_deadline_exceeded'
        clearInterval(timer)
        return
      }
      const stageToSend =
        typeof explicitStage === 'string' && explicitStage ? explicitStage : currentExecutionStage
      lastFlushedStage = stageToSend
      void runtimeMessage(
        {
          type: 'AUTOFLOW_EXECUTION_ACTIVITY',
          jobId: task.jobId,
          document: executionDocument,
          documentId: task.documentId,
          stage: stageToSend,
        },
        15_000,
      ).catch((error) => {
        const msg = String(error?.message || '')
        if (
          error.code === 'CONTEXT_INVALIDATED' ||
          /Prazo máximo|expirou|tempo máximo/i.test(msg)
        ) {
          stopped = true
          executionCancelled = true
          executionCancelReason = /tempo máximo/i.test(msg)
            ? 'stage_timeout_exceeded'
            : /Prazo máximo/i.test(msg)
              ? 'execution_deadline_exceeded'
              : 'lease_rejected'
          clearInterval(timer)
        }
      })
    }
    activeStageFlusher = (nextStage) => {
      if (!stopped && nextStage && nextStage !== lastFlushedStage) {
        ping(nextStage)
      }
    }
    const timer = setInterval(ping, 15_000)
    ping()
    return () => {
      stopped = true
      activeStageFlusher = null
      clearInterval(timer)
    }
  }

  function photoCount() {
    const raw =
      typeof stageTextExcludingNotices === 'function'
        ? String(document.body?.innerText || '')
            .replace(String(document.getElementById?.('autoflow-notice')?.innerText || ''), ' ')
            .replace(
              String(document.getElementById?.('autoflow-start-error')?.innerText || ''),
              ' ',
            )
        : String(document.body?.innerText || '')
    const match = raw.match(/(?:Fotos?|Photos?)\s*(?:[\u00b7:-]\s*)?(\d+)\s*\/\s*20/i)
    return match ? Number(match[1]) : null
  }

  function photoInput() {
    const inputs = [...document.querySelectorAll('input[type="file"]')]
    let best = null,
      bestScore = -Infinity
    for (const input of inputs) {
      let score = 0
      const accept = normalize(input.getAttribute('accept'))
      if (accept.includes('image')) score += 300
      if (input.multiple) score += 120
      let node = input.parentElement
      for (let depth = 0; node && depth < 9; depth++, node = node.parentElement) {
        const text = normalize(node.innerText || node.textContent)
        if (text.includes('upload de fotos')) score += 600 - depth * 30
        else if (text.includes('adicione fotos') || text.includes('adicionar foto'))
          score += 420 - depth * 25
        const box = node.getBoundingClientRect()
        if (box.width > 0 && box.height > 0 && box.left < window.innerWidth * 0.45) score += 30
      }
      if (score > bestScore) {
        best = input
        bestScore = score
      }
    }
    return bestScore >= 300 ? best : null
  }

  function inspectPhotoUploadState(expectedCount = 0) {
    const input = photoInput()
    const selectedFileCount = Math.min(20, Math.max(0, Number(input?.files?.length) || 0))
    const rawAccepted = photoCount()
    const acceptedPhotoCount = rawAccepted === null ? null : Math.min(20, Math.max(0, rawAccepted))
    const expected = Math.min(20, Math.max(0, Number(expectedCount) || 0))
    const verified = Boolean(
      expected > 0 && acceptedPhotoCount !== null && acceptedPhotoCount === expected,
    )
    const evidence = photoEvidenceByExecution.get(activePhotoExecutionKey) || {}
    return {
      inputFound: Boolean(input),
      selectedFileCount,
      currentInputFileCount: selectedFileCount,
      acceptedPhotoCount,
      cumulativeSelectedCount: Number(evidence.cumulativeSelectedCount) || 0,
      cumulativeAcceptedCount: Number(evidence.cumulativeAcceptedCount) || 0,
      completedImageCount: Number(evidence.completedImageCount) || 0,
      pendingImageCount: Number(evidence.pendingImageCount) || 0,
      executionBinding: evidence.executionBinding || null,
      expectedCount: expected,
      verified,
    }
  }

  function fileFromBase64(dataBase64, name, mimeType) {
    const binary = atob(dataBase64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return new File([bytes], name, { type: mimeType || 'image/jpeg' })
  }

  const imageUploads = new Map()
  const photoEvidenceByExecution = new Map()
  let activePhotoExecutionKey = ''
  async function uploadImages(images, trace = () => {}, executionContext = {}) {
    if (!Array.isArray(images) || !images.length) {
      trace('photos_empty')
      return 0
    }
    const target = images.slice(0, 20)
    const key = JSON.stringify({
      jobId: executionContext.jobId || null,
      commandUid: executionContext.commandUid || null,
      leaseToken: executionContext.leaseToken || null,
      images: target.map((image) => image.url),
    })
    activePhotoExecutionKey = key
    let state = imageUploads.get(key)
    const initial = photoCount() || 0
    // After reload, a count alone does not prove the identity of existing photos.
    // Never resume blindly or let auto-publish treat a partial previous upload as verified.
    if (!state && initial > 0) {
      trace('photo_identity_unverified', { count: initial })
      throw Object.assign(
        new Error(
          'Fotos já presentes sem identificação verificável. Revise o formulário antes de publicar.',
        ),
        { failureCode: 'photo_identity_unverified' },
      )
    }
    if (initial >= target.length) {
      if (state) {
        photoEvidenceByExecution.set(key, {
          cumulativeSelectedCount: Math.max(state.cumulativeSelectedCount || 0, target.length),
          cumulativeAcceptedCount: Math.max(state.cumulativeAcceptedCount || 0, initial),
          completedImageCount: Math.max(state.completed?.size || 0, target.length),
          pendingImageCount: 0,
          executionBinding: state.executionBinding,
        })
      }
      return initial
    }
    if (!state) {
      state = {
        completed: new Set(),
        awaiting: null,
        cumulativeSelectedCount: 0,
        cumulativeAcceptedCount: 0,
        executionBinding: {
          jobId: executionContext.jobId || null,
          commandUid: executionContext.commandUid || '',
          documentId: executionContext.documentId || '',
        },
      }
      imageUploads.set(key, state)
    }
    if (state.awaiting) {
      if (initial === state.awaiting.before + 1) {
        state.completed.add(state.awaiting.index)
        state.awaiting = null
      } else {
        trace('photo_previous_pending', { index: state.awaiting.index + 1, count: initial })
        return initial
      }
    }
    for (let index = 0; index < target.length; index++) {
      if (state.completed.has(index)) continue
      let input = null
      for (let attempt = 0; attempt < 24 && !input; attempt++) {
        input = photoInput()
        if (!input) await sleep(250)
      }
      if (!input) {
        trace('photo_input_missing', { index: index + 1 })
        return photoCount() || 0
      }
      let response
      try {
        response = await runtimeMessage({ type: 'AUTOFLOW_FETCH_IMAGE', url: target[index].url })
      } catch (error) {
        if (error.code === 'CONTEXT_INVALIDATED') throw error
        const http = /^HTTP (\d{3})$/.exec(String(error.message || ''))
        trace(
          error.message === 'Endereço de imagem inválido.'
            ? 'photo_address_rejected'
            : 'photo_download_failed',
          {
            index: index + 1,
            ...(http ? { httpStatus: Number(http[1]) } : {}),
          },
        )
        return photoCount() || 0
      }
      trace('photo_downloaded', { index: index + 1 })
      const before = photoCount()
      if (before === null || before !== state.completed.size) {
        trace('photo_count_unverified', { index: index + 1, count: before ?? 0 })
        return before || 0
      }
      const transfer = new DataTransfer()
      transfer.items.add(
        fileFromBase64(
          response.dataBase64,
          target[index].name || `veiculo-${index + 1}.jpg`,
          target[index].mimeType || response.mimeType,
        ),
      )
      state.awaiting = { index, before }
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set
      if (setter) setter.call(input, transfer.files)
      else Object.defineProperty(input, 'files', { configurable: true, value: transfer.files })
      const selectedCount = Math.min(20, Number(input.files?.length) || transfer.files.length || 0)
      state.cumulativeSelectedCount += selectedCount
      state.cumulativeAcceptedCount = before
      photoEvidenceByExecution.set(key, {
        executionBinding: state.executionBinding,
        cumulativeSelectedCount: state.cumulativeSelectedCount,
        cumulativeAcceptedCount: state.cumulativeAcceptedCount,
        completedImageCount: state.completed.size,
        pendingImageCount: 1,
      })
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        await sleep(500)
        const accepted = photoCount()
        if (accepted === before + 1) {
          state.completed.add(index)
          state.awaiting = null
          state.cumulativeAcceptedCount = accepted
          photoEvidenceByExecution.set(key, {
            executionBinding: state.executionBinding,
            cumulativeSelectedCount: state.cumulativeSelectedCount,
            cumulativeAcceptedCount: accepted,
            completedImageCount: state.completed.size,
            pendingImageCount: 0,
          })
          trace('photo_accepted', { index: index + 1, count: accepted, selectedCount })
          break
        }
        if (accepted !== null && accepted !== before) {
          trace('photo_count_unverified', { index: index + 1, count: accepted, selectedCount })
          return accepted
        }
      }
      if (state.awaiting) {
        // Selected files inside <input type="file"> NEVER prove Facebook accepted the upload.
        trace('photo_accept_timeout', {
          index: index + 1,
          count: photoCount() || before,
          selectedCount,
        })
        return photoCount() || before
      }
    }
    return photoCount() || 0
  }

  function controlText(element) {
    const labelledBy =
      typeof document?.getElementById === 'function'
        ? String(element.getAttribute?.('aria-labelledby') || '')
            .split(/\s+/)
            .filter(Boolean)
            .map((id) => document.getElementById(id)?.textContent || '')
        : []
    return normalize(
      [
        element.innerText,
        element.textContent,
        element.getAttribute?.('aria-label'),
        element.getAttribute?.('title'),
        ...labelledBy,
      ]
        .filter(Boolean)
        .join(' '),
    )
  }
  function controlEnabled(element) {
    if (!element || !visible(element)) return false
    if (
      element.disabled ||
      element.getAttribute?.('aria-disabled') === 'true' ||
      element.getAttribute?.('data-disabled') === 'true'
    )
      return false
    if (element.closest?.('[aria-disabled="true"],[aria-hidden="true"],[hidden],[inert]'))
      return false
    if (
      typeof getComputedStyle === 'function' &&
      getComputedStyle(element).pointerEvents === 'none'
    )
      return false
    return true
  }

  function actionButton(names, exactOnly = false, options = {}) {
    const keys = names.map(normalize).filter(Boolean)
    const includeDisabled = Boolean(options?.includeDisabled)
    const returnAll = Boolean(options?.returnAll)
    const isCandidate = includeDisabled
      ? (element) => (typeof visible === 'function' ? visible(element) : Boolean(element))
      : controlEnabled
    const candidates = [
      ...document.querySelectorAll(
        'button,[role="button"],input[type="button"],input[type="submit"]',
      ),
    ].filter(isCandidate)
    const matches = []
    for (const button of candidates) {
      if (
        button.closest?.(
          '#autoflow-notice,#autoflow-start-error,[role="banner"],[aria-hidden="true"],[hidden],[inert]',
        )
      )
        continue
      const box =
        typeof elementRect === 'function' ? elementRect(button) : button.getBoundingClientRect()
      if (box && box.height > 0 && box.top >= 0 && box.top < 56) continue
      const labelledBy =
        typeof document?.getElementById === 'function'
          ? String(button.getAttribute?.('aria-labelledby') || '')
              .split(/\s+/)
              .filter(Boolean)
              .map((id) => document.getElementById(id)?.textContent || '')
          : []
      const text = controlText(button) || normalize(button.value)
      const ariaLabel = normalize(button.getAttribute?.('aria-label'))
      const values = [
        text,
        button.innerText,
        button.textContent,
        button.value,
        button.getAttribute?.('aria-label'),
        button.getAttribute?.('title'),
        ...labelledBy,
      ]
      const isMediaArrow = /\b(?:foto|photo|imagem|image|slide|carrossel|carousel|video)\b/.test(
        text + ' ' + ariaLabel,
      )
      if (isMediaArrow) continue
      const exact = keys.some((key) => values.some((value) => normalize(value) === key))
      const contained = keys.some((key) => exactOrPrefix(text, key) || text.includes(key))
      if (!exact && (exactOnly || !contained)) continue
      const inMainForm = Boolean(button.closest?.('[role="main"],form,[role="form"]'))
      let score = exact ? 1000 : 500
      if (box.left < window.innerWidth * 0.45) score += 180
      if (box.top > window.innerHeight * 0.55) score += 140
      if (inMainForm) score += 80
      if (ariaLabel && keys.includes(ariaLabel)) score += 60
      if (button.tagName === 'BUTTON') score += 40
      else if (button.getAttribute?.('role') === 'button') score += 20
      matches.push({ button, score, exact, inMainForm, enabled: controlEnabled(button) })
    }
    matches.sort((a, b) => b.score - a.score)
    if (returnAll) return matches
    return matches.length ? matches[0].button : null
  }

  function inspectPublishButton(names) {
    const enabledMatches = actionButton(names, true, { includeDisabled: false, returnAll: true })
    if (enabledMatches.length > 1) {
      // Deduplicate nested controls (e.g., span/role=button inside a button)
      const independent = enabledMatches.filter(
        (item, idx) =>
          !enabledMatches.some(
            (other, oIdx) =>
              oIdx !== idx &&
              (other.button.contains?.(item.button) || item.button.contains?.(other.button)),
          ),
      )
      if (independent.length > 1) {
        const topScore = independent[0].score
        const competing = independent.filter(
          (item) =>
            item.score === topScore ||
            (independent[0].inMainForm && item.inMainForm) ||
            Math.abs(topScore - item.score) <= 40,
        )
        if (competing.length > 1) {
          return {
            button: null,
            state: 'ambiguous',
            stateCode: 0,
            candidateCount: competing.length,
          }
        }
      }
    }
    if (enabledMatches.length >= 1) {
      return {
        button: enabledMatches[0].button,
        state: 'enabled',
        stateCode: 2,
        candidateCount: 1,
      }
    }
    const disabledMatches = actionButton(names, true, { includeDisabled: true, returnAll: true })
    if (disabledMatches.length >= 1) {
      return {
        button: disabledMatches[0].button,
        state: 'disabled',
        stateCode: 1,
        candidateCount: disabledMatches.length,
      }
    }
    return { button: null, state: 'missing', stateCode: 0, candidateCount: 0 }
  }

  function firePointerClick(element) {
    element.focus?.({ preventScroll: true })
    const box = typeof elementRect === 'function' ? elementRect(element) : null
    const coords =
      box && box.width > 0 && box.height > 0
        ? {
            clientX: Math.round(box.left + box.width / 2),
            clientY: Math.round(box.top + box.height / 2),
          }
        : {}
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      ...coords,
    }
    try {
      element.dispatchEvent(
        new PointerEvent('pointerdown', {
          ...init,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )
    } catch {
      /* navegador sem PointerEvent */
    }
    element.dispatchEvent(new MouseEvent('mousedown', init))
    try {
      element.dispatchEvent(
        new PointerEvent('pointerup', {
          ...init,
          buttons: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )
    } catch {
      /* navegador sem PointerEvent */
    }
    element.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }))
    element.click()
  }

  function inspectActionButton(names, exactOnly = true) {
    const enabled = actionButton(names, exactOnly)
    if (enabled) return { button: enabled, state: 'enabled', stateCode: 2 }
    const disabled = actionButton(names, exactOnly, { includeDisabled: true })
    if (disabled) return { button: disabled, state: 'disabled', stateCode: 1 }
    return { button: null, state: 'missing', stateCode: 0 }
  }

  function waitForDom(test, timeout = 20000, pollInterval = 350) {
    const current = test()
    if (current) return Promise.resolve(current)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        observer.disconnect()
        clearInterval(poll)
        clearTimeout(deadline)
        resolve(value)
      }
      const check = () => {
        const value = test()
        if (value) finish(value)
      }
      const observer = new MutationObserver(check)
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [
          'aria-busy',
          'aria-disabled',
          'aria-checked',
          'aria-expanded',
          'aria-invalid',
          'aria-selected',
          'aria-controls',
          'aria-activedescendant',
          'data-disabled',
          'disabled',
          'href',
          'tabindex',
          'hidden',
          'aria-hidden',
          'value',
        ],
      })
      const poll = setInterval(check, pollInterval)
      const deadline = setTimeout(() => finish(null), timeout)
    })
  }

  function hasHumanChallenge() {
    const text = normalize(document.body?.innerText || '')
    return [
      'captcha',
      'confirme que voce e humano',
      'verificacao de seguranca',
      'security check',
    ].some((value) => text.includes(value))
  }

  function marketplaceSessionStatus() {
    const activeBuild =
      typeof buildInfo !== 'undefined' ? buildInfo : globalThis.AUTOFLOW_EXTENSION_BUILD || null
    const activeSelectorCfg =
      typeof selectorConfig !== 'undefined'
        ? selectorConfig
        : globalThis.AUTOFLOW_SELECTOR_CONFIG || null
    const buildMeta = {
      buildFingerprint: String(activeBuild?.buildFingerprint || ''),
      executionEngineVersion:
        typeof EXECUTION_ENGINE_VERSION !== 'undefined'
          ? EXECUTION_ENGINE_VERSION
          : String(activeBuild?.executionEngineVersion || ''),
      evidenceContractVersion:
        typeof EVIDENCE_CONTRACT_VERSION !== 'undefined'
          ? EVIDENCE_CONTRACT_VERSION
          : String(activeBuild?.evidenceContractVersion || ''),
      selectorConfigVersion: String(activeSelectorCfg?.version || ''),
      documentState: typeof document !== 'undefined' ? String(document.readyState || '') : '',
    }
    const page = normalize(document.body?.innerText || '')
    if (hasHumanChallenge())
      return {
        ready: false,
        blocked: true,
        reason: 'Confirme a verificação de segurança do Facebook.',
        failureCode: 'facebook_checkpoint_required',
        ...buildMeta,
      }
    if (
      document.querySelector('input[type="password"]') ||
      page.includes('entrar no facebook') ||
      page.includes('log in to facebook')
    )
      return {
        ready: false,
        blocked: true,
        reason: 'Entre na sua conta do Facebook nesta aba.',
        failureCode: 'facebook_auth_required',
        ...buildMeta,
      }
    let form = null
    if (typeof document.querySelectorAll === 'function') {
      const formControlSelector =
        'input[type="file"], select, [role="combobox"], textarea, [contenteditable="true"]'
      const isControlVisible = (el) => (typeof visible === 'function' ? visible(el) : Boolean(el))
      const isValidMarketplaceControl = (el) => {
        if (!el) return false
        if (
          el.closest?.(
            '[role="banner"],[role="navigation"],[role="complementary"],#autoflow-notice,#autoflow-start-error,[aria-hidden="true"],[hidden],[inert]',
          )
        )
          return false
        if (typeof isGlobalSearchControl === 'function' && isGlobalSearchControl(el)) return false
        return el.tagName === 'INPUT' && el.getAttribute?.('type') === 'file'
          ? true
          : isControlVisible(el)
      }
      const scopes = [...document.querySelectorAll('[role="main"],form')].filter(isControlVisible)
      for (const scope of scopes) {
        const matched = [...scope.querySelectorAll(formControlSelector)].find(
          isValidMarketplaceControl,
        )
        if (matched) {
          form = matched
          break
        }
      }
      if (!form && !scopes.length) {
        form = [...document.querySelectorAll(formControlSelector)].find(isValidMarketplaceControl)
      }
    } else {
      form = document.querySelector(
        'input[type="file"], [role="combobox"], textarea, [contenteditable="true"]',
      )
    }
    return form
      ? { ready: true, ...buildMeta }
      : {
          ready: false,
          reason: 'O formulário de veículo ainda não está disponível.',
          failureCode: 'marketplace_form_timeout',
          ...buildMeta,
        }
  }

  function marketplaceStage() {
    return inspectMarketplaceStage().stage
  }

  function stageActionNames(kind) {
    if (kind === 'advance')
      return stageLabels('details', 'advanceButton', ['Avançar', 'Next', 'Siguiente'])
    if (kind === 'publish')
      return stageLabels('groups', 'publishButton', ['Postar', 'Publicar', 'Publish', 'Post'])
    return []
  }

  function stageTextExcludingNotices() {
    const body = document.body
    if (!body) return ''
    const notices = [
      document.getElementById?.('autoflow-notice'),
      document.getElementById?.('autoflow-start-error'),
    ].filter(Boolean)
    let raw = String(body.innerText || '')
    for (const notice of notices) {
      const fragment = String(notice.innerText || '').trim()
      if (fragment) raw = raw.replace(fragment, ' ')
    }
    return normalize(raw)
  }

  function stageHeadingMatched(stageName, fallback = []) {
    const keys = stageLabels(stageName, 'headings', fallback).map(normalize).filter(Boolean)
    if (!keys.length) return false
    const title = normalize(document.title || '')
    if (title && keys.some((key) => title.includes(key))) return true
    const nodes = [...document.querySelectorAll('h1,h2,h3,[role="heading"],span,div')].filter(
      (element) => {
        if (!visible(element)) return false
        if (
          element.closest?.(
            '#autoflow-notice,#autoflow-start-error,[role="banner"],[aria-hidden="true"],[hidden],[inert]',
          )
        )
          return false
        const text = normalize(element.innerText || element.textContent)
        return Boolean(text && text.length <= 120)
      },
    )
    return nodes.some((node) => {
      const text = normalize(node.innerText || node.textContent)
      return keys.some((key) => text === key || text.includes(key))
    })
  }

  function hasPublishErrorBanner() {
    const errorPatterns = [
      'nao foi possivel publicar',
      'erro ao publicar',
      'algo deu errado',
      'could not publish',
      'unable to publish',
      'something went wrong',
      'tente novamente mais tarde',
      'try again later',
    ]
    const alerts = [...document.querySelectorAll('[role="alert"]')].filter(
      (el) => visible(el) && !el.closest?.('#autoflow-notice,#autoflow-start-error'),
    )
    return alerts.some((alert) => {
      const text = normalize(alert.innerText || alert.textContent)
      return errorPatterns.some((pattern) => text.includes(pattern))
    })
  }

  function formValidationIssues() {
    const root = typeof rootScope === 'function' ? rootScope() : document.body
    if (!root) return 0
    const invalidControls = [
      ...root.querySelectorAll(
        'input:invalid,select:invalid,textarea:invalid,[aria-invalid="true"]',
      ),
    ].filter((el) => visible(el) && !el.closest?.('#autoflow-notice,#autoflow-start-error'))
    const alerts = [...root.querySelectorAll('[role="alert"]')].filter(
      (el) => visible(el) && !el.closest?.('#autoflow-notice,#autoflow-start-error'),
    )
    return Math.min(20, invalidControls.length + alerts.length)
  }

  function inspectMarketplaceStage() {
    if (hasHumanChallenge() || document.querySelector?.('input[type="password"]')) {
      return {
        stage: 'unknown',
        stageCode: 0,
        urlMatched: 0,
        headingMatched: 0,
        buttonState: 0,
        hasGroupControls: false,
        confirmationKind: 0,
      }
    }
    const pathname = String(location?.pathname || '').replace(/\/+$/, '')
    const searchParams = new URLSearchParams(String(location?.search || ''))
    const stepParam = normalize(searchParams.get('step'))
    const expectedAudienceStep = normalize(selectorConfig.stages?.groups?.stepParam || 'audience')
    const isCreateVehiclePath = pathname === '/marketplace/create/vehicle'
    const urlIsAudience = isCreateVehiclePath && stepParam === expectedAudienceStep
    const isItemUrl = /\/marketplace\/item\/[A-Za-z0-9_-]+/.test(pathname)
    const confirmTexts = stageLabels('published', 'confirmTexts', [
      'seu classificado foi publicado',
      'classificado publicado',
      'anuncio publicado',
      'your listing is live',
      'listing published',
    ])
      .map(normalize)
      .filter(Boolean)
    const pageText = stageTextExcludingNotices()
    const hasConfirmText =
      !hasPublishErrorBanner() && confirmTexts.some((phrase) => pageText.includes(phrase))
    if (isItemUrl || hasConfirmText) {
      return {
        stage: 'published',
        stageCode: 3,
        urlMatched: isItemUrl ? 1 : 0,
        headingMatched: hasConfirmText ? 1 : 0,
        buttonState: 0,
        hasGroupControls: false,
        confirmationKind: isItemUrl ? 1 : 3,
      }
    }
    const publishBtn = inspectActionButton(stageActionNames('publish'), true)
    const advanceExact = inspectActionButton(stageActionNames('advance'), true)
    const advanceBtn =
      advanceExact.stateCode > 0
        ? advanceExact
        : inspectActionButton(stageActionNames('advance'), false)
    const groupsHeading = stageHeadingMatched('groups', [
      'anunciar em mais locais',
      'anunciar nos seus grupos',
      'list in more places',
      'publicar en mas lugares',
    ])
    const groupControls = groupCheckboxes()
    const hasGroupControls = groupControls.length > 0
    const audienceBusy = [...groupControls, publishBtn.button].some((control) =>
      Boolean(control?.closest?.('[aria-busy="true"]')),
    )
    if (urlIsAudience) {
      const stageMounted = publishBtn.stateCode > 0 || hasGroupControls
      if (stageMounted) {
        return {
          stage: 'groups',
          stageCode: 2,
          urlMatched: 1,
          headingMatched: groupsHeading ? 1 : 0,
          buttonState: publishBtn.stateCode,
          hasGroupControls,
          audienceBusy,
          confirmationKind: 0,
        }
      }
      return {
        stage: 'unknown',
        stageCode: 0,
        urlMatched: 1,
        headingMatched: 0,
        buttonState: 0,
        hasGroupControls: false,
        confirmationKind: 0,
      }
    }
    // The listing audience step only exists inside the Marketplace create flow. A generic
    // Facebook Groups page (e.g. /groups/feed), an external redirect or the isolated word
    // "Grupos" is never evidence that the vehicle form advanced.
    const isListingCreatePath = /^\/marketplace\/create(?:\/|$)/.test(pathname)
    if (
      isListingCreatePath &&
      ((groupsHeading && (publishBtn.stateCode > 0 || hasGroupControls)) ||
        (publishBtn.stateCode === 2 && advanceBtn.stateCode === 0))
    ) {
      return {
        stage: 'groups',
        stageCode: 2,
        urlMatched: 0,
        headingMatched: groupsHeading ? 1 : 0,
        buttonState: publishBtn.stateCode,
        hasGroupControls,
        audienceBusy,
        confirmationKind: 0,
      }
    }
    const detailsHeading = stageHeadingMatched('details', [
      'veiculo a venda',
      'vehicle for sale',
      'vehiculo en venta',
    ])
    const detailsScope = typeof rootScope === 'function' ? rootScope() : document.body
    const hasDetailsControls = Boolean(
      detailsScope &&
      [
        ...(detailsScope.querySelectorAll?.(
          'input[type="file"],select,[role="combobox"],textarea',
        ) || []),
      ].some(
        (el) =>
          !isChromeElement(el) &&
          !isGlobalSearchControl(el) &&
          (el.getAttribute?.('type') === 'file' || visible(el)),
      ),
    )
    if (advanceBtn.stateCode > 0 || (isCreateVehiclePath && hasDetailsControls)) {
      return {
        stage: 'details',
        stageCode: 1,
        urlMatched: isCreateVehiclePath ? 1 : 0,
        headingMatched: detailsHeading ? 1 : 0,
        buttonState: advanceBtn.stateCode,
        hasGroupControls: false,
        confirmationKind: 0,
      }
    }
    return {
      stage: 'unknown',
      stageCode: 0,
      urlMatched: isCreateVehiclePath ? 1 : 0,
      headingMatched: 0,
      buttonState: 0,
      hasGroupControls: false,
      confirmationKind: 0,
    }
  }

  function stageDiagnosticFields(info) {
    return {
      stageCode: Number(info?.stageCode) || 0,
      urlMatched: info?.urlMatched ? 1 : 0,
      headingMatched: info?.headingMatched ? 1 : 0,
      buttonState: Number(info?.buttonState) || 0,
      controlsConfirmed: info?.controlsConfirmed ? 1 : 0,
      stabilityObservations: Math.min(5, Number(info?.stabilityObservations) || 0),
    }
  }

  async function advanceToGroups(repair, beforeAdvance, options = {}) {
    const traceFn = typeof options?.trace === 'function' ? options.trace : () => {}
    const names =
      typeof stageActionNames === 'function' ? stageActionNames('advance') : ['Avançar', 'Next']
    const isChallenge = () => typeof hasHumanChallenge === 'function' && hasHumanChallenge()
    const isEnabled = (el) =>
      typeof controlEnabled === 'function' ? controlEnabled(el) : Boolean(el)
    const findNext = () => actionButton(names, true) || actionButton(names, false)
    const audienceObservation = { signature: '', stabilityObservations: 0 }
    const observeStableAudience = () => {
      const stage =
        typeof inspectMarketplaceStage === 'function'
          ? inspectMarketplaceStage()
          : { stage: marketplaceStage(), hasGroupControls: false, buttonState: 0 }
      const controlsConfirmed =
        stage.stage === 'groups' &&
        !stage.audienceBusy &&
        (stage.hasGroupControls === true || stage.buttonState > 0)
      if (!controlsConfirmed) {
        audienceObservation.signature = ''
        audienceObservation.stabilityObservations = 0
        return false
      }
      const signature = `${stage.hasGroupControls ? 1 : 0}:${stage.buttonState || 0}:${stage.headingMatched || 0}`
      audienceObservation.stabilityObservations =
        audienceObservation.signature === signature
          ? audienceObservation.stabilityObservations + 1
          : 1
      audienceObservation.signature = signature
      return audienceObservation.stabilityObservations >= 2
        ? {
            ...stage,
            controlsConfirmed: true,
            stabilityObservations: audienceObservation.stabilityObservations,
          }
        : false
    }
    const recordAdvanceButton = () => {
      if (typeof inspectActionButton !== 'function') return
      const exact = inspectActionButton(names, true)
      const inspected = exact.stateCode > 0 ? exact : inspectActionButton(names, false)
      traceFn('advance_button_checked', {
        buttonState: inspected.stateCode,
        formInvalidCount: typeof formValidationIssues === 'function' ? formValidationIssues() : 0,
      })
    }
    const currentStage =
      typeof inspectMarketplaceStage === 'function' ? inspectMarketplaceStage() : null
    if (
      currentStage?.stage === 'groups' &&
      (currentStage.hasGroupControls || currentStage.buttonState > 0)
    ) {
      const stableStage = await waitForDom(observeStableAudience, 1500)
      if (!stableStage) return false
      const stage =
        typeof inspectMarketplaceStage === 'function'
          ? inspectMarketplaceStage()
          : { stage: marketplaceStage(), hasGroupControls: false, buttonState: 0, urlMatched: 0 }
      traceFn(
        'stage_checked',
        stageDiagnosticFields({
          ...stage,
          controlsConfirmed: true,
          stabilityObservations: audienceObservation.stabilityObservations,
        }),
      )
      if (typeof setExecutionStage === 'function') setExecutionStage('audience_ready')
      options?.onAudienceReady?.({
        state: 'audience_ready',
        stable: true,
        controlsConfirmed: true,
        stabilityObservations: audienceObservation.stabilityObservations,
        hasGroupControls: stage.hasGroupControls ? 1 : 0,
        buttonState: Number(stage.buttonState) || 0,
        urlMatched: stage.urlMatched ? 1 : 0,
      })
      return true
    }
    recordAdvanceButton()
    const preflight = typeof options?.preflight === 'function' ? options.preflight : null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (isChallenge()) return false
      // A disabled "Avançar" with a required field still unconfirmed is never clicked nor
      // waited on: focus on that field, repair it only if a retry can change the outcome.
      if (preflight) {
        let pre = preflight()
        if (!pre.ready) {
          if (!pre.retryable || !repair) {
            recordAdvanceButton()
            return false
          }
          if ((await repair(attempt)) === false) return false
          pre = preflight()
          if (!pre.ready) {
            recordAdvanceButton()
            if (!pre.retryable) return false
            continue
          }
        }
      }
      const buttonState =
        typeof inspectActionButton === 'function'
          ? inspectActionButton(names, true).stateCode ||
            inspectActionButton(names, false).stateCode
          : 0
      let button = await waitForDom(
        findNext,
        buttonState === 1 && preflight ? 2500 : attempt === 0 ? 8000 : 5000,
      )
      if (!button && repair) {
        if ((await repair(attempt)) === false) return false
        button = await waitForDom(findNext, preflight ? 2500 : 6000)
      }
      if (!button) {
        recordAdvanceButton()
        continue
      }
      button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' })
      await sleep(350)
      if (isChallenge()) return false
      if (beforeAdvance && (await beforeAdvance()) === false) return false
      const current = findNext() || button
      if (!isEnabled(current) || isChallenge()) {
        recordAdvanceButton()
        continue
      }
      traceFn('advance_button_checked', {
        buttonState: 2,
        formInvalidCount: typeof formValidationIssues === 'function' ? formValidationIssues() : 0,
      })
      if (typeof setExecutionStage === 'function') setExecutionStage('advance_dispatched')
      traceFn('stage_transition', { stage: 'advance_dispatched', stageStateCode: 2 })
      firePointerClick(current)
      let loadingTraced = false
      const advanced = await waitForDom(() => {
        if (isChallenge()) return false
        const stableStage = observeStableAudience()
        if (stableStage) return stableStage
        if (typeof setExecutionStage === 'function') setExecutionStage('audience_loading')
        if (!loadingTraced) {
          loadingTraced = true
          traceFn('stage_transition', { stage: 'audience_loading', stageStateCode: 3 })
        }
        return false
      }, 9000)
      if (advanced) {
        if (typeof setExecutionStage === 'function') setExecutionStage('audience_mounted')
        traceFn('stage_transition', { stage: 'audience_mounted', stageStateCode: 4 })
        if (typeof setExecutionStage === 'function') setExecutionStage('audience_ready')
        traceFn('stage_transition', { stage: 'audience_ready', stageStateCode: 5 })
        const stage =
          typeof inspectMarketplaceStage === 'function'
            ? advanced
            : { stage: marketplaceStage(), hasGroupControls: false, buttonState: 0, urlMatched: 0 }
        const evidence = {
          state: 'audience_ready',
          stable: true,
          controlsConfirmed: true,
          stabilityObservations: audienceObservation.stabilityObservations,
          hasGroupControls: stage.hasGroupControls ? 1 : 0,
          buttonState: Number(stage.buttonState) || 0,
          urlMatched: stage.urlMatched ? 1 : 0,
        }
        options?.onAudienceReady?.(evidence)
        traceFn('stage_checked', stageDiagnosticFields({ ...stage, ...evidence }))
        return true
      }
      if (isChallenge()) return false
      traceFn('stage_transition_timeout', { stage: 'audience_loading', stageStateCode: 3 })
      if (attempt < 2 && repair) {
        if ((await repair(attempt)) === false) {
          if (typeof setExecutionStage === 'function') setExecutionStage('stage_transition_timeout')
          return false
        }
        continue
      }
      if (typeof setExecutionStage === 'function') setExecutionStage('stage_transition_timeout')
      if (repair) await repair(attempt)
      return false
    }
    return false
  }

  function groupTarget(raw) {
    const value = String(raw || '').trim()
    const parts = value
      .split('|')
      .map((part) => part.trim())
      .filter(Boolean)
    const urlPart =
      parts.find((part) => /^https?:\/\/(?:www\.|m\.)?facebook\.com\/groups\//i.test(part)) || ''
    const idMatch = urlPart.match(/\/groups\/([a-z0-9._-]+)(?=[/?#]|$)/i)
    const name = parts.find((part) => part !== urlPart) || (!urlPart ? value : '')
    return {
      raw: value,
      name,
      normalizedName: normalize(name),
      groupId: String(idMatch?.[1] || '')
        .trim()
        .toLowerCase(),
    }
  }

  function checkboxState(checkbox) {
    return checkbox instanceof HTMLInputElement
      ? checkbox.checked
      : checkbox.getAttribute('aria-checked') === 'true'
  }

  function checkboxDisabled(checkbox) {
    return Boolean(
      !checkbox ||
      checkbox.disabled ||
      checkbox.getAttribute?.('aria-disabled') === 'true' ||
      checkbox.getAttribute?.('data-disabled') === 'true' ||
      checkbox.closest?.('[aria-disabled="true"],[inert]'),
    )
  }

  function isGroupCheckbox(checkbox) {
    if (!checkbox || !visible(checkbox)) return false
    if (checkbox.getAttribute?.('role') === 'switch') return false
    if (
      checkbox.closest?.(
        '#autoflow-notice,#autoflow-start-error,[role="banner"],[aria-hidden="true"],[hidden],[inert]',
      )
    )
      return false
    const nonGroupHints = (
      selectorConfig.stages?.groups?.nonGroupToggleHints || [
        'ocultar dos amigos',
        'hide from friends',
        'ocultar a amigos',
        'ocultar de amigos',
      ]
    )
      .map(normalize)
      .filter(Boolean)
    const ownText = controlText(checkbox)
    if (ownText && nonGroupHints.some((hint) => ownText.includes(hint))) return false
    let node = checkbox.parentElement
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      if (node.querySelectorAll('input[type="checkbox"],[role="checkbox"]').length !== 1) break
      const rowText = normalize(node.innerText || node.textContent)
      if (rowText && rowText.length <= 160 && nonGroupHints.some((hint) => rowText.includes(hint)))
        return false
    }
    return true
  }

  function groupCheckboxes() {
    return [...document.querySelectorAll('input[type="checkbox"],[role="checkbox"]')].filter(
      isGroupCheckbox,
    )
  }

  function countSelectedGroups() {
    const domChecked = groupCheckboxes().filter(checkboxState).length
    let uiCount = 0
    const text = stageTextExcludingNotices()
    const match = text.match(/\b(\d{1,2})\s*(?:de|of)\s*20\s*(?:grupos|groups|locais|places)?\b/)
    const slashMatch = String(document.body?.innerText || '').match(
      /(?:grupos|locais|groups|places)[^\n]{0,40}?\b(\d{1,2})\s*\/\s*20\b/i,
    )
    const parsed = Number(slashMatch?.[1] || match?.[1] || 0)
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_MARKETPLACE_GROUPS)
      uiCount = parsed
    return Math.min(MAX_MARKETPLACE_GROUPS, Math.max(domChecked, uiCount))
  }

  function hasUnexpectedSelectedGroups(expectedCount, outcomes) {
    if (countSelectedGroups() > expectedCount) return true
    const confirmed = outcomes.filter((outcome) => outcome.status === 'confirmed')
    return readGroupRows().some(
      (row) =>
        checkboxState(row.checkbox) &&
        !confirmed.some((outcome) =>
          outcome.observedGroupId
            ? row.distinctIds.length === 1 && row.observedGroupId === outcome.observedGroupId
            : row.name === normalize(outcome.observedName) && row.distinctIds.length === 0,
        ),
    )
  }

  function rowVisibleGroupLabel(row) {
    const rawLines = String(row?.innerText || row?.textContent || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    for (const line of rawLines) {
      const norm = normalize(line)
      if (!norm) continue
      if (
        /^(?:\d+(?:[.,]\d+)?\s*(?:mil|k|m|mi)?\s*(?:membros|members|miembros)|grupo\s+(?:publico|privado)|public\s+group|private\s+group)$/i.test(
          norm,
        )
      )
        continue
      return line
    }
    return ''
  }

  function rowRestrictionReason(row) {
    const text = normalize(
      String(row?.innerText || row?.textContent || '')
        .split(/\r?\n/)
        .slice(1)
        .join(' '),
    )
    if (!text) return ''
    if (
      text.includes('somente administradores') ||
      text.includes('apenas administradores') ||
      text.includes('admins only') ||
      text.includes('aguardando aprovacao') ||
      text.includes('pending approval') ||
      text.includes('restrito') ||
      text.includes('restricted') ||
      text.includes('nao permitido') ||
      text.includes('not allowed') ||
      text.includes('nao e possivel publicar') ||
      text.includes('cannot post')
    ) {
      return 'platform_restriction_text'
    }
    return ''
  }

  function readGroupRows(checkboxes = groupCheckboxes()) {
    return checkboxes.flatMap((checkbox) => {
      let row = null
      let node = checkbox
      for (let depth = 0; node && depth < 9; depth++, node = node.parentElement) {
        const count = node.querySelectorAll('input[type="checkbox"],[role="checkbox"]').length
        if (count > 1) break
        if (count === 1) {
          row = node
          if (node.querySelector('a[href*="/groups/"]')) break
        }
      }
      if (!row) return []
      const link = row.querySelector('a[href*="/groups/"]')
      const href = String(link?.getAttribute?.('href') || '')
      const observedIds = [
        href.match(
          /^(?:https?:\/\/(?:www\.|m\.)?facebook\.com)?\/groups\/([a-z0-9._-]+)(?=[/?#]|$)/i,
        )?.[1],
        row.getAttribute?.('data-group-id'),
        checkbox.getAttribute?.('data-group-id'),
      ]
        .map((value) =>
          String(value || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean)
      const distinctIds = [...new Set(observedIds)]
      const observedGroupId = distinctIds[0] || ''
      const rawName =
        link?.innerText ||
        link?.textContent ||
        checkbox.getAttribute?.('aria-label') ||
        rowVisibleGroupLabel(row) ||
        ''
      const observedName = String(rawName).trim()
      return [
        {
          checkbox,
          row,
          distinctIds,
          observedGroupId,
          observedName,
          name: normalize(observedName),
        },
      ]
    })
  }

  function groupRow(target, rows = readGroupRows()) {
    const sameName = rows.filter((item) => item.name && item.name === target.normalizedName)
    const matches = target.groupId
      ? rows.filter((item) => item.distinctIds.includes(target.groupId))
      : sameName
    if (matches.some((item) => item.distinctIds.length > 1))
      return { identityMismatch: true, candidates: matches }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return { ambiguous: true, candidates: matches }
    const sameNameDifferentIdentity = sameName.filter((item) => item.observedGroupId)
    if (sameNameDifferentIdentity.length)
      return { identityMismatch: true, candidates: sameNameDifferentIdentity }
    const visibleWithoutIdMatches = sameName.filter((item) => !item.observedGroupId)
    if (visibleWithoutIdMatches.length === 1) {
      return { identityUnobservable: true, candidates: visibleWithoutIdMatches }
    }
    if (visibleWithoutIdMatches.length > 1) {
      return {
        ambiguous: true,
        identityUnobservable: true,
        candidates: visibleWithoutIdMatches,
      }
    }
    return null
  }

  function groupsScroller(checkboxes = groupCheckboxes()) {
    const isScrollableY = (el) => {
      if (!el || !visible(el) || el.scrollHeight <= el.clientHeight + 16) return false
      if (typeof getComputedStyle === 'function') {
        const overflowY = String(getComputedStyle(el)?.overflowY || '').toLowerCase()
        if (overflowY === 'hidden' || overflowY === 'clip') return false
      }
      return true
    }
    if (checkboxes.length > 0) {
      const ancestorCounts = new Map()
      for (const cb of checkboxes) {
        let node = cb.parentElement
        for (let depth = 0; node && depth < 14; depth++, node = node.parentElement) {
          if (!isScrollableY(node)) continue
          ancestorCounts.set(node, (ancestorCounts.get(node) || 0) + 1)
          break
        }
      }
      if (ancestorCounts.size > 0) {
        const best = [...ancestorCounts.entries()].sort((a, b) => {
          if (b[1] !== a[1]) return b[1] - a[1]
          return b[0].scrollHeight - b[0].clientHeight - (a[0].scrollHeight - a[0].clientHeight)
        })[0]?.[0]
        if (best) return best
      }
    }
    const candidates = [...document.querySelectorAll('div')].filter((element) => {
      if (!isScrollableY(element) || element.scrollHeight <= element.clientHeight + 30) return false
      const box = elementRect(element)
      return box.left < window.innerWidth * 0.45 && box.height > 180
    })
    return (
      candidates.sort(
        (a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
      )[0] || document.scrollingElement
    )
  }

  function parseGroupMemberCount(rawText) {
    const text = String(rawText || '').replace(/\u00a0/g, ' ')
    if (!text) return { count: null, raw: '', approximate: false }
    const patterns = [
      // Abbreviated PT-BR / ES-ES / EN-US formats: "1,2 mil membros", "21,2 mil membros", "1,5 mi membros", "12.4K members", "1.2M members"
      /(\d+(?:[.,]\d+)?)\s*(milh[oõ]es|milh[aã]o|millones|mill[oó]n|millions?|mi|mil|m|k)\s*(?:de\s+)?(?:membros|members|miembros)\b/i,
      // Exact numeric formats: "850 membros", "1.250 membros", "1,250 members", "12 400 membros"
      /(\d{1,3}(?:[.,\s]\d{3})+|\d+)\s*(?:membros|members|miembros)\b/i,
    ]
    const abbrMatch = text.match(patterns[0])
    if (abbrMatch) {
      const rawNumber = abbrMatch[1]
      const unit = normalize(abbrMatch[2])
      let multiplier = 1
      if (['mil', 'k'].includes(unit)) multiplier = 1000
      else if (
        ['mi', 'm', 'milhao', 'milhoes', 'million', 'millions', 'millon', 'millones'].includes(unit)
      )
        multiplier = 1_000_000
      const parsed = Number(rawNumber.replace(',', '.'))
      if (Number.isFinite(parsed) && parsed > 0) {
        const count = Math.round(parsed * multiplier)
        if (count > 0 && count <= 500_000_000) {
          return {
            count,
            raw: abbrMatch[0].replace(/\s+/g, ' ').trim().slice(0, 80),
            approximate: true,
          }
        }
      }
    }
    const exactMatch = text.match(patterns[1])
    if (exactMatch) {
      const digits = exactMatch[1].replace(/[.,\s]/g, '')
      const count = Number(digits)
      if (Number.isSafeInteger(count) && count > 0 && count <= 500_000_000) {
        return {
          count,
          raw: exactMatch[0].replace(/\s+/g, ' ').trim().slice(0, 80),
          approximate: false,
        }
      }
    }
    return { count: null, raw: '', approximate: false }
  }

  function extractGroupPrivacy(rawText) {
    const text = normalize(rawText)
    if (!text) return ''
    if (/\b(?:grupo privado|private group|privado|private)\b/.test(text)) return 'Privado'
    if (/\b(?:grupo publico|public group|publico|public)\b/.test(text)) return 'Público'
    return ''
  }

  function extractGroupMetadataFromCheckbox(checkbox, capReached, collectedAt) {
    if (!checkbox) return null
    let row = checkbox
    let node = checkbox.parentElement
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      const count = node.querySelectorAll('input[type="checkbox"],[role="checkbox"]').length
      if (count !== 1) break
      row = node
      const rowText = String(row.innerText || row.textContent || '').trim()
      if (
        rowText.length > 0 &&
        (row.querySelector('a[href*="/groups/"]') || rowText.includes('\n'))
      )
        break
    }
    const link = row.querySelector('a[href*="/groups/"]')
    const href = String(link?.getAttribute?.('href') || '').trim()
    const idFromHref = href.match(/\/groups\/([^/?#]+)/i)?.[1] || ''
    const idFromAttr = String(
      row.getAttribute?.('data-group-id') || checkbox.getAttribute?.('data-group-id') || '',
    ).trim()
    const groupKey = (idFromHref || idFromAttr).slice(0, 140)
    const url = groupKey ? `https://www.facebook.com/groups/${groupKey}` : ''
    const rawRowText = String(row.innerText || row.textContent || '').trim()
    const lines = rawRowText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const linkName = String(link?.innerText || link?.textContent || '').trim()
    const ariaName = String(checkbox.getAttribute?.('aria-label') || '').trim()
    const candidateName =
      linkName ||
      ariaName ||
      lines.find(
        (line) =>
          !/(?:membros|members|miembros|grupo publico|grupo privado|public group|private group)/i.test(
            normalize(line),
          ),
      ) ||
      lines[0] ||
      ''
    const name = candidateName.replace(/\s+/g, ' ').trim().slice(0, 180)
    if (!name && !groupKey) return null
    const parsedMembers = parseGroupMemberCount(rawRowText)
    const privacy = extractGroupPrivacy(rawRowText)
    const normalizedRow = normalize(rawRowText)
    const restricted =
      /\b(?:somente administradores|apenas administradores|only admins|nao e possivel publicar|cannot post|restrito|restricted|aguardando aprovacao|pending approval)\b/.test(
        normalizedRow,
      )
    let availabilityStatus = 'available'
    if (restricted) availabilityStatus = 'restricted'
    else if (!checkboxState(checkbox) && checkboxDisabled(checkbox))
      availabilityStatus = capReached ? 'available' : 'unknown'
    return {
      row,
      data: {
        name: name || groupKey,
        url,
        groupKey,
        memberCount: parsedMembers.count,
        memberCountRaw: parsedMembers.raw,
        isApproximate: parsedMembers.approximate,
        privacy,
        availabilityStatus,
        collectedAt,
      },
    }
  }

  function collectAudienceGroupsMetadata(accumulator = new Map(), rowIds = new WeakMap()) {
    try {
      const checkboxes = groupCheckboxes()
      if (!checkboxes.length) return [...accumulator.values()]
      const capReached = countSelectedGroups() >= MAX_MARKETPLACE_GROUPS
      const collectedAt = new Date().toISOString()
      let nextNodeId = rowIds.__seq || 0
      for (const checkbox of checkboxes) {
        const extracted = extractGroupMetadataFromCheckbox(checkbox, capReached, collectedAt)
        if (!extracted) continue
        const { row, data } = extracted
        let key
        if (data.groupKey) {
          key = 'id:' + normalize(data.groupKey)
        } else {
          let nodeId = rowIds.get(row)
          if (!nodeId) {
            nodeId = ++nextNodeId
            rowIds.set(row, nodeId)
            rowIds.__seq = nextNodeId
          }
          key = 'node:' + nodeId
        }
        const prev = accumulator.get(key)
        if (!prev) {
          if (accumulator.size < 250) accumulator.set(key, data)
        } else {
          accumulator.set(key, {
            ...prev,
            ...data,
            // Never overwrite a valid collected count with null inside the same pass.
            memberCount: data.memberCount ?? prev.memberCount,
            memberCountRaw: data.memberCount ? data.memberCountRaw : prev.memberCountRaw,
            isApproximate: data.memberCount ? data.isApproximate : prev.isApproximate,
            privacy: data.privacy || prev.privacy,
          })
        }
      }
    } catch {
      // Complementary telemetry must never interrupt selection or publication.
    }
    return [...accumulator.values()]
  }

  function audienceViewport() {
    const controls = groupCheckboxes()
    const scroller = groupsScroller(controls)
    const rows = readGroupRows(controls)
    const busy =
      scroller?.getAttribute?.('aria-busy') === 'true' ||
      [...(scroller?.querySelectorAll?.('[aria-busy="true"],[role="progressbar"]') || [])].some(
        visible,
      ) ||
      controls.some((control) => Boolean(control.closest?.('[aria-busy="true"]')))
    const signature = JSON.stringify([busy, rows.map((row) => [row.distinctIds, row.name])])
    return { controls, scroller, rows, busy, signature }
  }

  async function selectConfiguredGroups(groups, onObserve = null) {
    const deadline = Date.now() + 50_000
    await waitForDom(() => groupCheckboxes().length > 0, 5000)
    const existingSelected = countSelectedGroups()
    const targets = new Map()
    for (const target of groups.map(groupTarget)) {
      const key = target.groupId ? 'id:' + target.groupId : 'name:' + target.normalizedName
      if (!targets.has(key) && key !== 'name:') targets.set(key, target)
      if (targets.size >= MAX_MARKETPLACE_GROUPS) break
    }
    const linkedNames = new Set(
      [...targets.values()]
        .filter((target) => target.groupId)
        .map((target) => target.normalizedName),
    )
    const ambiguousNames = new Set(
      [...targets.values()]
        .filter((target) => !target.groupId && linkedNames.has(target.normalizedName))
        .map((target) => target.normalizedName),
    )
    const outcomes = new Map()
    const selectedIdentities = new Set()
    const hints = new Map()
    const startedAt = Date.now()
    let scrollOperations = 0
    let maxVisibleCheckboxes = 0
    let scrollerFound = false
    let limitReached = false
    let scanStopReason = ''
    let lastObservedSignature = ''

    const canScan = () => !executionCancelled && Date.now() < deadline && scrollOperations < 90
    const scrollTo = (scroller, top) => {
      scroller.scrollTop = top
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
      scrollOperations++
    }
    const noteViewport = (viewport) => {
      maxVisibleCheckboxes = Math.max(maxVisibleCheckboxes, viewport.controls.length)
      scrollerFound ||= Boolean(viewport.scroller)
      try {
        if (viewport.signature !== lastObservedSignature && !viewport.busy) {
          lastObservedSignature = viewport.signature
          onObserve?.()
        }
      } catch {
        /* Complementary telemetry cannot interrupt selection. */
      }
    }
    const waitForViewport = (test, ms) =>
      waitForDom(
        () => executionCancelled || test(),
        Math.max(0, Math.min(ms, deadline - Date.now())),
        50,
      )

    async function scan(visit) {
      scanStopReason = ''
      let viewport = audienceViewport()
      if (viewport.scroller?.scrollTop > 0) {
        scrollTo(viewport.scroller, 0)
        await waitForViewport(() => audienceViewport().signature !== viewport.signature, 300)
      }
      while (canScan()) {
        viewport = audienceViewport()
        const { scroller, signature, busy } = viewport
        const before = scroller?.scrollTop ?? 0
        const bottom = Math.max(0, (scroller?.scrollHeight ?? 0) - (scroller?.clientHeight ?? 0))
        noteViewport(viewport)
        if (!busy && (await visit(viewport.rows))) return true
        if (!canScan()) break
        const changed = () => {
          const current = audienceViewport()
          return (
            current.signature !== signature ||
            current.scroller !== scroller ||
            (current.scroller?.scrollHeight ?? 0) - (current.scroller?.clientHeight ?? 0) !== bottom
          )
        }
        if (busy) {
          if (!(await waitForViewport(changed, 1600))) {
            scanStopReason = 'visible_loading'
            return false
          }
        } else if (scroller && before + 1 < bottom) {
          scrollTo(scroller, Math.min(bottom, before + Math.max(32, scroller.clientHeight * 0.65)))
          if (scroller.scrollTop <= before) {
            if (await waitForViewport(changed, 750)) continue
            scanStopReason = 'scroll_stalled'
            return false
          }
          await waitForViewport(changed, 300)
        } else if (!(await waitForViewport(changed, 850)) && canScan()) {
          return true
        }
      }
      scanStopReason = executionCancelled
        ? 'execution_cancelled'
        : scrollOperations >= 90
          ? 'scroll_limit'
          : 'time_limit'
      return false
    }

    const namedTargets = new Set(
      [...targets.values()]
        .filter((target) => !target.groupId && !ambiguousNames.has(target.normalizedName))
        .map((target) => target.normalizedName),
    )
    const nameIdentities = new Map()
    const nameScanComplete =
      namedTargets.size === 0 ||
      (await scan((rows) => {
        for (const item of rows) {
          if (!namedTargets.has(item.name)) continue
          const identities = nameIdentities.get(item.name) || new Set()
          identities.add(item.observedGroupId || item.checkbox)
          nameIdentities.set(item.name, identities)
        }
        return false
      }))
    const nameScanStopReason = scanStopReason

    const record = (target, item, status, availability, permission, failureReason = '') => {
      const identityMethod = item?.checkbox ? (target.groupId ? 'id' : 'exact_name') : ''
      outcomes.set(target.raw, {
        expected: target.raw,
        expectedGroupId: target.groupId,
        observedGroupId: item?.observedGroupId || '',
        observedName: item?.observedName || '',
        status,
        identityMethod,
        identityMatched: Boolean(identityMethod),
        availability,
        permission,
        failureReason,
        durationMs: Math.min(600000, Date.now() - startedAt),
        scrollOperations,
      })
    }
    const discoveryComplete = await scan(async (rows) => {
      for (const target of targets.values()) {
        if (!canScan() || outcomes.has(target.raw)) continue
        if (ambiguousNames.has(target.normalizedName)) {
          record(
            target,
            null,
            'ambiguous_identity',
            'ambiguous',
            'unknown',
            'configured_name_conflict',
          )
          continue
        }
        const match = groupRow(target, rows)
        if (!target.groupId && (nameIdentities.get(target.normalizedName)?.size || 0) > 1) {
          hints.set(target.raw, { ambiguous: true, candidates: match?.candidates || [match] })
          continue
        }
        if (!match?.checkbox || (!target.groupId && !nameScanComplete)) {
          if (match) hints.set(target.raw, match)
          continue
        }
        // Scrolling and a preceding selection can replace or reorder the controls.
        const current = groupRow(target, audienceViewport().rows)
        if (!current?.checkbox) continue
        const observedIdentity = current.observedGroupId || current.checkbox
        if (selectedIdentities.has(observedIdentity)) {
          hints.set(target.raw, { ambiguous: true, candidates: [current] })
          continue
        }
        const restriction = rowRestrictionReason(current.row)
        const atCap =
          !checkboxState(current.checkbox) && countSelectedGroups() >= MAX_MARKETPLACE_GROUPS
        if (restriction || checkboxDisabled(current.checkbox) || atCap) {
          limitReached ||= atCap
          if (restriction)
            record(target, current, 'platform_restricted', 'restricted', 'denied', restriction)
          else if (atCap)
            record(target, current, 'limit_reached', 'limit', 'unknown', 'limit_reached')
          else
            record(
              target,
              current,
              'permission_unverified',
              'disabled',
              'unknown',
              'checkbox_disabled',
            )
          continue
        }
        if (!checkboxState(current.checkbox)) {
          current.row.scrollIntoView({ block: 'center', behavior: 'auto' })
          const live = audienceViewport()
          const liveMatch = groupRow(target, live.rows)
          if (
            live.busy ||
            !liveMatch?.checkbox ||
            checkboxDisabled(liveMatch.checkbox) ||
            rowRestrictionReason(liveMatch.row)
          )
            continue
          if (!checkboxState(liveMatch.checkbox)) firePointerClick(liveMatch.checkbox)
          await waitForDom(() => {
            const viewport = audienceViewport()
            const selected = groupRow(target, viewport.rows)
            return !viewport.busy && selected?.checkbox && checkboxState(selected.checkbox)
          }, 1500)
        }
        const final = audienceViewport()
        const selected = groupRow(target, final.rows)
        if (
          !final.busy &&
          selected?.checkbox &&
          checkboxState(selected.checkbox) &&
          !checkboxDisabled(selected.checkbox) &&
          !rowRestrictionReason(selected.row)
        ) {
          selectedIdentities.add(selected.observedGroupId || selected.checkbox)
          record(target, selected, 'confirmed', 'selected', 'allowed')
        } else {
          record(
            target,
            selected,
            'confirmation_unknown',
            'unknown_state',
            'unknown',
            'checkbox_state_unconfirmed',
          )
        }
      }
      return outcomes.size === targets.size
    })

    const verified = new Set()
    const checkConfirmed = (rows) => {
      let allVerified = true
      for (const target of targets.values()) {
        if (outcomes.get(target.raw)?.status !== 'confirmed' || verified.has(target.raw)) continue
        const current = groupRow(target, rows)
        if (
          current?.checkbox &&
          checkboxState(current.checkbox) &&
          !checkboxDisabled(current.checkbox) &&
          !rowRestrictionReason(current.row)
        )
          verified.add(target.raw)
        else allVerified = false
      }
      return allVerified
    }
    const discoveryStopReason = scanStopReason || nameScanStopReason
    const finalViewport = audienceViewport()
    if (finalViewport.busy || !checkConfirmed(finalViewport.rows)) await scan(checkConfirmed)

    for (const target of targets.values()) {
      const outcome = outcomes.get(target.raw)
      const hint = hints.get(target.raw)
      const candidate = hint?.candidates?.[0] || null
      const observation = candidate ? { ...candidate, checkbox: null } : null
      if (outcome?.status === 'confirmed' && !verified.has(target.raw)) {
        outcomes.set(target.raw, {
          ...outcome,
          status: 'selection_unverified',
          availability: 'final_state_unknown',
          permission: 'unknown',
          failureReason: 'checkbox_state_unconfirmed',
        })
      } else if (outcome) {
        continue
      } else if (hint?.ambiguous) {
        record(
          target,
          observation,
          'ambiguous_identity',
          'ambiguous',
          'unknown',
          hint.identityUnobservable ? 'ambiguous_group_name_without_dom_id' : 'identity_ambiguous',
        )
      } else if (hint?.identityMismatch) {
        record(
          target,
          observation,
          'identity_mismatch',
          'identity_conflict',
          'unknown',
          'identity_mismatch',
        )
      } else if (hint?.identityUnobservable) {
        const restriction = rowRestrictionReason(candidate?.row)
        record(
          target,
          observation,
          'identity_unobservable',
          restriction ? 'restricted' : 'visible_unverified',
          restriction ? 'denied' : 'unverified',
          'dom_group_id_missing',
        )
      } else if (
        maxVisibleCheckboxes === 0 ||
        !discoveryComplete ||
        (!target.groupId && !nameScanComplete)
      ) {
        record(
          target,
          observation,
          'list_incomplete',
          'unknown_state',
          'unknown',
          'audience_list_not_settled',
        )
      } else {
        record(
          target,
          null,
          'not_found',
          'not_visible_or_unavailable',
          'unknown',
          'not_in_visible_list',
        )
      }
    }
    const results = [...targets.values()].map(({ raw }) => outcomes.get(raw))
    const confirmed = results.filter((item) => item.status === 'confirmed')
    return {
      selected: confirmed.map((item) => item.expected),
      missing: results.filter((item) => item.status !== 'confirmed').map((item) => item.expected),
      outcomes: results,
      limitReached,
      existingSelected,
      selectedCount: countSelectedGroups(),
      observationSummary: {
        visibleCheckboxCount: maxVisibleCheckboxes,
        scrollerFound,
        scrollSteps: scrollOperations,
        matchedByIdCount: confirmed.filter((item) => item.identityMethod === 'id').length,
        matchedByNameCount: confirmed.filter((item) => item.identityMethod === 'exact_name').length,
        visibleWithoutIdCount: results.filter((item) => item.status === 'identity_unobservable')
          .length,
        ambiguousCount: results.filter((item) => item.status === 'ambiguous_identity').length,
        restrictedCount: results.filter((item) => item.permission === 'denied').length,
        notFoundCount: results.filter((item) => item.status === 'not_found').length,
        incompleteCount: results.filter((item) => item.status === 'list_incomplete').length,
        discoveryComplete: discoveryComplete && nameScanComplete && maxVisibleCheckboxes > 0,
        discoveryStopReason:
          discoveryStopReason || (maxVisibleCheckboxes === 0 ? 'no_controls' : ''),
      },
    }
  }

  const publishDispatchedJobs = new Set()

  function extractItemIdFromUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || ''), 'https://www.facebook.com')
      const match = parsed.pathname.match(/\/marketplace\/item\/([A-Za-z0-9_-]+)/)
      return match ? match[1].slice(0, 200) : ''
    } catch {
      return ''
    }
  }

  function collectPreexistingItemIds(initialUrl, options = {}) {
    const ids = new Set()
    const fromPath = extractItemIdFromUrl(initialUrl)
    if (fromPath) ids.add(fromPath)
    try {
      const parsed = new URL(String(initialUrl || ''), 'https://www.facebook.com')
      for (const param of ['item_id', 'listing_id', 'draft_id']) {
        const val = String(parsed.searchParams.get(param) || '').trim()
        if (val && /^[A-Za-z0-9_-]{3,200}$/.test(val)) ids.add(val)
      }
    } catch {
      /* ignore invalid initialUrl */
    }
    if (Array.isArray(options?.knownPreexistingItemIds)) {
      for (const id of options.knownPreexistingItemIds) {
        const clean = String(id || '').trim()
        if (clean) ids.add(clean)
      }
    }
    return ids
  }

  function escapeRegExp(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function hasWordToken(normalizedText, rawToken) {
    const token = normalize(rawToken)
    if (!token) return false
    const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`)
    return pattern.test(normalizedText)
  }

  const MAKE_SYNONYM_GROUPS = [
    ['volkswagen', 'vw'],
    ['chevrolet', 'gm'],
    ['mercedes benz', 'mercedes-benz', 'mercedes'],
    ['land rover', 'landrover'],
    ['caoa chery', 'chery'],
  ]
  const KNOWN_AUTOMAKER_TOKENS = [
    'volkswagen',
    'chevrolet',
    'toyota',
    'honda',
    'fiat',
    'hyundai',
    'ford',
    'renault',
    'jeep',
    'nissan',
    'peugeot',
    'citroen',
    'bmw',
    'audi',
    'mercedes',
    'kia',
    'mitsubishi',
    'byd',
    'chery',
    'suzuki',
    'subaru',
    'volvo',
    'ram',
    'dodge',
    'mini',
    'porsche',
  ]

  function makeSynonyms(rawMake) {
    const normMake = normalize(rawMake)
    if (!normMake) return []
    const group = MAKE_SYNONYM_GROUPS.find((items) => items.some((m) => normalize(m) === normMake))
    return group ? [...new Set(group.map((m) => normalize(m)))] : [normMake]
  }

  function extractObservedPrices(rawText) {
    const text = String(rawText || '')
    const prices = []
    const regex = /(?:r\$|brl|\$)\s*(\d{1,3}(?:[.\s]\d{3})+|\d{4,7})(?:,\d{2})?/gi
    let m
    while ((m = regex.exec(text)) !== null) {
      const digits = m[1].replace(/[.\s]/g, '')
      const num = Number(digits)
      if (Number.isFinite(num) && num >= 1000 && num <= 50_000_000) prices.push(Math.round(num))
    }
    return [...new Set(prices)]
  }

  function extractObservedMileages(rawText) {
    const text = String(rawText || '')
    const kms = []
    const regex =
      /(\d{1,3}(?:[.,\s]\d{3})+|\d{1,6})\s*(?:mil\s*)?(?:km|quilometros|quilômetros)\b/gi
    let m
    while ((m = regex.exec(text)) !== null) {
      const rawMatch = m[0].toLowerCase()
      const digits = m[1].replace(/[.,\s]/g, '')
      let num = Number(digits)
      if (rawMatch.includes('mil') && num < 1000) num *= 1000
      if (Number.isFinite(num) && num >= 0 && num <= 3_000_000) kms.push(Math.round(num))
    }
    const kRegex = /\b(\d{1,3})\s*k\s*km\b/gi
    while ((m = kRegex.exec(text)) !== null) {
      const num = Number(m[1]) * 1000
      if (Number.isFinite(num) && num > 0) kms.push(Math.round(num))
    }
    return [...new Set(kms)]
  }

  function extractObservedYears(normalizedText) {
    const years = []
    const regex = /(?:^|[^0-9])(19[5-9]\d|20[0-3]\d)(?:[^0-9]|$)/g
    let m
    while ((m = regex.exec(normalizedText)) !== null) years.push(m[1])
    return [...new Set(years)]
  }

  function buildExpectedListingFingerprint(vehicle) {
    if (!vehicle || typeof vehicle !== 'object') return null
    const make = String(vehicle.make || '').trim()
    const model = String(vehicle.model || '').trim()
    const year = vehicle.year ? String(vehicle.year).trim() : ''
    const price = Number(vehicle.price) > 0 ? Math.round(Number(vehicle.price)) : null
    const rawMileage = vehicle.mileage ?? vehicle.km
    const mileage = Number(rawMileage) > 0 ? Math.round(Number(rawMileage)) : null
    const title = String(vehicle.title || [year, make, model].filter(Boolean).join(' ')).trim()
    if (!make && !model && !year && !price && !mileage && !title) return null
    return { make, model, year, price, mileage, title }
  }

  function matchVehicleListingEvidence(rawText, expectedListing, expectedTokens) {
    const normText = normalize(rawText)
    if (!normText) {
      return {
        matched: false,
        contradicted: false,
        score: 0,
        matchedAttributes: [],
        reason: 'empty_text',
      }
    }
    const listing = expectedListing && typeof expectedListing === 'object' ? expectedListing : null
    if (
      listing &&
      (listing.make || listing.model || listing.year || listing.price || listing.mileage)
    ) {
      const matchedAttributes = []
      let score = 0
      const expectedMake = normalize(listing.make || '')
      const expectedModel = normalize(listing.model || '')
      const expectedYear = String(listing.year || '').trim()
      const expectedPrice = Number(listing.price) > 0 ? Math.round(Number(listing.price)) : null
      const expectedMileage =
        Number(listing.mileage) > 0 ? Math.round(Number(listing.mileage)) : null

      // 1. Model (discriminating primary identity): MUST match when expected!
      const modelTokens = expectedModel
        .split(/[\s/-]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
      let modelMatched = false
      let extraModelMatches = 0
      if (modelTokens.length > 0) {
        const primaryModelToken = modelTokens[0]
        if (hasWordToken(normText, primaryModelToken)) {
          modelMatched = true
          matchedAttributes.push('model')
          score += 4
          for (const extraTok of modelTokens.slice(1)) {
            if (hasWordToken(normText, extraTok)) {
              extraModelMatches++
              score += 1
            }
          }
        } else {
          return {
            matched: false,
            contradicted: true,
            score: 0,
            matchedAttributes,
            reason: 'model_mismatch',
          }
        }
      }

      // 2. Make
      let makeMatched = false
      if (expectedMake) {
        const synonyms = makeSynonyms(expectedMake)
        makeMatched = synonyms.some((syn) => hasWordToken(normText, syn))
        if (makeMatched) {
          matchedAttributes.push('make')
          score += 2
        } else {
          const conflictingMake = KNOWN_AUTOMAKER_TOKENS.find(
            (maker) => !synonyms.includes(maker) && hasWordToken(normText, maker),
          )
          if (conflictingMake) {
            return {
              matched: false,
              contradicted: true,
              score: 0,
              matchedAttributes,
              reason: 'make_mismatch',
            }
          }
        }
      }

      // 3. Year
      let yearMatched = false
      if (/^(19[5-9]\d|20[0-3]\d)$/.test(expectedYear)) {
        const observedYears = extractObservedYears(normText)
        if (observedYears.includes(expectedYear)) {
          yearMatched = true
          matchedAttributes.push('year')
          score += 2
        } else if (observedYears.length > 0) {
          return {
            matched: false,
            contradicted: true,
            score: 0,
            matchedAttributes,
            reason: 'year_mismatch',
          }
        }
      }

      // 4. Price (complementary disambiguator)
      let priceMatched = false
      if (expectedPrice) {
        const observedPrices = extractObservedPrices(rawText)
        if (observedPrices.length > 0) {
          const tol = Math.max(500, Math.round(expectedPrice * 0.02))
          const hardTol = Math.max(1500, Math.round(expectedPrice * 0.05))
          if (observedPrices.some((p) => Math.abs(p - expectedPrice) <= tol)) {
            priceMatched = true
            matchedAttributes.push('price')
            score += 3
          } else if (!observedPrices.some((p) => Math.abs(p - expectedPrice) <= hardTol)) {
            return {
              matched: false,
              contradicted: true,
              score: 0,
              matchedAttributes,
              reason: 'price_mismatch',
            }
          }
        }
      }

      // 5. Mileage (complementary disambiguator)
      let mileageMatched = false
      if (expectedMileage) {
        const observedMileages = extractObservedMileages(rawText)
        if (observedMileages.length > 0) {
          const tol = Math.max(500, Math.round(expectedMileage * 0.03))
          const hardTol = Math.max(2500, Math.round(expectedMileage * 0.12))
          if (observedMileages.some((km) => Math.abs(km - expectedMileage) <= tol)) {
            mileageMatched = true
            matchedAttributes.push('mileage')
            score += 3
          } else if (!observedMileages.some((km) => Math.abs(km - expectedMileage) <= hardTol)) {
            return {
              matched: false,
              contradicted: true,
              score: 0,
              matchedAttributes,
              reason: 'mileage_mismatch',
            }
          }
        }
      }

      const expectedAttributeCount = [
        Boolean(expectedModel),
        Boolean(expectedMake),
        /^(19[5-9]\d|20[0-3]\d)$/.test(expectedYear),
        Boolean(expectedPrice),
        Boolean(expectedMileage),
      ].filter(Boolean).length
      const minRequiredAttributes = Math.min(2, expectedAttributeCount)
      const matched =
        (!expectedModel || modelMatched) &&
        matchedAttributes.length >= minRequiredAttributes &&
        (modelMatched || makeMatched || yearMatched)
      return {
        matched,
        contradicted:
          !matched &&
          (extractObservedYears(normText).length > 0 || extractObservedPrices(rawText).length > 0),
        score,
        matchedAttributes,
        complementaryCount: (priceMatched ? 1 : 0) + (mileageMatched ? 1 : 0) + extraModelMatches,
        reason: matched ? 'matched' : 'insufficient_attributes',
      }
    }

    // Fallback for callers that only pass flat expectedListingTokens:
    // Require ALL non-year discriminating tokens (e.g. BOTH make and model) so "Volkswagen Polo 2022"
    // can never match ["Volkswagen", "Nivus", "2022"].
    const cleanTokens = Array.isArray(expectedTokens)
      ? [...new Set(expectedTokens.map((t) => normalize(t)).filter((t) => t.length >= 2))]
      : []
    if (cleanTokens.length === 0) {
      return {
        matched: false,
        contradicted: false,
        score: 0,
        matchedAttributes: [],
        reason: 'no_expected_tokens',
      }
    }
    const yearTokens = cleanTokens.filter((t) => /^(19[5-9]\d|20[0-3]\d)$/.test(t))
    const textTokens = cleanTokens.filter((t) => !/^(19[5-9]\d|20[0-3]\d)$/.test(t))
    const matchedTextTokens = textTokens.filter((tok) => hasWordToken(normText, tok))
    const observedYears = extractObservedYears(normText)
    const matchedYearTokens = yearTokens.filter((y) => observedYears.includes(y))
    if (yearTokens.length > 0 && observedYears.length > 0 && matchedYearTokens.length === 0) {
      return {
        matched: false,
        contradicted: true,
        score: 0,
        matchedAttributes: [],
        reason: 'year_mismatch',
      }
    }
    const allTextTokensMatched =
      textTokens.length > 0 && matchedTextTokens.length === textTokens.length
    const totalMatched = matchedTextTokens.length + matchedYearTokens.length
    const minRequired = Math.min(2, cleanTokens.length)
    const matched = allTextTokensMatched && totalMatched >= minRequired
    return {
      matched,
      contradicted: !matched && textTokens.length > 0 && matchedTextTokens.length > 0,
      score: matchedTextTokens.length * 3 + matchedYearTokens.length * 2,
      matchedAttributes: [...matchedTextTokens, ...matchedYearTokens],
      complementaryCount: 0,
      reason: matched ? 'matched_tokens' : 'tokens_mismatch',
    }
  }

  function detectUnderReviewText(rawText) {
    const normalized = normalize(rawText)
    return (
      normalized.includes('em analise') ||
      normalized.includes('em revisao') ||
      normalized.includes('under review') ||
      normalized.includes('pending review') ||
      normalized.includes('being reviewed') ||
      normalized.includes('en revision')
    )
  }

  function detectActiveListingText(rawText) {
    const normalized = normalize(rawText)
    if (!normalized) return false
    return (
      normalized.includes('anuncio publicado') ||
      normalized.includes('classificado publicado') ||
      normalized.includes('seu classificado foi publicado') ||
      normalized.includes('your listing is live') ||
      normalized.includes('listing published') ||
      normalized.includes('marcar como vendido') ||
      normalized.includes('mark as sold') ||
      normalized.includes('marcar como pendente') ||
      normalized.includes('mark as pending') ||
      normalized.includes('turbinar classificado') ||
      normalized.includes('boost listing') ||
      normalized.includes('ativo no marketplace') ||
      normalized.includes('active on marketplace') ||
      hasWordToken(normalized, 'ativo') ||
      hasWordToken(normalized, 'disponivel') ||
      hasWordToken(normalized, 'active') ||
      hasWordToken(normalized, 'available')
    )
  }

  function findCorrelatedListingInSellingDom(preexistingItemIds, expectedListing, expectedTokens) {
    const links = [...(document.querySelectorAll?.('a[href*="/marketplace/item/"]') || [])]
    const hasExpected =
      Boolean(
        expectedListing &&
        typeof expectedListing === 'object' &&
        (expectedListing.make ||
          expectedListing.model ||
          expectedListing.year ||
          expectedListing.price ||
          expectedListing.mileage),
      ) ||
      (Array.isArray(expectedTokens) && expectedTokens.some((t) => normalize(t).length >= 2))
    // Sem identidade esperada do veículo, nunca é seguro assumir que um anúncio listado em
    // /marketplace/you/selling corresponde ao anúncio recém-enviado.
    if (!hasExpected) return { match: null, ambiguous: false, candidateCount: 0 }

    const byItemId = new Map()
    for (const link of links) {
      const href = String(link.getAttribute?.('href') || '')
      const itemId = extractItemIdFromUrl(href)
      if (!itemId || preexistingItemIds?.has?.(itemId)) continue
      const card =
        link.closest?.('[role="article"],[role="listitem"],li,article,section,div') || link
      const textPiece = [
        link.innerText,
        link.textContent,
        link.getAttribute?.('aria-label'),
        card?.innerText,
        card?.textContent,
      ]
        .filter(Boolean)
        .join(' ')
      const prev = byItemId.get(itemId) || ''
      byItemId.set(itemId, prev ? `${prev} ${textPiece}` : textPiece)
    }

    const candidates = []
    for (const [itemId, cardText] of byItemId.entries()) {
      const evalRes = matchVehicleListingEvidence(cardText, expectedListing, expectedTokens)
      if (!evalRes.matched) continue
      const underReview = detectUnderReviewText(cardText)
      const active = !underReview && detectActiveListingText(cardText)
      candidates.push({
        itemId,
        canonicalUrl: `https://www.facebook.com/marketplace/item/${itemId}`,
        underReview,
        listingState: underReview ? 'under_review' : active ? 'active' : 'submitted',
        score: evalRes.score,
        complementaryCount: evalRes.complementaryCount || 0,
        matchedAttributes: evalRes.matchedAttributes,
      })
    }

    if (candidates.length === 0) return { match: null, ambiguous: false, candidateCount: 0 }
    if (candidates.length === 1) {
      return { match: candidates[0], ambiguous: false, candidateCount: 1 }
    }

    // Múltiplos candidatos compatíveis: NÃO selecionar automaticamente o primeiro quando houver
    // ambiguidade. Somente desempata se o líder possuir atributos complementares discriminantes
    // (ex.: preço/quilometragem/submodelo) ausentes nos demais.
    candidates.sort((a, b) => b.score - a.score || b.complementaryCount - a.complementaryCount)
    const [top, second] = candidates
    const strictlyDominates =
      top.score > second.score && top.complementaryCount > second.complementaryCount
    if (strictlyDominates) {
      return { match: top, ambiguous: false, candidateCount: candidates.length }
    }
    return {
      match: null,
      ambiguous: true,
      candidateCount: candidates.length,
    }
  }

  function detectPublicationConfirmation(initialUrl, options = {}) {
    if (hasHumanChallenge() || document.querySelector?.('input[type="password"]'))
      return {
        blocked: true,
        errorBanner: false,
        confirmationKind: 0,
        status: 'uncertain_challenge',
        listingState: 'uncertain',
      }
    if (hasPublishErrorBanner())
      return {
        blocked: false,
        errorBanner: true,
        confirmationKind: 0,
        status: 'uncertain_error_banner',
        listingState: 'uncertain',
      }
    const pathname = String(location?.pathname || '').replace(/\/+$/, '')
    const preexistingItemIds = collectPreexistingItemIds(initialUrl, options)
    const currentItemId = extractItemIdFromUrl(location?.href || pathname)
    const expectedListing =
      options?.expectedListing && typeof options.expectedListing === 'object'
        ? options.expectedListing
        : null
    const expectedTokens = options?.expectedListingTokens
    const hasExpectedIdentity = Boolean(
      (expectedListing &&
        (expectedListing.make ||
          expectedListing.model ||
          expectedListing.year ||
          expectedListing.price ||
          expectedListing.mileage)) ||
      (Array.isArray(expectedTokens) && expectedTokens.some((t) => normalize(t).length >= 2)),
    )

    if (location.href !== initialUrl && currentItemId) {
      if (preexistingItemIds.has(currentItemId)) {
        return {
          blocked: false,
          errorBanner: false,
          preexistingListing: true,
          confirmationKind: 0,
          status: 'uncertain_preexisting_listing',
          listingState: 'uncertain',
        }
      }
      const pageText = [
        String(document.title || ''),
        String(document.body?.innerText || document.body?.textContent || ''),
      ]
        .filter(Boolean)
        .join(' ')
      let identityVerified = false
      let matchedAttributes = []
      if (hasExpectedIdentity) {
        const correlation = matchVehicleListingEvidence(pageText, expectedListing, expectedTokens)
        if (!correlation.matched) {
          return {
            blocked: false,
            errorBanner: false,
            uncorrelatedListing: true,
            confirmationKind: 0,
            status: correlation.contradicted
              ? 'uncertain_unrelated_listing'
              : 'uncertain_uncorrelated_listing',
            listingState: 'uncertain',
            observedItemId: currentItemId,
          }
        }
        identityVerified = true
        matchedAttributes = correlation.matchedAttributes
      }
      const underReview = detectUnderReviewText(pageText)
      const active = !underReview && detectActiveListingText(pageText)
      const listingState = underReview ? 'under_review' : active ? 'active' : 'submitted'
      return {
        blocked: false,
        errorBanner: false,
        confirmationKind: 1,
        identityVerified,
        matchedAttributes,
        status: underReview ? 'confirmed_under_review' : 'confirmed_listing_url',
        listingState,
        externalListingId: currentItemId,
        resultUrl: `https://www.facebook.com/marketplace/item/${currentItemId}`,
      }
    }
    if (
      location.href !== initialUrl &&
      /\/marketplace\/you\/(?:selling|dashboard)$/.test(pathname)
    ) {
      // Navegação genérica sem evidência discriminante e não ambígua do anúncio específico NUNCA comprova publicação.
      const sellingMatch = findCorrelatedListingInSellingDom(
        preexistingItemIds,
        expectedListing,
        expectedTokens,
      )
      if (sellingMatch.ambiguous) {
        return {
          blocked: false,
          errorBanner: false,
          ambiguousListing: true,
          candidateCount: sellingMatch.candidateCount,
          confirmationKind: 0,
          status: 'uncertain_ambiguous_listing',
          listingState: 'uncertain',
        }
      }
      if (sellingMatch.match) {
        const correlated = sellingMatch.match
        return {
          blocked: false,
          errorBanner: false,
          confirmationKind: 2,
          identityVerified: true,
          matchedAttributes: correlated.matchedAttributes,
          candidateCount: sellingMatch.candidateCount,
          status: correlated.underReview
            ? 'confirmed_under_review'
            : 'confirmed_correlated_selling_list',
          listingState: correlated.listingState,
          externalListingId: correlated.itemId,
          resultUrl: correlated.canonicalUrl,
        }
      }
      return {
        blocked: false,
        errorBanner: false,
        genericNavigation: true,
        confirmationKind: 0,
        status: 'uncertain_generic_navigation',
        listingState: 'uncertain',
      }
    }
    const stageInfo = inspectMarketplaceStage()
    if (stageInfo.stage === 'published') {
      const bodyText = String(document.body?.innerText || document.body?.textContent || '')
      const underReview = detectUnderReviewText(bodyText)
      return {
        blocked: false,
        errorBanner: false,
        confirmationKind: stageInfo.confirmationKind || 3,
        identityVerified: false,
        status: underReview ? 'confirmed_under_review' : 'confirmed_published_dom',
        listingState: underReview ? 'under_review' : 'submitted',
      }
    }
    const bodyText = String(document.body?.innerText || document.body?.textContent || '')
    if (
      detectUnderReviewText(bodyText) &&
      (normalize(bodyText).includes('anuncio') ||
        normalize(bodyText).includes('classificado') ||
        normalize(bodyText).includes('listing'))
    ) {
      return {
        blocked: false,
        errorBanner: false,
        confirmationKind: 3,
        identityVerified: false,
        status: 'confirmed_under_review',
        listingState: 'under_review',
      }
    }
    return {
      blocked: false,
      errorBanner: false,
      confirmationKind: 0,
      status: 'pending',
      listingState: 'uncertain',
    }
  }

  async function publishListing(beforeClick, checkPermission, jobId, documentId, options = {}) {
    const traceFn = typeof options?.trace === 'function' ? options.trace : () => {}
    const eventMeta = {
      ...(options?.commandUid ? { commandUid: String(options.commandUid).slice(0, 120) } : {}),
      ...(options?.commandPurpose
        ? { commandPurpose: String(options.commandPurpose).slice(0, 32) }
        : {}),
      ...(options?.buildFingerprint
        ? { buildFingerprint: String(options.buildFingerprint).slice(0, 64) }
        : {}),
      ...(documentId ? { documentId: String(documentId).slice(0, 120) } : {}),
    }
    if (options?.validationOnly) {
      // Defense in depth: draft validation must never reach the Publish click.
      traceFn('publish_gate_blocked', {
        ...eventMeta,
        reason: 'draft_validation_publish_blocked',
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        validationBlocked: true,
        reason: 'draft_validation_publish_blocked',
        error: 'draft_validation_publish_blocked',
      }
    }
    const executionDocument = options?.executionDocument || location.pathname
    const dispatchKey = jobId ? 'job:' + jobId : documentId ? 'doc:' + documentId : ''
    if (dispatchKey && publishDispatchedJobs.has(dispatchKey)) {
      traceFn('publish_duplicate_prevented', { ...eventMeta, stage: currentExecutionStage })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        duplicatePrevented: true,
        reason: 'duplicate_publish_prevented',
      }
    }
    if (executionCancelled) {
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: executionCancelReason || 'execution_cancelled',
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: executionCancelReason || 'execution_cancelled',
        error: executionCancelReason || 'execution_cancelled',
      }
    }
    if (hasHumanChallenge()) {
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: 'human_challenge',
        stage: currentExecutionStage,
      })
      return { clicked: false, confirmed: false, confirmationKind: 0, reason: 'human_challenge' }
    }
    if (formValidationIssues() > 0) {
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: 'native_form_invalid',
        formInvalidCount: formValidationIssues(),
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: 'native_form_invalid',
      }
    }
    if (hasPublishErrorBanner()) {
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: 'publish_error_banner_present',
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: 'publish_error_banner_present',
      }
    }
    if (marketplaceStage() !== 'groups') {
      const settledStage = await waitForDom(() => marketplaceStage() === 'groups', 4000)
      if (!settledStage) {
        traceFn('publish_button_unavailable', {
          ...eventMeta,
          reason: 'stage_not_groups',
          stage: currentExecutionStage,
        })
        return { clicked: false, confirmed: false, confirmationKind: 0, reason: 'stage_not_groups' }
      }
    }
    const publishNames = stageActionNames('publish')
    const initialInspect = inspectPublishButton(publishNames)
    traceFn('publish_button_checked', {
      ...eventMeta,
      buttonState: initialInspect.stateCode,
      buttonCondition: initialInspect.state,
      candidateCount: initialInspect.candidateCount,
      stageCode: inspectMarketplaceStage().stageCode,
    })
    if (initialInspect.state === 'ambiguous') {
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: 'button_ambiguous',
        buttonCondition: 'ambiguous',
        candidateCount: initialInspect.candidateCount,
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: 'button_ambiguous',
        buttonCondition: 'ambiguous',
      }
    }
    const inspected = await waitForDom(() => {
      if (hasHumanChallenge() || executionCancelled) return { state: 'blocked', button: null }
      const probe = inspectPublishButton(publishNames)
      if (probe.state === 'ambiguous') return probe
      return probe.state === 'enabled' && probe.button ? probe : null
    }, 18000)
    if (
      !inspected ||
      inspected.state !== 'enabled' ||
      !inspected.button ||
      marketplaceStage() !== 'groups'
    ) {
      const latestInspect = inspectPublishButton(publishNames)
      const unavailableReason =
        inspected?.state === 'ambiguous' || latestInspect.state === 'ambiguous'
          ? 'button_ambiguous'
          : hasHumanChallenge()
            ? 'human_challenge'
            : marketplaceStage() !== 'groups'
              ? 'stage_not_groups'
              : latestInspect.state === 'disabled'
                ? 'button_disabled'
                : 'button_missing'
      traceFn('publish_button_checked', {
        ...eventMeta,
        buttonState: latestInspect.stateCode,
        buttonCondition: latestInspect.state,
        candidateCount: latestInspect.candidateCount,
        stageCode: inspectMarketplaceStage().stageCode,
      })
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason: unavailableReason,
        buttonCondition: latestInspect.state,
        candidateCount: latestInspect.candidateCount,
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: unavailableReason,
        buttonCondition: latestInspect.state,
      }
    }
    const button = inspected.button
    const initialUrl = location.href
    button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' })
    await sleep(400)
    if (
      hasHumanChallenge() ||
      executionCancelled ||
      formValidationIssues() > 0 ||
      hasPublishErrorBanner()
    ) {
      const reason = hasHumanChallenge()
        ? 'human_challenge'
        : executionCancelled
          ? executionCancelReason || 'execution_cancelled'
          : formValidationIssues() > 0
            ? 'native_form_invalid'
            : 'publish_error_banner_present'
      traceFn('publish_button_unavailable', { ...eventMeta, reason, stage: currentExecutionStage })
      return { clicked: false, confirmed: false, confirmationKind: 0, reason }
    }
    const postScrollInspect = inspectPublishButton(publishNames)
    const current = postScrollInspect.state === 'enabled' ? postScrollInspect.button : null
    if (!current || !controlEnabled(current) || marketplaceStage() !== 'groups') {
      const reason =
        postScrollInspect.state === 'ambiguous'
          ? 'button_ambiguous'
          : postScrollInspect.state === 'disabled'
            ? 'button_disabled'
            : marketplaceStage() !== 'groups'
              ? 'stage_not_groups'
              : 'button_missing'
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason,
        buttonCondition: postScrollInspect.state,
        candidateCount: postScrollInspect.candidateCount,
        stage: currentExecutionStage,
      })
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason,
        buttonCondition: postScrollInspect.state,
      }
    }
    traceFn('publish_button_detected', {
      ...eventMeta,
      buttonState: 2,
      buttonCondition: 'enabled',
      candidateCount: 1,
      stage: currentExecutionStage,
    })

    // Phase 1: Request central authorization before persisting publish intent.
    if (checkPermission) {
      traceFn('publish_authorization_requested', {
        ...eventMeta,
        stage: currentExecutionStage,
      })
      try {
        await checkPermission()
        traceFn('publish_authorization_granted', {
          ...eventMeta,
          reservationState: 'valid',
          stage: currentExecutionStage,
        })
      } catch (error) {
        const msg = error?.message || String(error)
        traceFn('publish_authorization_rejected', {
          ...eventMeta,
          reason: msg.slice(0, 80),
          stage: currentExecutionStage,
        })
        await runtimeMessage({
          type: 'AUTOFLOW_PUBLISH_ABORTED',
          jobId,
          document: executionDocument,
          documentId,
        }).catch(() => {})
        return {
          clicked: false,
          confirmed: false,
          confirmationKind: 0,
          reason: 'authorization_rejected',
          error: msg,
        }
      }
    }

    // Re-verify button, DOM and audience preconditions after authorization roundtrip.
    const revalidateFn =
      typeof options?.revalidateBeforeClick === 'function' ? options.revalidateBeforeClick : null
    const preIntentRevalidation = revalidateFn ? revalidateFn() : { ok: true }
    const preIntentInspect = inspectPublishButton(publishNames)
    const preIntentButton = preIntentInspect.state === 'enabled' ? preIntentInspect.button : null
    if (
      !preIntentRevalidation?.ok ||
      !preIntentButton ||
      !controlEnabled(preIntentButton) ||
      hasHumanChallenge() ||
      executionCancelled ||
      marketplaceStage() !== 'groups' ||
      formValidationIssues() > 0 ||
      hasPublishErrorBanner()
    ) {
      const reason = !preIntentRevalidation?.ok
        ? String(preIntentRevalidation?.reason || 'audience_precondition_lost')
        : preIntentInspect.state === 'ambiguous'
          ? 'button_ambiguous'
          : hasHumanChallenge()
            ? 'human_challenge'
            : executionCancelled
              ? executionCancelReason || 'execution_cancelled'
              : formValidationIssues() > 0
                ? 'native_form_invalid'
                : hasPublishErrorBanner()
                  ? 'publish_error_banner_present'
                  : marketplaceStage() !== 'groups'
                    ? 'stage_not_groups'
                    : preIntentInspect.state === 'disabled'
                      ? 'button_disabled'
                      : 'button_missing'
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason,
        buttonCondition: preIntentInspect.state,
        stage: currentExecutionStage,
      })
      return { clicked: false, confirmed: false, confirmationKind: 0, reason }
    }

    // Phase 2: Persist durable publish intent before clicking Publish.
    if (beforeClick) {
      try {
        await beforeClick()
        traceFn('publish_intent_persisted', {
          ...eventMeta,
          reservationState: 'valid',
          stage: currentExecutionStage,
        })
      } catch (error) {
        const msg = error?.message || String(error)
        traceFn('publish_authorization_rejected', {
          ...eventMeta,
          reason: msg.slice(0, 80),
          stage: currentExecutionStage,
        })
        await runtimeMessage({
          type: 'AUTOFLOW_PUBLISH_ABORTED',
          jobId,
          document: executionDocument,
          documentId,
        }).catch(() => {})
        return {
          clicked: false,
          confirmed: false,
          confirmationKind: 0,
          reason: 'intent_persist_rejected',
          error: msg,
        }
      }
    }

    // Phase 3: Re-verify DOM, audience & button integrity AFTER beforeClick() network roundtrip!
    const postIntentRevalidation = revalidateFn ? revalidateFn() : { ok: true }
    const postIntentInspect = inspectPublishButton(publishNames)
    const clickTarget =
      postIntentInspect.state === 'enabled' && postIntentInspect.button
        ? postIntentInspect.button
        : null
    if (
      !postIntentRevalidation?.ok ||
      !clickTarget ||
      clickTarget.isConnected === false ||
      !controlEnabled(clickTarget) ||
      hasHumanChallenge() ||
      executionCancelled ||
      marketplaceStage() !== 'groups' ||
      formValidationIssues() > 0 ||
      hasPublishErrorBanner()
    ) {
      const reason = !postIntentRevalidation?.ok
        ? String(postIntentRevalidation?.reason || 'post_intent_audience_lost')
        : 'post_intent_precondition_lost'
      traceFn('publish_button_unavailable', {
        ...eventMeta,
        reason,
        buttonCondition: postIntentInspect.state,
        stage: currentExecutionStage,
      })
      await runtimeMessage({
        type: 'AUTOFLOW_PUBLISH_ABORTED',
        jobId,
        document: executionDocument,
        documentId,
      }).catch(() => {})
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        abortedBeforeClick: true,
        reason,
      }
    }

    if (dispatchKey && publishDispatchedJobs.has(dispatchKey)) {
      traceFn('publish_duplicate_prevented', { ...eventMeta, stage: currentExecutionStage })
      await runtimeMessage({
        type: 'AUTOFLOW_PUBLISH_ABORTED',
        jobId,
        document: executionDocument,
        documentId,
      }).catch(() => {})
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        duplicatePrevented: true,
        reason: 'duplicate_publish_prevented',
      }
    }

    if (dispatchKey) publishDispatchedJobs.add(dispatchKey)
    const preClickItemIds = collectPreexistingItemIds(initialUrl, options)
    for (const existingLink of document.querySelectorAll?.('a[href*="/marketplace/item/"]') || []) {
      const preId = extractItemIdFromUrl(existingLink.getAttribute?.('href'))
      if (preId) preClickItemIds.add(preId)
    }
    traceFn('publish_button_checked', {
      ...eventMeta,
      buttonState: 2,
      buttonCondition: 'enabled',
      stageCode: inspectMarketplaceStage().stageCode,
    })

    try {
      firePointerClick(clickTarget)
    } catch (error) {
      if (dispatchKey) publishDispatchedJobs.delete(dispatchKey)
      await runtimeMessage({
        type: 'AUTOFLOW_PUBLISH_ABORTED',
        jobId,
        document: executionDocument,
        documentId,
      }).catch(() => {})
      return {
        clicked: false,
        confirmed: false,
        confirmationKind: 0,
        reason: 'click_dispatch_failed',
        error: error?.message || String(error),
      }
    }

    setExecutionStage('confirming_publication')
    traceFn('publish_click_dispatched', {
      ...eventMeta,
      clickDispatched: 1,
      buttonCondition: 'enabled',
      stage: 'confirming_publication',
    })
    void runtimeMessage({
      type: 'AUTOFLOW_PUBLISH_CLICK_DISPATCHED',
      jobId,
      document: executionDocument,
      documentId,
      knownPreexistingItemIds: [...preClickItemIds],
      ...(options?.expectedListing ? { expectedListing: options.expectedListing } : {}),
      ...(Array.isArray(options?.expectedListingTokens)
        ? { expectedListingTokens: options.expectedListingTokens }
        : {}),
    }).catch(() => {})

    let confirmationKind = 0
    let confirmationStatus = 'uncertain_timeout'
    let listingState = 'uncertain'
    let externalListingId = ''
    let confirmedResultUrl = ''
    let lastNonConfirmedStatus = ''
    try {
      const outcome = await waitForDom(() => {
        const result = detectPublicationConfirmation(initialUrl, {
          expectedListing: options?.expectedListing,
          expectedListingTokens: options?.expectedListingTokens,
          knownPreexistingItemIds: [...preClickItemIds],
        })
        if (result.blocked || result.errorBanner) return result
        if (
          result.genericNavigation ||
          result.preexistingListing ||
          result.uncorrelatedListing ||
          result.ambiguousListing
        ) {
          lastNonConfirmedStatus = result.status
          return null
        }
        return result.confirmationKind ? result : null
      }, 45000)
      if (outcome) {
        confirmationStatus = outcome.status || confirmationStatus
        listingState = outcome.listingState || listingState
        if (!outcome.blocked && !outcome.errorBanner && outcome.confirmationKind) {
          confirmationKind = outcome.confirmationKind
          externalListingId = outcome.externalListingId || ''
          confirmedResultUrl = outcome.resultUrl || ''
        }
      } else if (lastNonConfirmedStatus) {
        confirmationStatus = lastNonConfirmedStatus
      }
    } catch (error) {
      console.warn('AutoFlow: a confirmação do clique não chegou', error)
    }
    return {
      clicked: true,
      clickDispatched: true,
      confirmed: confirmationKind > 0,
      confirmationKind,
      confirmationStatus,
      listingState: confirmationKind > 0 ? listingState : 'uncertain',
      ...(externalListingId ? { externalListingId } : {}),
      ...(confirmedResultUrl ? { confirmedResultUrl } : {}),
    }
  }

  async function step(label, run, options = {}) {
    let notFound = false
    for (let attempt = 0; attempt < 2; attempt++) {
      await randomDelay(attempt ? 420 : 260, attempt ? 760 : 560)
      lastFieldNotFound = false
      try {
        if (await run()) return [label, true]
      } catch (error) {
        console.warn(`AutoFlow: falha em ${label}`, error)
      }
      notFound = lastFieldNotFound
      // A catalog/data mismatch (option absent, ambiguous, identity conflict) cannot be fixed
      // by repeating the same interaction: do not spend another full list scan on it.
      if (typeof options.isTerminal === 'function' && options.isTerminal()) break
    }
    return [label, false, notFound]
  }

  async function fill(task) {
    const vehicle = task.vehicle || task
    const jobId = task.jobId
    const executionDocument = task.document || location.pathname
    const rawAutomation = task.automation || {}
    const validationOnly = Boolean(
      rawAutomation.validationOnly ||
      task.commandPurpose === 'draft_validation' ||
      task.centralReservation?.commandPurpose === 'draft_validation',
    )
    const commandUid = String(task.commandUid || task.centralReservation?.commandUid || '').slice(
      0,
      120,
    )
    const commandPurpose = validationOnly ? 'draft_validation' : 'publish'
    let publishGateEvaluation = null
    let confirmationStatus = ''
    let listingState = ''
    let externalListingId = ''
    let confirmedResultUrl = ''
    let clickDispatched = false
    const automation = validationOnly ? { ...rawAutomation, autoPublish: false } : rawAutomation
    const diagnostics = []
    task.diagnostics = diagnostics
    const started = Date.now()
    const trace = (code, details = {}) => {
      if (diagnostics.length < 100)
        diagnostics.push({ code, elapsedMs: Date.now() - started, ...details })
    }
    trace('form_started')
    if (
      String(location?.pathname || '').replace(/\/+$/, '') === '/marketplace/create/vehicle' &&
      marketplaceStage() === 'unknown'
    ) {
      await waitForDom(() => hasHumanChallenge() || marketplaceStage() !== 'unknown', 8000)
    }
    trace('stage_checked', stageDiagnosticFields(inspectMarketplaceStage()))
    const locationLabels = fieldLabels('location', ['localizacao', 'location'])
    const targetLocation = locationTarget(vehicle.location)
    const MAX_LOCATION_ATTEMPTS = 3
    const MAX_FIELD_RECOVERY_ROUNDS = 2
    let locationAttempts = 0
    let locationSelected = false
    const locationProof = {}
    const lastLocationFailure = { code: 0, reason: '' }
    const triedLocationQueries = []
    const inspectCurrentLocation = () =>
      inspectLocationDetails(
        locationLabels,
        targetLocation,
        locationSelected ? locationProof : false,
      )
    const recheckLocation = () => inspectCurrentLocation().ok

    const attemptLocationSelection = async ({ isRecovery = false } = {}) => {
      if (hasHumanChallenge()) {
        lastLocationFailure.code = 3
        lastLocationFailure.reason = 'challenge'
        return false
      }
      if (locationAttempts >= MAX_LOCATION_ATTEMPTS) return recheckLocation()
      if (isRecovery && lastLocationFailure.code === 6) return false
      const currentInput = findLocationInput(locationLabels)
      const initialValue = currentInput?.value || ''
      const candidates = locationQueryCandidates(targetLocation, initialValue)
      let queryOverride = ''
      if (isRecovery) {
        if (currentInput && typeof KeyboardEvent === 'function') {
          currentInput.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }),
          )
        }
        await sleep(450)
        queryOverride =
          candidates.find((candidate) => !triedLocationQueries.includes(normalize(candidate))) ||
          targetLocation?.query ||
          ''
      } else {
        const plannedQuery =
          normalize(initialValue) === normalize(targetLocation?.query)
            ? `${targetLocation.query}, ${targetLocation.code.toUpperCase()}`
            : targetLocation?.query || ''
        if (plannedQuery && !triedLocationQueries.includes(normalize(plannedQuery))) {
          triedLocationQueries.push(normalize(plannedQuery))
        }
      }
      if (queryOverride && !triedLocationQueries.includes(normalize(queryOverride))) {
        triedLocationQueries.push(normalize(queryOverride))
      }
      locationAttempts++
      const failureSink = { code: 0, reason: '' }
      const inspectionSink = {}
      locationSelected = await selectLocation(locationLabels, targetLocation, locationProof, {
        allowPrepopulated: !isRecovery,
        clearFirst: isRecovery,
        typeCharByChar: isRecovery,
        queryOverride: isRecovery ? queryOverride : '',
        failureSink,
        inspectionSink,
      })
      lastLocationFailure.code = failureSink.code
      lastLocationFailure.reason = failureSink.reason
      trace('location_suggestions_inspected', {
        controlFound: inspectionSink.controlFound ? 1 : 0,
        listFound: inspectionSink.listFound ? 1 : 0,
        listBusy: inspectionSink.listBusy ? 1 : 0,
        suggestionCount: inspectionSink.suggestionCount || 0,
        cityOptionCount: inspectionSink.cityOptionCount || 0,
        addressOptionCount: inspectionSink.addressOptionCount || 0,
        locationGeoKind: inspectionSink.locationGeoKind || 0,
        locationNativeValid: inspectionSink.locationNativeValid || 0,
        locationFailureCode: inspectionSink.locationFailureCode || 0,
      })
      if (isRecovery) {
        const state = inspectCurrentLocation()
        trace('location_recovery_attempted', {
          index: Math.max(1, locationAttempts - 1),
          matched: locationSelected && state.ok ? 1 : 0,
          locationMatchMode: state.matchMode,
          locationProofState: state.proofState,
          locationInvalid: state.invalid,
          locationGeoKind: state.geoKind,
          locationNativeValid: state.nativeValid,
          locationFailureCode: state.ok ? 0 : state.invalid ? 8 : failureSink.code || 0,
        })
      }
      return locationSelected && recheckLocation()
    }

    const FIELD_DIAGNOSTIC_CODES = {
      vehicleType: 1,
      year: 2,
      make: 3,
      model: 4,
      mileage: 5,
      price: 6,
      transmission: 7,
      fuelType: 8,
      bodyType: 9,
      condition: 10,
      exteriorColor: 11,
      interiorColor: 12,
      description: 13,
      location: 14,
      photos: 15,
    }

    const verifyStandardField = (labels, expected, selector) => {
      const control = findField(labels, selector)
      if (!control) return { ok: false, notFound: true, falsePositiveCode: 0 }
      const obs = observeControl(control, labels)
      const ok = Boolean(
        expected !== undefined && expected !== null && expected !== '' && obs.matches(expected),
      )
      return {
        ok,
        notFound: false,
        falsePositiveCode: ok ? 0 : obs.falsePositiveCode || 0,
      }
    }

    const vehicleTypeLabels = fieldLabels('vehicleType', ['tipo de veiculo', 'vehicle type'])
    const yearLabels = fieldLabels('year', ['ano', 'year'])
    const makeLabels = fieldLabels('make', ['fabricante', 'marca', 'make'])
    const modelLabels = fieldLabels('model', ['modelo', 'model'])
    const mileageLabels = fieldLabels('mileage', ['quilometragem', 'mileage', 'odometro'])
    const priceLabels = fieldLabels('price', ['preco', 'price'])
    const transmissionLabels = fieldLabels('transmission', [
      'cambio',
      'transmissao',
      'transmission',
    ])
    const fuelTypeLabels = fieldLabels('fuelType', ['combustivel', 'fuel'])
    const bodyTypeLabels = fieldLabels('bodyType', [
      'estilo da carroceria',
      'carroceria',
      'body style',
      'body type',
    ])
    const conditionLabels = fieldLabels('condition', [
      'condicao do veiculo',
      'vehicle condition',
      'condicao',
    ])
    const exteriorColorLabels = fieldLabels('exteriorColor', ['cor externa', 'exterior color'])
    const interiorColorLabels = fieldLabels('interiorColor', ['cor interna', 'interior color'])
    const descriptionLabels = fieldLabels('description', ['descricao', 'description'])

    const waitForVehicleDetailsForm = async () => {
      const coreProbes = [
        () => findField(yearLabels, transmissionSelector),
        () => findField(makeLabels, ALL_FIELD_CONTROLS),
        () => findField(modelLabels, ALL_FIELD_CONTROLS),
        () => findField(mileageLabels, TEXT_FIELD_CONTROLS),
        () => findField(priceLabels, TEXT_FIELD_CONTROLS),
        () => findLocationInput(locationLabels),
      ]
      const countMounted = () =>
        coreProbes.filter((probe) => {
          const el = probe()
          return Boolean(el && !controlDisabled(el))
        }).length
      const hydrated = await waitForDom(() => hasHumanChallenge() || countMounted() >= 2, 6000)
      if (hydrated && !hasHumanChallenge()) await sleep(280)
      const mountedCount = countMounted()
      trace('form_hydrated', {
        count: mountedCount,
        expected: coreProbes.length,
        matched: mountedCount >= 2 ? 1 : 0,
      })
      return mountedCount
    }

    const waitDependentFieldReady = async (labels, selector) => {
      await waitForDom(() => {
        if (hasHumanChallenge()) return true
        const el = findField(labels, selector)
        return Boolean(el && !controlDisabled(el))
      }, 2500)
    }

    const traceDuplicateOption = (info) =>
      trace('duplicate_option_resolved', {
        duplicateOptionCount: Math.min(20, Number(info?.duplicateOptionCount) || 0),
        matched: info?.matched ? 1 : 0,
      })

    // Manufacturer: registered value, legitimate form names and what the form really shows.
    const makeCandidates = makeFormCandidates(vehicle.make)
    let lastMakeModelCheck = assessMakeModelCompatibility(vehicle.model, [vehicle.make])
    const makeIdentityCheck = (candidate) => {
      const names = [vehicle.make, candidate.name]
      lastMakeModelCheck = assessMakeModelCompatibility(vehicle.model, names)
      return !modelContradictsMake(vehicle.model, names)
    }
    const terminalFields = new Set()
    const confirmedEver = new Set()
    const fieldTimings = {}
    const selectionResults = {}
    const recordSelection = (key, res) => {
      selectionResults[key] = res
      if (TERMINAL_SELECTION_CODES.has(res.code)) terminalFields.add(key)
      else terminalFields.delete(key)
      trace('field_selection_checked', {
        fieldCode: FIELD_DIAGNOSTIC_CODES[key] || 0,
        selectionCode: res.code,
        matched: res.ok ? 1 : 0,
        equivalenceKind: res.ok ? (res.equivalenceKind > 0 ? 2 : 1) : 0,
        optionCount: Math.min(500, res.optionCount || 0),
        approximateCount: Math.min(50, res.approximateCount || 0),
        scrollCount: Math.min(200, res.scrollCount || 0),
        listOpen: res.listOpen ? 1 : 0,
        durationMs: Math.min(600000, res.durationMs || 0),
      })
    }
    // Last manufacturer state read on the details form; the report is assembled after the page
    // may already have moved to the next stage, where the control no longer exists.
    let lastMakeState = null
    const verifyMakeField = () => {
      const state = committedDropdownState(makeLabels, ALL_FIELD_CONTROLS, makeCandidates)
      if (!state.found) return { ok: false, notFound: true, falsePositiveCode: 0 }
      lastMakeState = state
      const ok = Boolean(state.ok && !state.expanded)
      return { ok, notFound: false, falsePositiveCode: ok ? 0 : state.falsePositiveCode || 0 }
    }

    // Dependency chain enforced by the Marketplace form: Tipo de veículo -> Ano -> Fabricante
    // -> Modelo. A dependent field is confirmed only while every upstream field is confirmed and
    // unchanged since the dependent was confirmed; any upstream change invalidates it.
    const FIELD_DEPENDENCIES = {
      year: ['vehicleType'],
      make: ['vehicleType', 'year'],
      model: ['vehicleType', 'year', 'make'],
    }
    const upstreamSignature = (key) => {
      if (key === 'make') {
        const state = committedDropdownState(makeLabels, ALL_FIELD_CONTROLS, makeCandidates)
        return state.expanded ? '' : compactName(state.observed)
      }
      const labels = key === 'vehicleType' ? vehicleTypeLabels : yearLabels
      const control = findField(labels, transmissionSelector)
      const obs = control ? observeControl(control, labels) : null
      return obs && obs.validity.valid ? compactName(obs.observedValues[0]) : ''
    }
    const dependencySnapshots = new Map()
    const invalidatedDependents = new Set()
    const reportedDependencyEvents = new Set()
    const snapshotDependencies = (key) => {
      const upstream = FIELD_DEPENDENCIES[key]
      if (!upstream) return
      dependencySnapshots.set(
        key,
        Object.fromEntries(upstream.map((u) => [u, upstreamSignature(u)])),
      )
    }

    // Dependency order: Tipo de veículo -> async hydration -> Ano -> Fabricante -> Modelo ->
    // Quilometragem -> demais detalhes -> Localização (preenchida após estabilização dos campos
    // dependentes para evitar reset de re-renderização).
    const fieldSteps = [
      {
        key: 'vehicleType',
        label: 'Tipo de veículo',
        run: () =>
          selectCustom(vehicleTypeLabels, vehicle.vehicleType || 'Carro/picape', {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () =>
          verifyStandardField(
            vehicleTypeLabels,
            vehicle.vehicleType || 'Carro/picape',
            transmissionSelector,
          ),
        critical: true,
      },
      {
        key: 'year',
        label: 'Ano',
        run: () =>
          selectCustom(yearLabels, String(vehicle.year), {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () => verifyStandardField(yearLabels, String(vehicle.year), transmissionSelector),
        critical: true,
      },
      {
        key: 'make',
        label: 'Fabricante',
        run: async () => {
          const res = await selectExactDropdownOption(makeLabels, makeCandidates, {
            selector: ALL_FIELD_CONTROLS,
            identityCheck: makeIdentityCheck,
          })
          recordSelection('make', res)
          return res.ok
        },
        verify: verifyMakeField,
        critical: true,
      },
      {
        key: 'model',
        label: 'Modelo',
        run: () =>
          selectOrFill(modelLabels, vehicle.model, {
            humanTyping: Boolean(selectorConfig.fields?.model?.humanTyping),
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () => verifyStandardField(modelLabels, vehicle.model, ALL_FIELD_CONTROLS),
        critical: true,
      },
      {
        key: 'mileage',
        label: 'Quilometragem',
        run: () => fillText(mileageLabels, vehicle.km, { humanTyping: true, skipIfMatched: true }),
        verify: () => verifyStandardField(mileageLabels, vehicle.km, TEXT_FIELD_CONTROLS),
        critical: true,
      },
      {
        key: 'price',
        label: 'Preço',
        run: () => fillText(priceLabels, vehicle.price, { humanTyping: true, skipIfMatched: true }),
        verify: () => verifyStandardField(priceLabels, vehicle.price, TEXT_FIELD_CONTROLS),
        critical: true,
      },
      {
        key: 'transmission',
        label: 'Câmbio',
        run: () =>
          selectCustom(transmissionLabels, vehicle.transmission, { strictTransmission: true }),
        verify: () => {
          const control = findTransmissionControl()
          const expected = transmissionKind(vehicle.transmission)
          const ok = Boolean(control && expected && transmissionObservation(control) === expected)
          const obs = !ok && control ? observeControl(control, transmissionLabels) : null
          return {
            ok,
            notFound: !control,
            falsePositiveCode: ok ? 0 : obs?.falsePositiveCode || 0,
          }
        },
        critical: true,
      },
      {
        key: 'fuelType',
        label: 'Combustível',
        run: () =>
          selectCustom(fuelTypeLabels, vehicle.fuelType, {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () => verifyStandardField(fuelTypeLabels, vehicle.fuelType, transmissionSelector),
        critical: true,
      },
      {
        key: 'bodyType',
        label: 'Carroceria',
        run: () =>
          selectCustom(bodyTypeLabels, vehicle.bodyType, {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () => verifyStandardField(bodyTypeLabels, vehicle.bodyType, transmissionSelector),
        critical: true,
      },
      {
        key: 'condition',
        label: 'Condição do veículo',
        run: () =>
          selectCustom(conditionLabels, vehicle.condition, {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () => verifyStandardField(conditionLabels, vehicle.condition, transmissionSelector),
        critical: true,
      },
      {
        key: 'exteriorColor',
        label: 'Cor externa',
        run: () =>
          selectCustom(exteriorColorLabels, vehicle.exteriorColor, {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () =>
          verifyStandardField(exteriorColorLabels, vehicle.exteriorColor, transmissionSelector),
        critical: false,
      },
      {
        key: 'interiorColor',
        label: 'Cor interna',
        run: () =>
          selectCustom(interiorColorLabels, vehicle.interiorColor, {
            skipIfMatched: true,
            onDuplicate: traceDuplicateOption,
          }),
        verify: () =>
          verifyStandardField(interiorColorLabels, vehicle.interiorColor, transmissionSelector),
        critical: false,
      },
      {
        key: 'description',
        label: 'Descrição',
        run: () => fillText(descriptionLabels, vehicle.description, { skipIfMatched: true }),
        verify: () =>
          verifyStandardField(descriptionLabels, vehicle.description, TEXT_FIELD_CONTROLS),
        critical: true,
      },
      {
        key: 'location',
        label: 'Localização',
        run: async () => {
          if (locationAttempts > 0) return recheckLocation()
          return attemptLocationSelection({ isRecovery: false })
        },
        verify: () => {
          const state = inspectCurrentLocation()
          return {
            ok: state.ok,
            notFound: !state.controlFound,
            falsePositiveCode: !state.ok && state.invalid ? 6 : 0,
          }
        },
        critical: true,
      },
    ]
    const expectedImageCount = Array.isArray(vehicle.images)
      ? Math.min(vehicle.images.length, 20)
      : 0
    setExecutionStage('filling_fields')
    const resultMap = new Map()
    const stageStartedAt = Date.now()
    const traceStage = (stageKind, since) =>
      trace('stage_timing', { stageKind, durationMs: Math.min(3600000, Date.now() - since) })
    const runFieldStep = async (field) => {
      if (executionCancelled) return [field.label, false, false]
      const fieldStarted = Date.now()
      const res = await step(field.label, field.run, {
        isTerminal: () => terminalFields.has(field.key),
      })
      fieldTimings[field.key] = (fieldTimings[field.key] || 0) + (Date.now() - fieldStarted)
      if (res[1]) {
        snapshotDependencies(field.key)
        invalidatedDependents.delete(field.key)
        confirmedEver.add(field.key)
      }
      return res
    }
    for (const field of fieldSteps) {
      if (hasHumanChallenge() || executionCancelled) break
      if (field.key === 'location') setExecutionStage('filling_location')
      const res = await runFieldStep(field)
      resultMap.set(field.label, res)
      if (field.key === 'vehicleType' && res[1]) await waitForVehicleDetailsForm()
      else if (field.key === 'year' && res[1])
        await waitDependentFieldReady(makeLabels, ALL_FIELD_CONTROLS)
      else if (field.key === 'make' && res[1])
        await waitDependentFieldReady(modelLabels, ALL_FIELD_CONTROLS)
    }
    trace('fields_checked', {
      count: [...resultMap.values()].filter((item) => item[1]).length,
      expected: fieldSteps.length,
    })
    traceStage(1, stageStartedAt)

    // Verification of one field including its upstream dependencies (see FIELD_DEPENDENCIES).
    const checkField = (field, liveChecks) => {
      const check = field.verify()
      const upstream = FIELD_DEPENDENCIES[field.key]
      if (!upstream) return check
      const fieldCode = FIELD_DIAGNOSTIC_CODES[field.key] || 0
      const unmet = upstream.find((key) => !liveChecks.get(key)?.ok)
      if (unmet) {
        const eventKey = `unmet:${field.key}:${unmet}`
        if (check.ok && !reportedDependencyEvents.has(eventKey)) {
          reportedDependencyEvents.add(eventKey)
          trace('dependency_invalidated', {
            fieldCode,
            dependentFieldCode: FIELD_DIAGNOSTIC_CODES[unmet] || 0,
            selectionCode: SELECTION_CODES.dependency_unmet,
          })
        }
        return { ...check, ok: false, dependencyUnmet: unmet }
      }
      if (!check.ok) return check
      const snapshot = dependencySnapshots.get(field.key)
      if (!snapshot) {
        snapshotDependencies(field.key)
        return check
      }
      const changed = upstream.find((key) => snapshot[key] !== upstreamSignature(key))
      if (changed) {
        invalidatedDependents.add(field.key)
        dependencySnapshots.delete(field.key)
        const eventKey = `changed:${field.key}:${changed}`
        if (!reportedDependencyEvents.has(eventKey)) {
          reportedDependencyEvents.add(eventKey)
          trace('dependency_invalidated', {
            fieldCode,
            dependentFieldCode: FIELD_DIAGNOSTIC_CODES[changed] || 0,
            selectionCode: 0,
          })
        }
        return { ...check, ok: false, dependencyChanged: changed }
      }
      return check
    }

    const reportedFalsePositives = new Set()
    let revalidationPasses = 0
    const revalidateAllFields = () => {
      revalidationPasses++
      const liveChecks = new Map()
      for (const field of fieldSteps) {
        if (!field.verify) continue
        const check = checkField(field, liveChecks)
        liveChecks.set(field.key, check)
        resultMap.set(field.label, [field.label, check.ok, check.notFound])
        if (!check.ok && check.falsePositiveCode > 0) {
          const fieldCode = FIELD_DIAGNOSTIC_CODES[field.key] || 0
          const fpKey = `${fieldCode}:${check.falsePositiveCode}`
          if (fieldCode > 0 && !reportedFalsePositives.has(fpKey)) {
            reportedFalsePositives.add(fpKey)
            trace('field_false_positive_detected', {
              fieldCode,
              falsePositiveCode: check.falsePositiveCode,
            })
          }
        }
      }
      return fieldSteps.filter((field) => resultMap.get(field.label)?.[1]).length
    }

    const handleDependentFieldCascade = async (fieldKey) => {
      if (fieldKey === 'vehicleType') {
        await waitForVehicleDetailsForm()
        revalidateAllFields()
      } else if (fieldKey === 'year') {
        await waitDependentFieldReady(makeLabels, ALL_FIELD_CONTROLS)
        revalidateAllFields()
      } else if (fieldKey === 'make') {
        await waitDependentFieldReady(modelLabels, ALL_FIELD_CONTROLS)
        revalidateAllFields()
      }
    }

    const initialConfirmedCount = revalidateAllFields()
    trace('fields_revalidated', {
      count: initialConfirmedCount,
      expected: fieldSteps.length,
      formInvalidCount: formValidationIssues(),
    })

    // A field is worth retrying only when it is not a terminal catalog/data mismatch.
    // A field cannot be fixed by retrying when it, or a field it depends on, failed terminally
    // (e.g. Modelo while the registered Fabricante is absent from the form's catalog).
    const retryableField = (field) =>
      !terminalFields.has(field.key) &&
      !(FIELD_DEPENDENCIES[field.key] || []).some((key) => terminalFields.has(key))

    // Bounded automatic recovery in dependency order: when Tipo de veículo, Ano or Fabricante
    // changes, immediately re-hydrate and revalidate downstream dependent fields in the same pass.
    const recoveryStartedAt = Date.now()
    for (let round = 1; round <= MAX_FIELD_RECOVERY_ROUNDS; round++) {
      if (hasHumanChallenge()) break
      const hasRetryableMissingCritical = fieldSteps.some(
        (field) => field.critical && !resultMap.get(field.label)?.[1] && retryableField(field),
      )
      if (!hasRetryableMissingCritical) break
      if (typeof setExecutionStage === 'function') setExecutionStage('recovering_fields')
      await sleep(550)
      let attemptedAny = false
      for (const field of fieldSteps) {
        if (hasHumanChallenge()) break
        if (!field.critical || resultMap.get(field.label)?.[1]) continue
        if (!retryableField(field)) continue
        if (field.key === 'location') {
          if (
            locationAttempts < MAX_LOCATION_ATTEMPTS &&
            lastLocationFailure.code !== 6 &&
            lastLocationFailure.code !== 3
          ) {
            attemptedAny = true
            const locOk = await attemptLocationSelection({ isRecovery: true })
            resultMap.set('Localização', ['Localização', locOk, !findLocationInput(locationLabels)])
          }
          continue
        }
        attemptedAny = true
        const retried = await runFieldStep(field)
        resultMap.set(field.label, retried)
        if (retried[1]) await handleDependentFieldCascade(field.key)
      }
      if (!attemptedAny) break
      const revalidatedCount = revalidateAllFields()
      trace('field_recovery_attempted', {
        index: round,
        count: revalidatedCount,
        expected: fieldSteps.length,
        formInvalidCount: formValidationIssues(),
      })
    }
    traceStage(2, recoveryStartedAt)

    setExecutionStage('uploading_photos')
    const photosStartedAt = Date.now()
    trace('photos_started', { expected: expectedImageCount })
    const photoExecutionContext = {
      jobId,
      commandUid: task.commandUid || task.centralReservation?.commandUid || '',
      leaseToken: task.leaseToken || '',
      documentId: task.documentId || '',
    }
    let imageCount = executionCancelled
      ? 0
      : await uploadImages(vehicle.images, trace, photoExecutionContext)
    let lastVerifiedPhotoState = inspectPhotoUploadState(expectedImageCount)
    let lastVerifiedLocationState = null
    let lastFormInvalidCount = null
    resultMap.set('Fotos', [
      'Fotos',
      expectedImageCount > 0 &&
        imageCount === expectedImageCount &&
        lastVerifiedPhotoState.verified,
    ])
    // Revalidate live DOM after photo upload in case Facebook re-rendered controls.
    revalidateAllFields()
    traceStage(3, photosStartedAt)

    let photosRetried = false
    const repairFields = async () => {
      if (hasHumanChallenge() || executionCancelled) return false
      setExecutionStage('recovering_fields')
      if (!recheckLocation()) {
        if (
          locationAttempts < MAX_LOCATION_ATTEMPTS &&
          lastLocationFailure.code !== 6 &&
          lastLocationFailure.code !== 3
        ) {
          const recovered = await attemptLocationSelection({ isRecovery: true })
          resultMap.set('Localização', [
            'Localização',
            recovered,
            !findLocationInput(locationLabels),
          ])
        }
        if (!recheckLocation()) {
          resultMap.set('Localização', ['Localização', false, !findLocationInput(locationLabels)])
          return false
        }
      }
      revalidateAllFields()
      const hadFailures = fieldSteps.some((field) => !resultMap.get(field.label)?.[1])
      for (const field of fieldSteps) {
        if (hasHumanChallenge()) break
        const currentlyOk = Boolean(resultMap.get(field.label)?.[1])
        if (hadFailures && currentlyOk) continue
        if (!hadFailures && !field.critical) continue
        if (field.key === 'location') {
          if (
            !currentlyOk &&
            locationAttempts < MAX_LOCATION_ATTEMPTS &&
            lastLocationFailure.code !== 6 &&
            lastLocationFailure.code !== 3
          ) {
            const recovered = await attemptLocationSelection({ isRecovery: true })
            resultMap.set('Localização', [
              'Localização',
              recovered,
              !findLocationInput(locationLabels),
            ])
          }
          continue
        }
        if (!retryableField(field)) continue
        const retried = await runFieldStep(field)
        if (retried[1]) {
          resultMap.set(field.label, retried)
          await handleDependentFieldCascade(field.key)
        }
      }
      revalidateAllFields()
      const currentPhotos = inspectPhotoUploadState(expectedImageCount)
      lastVerifiedPhotoState = currentPhotos
      if ((imageCount < expectedImageCount || !currentPhotos.verified) && !photosRetried) {
        photosRetried = true
        trace('photos_retry', {
          count: currentPhotos.acceptedPhotoCount ?? imageCount,
          expected: expectedImageCount,
          selectedCount: currentPhotos.selectedFileCount,
        })
        imageCount = await uploadImages(vehicle.images, trace, photoExecutionContext)
        const afterRetryPhotos = inspectPhotoUploadState(expectedImageCount)
        lastVerifiedPhotoState = afterRetryPhotos
        resultMap.set('Fotos', [
          'Fotos',
          expectedImageCount > 0 && imageCount === expectedImageCount && afterRetryPhotos.verified,
        ])
      }
    }
    let advanced = false,
      audienceEvidence = null,
      audienceObservationSummary = null,
      selectedGroups = [],
      groupOutcomes = [],
      missingGroups = [],
      published = false,
      publishAttempted = false
    const flowIssues = []
    // An enabled "Avançar" button does NOT prove all critical AutoFlow fields (e.g. Descrição
    // or accepted Fotos) are valid. Revalidate live DOM before authorizing stage transition.
    const verifyCriticalFieldsBeforeAdvance = () => {
      revalidateAllFields()
      const criticalMissing = fieldSteps.filter(
        (field) => field.critical && !resultMap.get(field.label)?.[1],
      )
      const photoState =
        typeof inspectPhotoUploadState === 'function'
          ? inspectPhotoUploadState(expectedImageCount)
          : {
              inputFound: false,
              selectedFileCount: 0,
              acceptedPhotoCount: imageCount,
              expectedCount: expectedImageCount,
              verified: expectedImageCount > 0 && imageCount === expectedImageCount,
            }
      lastVerifiedPhotoState = photoState
      lastFormInvalidCount = typeof formValidationIssues === 'function' ? formValidationIssues() : 0
      const liveAccepted =
        photoState.acceptedPhotoCount !== null ? photoState.acceptedPhotoCount : imageCount
      // Strictly separate selected files in <input type="file"> from photos actually accepted by Facebook.
      const photosOk =
        expectedImageCount > 0 && imageCount === expectedImageCount && photoState.verified
      if (!photosOk && photoState.selectedFileCount > 0 && liveAccepted < expectedImageCount) {
        const fpKey = `${FIELD_DIAGNOSTIC_CODES.photos}:5`
        if (!reportedFalsePositives.has(fpKey)) {
          reportedFalsePositives.add(fpKey)
          trace('field_false_positive_detected', {
            fieldCode: FIELD_DIAGNOSTIC_CODES.photos,
            falsePositiveCode: 5,
          })
        }
      }
      resultMap.set('Fotos', ['Fotos', photosOk])
      if (!criticalMissing.length && photosOk) return true
      const criticalTotal = fieldSteps.filter((field) => field.critical).length + 1
      const criticalConfirmed = criticalTotal - criticalMissing.length - (photosOk ? 0 : 1)
      trace('field_preflight_blocked', {
        count: criticalConfirmed,
        expected: criticalTotal,
        selectedCount: photoState.selectedFileCount,
        formInvalidCount: formValidationIssues(),
      })
      if (
        !flowIssues.some((issue) =>
          issue.startsWith('Avanço bloqueado porque nem todos os campos críticos'),
        )
      ) {
        flowIssues.push(
          'Avanço bloqueado porque nem todos os campos críticos e fotografias aceitas foram confirmados no formulário.',
        )
      }
      return false
    }
    const verifyLocation = () => {
      const state = inspectCurrentLocation()
      lastVerifiedLocationState = state
      resultMap.set('Localização', ['Localização', state.ok, !state.controlFound])
      trace('location_checked', {
        controlFound: state.controlFound,
        matched: state.ok ? 1 : 0,
        locationMatchMode: state.matchMode,
        locationProofState: state.proofState,
        locationInvalid: state.invalid,
        locationGeoKind: state.geoKind,
        locationNativeValid: state.nativeValid,
        locationFailureCode: state.ok ? 0 : state.invalid ? 8 : lastLocationFailure.code || 0,
      })
      return state.ok
    }
    // Readiness before touching "Avançar": every critical field confirmed in the live DOM and
    // every expected photo accepted. `retryable` says whether a repair pass can still change
    // the outcome; a terminal field (e.g. manufacturer absent from the form) cannot.
    const focusedDiagnoses = new Set()
    const advancePreflight = () => {
      const ready = verifyCriticalFieldsBeforeAdvance()
      const missingCritical = fieldSteps.filter(
        (field) => field.critical && !resultMap.get(field.label)?.[1],
      )
      const photosOk = Boolean(resultMap.get('Fotos')?.[1])
      const locationRetryAvailable =
        locationAttempts < MAX_LOCATION_ATTEMPTS &&
        lastLocationFailure.code !== 6 &&
        lastLocationFailure.code !== 3
      const retryable =
        missingCritical.some((field) =>
          field.key === 'location' ? locationRetryAvailable : retryableField(field),
        ) ||
        (!photosOk && !photosRetried)
      const focus = missingCritical[0]
      if (focus) {
        const res = selectionResults[focus.key]
        const control = focus.verify ? focus.verify() : null
        const diagnosisKey = `${focus.key}:${res?.code || 0}:${retryable ? 1 : 0}`
        if (!focusedDiagnoses.has(diagnosisKey)) {
          focusedDiagnoses.add(diagnosisKey)
          trace('field_focus_diagnosis', {
            fieldCode: FIELD_DIAGNOSTIC_CODES[focus.key] || 0,
            selectionCode: res?.code || 0,
            falsePositiveCode: Math.min(6, control?.falsePositiveCode || 0),
            optionCount: Math.min(500, res?.optionCount || 0),
            listOpen: res?.listOpen ? 1 : 0,
            retryable: retryable ? 1 : 0,
          })
        }
      }
      return { ready, retryable }
    }
    if (
      !recheckLocation() &&
      !hasHumanChallenge() &&
      locationAttempts < MAX_LOCATION_ATTEMPTS &&
      lastLocationFailure.code !== 6 &&
      lastLocationFailure.code !== 3
    ) {
      await attemptLocationSelection({ isRecovery: true })
    }
    if (!verifyLocation())
      flowIssues.push(
        'Localização não confirmada após as tentativas de seleção e validação nativa do Facebook. O avanço foi bloqueado por segurança.',
      )
    let groupsReady = !validationOnly && !automation.fillGroups
    let unexpectedGroupsSelected = false
    // A navegação após o clique pode descarregar o documento antes do relatório final.
    function snapshotPhotoEvidence(finalPhotoState) {
      const cumulativePhotoSelected = Number(finalPhotoState?.cumulativeSelectedCount) || 0
      const currentInputPhotos = Number(finalPhotoState?.currentInputFileCount) || 0
      return {
        expectedCount: expectedImageCount,
        uploadMode: 'individual',
        currentInputFileCount: currentInputPhotos,
        cumulativeSelectedCount: cumulativePhotoSelected,
        cumulativeAcceptedCount: Number(finalPhotoState?.cumulativeAcceptedCount) || 0,
        completedImageCount: Number(finalPhotoState?.completedImageCount) || 0,
        pendingImageCount: Number(finalPhotoState?.pendingImageCount) || 0,
        executionBinding: finalPhotoState?.executionBinding || null,
        // selectedCount reflects total files actually dispatched in this execution (not just the
        // last 1-file DataTransfer snapshot remaining in input.files during individual uploads).
        selectedCount: Math.max(cumulativePhotoSelected, currentInputPhotos),
        acceptedCount:
          finalPhotoState?.acceptedPhotoCount === null ||
          finalPhotoState?.acceptedPhotoCount === undefined
            ? null
            : Number(finalPhotoState.acceptedPhotoCount),
        verified: Boolean(finalPhotoState?.verified),
        uploadCompleted: Boolean(
          expectedImageCount > 0 &&
          imageCount === expectedImageCount &&
          finalPhotoState?.verified &&
          finalPhotoState?.acceptedPhotoCount === expectedImageCount,
        ),
        inputFound: Boolean(finalPhotoState?.inputFound),
      }
    }
    if (automation.autoAdvance) {
      const recheckTransmission = async () => {
        const control = findTransmissionControl()
        const expected = transmissionKind(vehicle.transmission)
        const observed = transmissionObservation(control)
        const ok = Boolean(expected && observed === expected)
        resultMap.set('Câmbio', ['Câmbio', ok, !control])
        const kindCode = (kind) => ({ manual: 1, automatic: 2, conflict: 3 })[kind] || 0
        trace('transmission_checked', {
          expectedKind: kindCode(expected),
          observedKind: kindCode(observed),
          controlFound: control ? 1 : 0,
          matched: ok ? 1 : 0,
        })
      }
      // Do not carry stale success into the audience page. Recheck immediately
      // before the transition; the preview alone never establishes success.
      resultMap.set('Câmbio', ['Câmbio', false, true])
      const locationReady = Boolean(resultMap.get('Localização')?.[1])
      if (!locationReady && typeof inspectActionButton === 'function') {
        const advanceNames =
          typeof stageActionNames === 'function' ? stageActionNames('advance') : ['Avançar', 'Next']
        const exactAdvance = inspectActionButton(advanceNames, true)
        const advanceState =
          exactAdvance.stateCode > 0 ? exactAdvance : inspectActionButton(advanceNames, false)
        trace('advance_button_checked', {
          buttonState: advanceState.stateCode,
          formInvalidCount: typeof formValidationIssues === 'function' ? formValidationIssues() : 0,
        })
      }
      if (typeof setExecutionStage === 'function') setExecutionStage('advancing_stage')
      const advanceStartedAt = Date.now()
      advanced =
        locationReady &&
        (await advanceToGroups(
          repairFields,
          async () => {
            if (!verifyLocation()) return false
            await recheckTransmission()
            if (
              typeof verifyCriticalFieldsBeforeAdvance === 'function' &&
              !verifyCriticalFieldsBeforeAdvance()
            )
              return false
            return true
          },
          {
            trace,
            onAudienceReady: (evidence) => {
              audienceEvidence = evidence
            },
            preflight: typeof advancePreflight === 'function' ? advancePreflight : undefined,
          },
        ))
      if (typeof traceStage === 'function') traceStage(4, advanceStartedAt)
      // Navigation may have been skipped or no Next button found. Inspect
      // the current control without changing it; do not invent a missing
      // selector merely because beforeAdvance was never invoked.
      if (!advanced) await recheckTransmission()
      const locationBlocked = !advanced && !verifyLocation()
      if (
        locationBlocked &&
        !flowIssues.some((issue) => issue.startsWith('Localização não confirmada'))
      )
        flowIssues.push(
          'Localização não confirmada após a validação do formulário. Revise a cidade manualmente; o avanço foi interrompido.',
        )
      trace(
        advanced ? 'advanced' : 'advance_failed',
        typeof inspectMarketplaceStage === 'function'
          ? stageDiagnosticFields(inspectMarketplaceStage())
          : undefined,
      )
      if (!advanced && locationReady && !locationBlocked)
        flowIssues.push(
          'O Facebook não liberou a segunda etapa após as tentativas de preenchimento e correção.',
        )
      const groupsRequired = Boolean(
        automation.fillGroups ||
        (typeof validationOnly !== 'undefined' &&
          validationOnly &&
          automation.marketplaceOnlyAuthorized !== true),
      )
      if (advanced && automation.fillGroups) {
        if (typeof setExecutionStage === 'function')
          setExecutionStage(validationOnly ? 'groups_validating' : 'selecting_groups')
        if (validationOnly)
          trace('stage_transition', { stage: 'groups_validating', stageStateCode: 6 })
        const observedGroups = new Map()
        const observedRowIds = new WeakMap()
        const observeGroups = () => collectAudienceGroupsMetadata(observedGroups, observedRowIds)
        observeGroups()
        const configuredGroups = Array.isArray(automation.targetGroups)
          ? automation.targetGroups
          : []
        if (!configuredGroups.length) flowIssues.push('Nenhum grupo foi configurado.')
        else {
          const groupScanStartedAt = Date.now()
          const groupResult = await selectConfiguredGroups(configuredGroups, observeGroups)
          selectedGroups = groupResult.selected
          missingGroups = groupResult.missing
          groupOutcomes = groupResult.outcomes
          audienceObservationSummary = groupResult.observationSummary || null
          trace('groups_checked', {
            count: selectedGroups.length,
            expected: Math.min(configuredGroups.length, MAX_MARKETPLACE_GROUPS),
            existingSelected: groupResult.existingSelected || 0,
            limitReached: groupResult.limitReached ? 1 : 0,
            durationMs: Date.now() - groupScanStartedAt,
            ...(audienceObservationSummary
              ? {
                  visibleCheckboxCount: audienceObservationSummary.visibleCheckboxCount,
                  visibleWithoutIdCount: audienceObservationSummary.visibleWithoutIdCount,
                  ambiguousCount: audienceObservationSummary.ambiguousCount,
                  restrictedCount: audienceObservationSummary.restrictedCount,
                }
              : {}),
          })
          if (groupResult.limitReached && missingGroups.length)
            flowIssues.push(
              'O limite de 20 grupos do Facebook foi atingido antes de concluir todos os grupos configurados.',
            )
          else if (audienceObservationSummary?.incompleteCount > 0)
            flowIssues.push('A lista de grupos não concluiu a descoberta dos destinos.')
          else if (missingGroups.length)
            flowIssues.push('A seleção de todos os grupos não foi confirmada.')
        }
        const collected = observeGroups()
        if (
          typeof audienceViewport === 'function' &&
          !audienceViewport().busy &&
          !executionCancelled
        )
          setExecutionStage('audience_ready')
        if (jobId && collected.length > 0) {
          // Complementary telemetry: fire-and-forget so metadata failures never block publication.
          void runtimeMessage({
            type: 'AUTOFLOW_GROUPS_METADATA',
            jobId,
            document: executionDocument,
            documentId: task.documentId,
            collectedAt: new Date().toISOString(),
            groups: collected.slice(0, 250),
          }).catch(() => {})
        }
      } else if (advanced && jobId) {
        const collected = collectAudienceGroupsMetadata()
        if (collected.length > 0) {
          void runtimeMessage({
            type: 'AUTOFLOW_GROUPS_METADATA',
            jobId,
            document: executionDocument,
            documentId: task.documentId,
            collectedAt: new Date().toISOString(),
            groups: collected.slice(0, 250),
          }).catch(() => {})
        }
      }
      if (advanced && validationOnly && groupsRequired && !automation.fillGroups)
        flowIssues.push('Nenhum grupo permitido foi configurado para validar a audiência.')
      const configuredGroupsForGate = Array.isArray(automation.targetGroups)
        ? automation.targetGroups.filter((item) => Boolean(String(item || '').trim()))
        : []
      const expectedTargetCount = Math.min(configuredGroupsForGate.length, MAX_MARKETPLACE_GROUPS)
      const hasUnknownPermissionOrUnconfirmed = groupOutcomes.some(
        (item) => item && item.status !== 'confirmed',
      )
      unexpectedGroupsSelected =
        advanced &&
        typeof hasUnexpectedSelectedGroups === 'function' &&
        hasUnexpectedSelectedGroups(expectedTargetCount, groupOutcomes)
      if (unexpectedGroupsSelected)
        flowIssues.push('Há grupos selecionados fora do plano autorizado.')
      groupsReady =
        !unexpectedGroupsSelected &&
        (!groupsRequired ||
          (expectedTargetCount > 0 &&
            selectedGroups.length === expectedTargetCount &&
            missingGroups.length === 0 &&
            !hasUnknownPermissionOrUnconfirmed))
      const fieldsReady =
        [...resultMap.values()].every((item) => item[1]) &&
        expectedImageCount > 0 &&
        imageCount === expectedImageCount
      const nativeFormValidForGate = lastFormInvalidCount === 0 && formValidationIssues() === 0
      // Quando a audiência/grupos é obrigatória, exigir confirmação positiva explícita de estabilidade
      // e controles montados (nunca aprovar quando audienceEvidence estiver ausente).
      // Para trabalhos legitimamente sem grupos (groupsRequired === false), preservar o fluxo normal.
      const audienceStableForGate =
        groupsRequired || automation.marketplaceOnlyAuthorized === true
          ? Boolean(
              audienceEvidence &&
              audienceEvidence.stable === true &&
              audienceEvidence.controlsConfirmed === true,
            )
          : !audienceEvidence ||
            (audienceEvidence.stable !== false && audienceEvidence.controlsConfirmed !== false)
      const deadlineMsForGate = task.maxExecutionDeadlineAt
        ? Date.parse(task.maxExecutionDeadlineAt)
        : NaN
      const deadlineValidForGate =
        !Number.isFinite(deadlineMsForGate) || Date.now() < deadlineMsForGate
      const reservationValidForGate = !task.centralReservation || Boolean(task.documentId)
      const gateConditions = {
        notValidationOnly: !validationOnly,
        autoAdvance: Boolean(automation.autoAdvance),
        autoPublish: Boolean(automation.autoPublish),
        advanced: Boolean(advanced),
        audienceStable: Boolean(audienceStableForGate),
        fieldsReady: Boolean(fieldsReady),
        nativeFormValid: Boolean(nativeFormValidForGate),
        groupsRequired: Boolean(groupsRequired),
        groupsReady: Boolean(groupsReady),
        jobIdValid: Boolean(jobId),
        reservationValid: Boolean(reservationValidForGate),
        deadlineValid: Boolean(deadlineValidForGate),
        notCancelled: !executionCancelled,
      }
      const blockedReasons = []
      if (!gateConditions.notValidationOnly) blockedReasons.push('validation_only')
      if (!gateConditions.autoAdvance) blockedReasons.push('auto_advance_disabled')
      if (!gateConditions.autoPublish) blockedReasons.push('auto_publish_disabled')
      if (!gateConditions.advanced) blockedReasons.push('stage_not_advanced')
      if (!gateConditions.audienceStable) blockedReasons.push('audience_not_stable')
      if (!gateConditions.fieldsReady) blockedReasons.push('fields_or_photos_incomplete')
      if (!gateConditions.nativeFormValid) blockedReasons.push('native_form_invalid')
      if (!gateConditions.groupsReady) blockedReasons.push('groups_not_confirmed')
      if (!gateConditions.jobIdValid) blockedReasons.push('missing_job_id')
      if (!gateConditions.reservationValid) blockedReasons.push('reservation_invalid')
      if (!gateConditions.deadlineValid) blockedReasons.push('execution_deadline_exceeded')
      if (!gateConditions.notCancelled)
        blockedReasons.push(executionCancelReason || 'execution_cancelled')
      const gateAllowed = blockedReasons.length === 0
      publishGateEvaluation = {
        allowed: gateAllowed,
        conditions: gateConditions,
        blockedReasons,
      }
      trace('publish_gate_evaluated', {
        ...(commandUid ? { commandUid } : {}),
        commandPurpose,
        allowed: gateAllowed ? 1 : 0,
        validationOnly: validationOnly ? 1 : 0,
        autoPublish: automation.autoPublish ? 1 : 0,
        advanced: advanced ? 1 : 0,
        fieldsReady: fieldsReady ? 1 : 0,
        nativeFormValid: nativeFormValidForGate ? 1 : 0,
        groupsRequired: groupsRequired ? 1 : 0,
        groupsReady: groupsReady ? 1 : 0,
        blockedReasonsCount: blockedReasons.length,
        ...(blockedReasons.length ? { reason: blockedReasons[0] } : {}),
        ...(blockedReasons.length ? { reasons: blockedReasons.join(',').slice(0, 240) } : {}),
      })
      if (gateAllowed) {
        setExecutionStage('publishing')
        const currentResults = [...resultMap.values()]
        const reportBeforePublish = {
          filledCount: currentResults.filter((item) => item[1]).length,
          totalCount: currentResults.length,
          imageCount,
          missing: currentResults.filter((item) => !item[1]).map((item) => item[0]),
          fields: currentResults.map((item) => ({ name: item[0], ok: Boolean(item[1]) })),
          advanced,
          selectedGroups,
          missingGroups,
          groupsExpected: Array.isArray(automation.targetGroups)
            ? Math.min(automation.targetGroups.length, MAX_MARKETPLACE_GROUPS)
            : 0,
          groupsConfirmed: selectedGroups.length,
          groupsUnavailable: [...missingGroups],
          groupOutcomes,
          photoEvidence: snapshotPhotoEvidence(lastVerifiedPhotoState),
          publishGate: publishGateEvaluation,
          flowIssues: [],
          publishAttempted: true,
          diagnostics: [...diagnostics],
        }
        const expectedListing = buildExpectedListingFingerprint(vehicle)
        const expectedListingTokens = [vehicle.model, vehicle.make, vehicle.year]
          .map((v) => String(v || '').trim())
          .filter(Boolean)
        const preStartItemIds = [...collectPreexistingItemIds(location.href)]
        for (const preLink of document.querySelectorAll?.('a[href*="/marketplace/item/"]') || []) {
          const id = extractItemIdFromUrl(preLink.getAttribute?.('href'))
          if (id && !preStartItemIds.includes(id)) preStartItemIds.push(id)
        }
        const revalidateBeforeClick = () => {
          if (typeof inspectMarketplaceStage === 'function') {
            const liveStage = inspectMarketplaceStage()
            if (liveStage.stage !== 'groups' || liveStage.audienceBusy)
              return { ok: false, reason: 'audience_not_stable' }
          }
          if (
            typeof hasUnexpectedSelectedGroups === 'function' &&
            hasUnexpectedSelectedGroups(expectedTargetCount, groupOutcomes)
          )
            return { ok: false, reason: 'unexpected_groups_selected' }
          if (groupsRequired) {
            if (
              !audienceEvidence ||
              audienceEvidence.stable !== true ||
              audienceEvidence.controlsConfirmed !== true
            ) {
              return { ok: false, reason: 'audience_not_stable' }
            }
            if (
              expectedTargetCount <= 0 ||
              selectedGroups.length < expectedTargetCount ||
              missingGroups.length > 0 ||
              hasUnknownPermissionOrUnconfirmed
            ) {
              return { ok: false, reason: 'groups_not_confirmed' }
            }
            const liveSelectedCount =
              typeof countSelectedGroups === 'function'
                ? countSelectedGroups()
                : selectedGroups.length
            const liveCheckboxes = document.querySelectorAll?.(
              'input[type="checkbox"],[role="checkbox"]',
            )
            if (
              liveCheckboxes &&
              liveCheckboxes.length > 0 &&
              liveSelectedCount < expectedTargetCount
            ) {
              return { ok: false, reason: 'groups_selection_lost_before_click' }
            }
            if (typeof readGroupRows === 'function') {
              const rows = readGroupRows()
              if (
                configuredGroupsForGate.some((configured) => {
                  const match = groupRow(groupTarget(configured), rows)
                  return Boolean(
                    match &&
                    (!match.checkbox ||
                      !checkboxState(match.checkbox) ||
                      checkboxDisabled(match.checkbox) ||
                      rowRestrictionReason(match.row)),
                  )
                })
              )
                return { ok: false, reason: 'groups_selection_lost_before_click' }
            }
          }
          return { ok: true }
        }
        const publication = await publishListing(
          () =>
            runtimeMessage({
              type: 'AUTOFLOW_PUBLISH_STARTED',
              jobId,
              document: executionDocument,
              documentId: task.documentId,
              report: reportBeforePublish,
              ...(expectedListing ? { expectedListing } : {}),
              expectedListingTokens,
              knownPreexistingItemIds: preStartItemIds,
            }),
          () =>
            runtimeMessage({
              type: 'AUTOFLOW_PUBLISH_CHECK',
              jobId,
              document: executionDocument,
              documentId: task.documentId,
            }),
          jobId,
          task.documentId,
          {
            trace,
            executionDocument,
            validationOnly,
            commandUid,
            commandPurpose,
            buildFingerprint: buildInfo?.buildFingerprint || '',
            expectedListing,
            expectedListingTokens,
            knownPreexistingItemIds: preStartItemIds,
            revalidateBeforeClick,
          },
        )
        publishAttempted = publication.clicked
        clickDispatched = Boolean(publication.clickDispatched || publication.clicked)
        published = publication.confirmed
        confirmationStatus = publication.confirmationStatus || ''
        listingState = publication.listingState || ''
        externalListingId = publication.externalListingId || ''
        confirmedResultUrl = publication.confirmedResultUrl || ''
        if (published) setExecutionStage('published')
        else if (publishAttempted) setExecutionStage('publication_uncertain')
        trace(
          published
            ? 'publication_confirmed'
            : publishAttempted
              ? 'publication_uncertain'
              : 'publication_not_clicked',
          {
            ...(commandUid ? { commandUid } : {}),
            commandPurpose,
            confirmationKind: publication.confirmationKind || 0,
            ...(confirmationStatus ? { confirmationStatus } : {}),
            ...(publication.reason ? { reason: String(publication.reason).slice(0, 80) } : {}),
            ...(publication.buttonCondition
              ? { buttonCondition: String(publication.buttonCondition).slice(0, 32) }
              : {}),
            stage: currentExecutionStage,
          },
        )
        if (publication.clicked && !published) {
          flowIssues.push(
            'O clique em Publicar foi enviado, mas o Facebook não confirmou o resultado. A tentativa foi preservada para reconciliação; não será repetida automaticamente.',
          )
        } else if (publication.duplicatePrevented) {
          flowIssues.push(
            'Novo clique em Publicar bloqueado porque esta execução já disparou uma tentativa anterior.',
          )
        } else if (!publication.clicked) {
          flowIssues.push(
            publication.error
              ? 'A publicação automática foi interrompida antes do clique.'
              : publication.reason === 'button_ambiguous'
                ? 'Mais de um botão Publicar habilitado foi detectado; clique recusado por segurança.'
                : 'O botão Publicar não estava disponível; nenhum clique foi enviado.',
          )
        }
      } else {
        trace('publish_gate_blocked', {
          ...(commandUid ? { commandUid } : {}),
          commandPurpose,
          reason: blockedReasons[0] || 'gate_blocked',
          reasons: blockedReasons.join(',').slice(0, 240),
          blockedReasonsCount: blockedReasons.length,
          stage: currentExecutionStage,
        })
        if (automation.autoPublish) {
          if (!advanced)
            flowIssues.push('Publicação bloqueada porque a etapa de grupos não foi aberta.')
          if (!groupsReady)
            flowIssues.push('Publicação bloqueada porque os grupos não foram confirmados.')
          if (!fieldsReady)
            flowIssues.push(
              'Publicação bloqueada porque todos os campos e fotos não foram confirmados.',
            )
          if (!nativeFormValidForGate)
            flowIssues.push('Publicação bloqueada porque o formulário contém erros de validação.')
          if (!audienceStableForGate)
            flowIssues.push('Publicação bloqueada porque a etapa de audiência não estabilizou.')
          if (!reservationValidForGate)
            flowIssues.push('Publicação bloqueada porque a reserva ou documento não está válido.')
          if (!deadlineValidForGate || executionCancelled)
            flowIssues.push(
              'Publicação bloqueada porque a execução excedeu o prazo ou foi cancelada.',
            )
        }
      }
    } else if (rawAutomation.autoPublish && !validationOnly) {
      publishGateEvaluation = {
        allowed: false,
        conditions: {
          notValidationOnly: true,
          autoAdvance: false,
          autoPublish: true,
          advanced: false,
        },
        blockedReasons: ['auto_advance_disabled'],
      }
      trace('publish_gate_evaluated', {
        ...(commandUid ? { commandUid } : {}),
        commandPurpose,
        allowed: 0,
        validationOnly: 0,
        autoPublish: 1,
        advanced: 0,
        blockedReasonsCount: 1,
        reason: 'auto_advance_disabled',
      })
      trace('publish_gate_blocked', {
        ...(commandUid ? { commandUid } : {}),
        commandPurpose,
        reason: 'auto_advance_disabled',
        reasons: 'auto_advance_disabled',
        blockedReasonsCount: 1,
        stage: currentExecutionStage,
      })
      flowIssues.push('Publicação bloqueada porque o avanço automático de etapas está desativado.')
    }
    const results = [...resultMap.values()]
    const missing = results.filter((item) => !item[1]).map((item) => item[0])
    if (advanced && missing.length)
      flowIssues.push(
        `O Facebook aceitou o avanço, mas o diagnóstico interno não confirmou: ${missing.join(', ')}.`,
      )
    // Campos críticos cujo controle não foi encontrado no DOM (não apenas valor não confirmado)
    // são um sinal muito mais forte de mudança de layout do que um dado que não bate com nenhuma opção.
    const notFoundFields = fieldSteps
      .filter((field) => field.critical && resultMap.get(field.label)?.[2])
      .map((field) => field.label)
    const criticalFields = fieldSteps.filter((field) => field.critical)
    const selectorHealth = {
      configVersion: String(selectorConfig.version || 'unknown'),
      pageLocale,
      criticalTotal: criticalFields.length,
      missingCount: notFoundFields.length,
      successRate:
        criticalFields.length > 0
          ? (criticalFields.length - notFoundFields.length) / criticalFields.length
          : 1,
      severe:
        notFoundFields.length >= 3 ||
        (criticalFields.length > 0 &&
          notFoundFields.length >= 2 &&
          notFoundFields.length / criticalFields.length >= 0.3),
    }
    const layoutDriftSuspected =
      notFoundFields.length >= 2 ||
      (automation.autoAdvance && !advanced && notFoundFields.length >= 1)

    // Manufacturer: keep registered, expected-in-form and observed values apart, with the
    // exact reason for a block (never a generic "fill incomplete").
    const makeConfirmed = Boolean(resultMap.get('Fabricante')?.[1])
    const makeResult = selectionResults.make || null
    const liveMakeState = committedDropdownState(makeLabels, ALL_FIELD_CONTROLS, makeCandidates)
    const makeState = liveMakeState.found || !lastMakeState ? liveMakeState : lastMakeState
    const selectionCodeName = (code) =>
      Object.keys(SELECTION_CODES).find((name) => SELECTION_CODES[name] === code) || 'not_attempted'
    const makeFailureReason = makeConfirmed
      ? ''
      : !makeState.found
        ? 'control_not_found'
        : makeResult && makeResult.code !== SELECTION_CODES.confirmed
          ? selectionCodeName(makeResult.code)
          : makeState.expanded
            ? 'still_expanded'
            : invalidatedDependents.has('make')
              ? 'dependency_changed'
              : 'not_committed'
    if (!makeConfirmed) {
      const reasonText = {
        option_unavailable: `não está disponível na lista do formulário (${makeResult?.optionCount || 0} opções verificadas); nenhuma marca aproximada foi selecionada`,
        ambiguous:
          (makeResult?.duplicateCount || 0) > 1
            ? `possui ${makeResult.duplicateCount} opções duplicadas sem comprovação de equivalência; nenhuma foi selecionada`
            : 'corresponde apenas a opções aproximadas ou ambíguas; nenhuma foi selecionada',
        identity_conflict:
          'tem equivalência que contradiz o nome de marca presente no modelo cadastrado (verificação textual)',
        still_expanded: 'não foi confirmado: a lista permaneceu aberta sem seleção',
        list_not_opened: 'não foi confirmado: a lista de opções não abriu',
        control_not_found: 'não foi localizado no formulário',
        disabled: 'não pôde ser alterado: o controle está desabilitado',
        dependency_changed: 'foi invalidado por alteração de Tipo de veículo ou Ano',
      }[makeFailureReason]
      flowIssues.push(
        `Fabricante "${String(vehicle.make || '').slice(0, 60)}" ${
          reasonText || 'não foi confirmado no controle do formulário'
        }. O avanço permanece bloqueado.`,
      )
      if (vehicle.model)
        flowIssues.push(
          'Modelo não é considerado confirmado enquanto o Fabricante obrigatório estiver vazio ou incorreto.',
        )
    }
    const fieldDiagnostics = {
      make: {
        registered: String(vehicle.make || '').slice(0, 60),
        expected: makeCandidates.map((item) => item.name.slice(0, 60)).slice(0, 5),
        observed: String(makeState.observed || '').slice(0, 60),
        confirmed: makeConfirmed,
        equivalence: makeConfirmed
          ? makeResult?.equivalenceKind > 0
            ? 'equivalent'
            : 'exact'
          : 'none',
        chosen: makeConfirmed
          ? String(makeResult?.chosenName || makeState.observed).slice(0, 60)
          : '',
        selectionResult: makeResult ? selectionCodeName(makeResult.code) : 'not_attempted',
        controlFound: Boolean(makeState.found),
        controlKind: String(makeState.controlKind || makeResult?.controlKind || '').slice(0, 30),
        optionCount: Math.min(500, makeResult?.optionCount || 0),
        approximateCount: Math.min(50, makeResult?.approximateCount || 0),
        duplicateCount: Math.min(50, makeResult?.duplicateCount || 0),
        listOpen: Boolean(makeState.expanded),
        failureReason: makeFailureReason,
        durationMs: Math.min(3600000, fieldTimings.make || 0),
        modelCheck: {
          method: lastMakeModelCheck.method,
          contradiction: Boolean(lastMakeModelCheck.contradiction),
          compatibilityProven: false,
          limitation: lastMakeModelCheck.limitation,
        },
      },
      dependencies: {
        invalidated: [...invalidatedDependents].slice(0, 5),
        unmet: makeConfirmed ? [] : ['model'],
      },
    }
    const SELECTION_FIELD_KEYS = new Set([
      'vehicleType',
      'year',
      'make',
      'transmission',
      'fuelType',
      'bodyType',
      'condition',
      'exteriorColor',
      'interiorColor',
      'location',
    ])
    const fieldOk = (field) => Boolean(resultMap.get(field.label)?.[1])
    const selectionFields = fieldSteps.filter((field) => SELECTION_FIELD_KEYS.has(field.key))
    const fillFields = fieldSteps.filter((field) => !SELECTION_FIELD_KEYS.has(field.key))
    const fillQuality = {
      controlsLocated: fieldSteps.filter((field) => !resultMap.get(field.label)?.[2]).length,
      controlsTotal: fieldSteps.length,
      filledConfirmed: fillFields.filter(fieldOk).length,
      filledTotal: fillFields.length,
      selectionsConfirmed: selectionFields.filter(fieldOk).length,
      selectionsTotal: selectionFields.length,
      revalidatedConfirmed: fieldSteps.filter(
        (field) => confirmedEver.has(field.key) && fieldOk(field),
      ).length,
      revalidatedTotal: confirmedEver.size,
      revalidationPasses: Math.min(100, revalidationPasses),
      nativeFormValid: false,
      formInvalidCount: 0,
      nextStageRecognized: Boolean(
        audienceEvidence?.stable === true && audienceEvidence.controlsConfirmed === true,
      ),
    }
    const fieldTimingReport = Object.fromEntries(
      Object.entries(fieldTimings).map(([key, ms]) => [key, Math.min(3600000, Math.round(ms))]),
    )
    showNotice(results, vehicle, {
      automation,
      advanced,
      selectedGroups,
      missingGroups,
      published,
      flowIssues,
      validationOnly,
      groupsReady,
    })
    if (!jobId) return true
    trace('form_finished', { count: imageCount, expected: expectedImageCount })
    const labelToKey = new Map([
      ...fieldSteps.map((field) => [field.label, field.key]),
      ['Fotos', 'photos'],
    ])
    const currentPath = String(location?.pathname || '')
      .replace(/\/+$/, '')
      .toLowerCase()
    const offCreateFormUrl =
      Boolean(currentPath) &&
      currentPath !== '/marketplace/create/vehicle' &&
      currentPath !== '/marketplace/create'
    const unexpectedPublishUrl =
      validationOnly &&
      offCreateFormUrl &&
      /\/marketplace\/(?:item\/|you\/selling|selling|you\/dashboard)/i.test(currentPath)
    const unexpectedPublishSignal =
      validationOnly && Boolean(published || publishAttempted || unexpectedPublishUrl)
    if (unexpectedPublishSignal) {
      flowIssues.push(
        'Sinal inesperado de publicação detectado durante validação em rascunho; evidências preservadas integralmente para reconciliação.',
      )
    }
    const finalLocationState = lastVerifiedLocationState || inspectCurrentLocation()
    const finalPhotoState = lastVerifiedPhotoState || inspectPhotoUploadState(expectedImageCount)
    const finalFormInvalidCount =
      lastFormInvalidCount !== null
        ? lastFormInvalidCount
        : typeof formValidationIssues === 'function'
          ? formValidationIssues()
          : 0
    fillQuality.formInvalidCount = Math.min(20, finalFormInvalidCount)
    fillQuality.nativeFormValid = finalFormInvalidCount === 0 && missing.length === 0
    const normalizedPhotoEvidence = snapshotPhotoEvidence(finalPhotoState)
    const liveAudienceStage =
      typeof inspectMarketplaceStage === 'function' ? inspectMarketplaceStage() : null
    const transitionPending =
      ['advance_dispatched', 'audience_loading', 'audience_mounted', 'groups_validating'].includes(
        currentExecutionStage,
      ) ||
      Boolean(
        liveAudienceStage?.audienceBusy ||
        (currentExecutionStage === 'stage_transition_timeout' &&
          liveAudienceStage?.urlMatched === 1),
      )
    const groupsStageReached = Boolean(
      advanced && audienceEvidence?.stable === true && audienceEvidence.controlsConfirmed === true,
    )
    const draftValidation = validationOnly
      ? {
          fieldsConfirmed: results.length - missing.length,
          fieldsTotal: results.length,
          locationOk:
            Boolean(finalLocationState?.ok) &&
            !missing.some((item) => /localiz|location/i.test(String(item))) &&
            !flowIssues.some((issue) => /localiz|location/i.test(String(issue))),
          locationEvidence: finalLocationState
            ? {
                controlFound: Boolean(finalLocationState.controlFound),
                matched: Boolean(finalLocationState.ok),
                invalid: Boolean(finalLocationState.invalid),
                nativeValid: Number(finalLocationState.nativeValid) || 0,
                proofState: Number(finalLocationState.proofState) || 0,
                geoKind: Number(finalLocationState.geoKind) || 0,
                matchMode: Number(finalLocationState.matchMode) || 0,
                listOpen: Boolean(finalLocationState.listOpen),
                listBusy: Boolean(finalLocationState.listBusy),
              }
            : null,
          optionsOk:
            notFoundFields.length === 0 &&
            !missing.some((item) =>
              /tipo|ano|fabricante|combust|câmbio|cambio|carrocer|condi/i.test(String(item)),
            ),
          dependenciesOk: !missing.some((item) => /tipo|ano|fabricante|modelo/i.test(String(item))),
          photosOk: Boolean(
            expectedImageCount > 0 &&
            imageCount === expectedImageCount &&
            finalPhotoState?.verified &&
            finalPhotoState?.acceptedPhotoCount === expectedImageCount,
          ),
          photoEvidence: normalizedPhotoEvidence,
          // Audience loading and group outcomes are reported independently and must not turn a
          // valid vehicle form into an invalid native form.
          nativeFormValid: fillQuality.nativeFormValid,
          formInvalidCount: finalFormInvalidCount,
          // Keep stage recognition strictly separate from group selection completeness so a
          // partial group failure never causes a false contradiction with `advanced: true`.
          groupsStageRecognized: groupsStageReached,
          groupsSelectionComplete: Boolean(groupsReady),
          unexpectedGroupsSelected,
          validationOnly,
          validationCompleted: true,
          validationTerminal: Boolean(
            !transitionPending && (flowIssues.length > 0 || (advanced && groupsReady)),
          ),
          audienceStage: {
            state: String(audienceEvidence?.state || currentExecutionStage),
            stable: audienceEvidence?.stable === true,
            controlsConfirmed: audienceEvidence?.controlsConfirmed === true,
            stabilityObservations: Number(audienceEvidence?.stabilityObservations) || 0,
            hasGroupControls: Number(audienceEvidence?.hasGroupControls) || 0,
            buttonState:
              Number(liveAudienceStage?.buttonState ?? audienceEvidence?.buttonState) || 0,
            urlMatched: Number(audienceEvidence?.urlMatched) || 0,
            transitionPending,
          },
          tabCloseReason:
            !transitionPending &&
            audienceEvidence?.stable === true &&
            groupsReady &&
            flowIssues.length === 0
              ? 'audience_ready_groups_validated'
              : !transitionPending && (flowIssues.length > 0 || !advanced)
                ? 'terminal_validation_failure'
                : '',
          groupsExpected: Array.isArray(automation.targetGroups)
            ? Math.min(automation.targetGroups.length, MAX_MARKETPLACE_GROUPS)
            : 0,
          groupsConfirmed: selectedGroups.length,
          groupsUnavailable: [...missingGroups],
          groupOutcomes,
          ...(audienceObservationSummary ? { audienceObservationSummary } : {}),
          missingFields: [...new Set([...missing, ...notFoundFields])],
          unexpectedPublishSignal,
        }
      : undefined
    const terminalStage = published
      ? 'published'
      : publishAttempted
        ? 'publication_uncertain'
        : currentExecutionStage
    return reportResult({
      type: 'AUTOFLOW_FILL_RESULT',
      jobId,
      document: executionDocument,
      documentId: task.documentId,
      executionStage: currentExecutionStage,
      terminalStage,
      report: {
        filledCount: results.length - missing.length,
        totalCount: results.length,
        imageCount,
        photoEvidence: normalizedPhotoEvidence,
        missing,
        fields: results.map((item) => ({
          key: labelToKey.get(item[0]) || item[0],
          name: item[0],
          ok: Boolean(item[1]),
          ...(item[2] ? { notFound: true } : {}),
        })),
        advanced,
        selectedGroups,
        missingGroups,
        groupsExpected: Array.isArray(automation.targetGroups)
          ? Math.min(automation.targetGroups.length, MAX_MARKETPLACE_GROUPS)
          : 0,
        groupsConfirmed: selectedGroups.length,
        groupsUnavailable: [...missingGroups],
        groupOutcomes,
        ...(audienceObservationSummary ? { audienceObservationSummary } : {}),
        ...(publishGateEvaluation ? { publishGate: publishGateEvaluation } : {}),
        ...(confirmationStatus ? { confirmationStatus } : {}),
        ...(listingState ? { listingState } : {}),
        ...(externalListingId ? { externalListingId } : {}),
        ...(clickDispatched ? { clickDispatched: true } : {}),
        executionStage: currentExecutionStage,
        terminalStage,
        ...(executionCancelReason ? { executionCancelReason } : {}),
        // Never mask unexpected publication signals in draft_validation: preserve true observed
        // values so the server fences and reconciles instead of hiding real external side effects.
        published,
        publishAttempted,
        flowIssues,
        resultUrl:
          confirmedResultUrl ||
          (extractItemIdFromUrl(location.href) ? location.href : '') ||
          (unexpectedPublishUrl ? location.href : ''),
        ...(unexpectedPublishSignal ? { unexpectedPublishSignal: true } : {}),
        layoutDriftSuspected,
        notFoundFields,
        selectorConfigVersion: selectorHealth.configVersion,
        executionEngineVersion: EXECUTION_ENGINE_VERSION,
        evidenceContractVersion: EVIDENCE_CONTRACT_VERSION,
        ...(buildInfo?.buildFingerprint ? { buildFingerprint: buildInfo.buildFingerprint } : {}),
        ...(buildInfo?.buildCommit ? { buildCommit: buildInfo.buildCommit } : {}),
        ...(buildInfo?.componentHashes ? { componentHashes: buildInfo.componentHashes } : {}),
        pageLocale: selectorHealth.pageLocale,
        selectorHealth,
        fieldDiagnostics,
        fillQuality,
        fieldTimings: fieldTimingReport,
        ...(draftValidation ? { draftValidation } : {}),
        diagnostics,
      },
    })
  }

  async function reportResult(message) {
    const retryDelays = [300, 800]
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        await runtimeMessage(message)
        return true
      } catch (error) {
        if (error.code === 'CONTEXT_INVALIDATED') throw error
        if (attempt < retryDelays.length) {
          await sleep(retryDelays[attempt])
          continue
        }
        console.warn('AutoFlow: resultado preservado para reenvio pelo background', error)
        return false
      }
    }
    return false
  }

  function showNotice(results, vehicle, flow) {
    document.getElementById('autoflow-notice')?.remove()
    const count = results.filter((item) => item[1]).length
    const missing = results.filter((item) => !item[1]).map((item) => item[0])
    const box = document.createElement('div')
    box.id = 'autoflow-notice'
    box.style.cssText =
      'position:fixed;right:20px;bottom:20px;z-index:2147483647;background:#153b32;color:#fff;padding:14px 16px;border-radius:10px;box-shadow:0 8px 30px #0005;font:13px Arial;max-width:380px'
    const details = []
    if (missing.length) details.push('Revise: ' + missing.join(', ') + '.')
    else details.push('Todos os campos foram encontrados.')
    if (flow.automation.autoAdvance)
      details.push(flow.advanced ? 'Etapa de grupos aberta.' : 'Não foi possível avançar.')
    if (flow.automation.fillGroups)
      details.push(
        flow.missingGroups.length
          ? 'Grupos não encontrados: ' + flow.missingGroups.join(', ') + '.'
          : `${flow.selectedGroups.length} grupo(s) selecionado(s).`,
      )
    else if (flow.advanced) details.push('Seleção automática de grupos desativada.')
    if (flow.validationOnly)
      details.push(
        flow.advanced && flow.groupsReady && !flow.flowIssues?.length
          ? 'Rascunho verificado. Aguardando a decisão do servidor.'
          : 'Validação do rascunho incompleta.',
      )
    else if (flow.automation.autoPublish)
      details.push(
        flow.published ? 'Publicação confirmada.' : 'Publicação automática interrompida.',
      )
    else details.push('Publicação automática desativada para esta execução.')
    if (flow.flowIssues?.length) details.push(flow.flowIssues.join(' '))
    const title = document.createElement('strong')
    title.style.cssText = 'display:block;margin-bottom:4px'
    title.textContent = `AutoFlow: ${count}/${results.length} campos preenchidos`
    const message = document.createElement('span')
    message.style.color = '#b9d2cc'
    message.textContent = `${vehicle.year} ${vehicle.make} ${vehicle.model}. ${details.join(' ')}`
    const button = document.createElement('button')
    button.style.cssText =
      'float:right;margin-top:10px;border:0;background:#36d09b;color:#12382f;border-radius:5px;padding:6px 9px;cursor:pointer'
    button.textContent = 'Entendi'
    button.onclick = () => box.remove()
    box.append(title, message, button)
    document.body.appendChild(box)
  }

  const runningJobs = new Set()
  function showExecutionError(error) {
    if (!document.body) return
    document.getElementById('autoflow-start-error')?.remove()
    const box = document.createElement('div')
    box.id = 'autoflow-start-error'
    box.setAttribute('role', 'alert')
    box.style.cssText =
      'position:fixed;right:20px;bottom:20px;z-index:2147483647;background:#4c2020;color:#fff;padding:14px 16px;border-radius:10px;box-shadow:0 8px 30px #0005;font:13px Arial;max-width:380px'
    const title = document.createElement('strong')
    title.textContent = 'AutoFlow: preenchimento não iniciado'
    title.style.cssText = 'display:block;margin-bottom:5px'
    const description = document.createElement('span')
    description.textContent = String(
      error?.message || error || 'Verifique a extensão e tente novamente.',
    )
    const dismiss = document.createElement('button')
    dismiss.textContent = 'Fechar'
    dismiss.style.cssText =
      'display:block;margin-top:10px;padding:6px 9px;border:0;border-radius:5px;background:#fff;color:#4c2020;cursor:pointer'
    dismiss.onclick = () => box.remove()
    box.append(title, description, dismiss)
    document.body.appendChild(box)
  }
  async function run(task) {
    if (task?.jobId && runningJobs.has(task.jobId)) return
    if (task?.jobId) runningJobs.add(task.jobId)
    currentExecutionStage = 'initializing'
    executionCancelled = false
    executionCancelReason = ''
    const executionDocument = task?.document || location.pathname
    let boundTask = task
    let stopActivity = () => {}
    try {
      if (task?.jobId) {
        const execution = await runtimeMessage({
          type: 'AUTOFLOW_EXECUTION_STARTED',
          jobId: task.jobId,
          document: executionDocument,
        })
        boundTask = { ...task, document: executionDocument, documentId: execution.documentId }
      }
      const session = marketplaceSessionStatus()
      // A login or checkpoint takes precedence over a stale startup timeout.
      // Do not treat an authentication restriction as a transient retry.
      if (!session.ready)
        throw Object.assign(new Error(session.reason || 'O Marketplace não está disponível.'), {
          failureCode: session.failureCode,
        })
      if (
        task?.startupError &&
        task.startupError !== 'O formulário do Marketplace não ficou disponível.'
      )
        throw new Error(task.startupError)
      stopActivity = startExecutionActivity(boundTask)
      return await fill(boundTask)
    } catch (error) {
      if (contextError(error)?.code === 'CONTEXT_INVALIDATED') return false
      console.error('AutoFlow: falha no preenchimento', error)
      showExecutionError(error)
      if (boundTask?.jobId && boundTask.documentId)
        return await reportResult({
          type: 'AUTOFLOW_FILL_ERROR',
          jobId: boundTask.jobId,
          document: executionDocument,
          documentId: boundTask.documentId,
          executionStage: currentExecutionStage,
          terminalStage: currentExecutionStage,
          error: error.message || String(error),
          diagnostics: boundTask.diagnostics,
          failureCode:
            error.failureCode ||
            (task?.startupError === 'O formulário do Marketplace não ficou disponível.'
              ? 'marketplace_form_timeout'
              : ''),
        })
    } finally {
      stopActivity()
      if (task?.jobId) runningJobs.delete(task.jobId)
    }
  }
  function resumeWhenReady(task, legacy = false) {
    let attempts = 0
    const timer = setInterval(() => {
      attempts++
      const session = marketplaceSessionStatus()
      // Generic inputs (for example search) do not mean the vehicle form is
      // ready. Authentication blocks must be reported immediately, not retried.
      if (session.ready || session.blocked) {
        clearInterval(timer)
        void run(task).finally(() => {
          if (!legacy) return
          try {
            return chrome.storage.local.remove('pendingVehicle').catch(() => {})
          } catch {
            /* contexto recarregado */
          }
        })
      } else if (attempts > 40) {
        clearInterval(timer)
        // Recheck readiness inside run after binding the execution identity.
        // If the form has just loaded, continue; otherwise report its real state.
        void run(task)
      }
    }, 500)
  }
  chrome.storage.local.get(['pendingJob', 'pendingVehicle'], (data) => {
    if (data.pendingJob) {
      // The background checks the sender's tab ID and URL before returning
      // its reserved job. Never replay a different tab's pending execution.
      void runtimeMessage({ type: 'AUTOFLOW_GET_RELOAD_JOB' })
        .then(({ task }) => {
          if (task) resumeWhenReady(task)
        })
        .catch((error) => console.warn('AutoFlow: retomada da aba não autorizada', error))
      return
    }
    if (data.pendingVehicle) resumeWhenReady(data.pendingVehicle, true)
  })
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'AUTOFLOW_MARKETPLACE_SESSION_STATUS') {
      sendResponse(marketplaceSessionStatus())
      return
    }
    if (message.type === 'AUTOFLOW_EXECUTION_PROBE') {
      sendResponse({ active: runningJobs.has(message.jobId) })
      return
    }
    if (message.type === 'AUTOFLOW_VERIFY_PUBLICATION_TARGET') {
      const verification = detectPublicationConfirmation(message.initialUrl || '', {
        expectedListing: message.expectedListing || null,
        expectedListingTokens: Array.isArray(message.expectedListingTokens)
          ? message.expectedListingTokens
          : [],
        knownPreexistingItemIds: Array.isArray(message.knownPreexistingItemIds)
          ? message.knownPreexistingItemIds
          : [],
      })
      sendResponse({
        ok: true,
        confirmed: Boolean(
          verification.confirmationKind > 0 && !verification.blocked && !verification.errorBanner,
        ),
        identityVerified: Boolean(verification.identityVerified),
        confirmationKind: verification.confirmationKind || 0,
        confirmationStatus: verification.status || 'pending',
        listingState: verification.listingState || 'uncertain',
        externalListingId: verification.externalListingId || '',
        resultUrl: verification.resultUrl || '',
        matchedAttributes: Array.isArray(verification.matchedAttributes)
          ? verification.matchedAttributes
          : [],
        candidateCount: Number(verification.candidateCount) || 0,
        blocked: Boolean(verification.blocked),
        errorBanner: Boolean(verification.errorBanner),
      })
      return
    }
    if (message.type === 'FILL_VEHICLE') {
      const task = message.task || message.vehicle
      if (!task?.jobId || !task?.leaseToken) {
        sendResponse({ ok: false, error: 'O trabalho não possui uma reserva válida.' })
        return
      }
      if (location.pathname.replace(/\/$/, '') !== '/marketplace/create/vehicle') {
        sendResponse({ ok: false, error: 'Abra o formulário de veículo do Marketplace.' })
        return
      }
      if (runningJobs.has(task.jobId)) {
        sendResponse({ ok: true, accepted: true, alreadyRunning: true })
        return
      }
      // Explicit acknowledgement makes dispatch failures visible to the popup.
      sendResponse({ ok: true, accepted: true })
      void run(task).catch((error) => console.warn('AutoFlow: preenchimento interrompido', error))
    }
  })
})()
