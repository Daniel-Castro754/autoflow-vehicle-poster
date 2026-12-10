// Regression suite for the manufacturer (Fabricante) failure seen in jobs #4, #7 and #8
// (14/15 fields, 8/8 photos, Fabricante never confirmed, Avançar disabled, 4–6 minutes).
// Synthetic DOM only: no Facebook page is loaded and nothing is ever published.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  FakeElement,
  createRealDomHarness,
  makeNestedLocationOption,
} from './helpers/marketplace-dom-harness.mjs'
import {
  fillQualityRates,
  makeBlockReason,
  sanitizeFieldDiagnostics,
  sanitizeFieldTimings,
  sanitizeFillQuality,
} from '../server/services/fill-quality.ts'
import {
  evaluateDraftValidationReport,
  historicalFillReportForJob,
} from '../server/services/selector-recovery.ts'
import { sanitizeSelectorHealth } from '../server/services/selector-health.ts'
import { formatFillQuality } from '../src/central-autonomy-view-model.ts'

// Sanitized structural snapshot extracted from autoflow-dom-inspector-v2.json (2026-12-05).
const REAL_DOM_CONTROLS = JSON.parse(
  readFileSync(
    new URL('./fixtures/marketplace-real-dom-controls-pt-BR.json', import.meta.url),
    'utf8',
  ),
)
const REAL_VEHICLE_FORM_HTML = readFileSync(
  new URL('./fixtures/marketplace-real-vehicle-form-pt-BR.html', import.meta.url),
  'utf8',
)

// Values created inside the VM realm have foreign prototypes; compare their plain shape.
const plain = (value) => JSON.parse(JSON.stringify(value))
const MAKE_LABELS = ['fabricante', 'marca', 'make']
const ALL_FIELD_CONTROLS =
  'input:not([type="file"]):not([type="hidden"]),textarea,[contenteditable="true"],[role="textbox"],select,[role="combobox"],[aria-haspopup="listbox"]'
const SELECTION = {
  confirmed: 1,
  option_unavailable: 2,
  ambiguous: 3,
  still_expanded: 4,
  not_committed: 5,
  control_not_found: 6,
  list_not_opened: 9,
  identity_conflict: 10,
}

// All 69 manufacturer options actually observed in the real Facebook Marketplace DOM
// (autoflow-dom-inspector-v2.json). "Caoa Chery" is absent; the form offers "Chery".
const FORM_MAKES = REAL_DOM_CONTROLS.options.make
assert.equal(FORM_MAKES.length, 69, 'fixture must contain all 69 real Marketplace makes')
for (const makeName of FORM_MAKES) {
  assert.ok(
    REAL_VEHICLE_FORM_HTML.includes(`>${makeName}</div>`),
    `HTML fixture must include real make option "${makeName}"`,
  )
}

// ---------------------------------------------------------------------------
// Synthetic, virtualized "Fabricante" combobox. Only `windowSize` rows exist in the DOM at a
// time; every render recreates the option elements (as React virtual lists do).
// ---------------------------------------------------------------------------
function createMakeCombo(
  h,
  names,
  {
    windowSize = 8,
    rowHeight = 40,
    lazyBatch = 0,
    recreateOnTick = false,
    reorderOnOpen = false,
    clickCommits = true,
    keyboardCommits = true,
    initialValue = '',
    onPick = null,
  } = {},
) {
  const id = 'lb-make'
  const box = { left: 20, top: 240, width: 300, height: windowSize * rowHeight }
  const lb = new FakeElement(
    'div',
    { id, role: 'listbox', hidden: '' },
    { display: 'none', rect: box },
  )
  const scroller = new FakeElement('div', {}, { clientHeight: windowSize * rowHeight, rect: box })
  lb.append(scroller)
  const valSpan = new FakeElement('span', {}, { text: initialValue })
  let order = [...names]
  let loaded = lazyBatch ? Math.min(lazyBatch, names.length) : names.length
  const stats = { opens: 0, renders: 0, optionClicks: 0, staleClicks: 0, commits: 0 }
  let combo = null
  const close = () => {
    combo.setAttribute('aria-expanded', 'false')
    lb.setAttribute('hidden', '')
    lb.style.display = 'none'
  }
  const commit = (name) => {
    stats.commits++
    valSpan.textContent = name
    close()
    onPick?.(name)
  }
  const render = () => {
    stats.renders++
    scroller.scrollHeight = loaded * rowHeight
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    if (scroller.scrollTop > maxTop) scroller.scrollTop = maxTop
    const first = Math.floor(scroller.scrollTop / rowHeight)
    const last = Math.min(loaded, first + windowSize)
    for (const child of scroller.children) child.parentElement = null
    scroller.children = []
    for (let i = first; i < last; i++) {
      const name = order[i]
      const opt = new FakeElement(
        'div',
        { role: 'option', 'aria-selected': valSpan.textContent === name ? 'true' : 'false' },
        {
          text: name,
          rect: { left: 20, top: 240 + (i - first) * rowHeight, width: 300, height: rowHeight },
          onClick: (self) => {
            stats.optionClicks++
            if (!self.isConnected) {
              stats.staleClicks++
              return
            }
            if (clickCommits) commit(name)
          },
        },
      )
      if (keyboardCommits)
        opt.addEventListener('keydown', (ev) => {
          if (ev?.key === 'Enter' && opt.isConnected) commit(name)
        })
      scroller.append(opt)
    }
    // Progressive loading: reaching the end of what is loaded fetches the next batch.
    if (lazyBatch && last >= loaded && loaded < order.length) {
      loaded = Math.min(order.length, loaded + lazyBatch)
      scroller.scrollHeight = loaded * rowHeight
    }
  }
  scroller.addEventListener('scroll', render)
  combo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': id,
    },
    {
      onClick: (self) => {
        if (self.getAttribute('aria-expanded') === 'true') return
        stats.opens++
        if (reorderOnOpen) order = [...order.slice(3), ...order.slice(0, 3)]
        scroller.scrollTop = 0
        self.setAttribute('aria-expanded', 'true')
        lb.removeAttribute('hidden')
        lb.style.display = 'block'
        render()
      },
    },
  )
  combo.addEventListener('keydown', (ev) => {
    if (ev?.key === 'Escape') close()
  })
  combo.append(new FakeElement('span', {}, { text: 'Fabricante' }), valSpan)
  if (recreateOnTick)
    h.onTick(() => {
      if (combo.getAttribute('aria-expanded') === 'true') render()
    })
  return { combo, lb, scroller, valSpan, stats, clear: () => (valSpan.textContent = '') }
}

function createLabelCombo(id, labelText, optionLabels, onPick = null, initialValue = '') {
  const lb = new FakeElement('div', { id, role: 'listbox', hidden: '' }, { display: 'none' })
  const valSpan = new FakeElement('span', {}, { text: initialValue })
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
  combo.addEventListener('keydown', (ev) => {
    if (ev?.key !== 'Escape') return
    combo.setAttribute('aria-expanded', 'false')
    lb.setAttribute('hidden', '')
    lb.style.display = 'none'
  })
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
          const previous = valSpan.textContent
          valSpan.textContent = optText
          combo.setAttribute('aria-expanded', 'false')
          lb.setAttribute('hidden', '')
          lb.style.display = 'none'
          onPick?.(optText, previous)
        },
      },
    )
    lb.append(opt)
  }
  return { combo, lb, valSpan }
}

function mountStandaloneMake(h, names, options) {
  h.body.children = []
  h.clearHooks()
  const main = new FakeElement('main', { role: 'main' })
  const form = new FakeElement('form', { id: 'make-only' })
  const make = createMakeCombo(h, names, options)
  form.append(make.combo, make.lb)
  main.append(form)
  h.body.append(main)
  return make
}

const select = (h, registered, options = {}) =>
  h.api.selectExactDropdownOption(MAKE_LABELS, h.api.makeFormCandidates(registered), {
    identityCheck: options.model
      ? (candidate) => !h.api.modelContradictsMake(options.model, [registered, candidate.name])
      : undefined,
  })

