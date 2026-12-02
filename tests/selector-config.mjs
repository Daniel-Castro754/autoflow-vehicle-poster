import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../extension/selector-config.js', import.meta.url), 'utf8')
const context = {}
vm.runInNewContext(source, context)
const config = context.AUTOFLOW_SELECTOR_CONFIG
assert.ok(config, 'Selector config must be published on globalThis')
assert.match(config.version, /^\d{4}\.\d{2}\.\d+$/)
assert.deepEqual([...config.supportedLocales], ['pt-BR', 'en-US', 'es-ES'])

const normalize = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

for (const locale of config.supportedLocales) {
  const html = await readFile(
    new URL(`./fixtures/marketplace-vehicle-${locale}.html`, import.meta.url),
    'utf8',
  )
  const snapshotText = normalize(html.replace(/<[^>]+>/g, ' '))
  for (const [fieldName, spec] of Object.entries(config.fields)) {
    if (!spec.critical) continue
    const labels = spec.labels[locale] || []
    assert.ok(labels.length, `${fieldName} must define ${locale} labels`)
    assert.ok(
      labels.some((label) => snapshotText.includes(normalize(label))),
      `${fieldName} did not match the ${locale} Marketplace fixture`,
    )
  }
}

const typingFields = Object.entries(config.fields)
  .filter(([, spec]) => spec.humanTyping)
  .map(([name]) => name)
assert.ok(typingFields.includes('price'))
assert.ok(typingFields.includes('mileage'))
console.log('✓ Seletores: mapa versionado PT/EN/ES cobre fixtures e campos críticos.')