// ===========================================================================
// 1. Equivalence layer: exact first, legitimate equivalent only when the exact name is absent
// ===========================================================================
{
  const h = createRealDomHarness()
  const candidates = h.api.makeFormCandidates('Caoa Chery')
  assert.deepEqual(plain(candidates.map((item) => [item.name, item.kind])), [
    ['Caoa Chery', 0],
    ['Chery', 1],
  ])
  assert.deepEqual(plain(h.api.makeFormCandidates('VW - Volkswagen').map((item) => item.name)), [
    'VW - Volkswagen',
    'Volkswagen',
  ])
  assert.deepEqual(
    plain(h.api.makeFormCandidates('Mercedes Benz').map((item) => item.name)),
    ['Mercedes Benz'],
    'Mercedes Benz already equals Mercedes-Benz after normalization; no extra candidate',
  )
  assert.deepEqual(plain(h.api.makeFormCandidates('GM').map((item) => item.name)), [
    'GM',
    'Chevrolet',
  ])
  // Only verified equivalences targeting options present in the real 69-make list are generated.
  assert.deepEqual(plain(h.api.makeFormCandidates('Chery')), [{ name: 'Chery', kind: 0 }])
  assert.deepEqual(plain(h.api.makeFormCandidates('Volkswagen')), [{ name: 'Volkswagen', kind: 0 }])
  assert.deepEqual(plain(h.api.makeFormCandidates('Chevrolet')), [{ name: 'Chevrolet', kind: 0 }])
  assert.deepEqual(plain(h.api.makeFormCandidates('GWM')), [{ name: 'GWM', kind: 0 }])
  assert.deepEqual(plain(h.api.makeFormCandidates('Rover')), [{ name: 'Rover', kind: 0 }])
  assert.deepEqual(plain(h.api.makeFormCandidates('')), [])
  // Textual make/model check: never claims full compatibility, uses verified equivalences,
  // and registers its explicit textual limitation.
  assert.equal(h.api.modelContradictsMake('Tiggo 7', ['Caoa Chery', 'Chery']), false)
  assert.equal(h.api.modelContradictsMake('Chevrolet Onix', ['VW', 'Volkswagen']), true)
  assert.equal(h.api.modelContradictsMake('Polo Track', ['VW', 'Volkswagen']), false)
  assert.equal(h.api.modelContradictsMake('VW Polo', ['Volkswagen']), false)
  assert.equal(h.api.modelContradictsMake('Chery Tiggo 7', ['Caoa Chery', 'Chery']), false)
  assert.equal(h.api.modelContradictsMake('GM Onix', ['Caoa Chery', 'Chery']), true)
  assert.equal(h.api.modelContradictsMake('VW Gol', ['GM', 'Chevrolet']), true)
  const uncontradicted = plain(h.api.assessMakeModelCompatibility('Onix', ['Caoa Chery', 'Chery']))
  assert.equal(uncontradicted.contradiction, false)
  assert.equal(
    uncontradicted.compatibilityProven,
    false,
    'textual check never proves compatibility',
  )
  assert.equal(uncontradicted.limitation, 'textual_check_only')
  assert.equal(uncontradicted.method, 'leading_make_token')
  const contradicted = plain(h.api.assessMakeModelCompatibility('VW Polo', ['GM', 'Chevrolet']))
  assert.equal(contradicted.contradiction, true)
  assert.equal(contradicted.conflictingMake, 'vw')
  assert.equal(contradicted.compatibilityProven, false)
  assert.equal(contradicted.limitation, 'textual_check_only')
  console.log(
    '✓ 1. Camada de equivalência verificada (69 marcas reais) e limitações textuais de modelo.',
  )
}

// 1b. Caoa Chery -> Chery on a long virtualized list (option far outside the visible window).
{
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, FORM_MAKES, { windowSize: 6 })
  const res = await select(h, 'Caoa Chery', { model: 'Tiggo 7' })
  assert.equal(res.ok, true, `expected confirmed, got code ${res.code}`)
  assert.equal(res.code, SELECTION.confirmed)
  assert.equal(res.chosenName, 'Chery')
  assert.equal(res.equivalenceKind, 1, 'equivalent recorded as such, never as exact')
  assert.equal(res.observed, 'Chery')
  assert.equal(res.listOpen, false)
  assert.equal(make.valSpan.textContent, 'Chery')
  assert.equal(res.optionCount, FORM_MAKES.length, 'whole list scanned before using equivalent')
  assert.ok(res.scrollCount > 0)
  console.log('✓ 1b. "Caoa Chery" confirmado como "Chery" (equivalente) após varrer a lista toda.')
}

// 1c. Exact name always wins over an equivalent present in the same list.
{
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, [...FORM_MAKES, 'VW - Volkswagen'].sort(), { windowSize: 5 })
  const res = await select(h, 'VW - Volkswagen')
  assert.equal(res.ok, true)
  assert.equal(res.chosenName, 'VW - Volkswagen')
  assert.equal(res.equivalenceKind, 0)
  assert.equal(make.valSpan.textContent, 'VW - Volkswagen')

  const h2 = createRealDomHarness()
  const make2 = mountStandaloneMake(h2, FORM_MAKES, { windowSize: 5 })
  const res2 = await select(h2, 'VW - Volkswagen', { model: 'Polo Track' })
  assert.equal(res2.ok, true)
  assert.equal(res2.chosenName, 'Volkswagen')
  assert.equal(res2.equivalenceKind, 1)
  assert.equal(make2.valSpan.textContent, 'Volkswagen')

  const h3 = createRealDomHarness()
  const make3 = mountStandaloneMake(h3, FORM_MAKES, { windowSize: 5 })
  const res3 = await select(h3, 'Volkswagen')
  assert.equal(res3.ok, true)
  assert.equal(res3.equivalenceKind, 0)
  assert.equal(make3.valSpan.textContent, 'Volkswagen')
  console.log(
    '✓ 1c. Volkswagen: nome exato preferido; "VW - Volkswagen" usa o equivalente oficial.',
  )
}

// 1d. Equivalent blocked when the model contradicts it.
{
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, FORM_MAKES, { windowSize: 6 })
  const res = await select(h, 'GM', { model: 'Volkswagen Polo' })
  assert.equal(res.ok, false)
  assert.equal(res.code, SELECTION.identity_conflict)
  assert.equal(make.valSpan.textContent, '', 'nothing committed on identity conflict')
  assert.equal(res.listOpen, false)
  console.log('✓ 1d. Equivalente rejeitado quando o modelo indica outro fabricante.')
}