// Exercise the production validation helpers against realistic localized values.
const content = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8')
const transmissionStart = content.indexOf('  const transmissionSelector =')
const transmissionEnd = content.indexOf('  async function confirmTransmission(', transmissionStart)
assert(transmissionStart >= 0 && transmissionEnd > transmissionStart)
class Select {}
class Input {}
const validation = { normalize, HTMLSelectElement: Select, HTMLInputElement: Input }
vm.runInNewContext(
  content.slice(transmissionStart, transmissionEnd) + '\nthis.confirm = transmissionConfirmed',
  validation,
)
const control = (text, aria = '') => ({
  innerText: text,
  textContent: text,
  getAttribute: (name) => (name === 'aria-valuetext' ? aria : ''),
})
assert(validation.confirm(control('Câmbio automático'), 'Automático'))
assert(validation.confirm(control('Automatic'), 'Automático'))
assert(!validation.confirm(control('Manual'), 'Automático'))
assert(!validation.confirm(control('Manual Automático'), 'Automático'))
assert(!validation.confirm(control('Automático', 'Manual'), 'Automático'))
assert(!validation.confirm(control('Selecione o câmbio'), 'Automático'))
assert(validation.confirm(control('Tipo de câmbio: Câmbio automático'), 'Automatic'))
assert(validation.confirm(control('Transmisión automática'), 'Automático'))
assert(validation.confirm(control('Transmission type: Manual'), 'Manual'))
assert(!validation.confirm(control('Automatizado'), 'Automático'))
assert(!validation.confirm(control('Manual ou automático'), 'Automático'))
assert(!validation.confirm(control('Automático', 'Manual'), 'Automático'))
const open = {
  ...control('Automático'),
  getAttribute: (key) => (key === 'aria-expanded' ? 'true' : ''),
}
assert(!validation.confirm(open, 'Automático'))
assert(!validation.confirm({ ...control('Automático'), querySelector: () => ({}) }, 'Automático'))
assert(!validation.confirm({ ...control(''), textContent: 'Automático' }, 'Automático'))
const native = new Select()
native.selectedOptions = [{ textContent: 'Automático', value: 'automatic' }]
assert(validation.confirm(native, 'Automático'))
native.selectedOptions = [{ textContent: 'Manual', value: 'automatic' }]
assert(!validation.confirm(native, 'Automático'))
native.selectedOptions = []
assert(!validation.confirm(native, 'Automático'))
const typed = new Input()
typed.value = 'Automático'
typed.getAttribute = () => ''
assert(!validation.confirm(typed, 'Automático'))
typed.readOnly = true
assert(validation.confirm(typed, 'Automático'))
// A nearby preview label cannot authorize an unrelated control.
const unrelated = {
  ...control('Automático'),
  getAttribute: (key) => (key === 'aria-label' ? 'Combustível' : ''),
  contains: () => false,
  querySelectorAll: () => [],
}
const actual = {
  ...unrelated,
  getAttribute: (key) => (key === 'aria-label' ? 'Tipo de câmbio' : ''),
}
const root = { querySelectorAll: () => [unrelated] }
const finder = {
  normalize,
  HTMLSelectElement: Select,
  HTMLInputElement: Input,
  rootScope: () => root,
  visible: () => true,
  document: { getElementById: () => null },
}
vm.runInNewContext(
  content.slice(transmissionStart, transmissionEnd) +
    '\nthis.findTransmission = findTransmissionControl',
  finder,
)
assert.equal(finder.findTransmission(), null)
root.querySelectorAll = () => [unrelated, actual]
assert.equal(finder.findTransmission(), actual)
root.querySelectorAll = () => [actual, { ...actual }]
assert.equal(finder.findTransmission(), null)
const label = { textContent: 'Câmbio' }
const selectedValue = { textContent: 'Automático' }
validation.document = { getElementById: (id) => (id === 'field-label' ? label : selectedValue) }
const accessible = {
  ...control('Câmbio'),
  getAttribute: (key) => (key === 'aria-labelledby' ? 'field-label selected-value' : ''),
}
assert(validation.confirm(accessible, 'Automático'))
assert(!validation.confirm(accessible, 'Manual'))
const conflicting = { ...accessible, innerText: 'Câmbio Manual' }
assert(!validation.confirm(conflicting, 'Automático'))
const actionStart = content.indexOf('  function actionButton(')
const actionEnd = content.indexOf('  function firePointerClick(', actionStart)
assert(actionStart >= 0 && actionEnd > actionStart)
const fake = (text) => ({
  innerText: text,
  textContent: text,
  tagName: 'BUTTON',
  getAttribute: () => '',
  getBoundingClientRect: () => ({ left: 0, top: 600 }),
})
const post = fake('Postar'),
  other = fake('Não postar agora')
const actions = {
  normalize,
  controlText: (button) => normalize(button.innerText + ' ' + button.textContent),
  controlEnabled: () => true,
  exactOrPrefix: (a, b) => a === b || a.startsWith(b + ' ') || a.endsWith(' ' + b),
  document: { querySelectorAll: () => [other, post] },
  window: { innerWidth: 1000, innerHeight: 800 },
}
vm.runInNewContext(content.slice(actionStart, actionEnd) + '\nthis.action = actionButton', actions)
assert.equal(actions.action(['Publicar', 'Postar', 'Publish'], true), post)
actions.document.querySelectorAll = () => [other]
assert.equal(actions.action(['Publicar', 'Postar', 'Publish'], true), null)
console.log('✓ Confirmação de câmbio e botão Postar: evidência positiva e negativa.')

// Production location helpers: exact city/state and real selection evidence.
const locationStart = content.indexOf('  const brazilStates =')
const locationEnd = content.indexOf('  function contextError(', locationStart)
assert(locationStart >= 0 && locationEnd > locationStart)
const locationInput = {
  value: 'Criciúma - SC',
  validity: { valid: true },
  getAttribute: () => null,
  closest: () => null,
  labels: [{ textContent: 'Localização' }],
}
const locationRoot = { innerText: '', querySelectorAll: () => [locationInput] }
const locationContext = {
  normalize,
  rootScope: () => locationRoot,
  visible: () => true,
  document: { getElementById: () => null, querySelectorAll: () => [] },
}
vm.runInNewContext(
  content.slice(locationStart, locationEnd) +
    '\nthis.locationApi = { locationTarget, locationMatches, locationOptionMatches, locationCityOnlyMatches, inspectLocationState, locationConfirmed, findLocationInput }',
  locationContext,
)
const loc = locationContext.locationApi
const target = loc.locationTarget('Criciúma - SC')
assert.equal(target.city, 'criciuma')
assert(loc.locationMatches('Criciúma, Santa Catarina, Brasil', target))
assert(loc.locationMatches('Criciúma, SC', target))
assert(!loc.locationMatches('Criciúma, Paraná', target))
assert(!loc.locationMatches('Criciúma', target))
assert(!loc.locationMatches('Nova Criciúma, SC', target))
assert(loc.locationOptionMatches('Criciúma, Santa Catarina', target))
assert(!loc.locationOptionMatches('Criciúma', target))
assert(!loc.locationOptionMatches('Criciúma, Paraná', target))
assert(loc.locationCityOnlyMatches('Criciúma', target))
assert(loc.locationCityOnlyMatches('Criciúma · Raio de 65 km', target))
assert(!loc.locationCityOnlyMatches('Criciúma, Paraná', target))
assert(!loc.locationCityOnlyMatches('Nova Criciúma', target))
assert(!loc.locationTarget('Criciúma'))
assert(!loc.locationConfirmed(['Localização'], target, false))
assert(loc.locationConfirmed(['Localização'], target, true))
// City-only display ("Criciúma") MUST be rejected without structured option_selected proof.
locationInput.value = 'Criciúma'
assert(!loc.locationConfirmed(['Localização'], target, false))
assert(!loc.locationConfirmed(['Localização'], target, true))
assert(
  !loc.locationConfirmed(['Localização'], target, {
    verified: true,
    source: 'prepopulated_full',
    city: 'criciuma',
    code: 'sc',
    input: locationInput,
  }),
)
// City-only display IS accepted ONLY when backed by proven option_selected city+state evidence on the same input.
const validOptionProof = {
  verified: true,
  source: 'option_selected',
  city: 'criciuma',
  code: 'sc',
  state: 'santa catarina',
  input: locationInput,
  selectedOptionText: 'criciuma santa catarina',
}
assert.deepEqual(
  { ...loc.inspectLocationState(['Localização'], target, validOptionProof) },
  { ok: true, controlFound: 1, invalid: 0, matchMode: 2, proofState: 2 },
)
// Modifying the displayed city or replacing the input invalidates the simplified proof.
locationInput.value = 'Florianópolis'
assert(!loc.locationConfirmed(['Localização'], target, validOptionProof))
locationInput.value = 'Criciúma, Paraná'
assert(!loc.locationConfirmed(['Localização'], target, validOptionProof))
locationInput.value = 'Criciúma'
assert(
  !loc.locationConfirmed(['Localização'], target, {
    ...validOptionProof,
    input: { value: 'Criciúma' },
  }),
)
locationInput.value = 'Criciúma - SC'
locationRoot.innerText = 'Insira uma localização válida.'
assert(!loc.locationConfirmed(['Localização'], target, true))
assert(!loc.locationConfirmed(['Localização'], target, validOptionProof))
locationRoot.innerText = ''
locationInput.closest = () => ({})
assert(!loc.locationConfirmed(['Localização'], target, true))
assert(!loc.locationConfirmed(['Localização'], target, validOptionProof))
locationInput.closest = () => null
locationRoot.querySelectorAll = () => [locationInput, { ...locationInput }]
assert.equal(loc.findLocationInput(['Localização']), null)

// No click on Next if the preflight fails, no repeated repair if it fails.
const advanceStart = content.indexOf('  async function advanceToGroups(')
const advanceEnd = content.indexOf('  function groupTarget(', advanceStart)
let advanceClicks = 0,
  repairCalls = 0