// ===========================================================================
// 2. Unavailable, duplicate and ambiguous makes: never an approximate or blind first-match pick
// ===========================================================================
{
  // BYD is absent from the real 69-make Marketplace list (while Lada IS present in the 69).
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, FORM_MAKES, { windowSize: 6 })
  const started = h.getClock()
  const res = await select(h, 'BYD')
  assert.equal(res.ok, false)
  assert.equal(res.code, SELECTION.option_unavailable)
  assert.equal(res.optionCount, FORM_MAKES.length)
  assert.equal(make.stats.commits, 0)
  assert.equal(make.stats.optionClicks, 0, 'no option clicked for an absent make')
  assert.equal(res.listOpen, false, 'list closed after an exhaustive scan')
  assert.ok(h.getClock() - started < 30_000, 'bounded scan')

  // Real 69-make catalog includes "Lada" -> must be found and confirmed cleanly.
  const hLada = createRealDomHarness()
  const makeLada = mountStandaloneMake(hLada, FORM_MAKES, { windowSize: 6 })
  const resLada = await select(hLada, 'Lada')
  assert.equal(resLada.ok, true)
  assert.equal(makeLada.valSpan.textContent, 'Lada')

  const h2 = createRealDomHarness()
  const make2 = mountStandaloneMake(h2, [...FORM_MAKES, 'Range Rover'], { windowSize: 6 })
  const res2 = await select(h2, 'Rover')
  assert.equal(res2.ok, false)
  assert.equal(res2.code, SELECTION.ambiguous, 'Land Rover / Range Rover are not "Rover"')
  assert.equal(res2.approximateCount, 2)
  assert.equal(make2.stats.optionClicks, 0)
  assert.equal(make2.valSpan.textContent, '')

  const h3 = createRealDomHarness()
  const make3 = mountStandaloneMake(h3, ['Hyundai', 'Kia', 'Toyota'], { windowSize: 8 })
  const res3 = await select(h3, 'Hyunda')
  assert.equal(res3.ok, false, 'typo is not silently corrected to the nearest make')
  assert.equal(make3.valSpan.textContent, '')

  // 2b. Exact duplicate options WITHOUT proof of equivalence in a virtualized custom list
  // (second duplicate far outside the initial viewport) MUST be refused as ambiguous — never
  // resolved by find() or matches[0].
  const hDupCustom = createRealDomHarness()
  const makeDupCustom = mountStandaloneMake(hDupCustom, [...FORM_MAKES, 'Chery'], { windowSize: 6 })
  const resDupCustom = await select(hDupCustom, 'Caoa Chery', { model: 'Tiggo 7' })
  assert.equal(resDupCustom.ok, false)
  assert.equal(resDupCustom.code, SELECTION.ambiguous)
  assert.equal(resDupCustom.duplicateCount, 2)
  assert.equal(makeDupCustom.stats.optionClicks, 0, 'ambiguous duplicate must never be clicked')
  assert.equal(makeDupCustom.valSpan.textContent, '')
  assert.equal(resDupCustom.listOpen, false)

  // 2c. Exact duplicate options WITH proven equivalence (same explicit data-value) ARE accepted;
  // conflicting identity attributes (same data-value, different data-id) are refused.
  const mountStaticCustomDup = (hInst, optAttrsList) => {
    hInst.body.children = []
    hInst.clearHooks()
    const main = new FakeElement('main', { role: 'main' })
    const lb = new FakeElement(
      'div',
      { id: 'lb-dup', role: 'listbox', hidden: '' },
      { display: 'none' },
    )
    const valSpan = new FakeElement('span', {}, { text: '' })
    const combo = new FakeElement(
      'label',
      {
        role: 'combobox',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
        'aria-controls': 'lb-dup',
      },
      {
        onClick: (self) => {
          self.setAttribute('aria-expanded', 'true')
          lb.removeAttribute('hidden')
          lb.style.display = 'block'
        },
      },
    )
    combo.addEventListener('keydown', (ev) => {
      if (ev?.key !== 'Escape') return
      combo.setAttribute('aria-expanded', 'false')
      lb.setAttribute('hidden', '')
      lb.style.display = 'none'
    })
    combo.append(new FakeElement('span', {}, { text: 'Fabricante' }), valSpan)
    optAttrsList.forEach((attrs, idx) => {
      lb.append(
        new FakeElement(
          'div',
          { role: 'option', 'aria-selected': 'false', ...attrs },
          {
            text: 'Chery',
            rect: { left: 20, top: 240 + idx * 40, width: 300, height: 40 },
            onClick: () => {
              valSpan.textContent = 'Chery'
              combo.setAttribute('aria-expanded', 'false')
              lb.setAttribute('hidden', '')
              lb.style.display = 'none'
            },
          },
        ),
      )
    })
    main.append(combo, lb)
    hInst.body.append(main)
    return { combo, lb, valSpan }
  }
  const hEqCustom = createRealDomHarness()
  const eqCustom = mountStaticCustomDup(hEqCustom, [
    { 'data-value': 'chery' },
    { 'data-value': 'chery' },
  ])
  const resEqCustom = await select(hEqCustom, 'Chery')
  assert.equal(resEqCustom.ok, true)
  assert.equal(resEqCustom.duplicateCount, 2)
  assert.equal(eqCustom.valSpan.textContent, 'Chery')

  const hConflictAttr = createRealDomHarness()
  mountStaticCustomDup(hConflictAttr, [
    { 'data-value': 'chery', 'data-id': '1' },
    { 'data-value': 'chery', 'data-id': '2' },
  ])
  const resConflictAttr = await select(hConflictAttr, 'Chery')
  assert.equal(resConflictAttr.ok, false)
  assert.equal(resConflictAttr.code, SELECTION.ambiguous)

  // 2d. Native <select>: duplicate exact options without shared explicit identity are ambiguous;
  // identical explicit value attributes are accepted; wrong committed value is rejected.
  const mountNativeSelect = (hInst, optDefs, { commitOverride = null } = {}) => {
    hInst.body.children = []
    hInst.clearHooks()
    const main = new FakeElement('main', { role: 'main' })
    const label = new FakeElement('label', {})
    label.append(new FakeElement('span', {}, { text: 'Fabricante' }))
    const sel = new FakeElement('select', { 'aria-label': 'Fabricante' })
    const opts = optDefs.map((def) => {
      const attrs = {}
      if (def.valueAttr !== undefined) attrs.value = def.valueAttr
      if (def.dataId !== undefined) attrs['data-id'] = def.dataId
      return new FakeElement('option', attrs, {
        text: def.text,
        value: def.valueProp ?? def.valueAttr ?? def.text,
      })
    })
    sel.options = opts
    sel.append(...opts)
    if (commitOverride) {
      sel.addEventListener('change', () => {
        sel.selectedOptions = [
          new FakeElement('option', { value: commitOverride }, { text: commitOverride }),
        ]
        sel.value = commitOverride
      })
    }
    label.append(sel)
    main.append(label)
    hInst.body.append(main)
    return { sel }
  }
  const hSelAmb = createRealDomHarness()
  mountNativeSelect(hSelAmb, [{ text: 'Chery' }, { text: 'Chery' }])
  const resSelAmb = await select(hSelAmb, 'Chery')
  assert.equal(resSelAmb.ok, false)
  assert.equal(resSelAmb.code, SELECTION.ambiguous)
  assert.equal(resSelAmb.duplicateCount, 2)

  const hSelDiffVal = createRealDomHarness()
  mountNativeSelect(hSelDiffVal, [
    { text: 'Chery', valueAttr: 'chery_1' },
    { text: 'Chery', valueAttr: 'chery_2' },
  ])
  const resSelDiffVal = await select(hSelDiffVal, 'Chery')
  assert.equal(resSelDiffVal.ok, false)
  assert.equal(resSelDiffVal.code, SELECTION.ambiguous)

  const hSelSameVal = createRealDomHarness()
  const { sel: selSame } = mountNativeSelect(hSelSameVal, [
    { text: 'Chery', valueAttr: 'chery' },
    { text: 'Chery', valueAttr: 'chery' },
  ])
  const resSelSame = await select(hSelSameVal, 'Chery')
  assert.equal(resSelSame.ok, true)
  assert.equal(resSelSame.chosenName, 'Chery')
  assert.equal(selSame.value, 'chery')

  // Native <select> commits a different make than intended -> MUST NOT confirm!
  const hSelWrong = createRealDomHarness()
  mountNativeSelect(hSelWrong, [{ text: 'Chery', valueAttr: 'chery' }], {
    commitOverride: 'Chevrolet',
  })
  const resSelWrong = await select(hSelWrong, 'Chery')
  assert.equal(resSelWrong.ok, false)
  assert.equal(resSelWrong.code, SELECTION.not_committed)

  // 2e. Keyboard fallback: must verify the exact intended option is committed AND list closed,
  // and must refuse when duplicates appear before Enter is dispatched.
  const hKbMismatch = createRealDomHarness()
  hKbMismatch.body.children = []
  const kbMain = new FakeElement('main', { role: 'main' })
  const kbLb = new FakeElement(
    'div',
    { id: 'lb-kb', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const kbVal = new FakeElement('span', {}, { text: '' })
  const kbCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-kb',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        kbLb.removeAttribute('hidden')
        kbLb.style.display = 'block'
      },
    },
  )
  kbCombo.addEventListener('keydown', (ev) => {
    if (ev?.key !== 'Escape') return
    kbCombo.setAttribute('aria-expanded', 'false')
    kbLb.setAttribute('hidden', '')
    kbLb.style.display = 'none'
  })
  kbCombo.append(new FakeElement('span', {}, { text: 'Fabricante' }), kbVal)
  // Click fails to commit; Enter commits a DIFFERENT value ("Chevrolet") instead of "Chery".
  const kbOpt = new FakeElement(
    'div',
    { role: 'option', 'aria-selected': 'false' },
    { text: 'Chery' },
  )
  kbOpt.addEventListener('keydown', (ev) => {
    if (ev?.key !== 'Enter') return
    kbVal.textContent = 'Chevrolet'
    kbCombo.setAttribute('aria-expanded', 'false')
    kbLb.setAttribute('hidden', '')
    kbLb.style.display = 'none'
  })
  kbLb.append(kbOpt)
  kbMain.append(kbCombo, kbLb)
  hKbMismatch.body.append(kbMain)
  const resKbMismatch = await select(hKbMismatch, 'Caoa Chery', { model: 'Tiggo 7' })
  assert.equal(resKbMismatch.ok, false)
  assert.equal(resKbMismatch.code, SELECTION.not_committed)

  // Keyboard fallback when Enter sets the right text but leaves the listbox open -> rejected!
  const hKbOpen = createRealDomHarness()
  hKbOpen.body.children = []
  const kbOpenMain = new FakeElement('main', { role: 'main' })
  const kbOpenLb = new FakeElement(
    'div',
    { id: 'lb-kbo', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const kbOpenVal = new FakeElement('span', {}, { text: '' })
  const kbOpenCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-kbo',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        kbOpenLb.removeAttribute('hidden')
        kbOpenLb.style.display = 'block'
      },
    },
  )
  kbOpenCombo.addEventListener('keydown', (ev) => {
    if (ev?.key !== 'Escape') return
    kbOpenCombo.setAttribute('aria-expanded', 'false')
    kbOpenLb.setAttribute('hidden', '')
    kbOpenLb.style.display = 'none'
  })
  kbOpenCombo.append(new FakeElement('span', {}, { text: 'Fabricante' }), kbOpenVal)
  const kbOpenOpt = new FakeElement(
    'div',
    { role: 'option', 'aria-selected': 'false' },
    { text: 'Toyota' },
  )
  kbOpenOpt.addEventListener('keydown', (ev) => {
    if (ev?.key === 'Enter') kbOpenVal.textContent = 'Toyota'
  })
  kbOpenLb.append(kbOpenOpt)
  kbOpenMain.append(kbOpenCombo, kbOpenLb)
  hKbOpen.body.append(kbOpenMain)
  const resKbOpen = await select(hKbOpen, 'Toyota')
  assert.equal(resKbOpen.ok, false)
  assert.equal(resKbOpen.code, SELECTION.still_expanded)

  // Keyboard fallback when a duplicate appears after the failed click -> rejected as ambiguous!
  const hKbDup = createRealDomHarness()
  hKbDup.body.children = []
  const kbDupMain = new FakeElement('main', { role: 'main' })
  const kbDupLb = new FakeElement(
    'div',
    { id: 'lb-kbd', role: 'listbox', hidden: '' },
    { display: 'none' },
  )
  const kbDupVal = new FakeElement('span', {}, { text: '' })
  const kbDupCombo = new FakeElement(
    'label',
    {
      role: 'combobox',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-controls': 'lb-kbd',
    },
    {
      onClick: (self) => {
        self.setAttribute('aria-expanded', 'true')
        kbDupLb.removeAttribute('hidden')
        kbDupLb.style.display = 'block'
      },
    },
  )
  kbDupCombo.addEventListener('keydown', (ev) => {
    if (ev?.key !== 'Escape') return
    kbDupCombo.setAttribute('aria-expanded', 'false')
    kbDupLb.setAttribute('hidden', '')
    kbDupLb.style.display = 'none'
  })
  kbDupCombo.append(new FakeElement('span', {}, { text: 'Fabricante' }), kbDupVal)
  const kbDupOpt1 = new FakeElement(
    'div',
    { role: 'option', 'aria-selected': 'false' },
    {
      text: 'Toyota',
      rect: { left: 20, top: 240, width: 300, height: 40 },
      onClick: () => {
        // Click fails to commit and injects a second unverified "Toyota" before Enter fallback.
        if (kbDupLb.children.length === 1) {
          kbDupLb.append(
            new FakeElement(
              'div',
              { role: 'option', 'aria-selected': 'false' },
              { text: 'Toyota', rect: { left: 20, top: 280, width: 300, height: 40 } },
            ),
          )
        }
      },
    },
  )
  kbDupLb.append(kbDupOpt1)
  kbDupMain.append(kbDupCombo, kbDupLb)
  hKbDup.body.append(kbDupMain)
  const resKbDup = await select(hKbDup, 'Toyota')
  assert.equal(resKbDup.ok, false)
  assert.equal(resKbDup.code, SELECTION.ambiguous)
  assert.equal(kbDupVal.textContent, '')

  console.log(
    '✓ 2. Fabricante inexistente/ambíguo/duplicado sem equivalência e fallback por teclado validados.',
  )
}