const nextButton = { scrollIntoView() {} }
const advanceContext = {
  marketplaceStage: () => 'form',
  actionButton: () => nextButton,
  waitForDom: async (test) => test(),
  sleep: async () => {},
  firePointerClick: () => {
    advanceClicks++
  },
}
vm.runInNewContext(
  content.slice(advanceStart, advanceEnd) + '\nthis.advance = advanceToGroups',
  advanceContext,
)
assert.equal(await advanceContext.advance(null, async () => false), false)
assert.equal(advanceClicks, 0)
assert.equal(
  await advanceContext.advance(
    async () => {
      repairCalls++
      return false
    },
    async () => true,
  ),
  false,
)
assert.equal(advanceClicks, 1)
assert.equal(repairCalls, 1)
console.log(
  '✓ Localização: cidade/UF exatas, seleção obrigatória e avanço interrompido sem repetição.',
)

// The form preflight must not turn an unexecuted callback into a false
// transmission-selector failure. It must also distinguish a local block
// from a navigation attempt, without allowing either case to publish.
const preflightStart = content.indexOf(
  '    if (automation.autoAdvance) {',
  content.indexOf('    const verifyLocation ='),
)
const preflightEnd = content.indexOf('      if (advanced && automation.fillGroups)', preflightStart)
assert(preflightStart >= 0 && preflightEnd > preflightStart)
async function inspectFailedPreflight(locationReady, controlFound, observed) {
  const resultMap = new Map([['Localização', ['Localização', locationReady]]])
  const flowIssues = []
  const diagnostics = []
  let navigationCalls = 0
  const context = {
    resultMap,
    flowIssues,
    automation: { autoAdvance: true },
    vehicle: { transmission: 'Automático' },
    findTransmissionControl: () => (controlFound ? {} : null),
    transmissionKind: () => 'automatic',
    transmissionObservation: () => observed,
    verifyLocation: () => locationReady,
    inspectActionButton: () => ({ button: {}, stateCode: 2 }),
    formValidationIssues: () => 0,
    advanceToGroups: async () => {
      navigationCalls++
      return false
    },
    repairFields: async () => {},
    trace: (code, details) => diagnostics.push({ code, ...details }),
  }
  vm.runInNewContext(
    'this.run = async () => { let advanced = false;\n' +
      content.slice(preflightStart, preflightEnd) +
      '\n} return advanced }',
    context,
  )
  const advanced = await context.run()
  return {
    advanced,
    navigationCalls,
    transmission: [...resultMap.get('Câmbio')],
    flowIssues,
    diagnostics,
  }
}
const blockedByLocation = await inspectFailedPreflight(false, true, 'automatic')
assert.equal(blockedByLocation.advanced, false)
assert.equal(blockedByLocation.navigationCalls, 0)
assert.deepEqual(blockedByLocation.transmission, ['Câmbio', true, false])
assert(blockedByLocation.flowIssues.some((issue) => issue.startsWith('Localização não confirmada')))
assert(!blockedByLocation.flowIssues.some((issue) => issue.startsWith('O Facebook não liberou')))
assert(
  blockedByLocation.diagnostics.some(
    (entry) => entry.code === 'transmission_checked' && entry.matched === 1,
  ),
)
assert(
  blockedByLocation.diagnostics.some(
    (entry) => entry.code === 'advance_button_checked' && entry.buttonState === 2,
  ),
)
const absentTransmission = await inspectFailedPreflight(false, false, '')
assert.deepEqual(absentTransmission.transmission, ['Câmbio', false, true])
assert.equal(absentTransmission.navigationCalls, 0)
const failedNavigation = await inspectFailedPreflight(true, true, 'automatic')
assert.equal(failedNavigation.advanced, false)
assert.equal(failedNavigation.navigationCalls, 1)
assert.deepEqual(failedNavigation.transmission, ['Câmbio', true, false])
assert(failedNavigation.flowIssues.some((issue) => issue.startsWith('O Facebook não liberou')))
console.log(
  '✓ Pré-validação: diagnóstico independente de câmbio e bloqueio de localização preservado.',
)