// ===========================================================================
// 3. Dynamic lists: progressive loading, recreated and reordered elements
// ===========================================================================
{
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, FORM_MAKES, { windowSize: 6, lazyBatch: 10 })
  const res = await select(h, 'Volvo')
  assert.equal(res.ok, true, `lazy list: code ${res.code}`)
  assert.equal(make.valSpan.textContent, 'Volvo')
  assert.equal(res.optionCount <= FORM_MAKES.length, true)

  const h2 = createRealDomHarness()
  const make2 = mountStandaloneMake(h2, FORM_MAKES, { windowSize: 6, recreateOnTick: true })
  const res2 = await select(h2, 'Caoa Chery', { model: 'Tiggo 7' })
  assert.equal(res2.ok, true, `recreated rows: code ${res2.code}`)
  assert.equal(make2.valSpan.textContent, 'Chery')
  assert.equal(make2.stats.staleClicks, 0, 'never clicks a detached (stale) option')

  const h3 = createRealDomHarness()
  const make3 = mountStandaloneMake(h3, FORM_MAKES, { windowSize: 6, reorderOnOpen: true })
  const first = await select(h3, 'Toyota')
  assert.equal(first.ok, true)
  make3.clear()
  const second = await select(h3, 'Toyota')
  assert.equal(second.ok, true, 'reordered list still resolved by exact text')
  assert.equal(make3.valSpan.textContent, 'Toyota')
  assert.ok(make3.stats.opens >= 2)
  console.log(
    '✓ 3. Listas virtualizadas, carregamento progressivo, elementos recriados e reordenados.',
  )
}

// ===========================================================================
// 4. Confirmation from the control's final state (never from the click itself)
// ===========================================================================
{
  // The click lands on a wrapper and does nothing; the list remains open.
  const h = createRealDomHarness()
  const make = mountStandaloneMake(h, FORM_MAKES, {
    windowSize: 6,
    clickCommits: false,
    keyboardCommits: false,
  })
  const res = await select(h, 'Toyota')
  assert.equal(res.ok, false)
  assert.equal(res.code, SELECTION.still_expanded)
  assert.equal(make.valSpan.textContent, '')
  assert.equal(make.combo.getAttribute('aria-expanded'), 'false', 'list closed afterwards')

  // Same, but the keyboard commit on the same exact option works.
  const h2 = createRealDomHarness()
  const make2 = mountStandaloneMake(h2, FORM_MAKES, { windowSize: 6, clickCommits: false })
  const res2 = await select(h2, 'Toyota')
  assert.equal(res2.ok, true)
  assert.equal(make2.valSpan.textContent, 'Toyota')

  // Label-only control ("Fabricante" and nothing else) is never a committed value.
  const h3 = createRealDomHarness()
  mountStandaloneMake(h3, FORM_MAKES)
  const state = h3.api.committedDropdownState(
    MAKE_LABELS,
    ALL_FIELD_CONTROLS,
    h3.api.makeFormCandidates('Caoa Chery'),
  )
  assert.equal(state.found, true)
  assert.equal(state.ok, false)
  assert.equal(state.falsePositiveCode, 1, 'label_only')

  // A control already showing the value is not reopened.
  const h4 = createRealDomHarness()
  const make4 = mountStandaloneMake(h4, FORM_MAKES, { initialValue: 'Chery' })
  const res4 = await select(h4, 'Caoa Chery', { model: 'Tiggo 7' })
  assert.equal(res4.ok, true)
  assert.equal(make4.stats.opens, 0)

  // No list ever opens: reported, not guessed.
  const h5 = createRealDomHarness()
  h5.body.children = []
  const dead = new FakeElement('label', { role: 'combobox', 'aria-expanded': 'false' })
  dead.append(new FakeElement('span', {}, { text: 'Fabricante' }))
  h5.body.append(dead)
  const res5 = await select(h5, 'Toyota')
  assert.equal(res5.code, SELECTION.list_not_opened)

  // Control absent.
  const h6 = createRealDomHarness()
  h6.body.children = []
  const res6 = await select(h6, 'Toyota')
  assert.equal(res6.code, SELECTION.control_not_found)
  console.log('✓ 4. Confirmação pelo estado final do controle (lista aberta, só rótulo, ausente).')
}

// ===========================================================================
// 5. Geographic validation with the official IBGE catalog
// ===========================================================================
{
  const h = createRealDomHarness()
  const novaVenezaSC = h.api.locationTarget('Nova Veneza - SC')
  const palmasPR = h.api.locationTarget('Palmas - PR')
  const criciuma = h.api.locationTarget('Criciúma - SC')
  const classify = (title, subtitle, target, context = {}) =>
    h.api.classifyLocationSuggestion({ title, subtitle }, target, context)

  // Homonyms without UF in the option: rejected even when the query carried the UF.
  for (const [title, target] of [
    ['Nova Veneza', novaVenezaSC],
    ['Palmas', palmasPR],
  ]) {
    const verdict = classify(title, 'Cidade', target, { queryCarriesState: true })
    assert.equal(verdict.matchesTarget, false, `${title} without UF must be rejected`)
    assert.equal(verdict.rejectReason, 'ambiguous_city_without_uf')
  }
  // Homonyms with the right UF in the option itself: accepted.
  assert.equal(classify('Nova Veneza, SC', 'Cidade', novaVenezaSC).matchesTarget, true)
  assert.equal(classify('Palmas, PR', 'Cidade', palmasPR).matchesTarget, true)
  // Wrong UF: rejected.
  assert.equal(classify('Nova Veneza, GO', 'Cidade', novaVenezaSC).matchesTarget, false)
  assert.equal(classify('Palmas, TO', 'Cidade', palmasPR).matchesTarget, false)
  // City + UF that does not exist in the official catalog.
  const fake = h.api.locationTarget('Criciúma - GO')
  const fakeVerdict = classify('Criciúma, GO', 'Cidade', fake)
  assert.equal(fakeVerdict.matchesTarget, false)
  assert.equal(fakeVerdict.rejectReason, 'city_not_in_state')
  // Unique city in the right UF without UF in the option: accepted by the catalog.
  const unique = classify('Criciúma', 'Cidade', criciuma)
  assert.equal(unique.matchesTarget, true)
  assert.equal(unique.geoKind, 3)

  // Stale/contradictory metadata on the input is never proof.
  const input = new FakeElement('input', { type: 'text', role: 'combobox' })
  input.value = 'Criciúma, SC'
  assert.equal(h.api.locationInputMatches(input, criciuma), true)
  input.setAttribute('data-value', 'Criciúma, PR')
  assert.equal(h.api.locationInputMatches(input, criciuma), false, 'stale data-value')
  input.removeAttribute('data-value')
  input.setAttribute('aria-valuetext', 'Palmas, TO')
  assert.equal(h.api.locationInputMatches(input, criciuma), false, 'contradictory aria-valuetext')
  input.setAttribute('aria-valuetext', 'Criciúma, SC')
  assert.equal(h.api.locationInputMatches(input, criciuma), true)
  input.value = 'Nova Veneza, SC'
  input.removeAttribute('aria-valuetext')
  assert.equal(h.api.locationInputMatches(input, criciuma), false, 'wrong city')

  // Nested option list: the homonym without UF is not matched; the explicit one is.
  const list = new FakeElement('ul', { role: 'listbox', 'aria-busy': 'false' })
  list.append(
    makeNestedLocationOption('Nova Veneza', 'Cidade').li,
    makeNestedLocationOption('Nova Veneza, GO', 'Cidade').li,
  )
  const evaluation = h.api.evaluateLocationSuggestions(list, novaVenezaSC)
  assert.equal(evaluation.matched.length, 0)
  assert.equal(evaluation.rejectReason, 'ambiguous_city_without_uf')

  // Real 3 suggestions observed in autoflow-dom-inspector-v2.json for "Criciúma":
  // only the unique IBGE city "Criciúma — Cidade" is matched; PR/ES address options are rejected.
  const realLocList = new FakeElement('ul', { role: 'listbox', 'aria-busy': 'false' })
  for (const sug of REAL_DOM_CONTROLS.options.locationSuggestionsCriciuma) {
    realLocList.append(makeNestedLocationOption(sug.title, sug.subtitle).li)
  }
  const realLocEval = h.api.evaluateLocationSuggestions(realLocList, criciuma)
  assert.equal(realLocEval.matched.length, 1)
  assert.equal(realLocEval.matched[0].title, 'Criciúma')
  assert.equal(realLocEval.matched[0].classification.geoKind, 3)

  // Unknown municipality not present in the official IBGE catalog -> conservative rejection
  // (both without UF and with UF), never accepted via queryCarriesState.
  const unknownTarget = h.api.locationTarget('Cidade Inventada - SC')
  const unknownNoUf = classify('Cidade Inventada', 'Cidade', unknownTarget, {
    queryCarriesState: true,
    hasContextualGeoProof: true,
  })
  assert.equal(unknownNoUf.matchesTarget, false)
  assert.equal(unknownNoUf.rejectReason, 'city_not_in_catalog')
  assert.equal(unknownNoUf.geoKind, 0)
  const unknownWithUf = classify('Cidade Inventada, SC', 'Cidade', unknownTarget)
  assert.equal(unknownWithUf.matchesTarget, false)
  assert.equal(unknownWithUf.rejectReason, 'city_not_in_catalog')

  // Official IBGE catalog ABSENT -> conservative failure for ANY city without UF, even when
  // queryCarriesState=true, hasContextualGeoProof=true, or the city is in static fallback lists!
  const hNoCat = createRealDomHarness('https://www.facebook.com/marketplace/create/vehicle', {
    geoCatalog: false,
  })
  const criciumaNoCat = hNoCat.api.locationTarget('Criciúma - SC')
  const noCatVerdict = hNoCat.api.classifyLocationSuggestion(
    { title: 'Criciúma', subtitle: 'Cidade' },
    criciumaNoCat,
    { queryCarriesState: true, hasContextualGeoProof: true },
  )
  assert.equal(noCatVerdict.matchesTarget, false, 'UF-less city MUST fail when catalog is absent')
  assert.equal(noCatVerdict.rejectReason, 'geo_catalog_unavailable')
  assert.equal(noCatVerdict.geoKind, 0)

  const noCatList = new FakeElement('ul', { role: 'listbox', 'aria-busy': 'false' })
  noCatList.append(makeNestedLocationOption('Criciúma', 'Cidade').li)
  const noCatEval = hNoCat.api.evaluateLocationSuggestions(noCatList, criciumaNoCat)
  assert.equal(noCatEval.matched.length, 0)
  assert.equal(noCatEval.rejectReason, 'geo_catalog_unavailable')

  const noCatHomonym = hNoCat.api.classifyLocationSuggestion(
    { title: 'Nova Veneza', subtitle: 'Cidade' },
    hNoCat.api.locationTarget('Nova Veneza - SC'),
    { queryCarriesState: true },
  )
  assert.equal(noCatHomonym.matchesTarget, false)
  assert.equal(noCatHomonym.rejectReason, 'ambiguous_city_without_uf')
  console.log(
    '✓ 5. Localização: catálogo IBGE, falha conservadora sem catálogo/município desconhecido e 3 sugestões reais.',
  )
}

// ===========================================================================
// 6. Step-2 recognition: a generic Groups page is never the listing audience step
// ===========================================================================
{
  const h = createRealDomHarness('https://www.facebook.com/groups/feed/')
  h.body.children = []
  const main = new FakeElement('main', { role: 'main' })
  main.append(
    new FakeElement('h1', {}, { text: 'Anunciar em mais locais' }),
    new FakeElement(
      'div',
      { role: 'button', 'aria-label': 'Postar', 'aria-disabled': 'false', tabindex: '0' },
      { text: 'Postar' },
    ),
    new FakeElement('span', {}, { text: 'Grupos' }),
  )
  h.body.append(main)
  const stage = h.api.inspectMarketplaceStage()
  assert.notEqual(stage.stage, 'groups', '/groups/feed is not step 2')

  const h2 = createRealDomHarness('https://www.facebook.com/marketplace/create/vehicle')
  h2.body.children = []
  const main2 = new FakeElement('main', { role: 'main' })
  main2.append(
    new FakeElement('h1', {}, { text: 'Anunciar em mais locais' }),
    new FakeElement(
      'div',
      { role: 'button', 'aria-label': 'Postar', 'aria-disabled': 'false', tabindex: '0' },
      { text: 'Postar' },
    ),
  )
  h2.body.append(main2)
  assert.equal(h2.api.inspectMarketplaceStage().stage, 'groups', 'listing context recognized')
  console.log('✓ 6. Página genérica de Grupos não é reconhecida como etapa 2.')
}