// Simulate delayed and changing autocomplete results without real clicks.
async function locationSelectionFixture(mode) {
  let clock = 0
  let written = 0
  let clicks = 0
  let clickedAt = null
  let opened = false
  let committed = false
  class FakeInput {
    constructor() {
      this.raw =
        mode === 'prepopulated_city_only'
          ? 'Criciúma'
          : mode === 'prepopulated_full'
            ? 'Criciúma, SC'
            : ''
      this.writtenValues = []
      this.validity = { valid: true }
      this.labels = [{ textContent: 'Localização' }]
      this.trackerResetTo = null
      this._valueTracker = {
        setValue: (v) => {
          this.trackerResetTo = v
        },
      }
    }
    get value() {
      return this.raw
    }
    set value(value) {
      written++
      this.writtenValues.push(value)
      this.raw = value
    }
    getAttribute(name) {
      if (name === 'aria-controls') return 'cities'
      if (name === 'aria-expanded') return String(opened)
      return null
    }
    closest() {
      return null
    }
    scrollIntoView() {}
    focus() {}
    dispatchEvent() {
      opened = true
    }
  }
  const input = new FakeInput()
  const exact = {
    innerText: 'Criciúma, Santa Catarina, Brasil',
    getAttribute: () => null,
    click() {
      clicks++
      clickedAt = clock
    },
  }
  const duplicate = { ...exact }
  const wrong = { ...exact, innerText: 'Criciúma, Paraná' }
  const list = {
    querySelectorAll() {
      if (mode === 'wrong') return [wrong]
      if (mode === 'ambiguous' || clock < 1000) return [exact, duplicate]
      return [exact, wrong]
    },
  }
  const root = { innerText: '', querySelectorAll: () => [input] }
  const update = () => {
    if (clickedAt !== null && mode !== 'unconfirmed' && clock >= clickedAt + 4000) {
      opened = false
      committed = true
      input.raw =
        mode === 'simplified_city' || mode === 'prepopulated_city_only'
          ? 'Criciúma'
          : 'Criciúma, SC'
    }
  }
  const context = {
    normalize,
    rootScope: () => root,
    visible: () => true,
    document: {
      getElementById: (id) => (id === 'cities' && opened ? list : null),
      querySelectorAll: () => (opened ? [list] : []),
    },
    HTMLInputElement: FakeInput,
    Event,
    Date: { now: () => clock },
    hasHumanChallenge: () => mode === 'challenge' && clock >= 1100,
    waitForDom: async (test, timeout) => {
      const end = clock + timeout
      while (clock <= end) {
        update()
        const result = test()
        if (result) return result
        clock += 100
      }
      return null
    },
    sleep: async (ms) => {
      clock += ms
      update()
    },
  }
  vm.runInNewContext(
    content.slice(locationStart, locationEnd) +
      '\nthis.select = selectLocation; this.target = locationTarget; this.inspect = inspectLocationState',
    context,
  )
  const proof = {}
  const targetObj = context.target('Criciúma - SC')
  const ok = await context.select(['Localização'], targetObj, proof)
  const state = { ...context.inspect(['Localização'], targetObj, ok ? proof : false) }
  return {
    ok,
    written,
    writtenValues: input.writtenValues,
    trackerResetTo: input.trackerResetTo,
    clicks,
    clickedAt,
    committed,
    proof,
    state,
  }
}
const delayedLocation = await locationSelectionFixture('delayed')
assert.equal(delayedLocation.ok, true)
assert.equal(delayedLocation.written, 1)
assert.equal(delayedLocation.clicks, 1)
assert(delayedLocation.clickedAt >= 1350)
assert.equal(delayedLocation.committed, true)
assert.equal(delayedLocation.proof.source, 'option_selected')
assert.deepEqual(delayedLocation.state, {
  ok: true,
  controlFound: 1,
  invalid: 0,
  matchMode: 1,
  proofState: 2,
})
// Production evidence: Facebook displays only "Criciúma" after selecting "Criciúma, Santa Catarina".
const simplifiedLocation = await locationSelectionFixture('simplified_city')
assert.equal(simplifiedLocation.ok, true)
assert.equal(simplifiedLocation.written, 1)
assert.equal(simplifiedLocation.clicks, 1)
assert.equal(simplifiedLocation.committed, true)
assert.equal(simplifiedLocation.proof.source, 'option_selected')
assert.deepEqual(simplifiedLocation.state, {
  ok: true,
  controlFound: 1,
  invalid: 0,
  matchMode: 2,
  proofState: 2,
})
// Pre-populated city-only ("Criciúma") MUST NOT be blindly accepted; it proves city+state via autocomplete.
const prepopCityOnly = await locationSelectionFixture('prepopulated_city_only')
assert.equal(prepopCityOnly.ok, true)
assert.equal(prepopCityOnly.written, 1)
assert.deepEqual(prepopCityOnly.writtenValues, ['Criciúma, SC'])
assert.equal(prepopCityOnly.trackerResetTo, '')
assert.equal(prepopCityOnly.clicks, 1)
assert.equal(prepopCityOnly.proof.source, 'option_selected')
assert.deepEqual(prepopCityOnly.state, {
  ok: true,
  controlFound: 1,
  invalid: 0,
  matchMode: 2,
  proofState: 2,
})
// Pre-populated full city+state ("Criciúma, SC") IS preserved without retyping.
const prepopFull = await locationSelectionFixture('prepopulated_full')
assert.equal(prepopFull.ok, true)
assert.equal(prepopFull.written, 0)
assert.equal(prepopFull.clicks, 0)
assert.equal(prepopFull.proof.source, 'prepopulated_full')
assert.deepEqual(prepopFull.state, {
  ok: true,
  controlFound: 1,
  invalid: 0,
  matchMode: 3,
  proofState: 1,
})
for (const mode of ['ambiguous', 'wrong', 'challenge']) {
  const result = await locationSelectionFixture(mode)
  assert.equal(result.ok, false, mode)
  assert.equal(result.written, 1, mode)
  assert.equal(result.clicks, 0, mode)
  assert.equal(result.state.ok, false, mode)
}
const missingAcknowledgement = await locationSelectionFixture('unconfirmed')
assert.equal(missingAcknowledgement.ok, false)
assert.equal(missingAcknowledgement.written, 1)
assert.equal(missingAcknowledgement.clicks, 1)
assert.equal(missingAcknowledgement.state.ok, false)