// ===========================================================================
// 7. Full form: jobs #4, #7 and #8 (Tiggo 7, 2022, Criciúma, 48000 km, R$ 98.900, 8 photos)
// ===========================================================================
function buildVehicleForm(
  h,
  { makeNames = FORM_MAKES, makeOptions = {}, onStage2 = null, yearDriftAfterModel = false } = {},
) {
  h.body.children = []
  h.clearHooks()
  const main = new FakeElement('main', { role: 'main' })
  const h1 = new FakeElement('h1', {}, { text: 'Veículo à venda' })
  let photos = 0
  const photoCounter = new FakeElement('div', {}, { text: 'Fotos · 0/20' })
  const photoWrap = new FakeElement('label', {}, { text: 'Upload de fotos' })
  const fileInput = new FakeElement(
    'input',
    { type: 'file', accept: 'image/*' },
    {
      multiple: true,
      onChange: (el) => {
        photos += Math.max(1, el.files?.length || 0)
        photoCounter.textContent = `Fotos · ${photos}/20`
      },
    },
  )
  photoWrap.append(fileInput)
  const form = new FakeElement('form', { id: 'vehicle-form' })
  const state = { locationValid: false, mileage: '', advanceBtn: null, yearResets: 0 }

  const modelLabel = new FakeElement('label', {})
  modelLabel.append(new FakeElement('span', {}, { text: 'Modelo' }))
  const modelInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  modelLabel.append(modelInput)

  let make = null
  const refreshAdvance = () => {
    // Facebook keeps Avançar disabled while a required field (Fabricante included) is empty.
    const enabled = Boolean(
      state.mileage && state.locationValid && make.valSpan.textContent && modelInput.value,
    )
    state.advanceBtn.setAttribute('aria-disabled', enabled ? 'false' : 'true')
    state.advanceBtn.setAttribute('tabindex', enabled ? '0' : '-1')
  }
  // Upstream change clears Fabricante and Modelo, as the real form does.
  const resetDependents = (next, previous) => {
    if (previous && previous !== next) {
      make.clear()
      modelInput.value = ''
      refreshAdvance()
    }
  }
  const typeCombo = createLabelCombo(
    'lb-vtype',
    'Tipo de veículo',
    ['Carro/picape', 'Motocicleta'],
    resetDependents,
  )
  const yearCombo = createLabelCombo('lb-year', 'Ano', ['2023', '2022', '2021'], resetDependents)
  make = createMakeCombo(h, makeNames, {
    windowSize: 6,
    ...makeOptions,
    onPick: () => {
      modelInput.value = ''
      refreshAdvance()
    },
  })
  modelInput.onInput = () => refreshAdvance()

  const mileageLabel = new FakeElement('label', {})
  mileageLabel.append(new FakeElement('span', {}, { text: 'Quilometragem' }))
  const mileageInput = new FakeElement(
    'input',
    { type: 'text' },
    {
      doc: h.document,
      onInput: (el) => {
        state.mileage = el.value
        refreshAdvance()
      },
    },
  )
  mileageLabel.append(mileageInput)
  const priceLabel = new FakeElement('label', {})
  priceLabel.append(new FakeElement('span', {}, { text: 'Preço' }))
  const priceInput = new FakeElement('input', { type: 'text' }, { doc: h.document })
  priceLabel.append(priceInput)

  const combos = [
    createLabelCombo('lb-trans', 'Câmbio', ['Transmissão manual', 'Transmissão automática']),
    createLabelCombo('lb-fuel', 'Combustível', ['Gasolina', 'Flex', 'Diesel']),
    createLabelCombo('lb-body', 'Estilo da carroceria', ['Sedã', 'SUV']),
    createLabelCombo('lb-cond', 'Condição do veículo', ['Excelente', 'Bom']),
    createLabelCombo('lb-ext', 'Cor externa', ['Prateado', 'Preto']),
    createLabelCombo('lb-int', 'Cor interna', ['Preto', 'Cinza']),
  ]
  const descLabel = new FakeElement('label', {})
  descLabel.append(new FakeElement('span', {}, { text: 'Descrição' }))
  const descArea = new FakeElement('textarea', {}, { doc: h.document })
  descLabel.append(descArea)

  const locOk = new FakeElement(
    'span',
    { id: 'loc-ok', hidden: '' },
    { display: 'none', text: 'A entrada Localização é válida.' },
  )
  const locUl = new FakeElement(
    'ul',
    { id: 'loc-ul', role: 'listbox', 'aria-busy': 'false', hidden: '' },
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
      'aria-controls': 'loc-ul',
    },
    {
      doc: h.document,
      onInput: (el) => {
        state.locationValid = false
        refreshAdvance()
        el.setAttribute('aria-invalid', 'true')
        locOk.setAttribute('hidden', '')
        locOk.style.display = 'none'
        locUl.children = []
        if (el.value.trim() !== 'Criciúma') {
          locUl.setAttribute('hidden', '')
          locUl.style.display = 'none'
          return
        }
        el.setAttribute('aria-expanded', 'true')
        locUl.removeAttribute('hidden')
        locUl.style.display = 'block'
        const { li } = makeNestedLocationOption('Criciúma', 'Cidade', (picked) => {
          el.value = picked
          el.setAttribute('aria-expanded', 'false')
          el.removeAttribute('aria-invalid')
          el.setAttribute('aria-describedby', 'loc-ok')
          locOk.removeAttribute('hidden')
          locOk.style.display = 'block'
          locUl.setAttribute('hidden', '')
          locUl.style.display = 'none'
          state.locationValid = true
          refreshAdvance()
        })
        locUl.append(li)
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

  if (yearDriftAfterModel) {
    // Facebook re-renders "Ano" once after Modelo is typed, clearing the dependents.
    let drifted = false
    h.onTick(() => {
      if (drifted || !modelInput.value || !make.valSpan.textContent) return
      drifted = true
      state.yearResets++
      const previous = yearCombo.valSpan.textContent
      yearCombo.valSpan.textContent = '2021'
      resetDependents('2021', previous)
    })
  }

  form.append(
    typeCombo.combo,
    typeCombo.lb,
    yearCombo.combo,
    yearCombo.lb,
    make.combo,
    make.lb,
    modelLabel,
    mileageLabel,
    priceLabel,
    ...combos.flatMap((combo) => [combo.combo, combo.lb]),
    descLabel,
    locInput,
    locOk,
    locUl,
    advanceBtn,
  )
  main.append(h1, photoCounter, photoWrap, form)
  h.body.append(main)
  return {
    state,
    make,
    modelInput,
    mileageInput,
    priceInput,
    locInput,
    yearCombo,
    typeCombo,
    advanceBtn,
  }
}

const tiggoTask = (jobId, { make = 'Caoa Chery', autoPublish = false } = {}) => ({
  jobId,
  document: '/marketplace/create/vehicle',
  documentId: `regression-${jobId}`,
  vehicle: {
    vehicleType: 'Carro/picape',
    year: 2022,
    make,
    model: 'Tiggo 7',
    km: 48000,
    price: 98900,
    transmission: 'Automático',
    fuelType: 'Flex',
    bodyType: 'SUV',
    condition: 'Excelente',
    exteriorColor: 'Prateado',
    interiorColor: 'Preto',
    description: 'Veículo sintético para teste de regressão.',
    location: 'Criciúma - SC',
    images: Array.from({ length: 8 }, (_, i) => ({
      url: `http://127.0.0.1:3333/regression-${i + 1}.jpg`,
      name: `foto-${i + 1}.jpg`,
    })),
  },
  automation: { autoAdvance: true, fillGroups: false, autoPublish },
})

const stage2 = (h) => () => {
  h.location.setUrl('https://www.facebook.com/marketplace/create/vehicle?step=audience')
  h.body.children = []
  const main = new FakeElement('main', { role: 'main' })
  main.append(new FakeElement('h1', {}, { text: 'Anunciar em mais locais' }))
  main.append(
    new FakeElement('div', {
      role: 'button',
      'aria-label': 'Postar',
      'aria-disabled': 'true',
    }),
  )
  h.body.append(main)
}

const fillResult = (h) => h.runtimeMessages.find((m) => m.type === 'AUTOFLOW_FILL_RESULT')?.report
const diag = (report, code) => report.diagnostics.filter((d) => d.code === code)

// 7a. Passing case: the list offers "Chery"; the form reaches step 2 (nothing is published).
for (const jobId of [4, 7, 8]) {
  const h = createRealDomHarness()
  const form = buildVehicleForm(h, { onStage2: stage2(h) })
  await h.api.fill(tiggoTask(jobId))
  const report = fillResult(h)
  assert.ok(report, `job #${jobId}: fill result reported`)
  assert.deepEqual(plain(report.missing), [], `job #${jobId}: missing ${report.missing.join(', ')}`)
  assert.equal(report.filledCount, report.totalCount)
  assert.equal(form.make.valSpan.textContent, 'Chery')
  assert.equal(form.modelInput.value, 'Tiggo 7')
  assert.equal(report.advanced, true)
  assert.equal(report.published, false, 'never published in tests')
  const makeDiag = report.fieldDiagnostics.make
  assert.equal(makeDiag.registered, 'Caoa Chery', 'stock make preserved')
  assert.deepEqual(plain(makeDiag.expected), ['Caoa Chery', 'Chery'])
  assert.equal(makeDiag.observed, 'Chery')
  assert.equal(makeDiag.confirmed, true)
  assert.equal(makeDiag.equivalence, 'equivalent')
  assert.equal(makeDiag.chosen, 'Chery')
  assert.equal(makeDiag.modelCheck.compatibilityProven, false)
  assert.equal(makeDiag.modelCheck.limitation, 'textual_check_only')
  assert.equal(makeDiag.modelCheck.contradiction, false)
  assert.equal(report.fillQuality.nextStageRecognized, true)
  assert.equal(report.fillQuality.selectionsConfirmed, report.fillQuality.selectionsTotal)
  assert.ok(
    diag(report, 'field_selection_checked').some(
      (d) => d.fieldCode === 3 && d.selectionCode === 1 && d.equivalenceKind === 2,
    ),
  )
  assert.ok(diag(report, 'stage_timing').length >= 2, 'per-stage timings recorded')
  assert.ok(Number.isFinite(report.fieldTimings.make))
  assert.ok(h.getClock() < 180_000, `job #${jobId}: bounded (${h.getClock()} ms)`)
}
console.log(
  '✓ 7a. Jobs #4/#7/#8 reproduzidos: "Caoa Chery" → "Chery", 15/15 e etapa 2 reconhecida.',
)

// 7b. Fast-fail case: the form does not offer Chery at all. The make is reported as
// unavailable, Modelo is not considered confirmed, Avançar (disabled) is never clicked, and the
// execution ends quickly instead of looping for minutes.
{
  const h = createRealDomHarness()
  const form = buildVehicleForm(h, {
    makeNames: FORM_MAKES.filter((name) => name !== 'Chery'),
    onStage2: stage2(h),
  })
  await h.api.fill(tiggoTask(7))
  const report = fillResult(h)
  assert.ok(report)
  assert.equal(report.advanced, false)
  assert.equal(report.published, false)
  assert.equal(form.advanceBtn.clicks, 0, 'disabled Avançar never clicked')
  assert.equal(form.make.valSpan.textContent, '', 'no approximate make chosen')
  assert.equal(form.make.stats.commits, 0)
  assert.ok(report.missing.includes('Fabricante'))
  assert.ok(report.missing.includes('Modelo'), 'Modelo is never confirmed without Fabricante')
  const makeDiag = report.fieldDiagnostics.make
  assert.equal(makeDiag.registered, 'Caoa Chery')
  assert.equal(makeDiag.confirmed, false)
  assert.equal(makeDiag.selectionResult, 'option_unavailable')
  assert.equal(makeDiag.failureReason, 'option_unavailable')
  assert.equal(makeDiag.optionCount, FORM_MAKES.length - 1)
  assert.equal(makeDiag.listOpen, false)
  assert.deepEqual(plain(report.fieldDiagnostics.dependencies.unmet), ['model'])
  assert.ok(report.flowIssues.some((issue) => issue.includes('Fabricante "Caoa Chery"')))
  // The make selection is attempted once: a terminal catalog mismatch is not retried.
  assert.equal(
    diag(report, 'field_selection_checked').filter((d) => d.fieldCode === 3).length,
    1,
    'terminal failure not retried',
  )
  assert.ok(
    diag(report, 'field_focus_diagnosis').some(
      (d) => d.fieldCode === 3 && d.selectionCode === 2 && d.retryable === 0,
    ),
    'diagnosis focused on the unconfirmed manufacturer',
  )
  assert.equal(report.fillQuality.nextStageRecognized, false)
  assert.ok(report.fillQuality.selectionsConfirmed < report.fillQuality.selectionsTotal)
  assert.ok(h.getClock() < 120_000, `fast fail, got ${h.getClock()} ms of virtual time`)
  console.log(
    `✓ 7b. Fabricante indisponível: falha rápida (${Math.round(h.getClock() / 1000)} s virtuais), Avançar desabilitado sem cliques, Modelo não confirmado.`,
  )
}

// 7c. Upstream change (Ano) after Fabricante/Modelo invalidates the dependents, which are
// re-selected in order before advancing.
{
  const h = createRealDomHarness()
  const form = buildVehicleForm(h, { onStage2: stage2(h), yearDriftAfterModel: true })
  await h.api.fill(tiggoTask(4))
  const report = fillResult(h)
  assert.ok(report)
  assert.equal(form.state.yearResets, 1)
  assert.equal(form.yearCombo.valSpan.textContent, '2022', 'year repaired')
  assert.equal(form.make.valSpan.textContent, 'Chery', 'make re-selected after the reset')
  assert.equal(form.modelInput.value, 'Tiggo 7', 'model re-filled after the reset')
  assert.deepEqual(plain(report.missing), [])
  assert.equal(report.advanced, true)
  assert.ok(diag(report, 'dependency_invalidated').length > 0, 'dependency invalidation recorded')
  console.log(
    '✓ 7c. Alteração de Ano invalida Fabricante/Modelo, que são refeitos antes do avanço.',
  )
}

// ===========================================================================
// 8. Volkswagen Nivus audience regression: identity, availability and permission outcomes
// are kept separate when four configured groups are absent or disabled.
// ===========================================================================
{
  const h = createRealDomHarness()
  const main = new FakeElement('main', { role: 'main' })
  const list = new FakeElement(
    'div',
    { id: 'nivus-groups' },
    { rect: { left: 16, top: 200, width: 500, height: 500 }, scrollHeight: 500, clientHeight: 500 },
  )
  const addGroup = (id, name, disabled = false) => {
    const row = new FakeElement('div', { 'data-group-id': id }, { text: name })
    row.append(
      new FakeElement('a', { href: `https://www.facebook.com/groups/${id}` }, { text: name }),
      new FakeElement(
        'div',
        {
          role: 'checkbox',
          'aria-label': name,
          'aria-checked': 'false',
          'aria-disabled': String(disabled),
        },
        {
          onClick: (element) => {
            if (element.getAttribute('aria-disabled') !== 'true')
              element.setAttribute('aria-checked', 'true')
          },
        },
      ),
    )
    list.append(row)
  }
  addGroup('nivus-allowed-1', 'Volkswagen Nivus Brasil')
  addGroup('nivus-allowed-2', 'Volkswagen Nivus Owners')
  addGroup('nivus-disabled-1', 'Nivus Seminovos', true)
  addGroup('nivus-disabled-2', 'Nivus Clube', true)
  main.append(list)
  h.body.append(main)
  const configured = [
    'Volkswagen Nivus Brasil | https://www.facebook.com/groups/nivus-allowed-1',
    'Volkswagen Nivus Owners | https://www.facebook.com/groups/nivus-allowed-2',
    'Nivus Seminovos | https://www.facebook.com/groups/nivus-disabled-1',
    'Nivus Clube | https://www.facebook.com/groups/nivus-disabled-2',
    'Nivus Sul | https://www.facebook.com/groups/nivus-missing-1',
    'Nivus Centro-Oeste | https://www.facebook.com/groups/nivus-missing-2',
  ]
  const result = await h.api.selectConfiguredGroups(configured)
  assert.deepEqual(plain(result.selected), configured.slice(0, 2))
  assert.equal(result.missing.length, 4)
  assert.deepEqual(plain(result.outcomes.map((outcome) => outcome.status)), [
    'confirmed',
    'confirmed',
    'permission_unverified',
    'permission_unverified',
    'not_found',
    'not_found',
  ])
  assert.equal(result.outcomes.filter((outcome) => outcome.identityMatched).length, 4)
  assert.equal(result.outcomes.filter((outcome) => outcome.status === 'not_found').length, 2)
  console.log(
    '✓ 8. Volkswagen Nivus: grupos ausentes, identidade divergente e permissões reportados separadamente.',
  )
}

// ===========================================================================
// 9. Server side: sanitizers, block reason, contradictory reports, historical fill report
// ===========================================================================
{
  const diagnostics = sanitizeFieldDiagnostics({
    make: {
      registered: 'Caoa Chery<script>',
      expected: ['Caoa Chery', 'Chery', 'x'.repeat(200)],
      observed: '',
      confirmed: false,
      equivalence: 'weird',
      chosen: 'Chery',
      selectionResult: 'option_unavailable',
      controlFound: true,
      controlKind: 'label_combobox',
      optionCount: 9999,
      approximateCount: -3,
      duplicateCount: 2,
      listOpen: false,
      failureReason: 'option_unavailable',
      durationMs: 1.5,
      modelCheck: {
        method: 'leading_make_token',
        contradiction: false,
        compatibilityProven: true, // Server sanitizer MUST force false!
        limitation: 'full_catalog',
      },
      token: 'secret',
    },
    dependencies: { invalidated: ['make', 'bogus'], unmet: ['model', 'model'] },
  })
  assert.equal(diagnostics.make.registered.includes('<'), false)
  assert.equal(diagnostics.make.expected[2].length, 60)
  assert.equal(diagnostics.make.equivalence, 'none')
  assert.equal(diagnostics.make.chosen, '', 'no chosen value when not confirmed')
  assert.equal(diagnostics.make.optionCount, 500)
  assert.equal(diagnostics.make.approximateCount, 0)
  assert.equal(diagnostics.make.duplicateCount, 2)
  assert.equal(diagnostics.make.durationMs, 0)
  assert.deepEqual(diagnostics.make.modelCheck, {
    method: 'leading_make_token',
    contradiction: false,
    compatibilityProven: false,
    limitation: 'textual_check_only',
  })
  assert.equal('token' in diagnostics.make, false)
  assert.deepEqual(diagnostics.dependencies, { invalidated: ['make'], unmet: ['model'] })
  assert.equal(sanitizeFieldDiagnostics('x'), null)
  assert.match(makeBlockReason(diagnostics), /fabricante indisponível.*Caoa Chery.*Chery/)
  assert.equal(
    makeBlockReason({ ...diagnostics, make: { ...diagnostics.make, confirmed: true } }),
    '',
  )

  const quality = sanitizeFillQuality({
    controlsLocated: 15,
    controlsTotal: 15,
    filledConfirmed: 5,
    filledTotal: 5,
    selectionsConfirmed: 9,
    selectionsTotal: 10,
    revalidatedConfirmed: 14,
    revalidatedTotal: 15,
    revalidationPasses: 3,
    nativeFormValid: 'yes',
    formInvalidCount: 1,
    nextStageRecognized: false,
  })
  assert.equal(quality.nativeFormValid, false, 'only literal true counts')
  const rates = fillQualityRates(quality)
  assert.equal(rates.controlLocationRate, 1)
  assert.equal(rates.confirmedSelectionRate, 0.9)
  assert.equal(rates.nextStageRecognized, false)
  assert.equal(
    sanitizeFillQuality({ selectionsConfirmed: 20, selectionsTotal: 3 }).selectionsConfirmed,
    3,
  )
  assert.deepEqual(sanitizeFieldTimings({ make: 1200, url: 5, model: -1 }), {
    make: 1200,
    model: 0,
  })
  const label = formatFillQuality(rates)
  assert.match(label, /90%/)
  assert.ok(!/sucesso/i.test(label), 'quality label never presents success')

  // A report that claims Fabricante ok while its own diagnostic says otherwise is rejected.
  const fields = [
    'vehicleType',
    'year',
    'make',
    'model',
    'mileage',
    'price',
    'transmission',
    'fuelType',
    'bodyType',
    'condition',
    'exteriorColor',
    'interiorColor',
    'description',
    'location',
    'photos',
  ].map((key) => ({ key, name: key, ok: true }))
  const payload = {
    extensionVersion: '0.14.0',
    selectorConfigVersion: '2026.12.7',
    workerSelectorConfigVersion: '2026.12.7',
    filledCount: 15,
    totalCount: 15,
    imageCount: 8,
    fields,
    missing: [],
    notFoundFields: [],
    flowIssues: [],
    advanced: true,
    published: false,
    publishAttempted: false,
    fieldDiagnostics: diagnostics,
    selectorHealth: {
      configVersion: '2026.12.7',
      criticalTotal: 15,
      missingCount: 0,
      successRate: 1,
    },
    draftValidation: {
      fieldsConfirmed: 15,
      fieldsTotal: 15,
      locationOk: true,
      optionsOk: true,
      dependenciesOk: true,
      photosOk: true,
      nativeFormValid: true,
      groupsStageRecognized: true,
      formInvalidCount: 0,
      locationEvidence: {
        controlFound: true,
        matched: true,
        invalid: false,
        listOpen: false,
        listBusy: false,
        nativeValid: 2,
        proofState: 2,
        geoKind: 3,
        matchMode: 2,
      },
      photoEvidence: {
        inputFound: true,
        expectedCount: 8,
        currentInputFileCount: 1,
        cumulativeSelectedCount: 8,
        cumulativeAcceptedCount: 8,
        completedImageCount: 8,
        pendingImageCount: 0,
        selectedCount: 8,
        acceptedCount: 8,
        verified: true,
        uploadCompleted: true,
      },
      missingFields: [],
    },
  }
  const verdict = evaluateDraftValidationReport(
    payload,
    sanitizeSelectorHealth(payload.selectorHealth, []),
    payload.draftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      expectedSelectorVersion: '2026.12.7',
      previousSelectorVersion: '2026.12.5',
      workerSelectorConfigVersion: '2026.12.7',
      resultUrl: '',
      unexpectedPublishSignal: false,
    },
  )
  assert.equal(verdict.passed, false, 'contradictory make report rejected')
  assert.match(verdict.failureReason, /Fabricante: fabricante indisponível/)
  assert.match(verdict.failureReason, /Contradição: Fabricante/)

  const diagnosticLocationPayload = {
    ...payload,
    diagnostics: [
      {
        code: 'location_checked',
        controlFound: 1,
        matched: 1,
        locationInvalid: 0,
        locationNativeValid: 2,
        locationProofState: 2,
        locationGeoKind: 3,
        locationMatchMode: 2,
      },
    ],
    fieldDiagnostics: {
      ...diagnostics,
      make: { ...diagnostics.make, confirmed: true, selectionResult: 'confirmed' },
    },
    draftValidation: {
      ...payload.draftValidation,
      locationEvidence: undefined,
      photoEvidence: {
        ...payload.draftValidation.photoEvidence,
        executionBinding: { jobId: 7, commandUid: 'command-nivus', documentId: 'document-nivus' },
        cumulativeSelectedCount: 8,
        cumulativeAcceptedCount: 8,
        completedImageCount: 8,
        pendingImageCount: 0,
      },
    },
  }
  const diagnosticLocationVerdict = evaluateDraftValidationReport(
    diagnosticLocationPayload,
    sanitizeSelectorHealth(diagnosticLocationPayload.selectorHealth, []),
    diagnosticLocationPayload.draftValidation,
    { expectedPhotoCount: 8, vehicleType: 'Carro/picape' },
  )
  assert.equal(diagnosticLocationVerdict.locationOk, true)
  assert.equal(diagnosticLocationVerdict.photosOk, true)

  const authorizedGroups = [
    'Nivus Brasil | https://www.facebook.com/groups/nivus-brasil',
    'Nivus Owners | https://www.facebook.com/groups/nivus-owners',
  ]
  const controlledGroupPayload = {
    ...diagnosticLocationPayload,
    selectedGroups: authorizedGroups,
    draftValidation: {
      ...diagnosticLocationPayload.draftValidation,
      validationOnly: true,
      groupsExpected: 99,
      groupsConfirmed: 99,
      groupsUnavailable: [],
      groupOutcomes: authorizedGroups.map((expected) => ({ expected, status: 'confirmed' })),
      audienceStage: {
        state: 'audience_ready',
        stable: true,
        controlsConfirmed: true,
        stabilityObservations: 2,
        hasGroupControls: 1,
      },
    },
  }
  const controlledGroupVerdict = evaluateDraftValidationReport(
    controlledGroupPayload,
    sanitizeSelectorHealth(controlledGroupPayload.selectorHealth, []),
    controlledGroupPayload.draftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 7,
      commandUid: 'command-nivus',
      documentId: 'document-nivus',
      authorizedGroupTargets: authorizedGroups,
    },
  )
  assert.equal(controlledGroupVerdict.passed, false, 'server ignores forged counters')
  assert.equal(controlledGroupVerdict.groupsStageRecognized, true)
  assert.equal(controlledGroupVerdict.groupsSelectionConfirmed, false)
  assert.match(controlledGroupVerdict.failureReason, /seleção de grupos incompleta/i)
  controlledGroupPayload.draftValidation.photoEvidence.executionBinding.commandUid = 'old-command'
  controlledGroupPayload.draftValidation.groupsExpected = authorizedGroups.length
  controlledGroupPayload.draftValidation.groupsConfirmed = authorizedGroups.length
  const stalePhotoVerdict = evaluateDraftValidationReport(
    controlledGroupPayload,
    sanitizeSelectorHealth(controlledGroupPayload.selectorHealth, []),
    controlledGroupPayload.draftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 7,
      commandUid: 'command-nivus',
      documentId: 'document-nivus',
      authorizedGroupTargets: authorizedGroups,
    },
  )
  assert.equal(stalePhotoVerdict.photosOk, false, 'stale photo evidence is rejected')
  controlledGroupPayload.draftValidation.photoEvidence.executionBinding.commandUid = 'command-nivus'
  const acceptedGroupVerdict = evaluateDraftValidationReport(
    controlledGroupPayload,
    sanitizeSelectorHealth(controlledGroupPayload.selectorHealth, []),
    controlledGroupPayload.draftValidation,
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 7,
      commandUid: 'command-nivus',
      documentId: 'document-nivus',
      authorizedGroupTargets: authorizedGroups,
    },
  )
  assert.equal(acceptedGroupVerdict.groupsStageRecognized, true)

  // Form validity stays independent from a blocked audience stage. A complete vehicle form
  // remains natively valid while the overall draft validation is rejected for missing groups.
  const audienceBlockedButFormValid = evaluateDraftValidationReport(
    {
      ...controlledGroupPayload,
      flowIssues: ['Os grupos autorizados ainda não foram encontrados.'],
      draftValidation: {
        ...controlledGroupPayload.draftValidation,
        groupsStageRecognized: false,
        audienceStage: {
          state: 'audience_loading',
          stable: false,
          controlsConfirmed: false,
          stabilityObservations: 0,
        },
      },
    },
    sanitizeSelectorHealth(controlledGroupPayload.selectorHealth, []),
    {
      ...controlledGroupPayload.draftValidation,
      groupsStageRecognized: false,
      audienceStage: {
        state: 'audience_loading',
        stable: false,
        controlsConfirmed: false,
        stabilityObservations: 0,
      },
    },
    {
      expectedPhotoCount: 8,
      vehicleType: 'Carro/picape',
      commandPurpose: 'draft_validation',
      jobId: 7,
      commandUid: 'command-nivus',
      documentId: 'document-nivus',
      authorizedGroupTargets: authorizedGroups,
    },
  )
  assert.equal(audienceBlockedButFormValid.nativeFormValid, true)
  assert.equal(audienceBlockedButFormValid.passed, false)
  assert.match(audienceBlockedButFormValid.failureReason, /grupos\/audiência|Contradição/)

  // Historical fill report is read from the job, kept apart from the recovery validation.
  const db = new DatabaseSync(':memory:')
  db.exec(
    `CREATE TABLE publication_jobs (id INTEGER PRIMARY KEY, organization_id INTEGER, fill_report TEXT, updated_at TEXT)`,
  )
  db.prepare('INSERT INTO publication_jobs VALUES (?,?,?,?)').run(
    7,
    1,
    JSON.stringify({
      filledCount: 14,
      totalCount: 15,
      selectorConfigVersion: '2026.12.5',
      missing: ['Fabricante'],
      fieldDiagnostics: diagnostics,
      fillQuality: quality,
    }),
    '2026-12-03 12:00:00',
  )
  const historical = historicalFillReportForJob(db, 1, 7)
  assert.equal(historical.jobId, 7)
  assert.equal(historical.filledCount, 14)
  assert.equal(historical.selectorConfigVersion, '2026.12.5')
  assert.match(historical.blockReason, /Caoa Chery/)
  assert.equal(historical.quality.confirmedSelectionRate, 0.9)
  assert.equal(historicalFillReportForJob(db, 2, 7), null, 'organization isolation')
  assert.equal(historicalFillReportForJob(db, 1, null), null)
  console.log(
    '✓ 9. Servidor: sanitização sem PII, motivo de bloqueio, relatório contraditório e histórico.',
  )
}

console.log(
  '\nTodos os cenários de regressão do Fabricante passaram (fixtures sintéticas, nenhuma publicação).',
)