// Native validation errors ("Insira uma localização válida", aria-errormessage, :invalid, data-invalid)
// MUST NEVER treat "Criciúma, SC" as valid even when text matches city+state.
{
  const errNode = {
    innerText: 'Insira uma localização válida',
    textContent: 'Insira uma localização válida',
    getAttribute: (k) => (k === 'role' ? 'alert' : null),
  }
  const invalidLocInput = {
    value: 'Criciúma, SC',
    validity: { valid: true },
    getAttribute: (name) => (name === 'aria-errormessage' ? 'loc-err-msg' : null),
    closest: () => null,
    labels: [{ textContent: 'Localização' }],
    matches: () => false,
  }
  const invalidRoot = { innerText: '', querySelectorAll: () => [invalidLocInput] }
  const invalidCtx = {
    normalize,
    rootScope: () => invalidRoot,
    visible: () => true,
    document: {
      getElementById: (id) => (id === 'loc-err-msg' ? errNode : null),
      querySelectorAll: () => [],
    },
  }
  vm.runInNewContext(
    content.slice(locationStart, locationEnd) +
      '\nthis.api = { locationTarget, locationInvalid, inspectLocationState, locationQueryCandidates }',
    invalidCtx,
  )
  const t = invalidCtx.api.locationTarget('Criciúma - SC')
  assert.equal(invalidCtx.api.locationInvalid(invalidLocInput), true)
  const state = { ...invalidCtx.api.inspectLocationState(['Localização'], t, true) }
  assert.equal(state.ok, false)
  assert.equal(state.invalid, 1)
  // :invalid native pseudo-class must also reject "Criciúma, SC"
  invalidLocInput.getAttribute = () => null
  invalidLocInput.matches = (sel) => sel === ':invalid'
  assert.equal(invalidCtx.api.locationInvalid(invalidLocInput), true)
  invalidLocInput.matches = () => false
  assert.equal(invalidCtx.api.locationInvalid(invalidLocInput), false)
  // Query candidates offer unambiguous fallback sequence when prepopulated with city only vs empty
  assert.deepEqual(
    [...invalidCtx.api.locationQueryCandidates(t, 'Criciúma')],
    ['Criciúma, SC', 'Criciúma', 'Criciúma, Santa Catarina'],
  )
  assert.deepEqual(
    [...invalidCtx.api.locationQueryCandidates(t, '')],
    ['Criciúma', 'Criciúma, Santa Catarina', 'Criciúma, SC'],
  )
}

// Alphanumeric vehicle models must NOT falsely match partial text or unrelated digits; numeric km/price MUST match formatted strings; custom combobox Ano MUST NOT duplicate innerText+textContent digits.
{
  const fuzzyStart = content.indexOf('  const fuzzyMatch =')
  const fuzzyEnd = content.indexOf('  const aliases =', fuzzyStart)
  const matchStart = content.indexOf('  function isNumericExpectation(')
  const matchEnd = content.indexOf('  async function confirmField(', matchStart)
  assert(fuzzyStart >= 0 && fuzzyEnd > fuzzyStart)
  assert(matchStart >= 0 && matchEnd > matchStart)
  const matchCtx = {
    normalize,
    valuesFor: (v) => [String(v)],
  }
  vm.runInNewContext(
    content.slice(fuzzyStart, fuzzyEnd) +
      '\n' +
      content.slice(matchStart, matchEnd) +
      '\nthis.valueMatches = valueMatches; this.controlMatchesValue = controlMatchesValue',
    matchCtx,
  )
  assert.equal(matchCtx.valueMatches('45.000', 45000), true)
  assert.equal(matchCtx.valueMatches('45,000 km', '45000'), true)
  assert.equal(matchCtx.valueMatches('R$ 85.900', 85900), true)
  assert.equal(matchCtx.valueMatches('0', 0), true)
  assert.equal(matchCtx.valueMatches('2010', 'HB20 1.0 Sense'), false)
  assert.equal(matchCtx.valueMatches('200', 'T-Cross 200 TSI'), false)
  assert.equal(matchCtx.valueMatches('T', 'Toyota'), false)
  assert.equal(matchCtx.valueMatches('Vol', 'Volkswagen'), false)
  assert.equal(matchCtx.valueMatches('HB20 1.0 Sense', 'HB20 1.0 Sense'), true)
  assert.equal(matchCtx.valueMatches('T-Cross 200 TSI', 'T-Cross 200 TSI'), true)
  // Real Comet <div role="combobox"> with both innerText and textContent containing "Ano 2024"
  const yearCombo = {
    tagName: 'DIV',
    innerText: 'Ano\n2024',
    textContent: 'Ano2024',
    getAttribute: (k) => (k === 'data-value' ? '2024' : null),
  }
  assert.equal(matchCtx.controlMatchesValue(yearCombo, '2024'), true)
  assert.equal(matchCtx.controlMatchesValue(yearCombo, '2023'), false)
  const yearComboOpaqueAttr = {
    tagName: 'DIV',
    innerText: 'Ano\n2024',
    textContent: 'Ano2024',
    getAttribute: (k) => (k === 'data-value' ? 'fb_id_99' : null),
  }
  assert.equal(matchCtx.controlMatchesValue(yearComboOpaqueAttr, '2024'), true)
}

console.log(
  '✓ Localização: opção estável, exibição simplificada com evidência, validação nativa, fallback de consulta e segurança.',
)
