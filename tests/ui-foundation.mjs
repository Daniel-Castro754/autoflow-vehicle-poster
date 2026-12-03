import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  NAV_GROUPS,
  canAccessPage,
  groupTitleForPage,
  resolveNavigationTarget,
} from '../src/navigation.ts'

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')

const styles = read('src/styles.css')
const designSystem = read('src/design-system.css')
const primitivesCss = read('src/ui/primitives.css')
const primitivesTsx = read('src/ui/index.tsx')
const formatTs = read('src/ui/format.ts')
const app = read('src/App.tsx')
const views = read('src/Views.tsx')
const main = read('src/main.tsx')
const commandPalette = read('src/ui/CommandPalette.tsx')

// 1. Global header rules must be strictly scoped to the top app shell bar, never matching inner page <header> tags.
assert(!/^header\s*\{/m.test(styles), 'Unscoped header { selector in styles.css leaks fixed height')
assert(
  !/^\.theme-dark\s+header\s*\{/m.test(styles),
  'Unscoped .theme-dark header { selector in styles.css leaks styling',
)
assert(styles.includes('.app-shell > main > header {'))
assert(designSystem.includes('.app-shell > main > header'))
assert(primitivesCss.includes('.app-shell > main > header'))
console.log('✓ Global header rules strictly scoped to topbar')

// 2. Shared UI primitives & import ordering.
for (const symbol of [
  'export function PageHeader',
  'export function KpiGrid',
  'export function KpiCard',
  'export function SectionCard',
  'export function CollapsibleSection',
  'export function StatusBadge',
  'export function EmptyState',
  'export function ProgressBar',
  'export function DataTableWrap',
]) {
  assert(primitivesTsx.includes(symbol), `Missing shared primitive: ${symbol}`)
}
assert(
  formatTs.includes('export function formatSyncClock'),
  'Missing shared helper formatSyncClock',
)
assert(
  main.indexOf("import './ui/primitives.css'") > main.indexOf("import './final-polish.css'"),
  'primitives.css must load after final-polish.css',
)

// 3. Design System 1.0 navigation hierarchy (Principal / Automação / Gestão), integrated tabs & legacy aliases.
assert.deepEqual(
  NAV_GROUPS.map((g) => g.title),
  ['Principal', 'Automação', 'Gestão'],
)
assert.deepEqual(
  NAV_GROUPS.flatMap((g) => g.items.map((item) => item.label)),
  [
    'Visão geral',
    'Veículos',
    'Publicações',
    'Grupos',
    'Central de automação',
    'Saúde do sistema',
    'Relatórios',
    'Configurações',
  ],
)
assert.deepEqual(resolveNavigationTarget('Central de Campanhas', 'admin'), {
  page: 'Publicações',
  publicationsTab: 'campaigns',
})
assert.deepEqual(resolveNavigationTarget('Equipe e contas', 'seller'), {
  page: 'Configurações',
  settingsArea: 'team',
})
assert.deepEqual(resolveNavigationTarget('Central de Grupos', 'seller'), { page: 'Grupos' })
assert.deepEqual(resolveNavigationTarget('Central de IA', 'seller'), {
  page: 'Central de automação',
})
assert.deepEqual(resolveNavigationTarget('Saúde e autonomia', 'admin'), {
  page: 'Saúde do sistema',
})
assert.deepEqual(
  resolveNavigationTarget('Saúde e autonomia', 'seller'),
  { page: 'Visão geral' },
  'Non-admin users must not reach Saúde do sistema via legacy alias',
)
assert.equal(canAccessPage('Saúde do sistema', 'admin'), true)
assert.equal(canAccessPage('Saúde do sistema', 'seller'), false)
assert.equal(groupTitleForPage('Central de Campanhas'), 'Principal')
assert.equal(groupTitleForPage('Equipe e contas'), 'Gestão')

for (const fragment of [
  'NAV_GROUPS',
  'canAccessPage(label, currentUser?.role)',
  'sidebar-collapsed',
  'autoflow_sidebar_collapsed',
  'data-tooltip={label}',
  'Recolher menu lateral',
  'Expandir menu lateral',
  'sync-pill--',
  'API indisponível',
  'Menu da conta',
  'Alertas críticos',
  'Avisos operacionais',
  'Boolean(account.automationPaused) && canManage',
  '<CommandPalette',
  'af-cmd-trigger',
]) {
  assert(app.includes(fragment), `App shell missing DS 1.0 feature: ${fragment}`)
}
assert(
  views.includes("selectPubTab('campaigns')"),
  'Central de Campanhas must be a tab of Publicações',
)
assert(views.includes('Equipe e contas'), 'Equipe e contas must be integrated inside Configurações')
assert(commandPalette.includes('role="dialog"'), 'CommandPalette must be an accessible dialog')
assert(!app.includes('Sincronizado agora'), 'Must not show hardcoded static sync claim')
assert(
  !app.includes('{account.automationPaused && canManage'),
  'Numeric automationPaused must be boolean-coerced to avoid stray 0 rendering',
)
console.log(
  '✓ Global shell: DS 1.0 3-group navigation, legacy aliases, integrated tabs, CommandPalette, real API status',
)

// 4. Automated WCAG AA contrast check (>= 4.5:1) for all shared semantic light & dark tokens.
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
function extractTokens(block) {
  const map = {}
  for (const match of block.matchAll(/(--af-[a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    map[match[1]] = match[2]
  }
  return map
}
const [lightBlock, darkBlock = ''] = primitivesCss.split('.theme-dark {')
for (const [themeName, tokens] of [
  ['light', extractTokens(lightBlock)],
  ['dark', extractTokens(darkBlock)],
]) {
  for (const kind of ['ok', 'info', 'warn', 'danger', 'neutral']) {
    const bg = tokens[`--af-${kind}-bg`]
    const fg = tokens[`--af-${kind}-fg`]
    assert(bg && fg, `Missing semantic token pair ${themeName}/${kind}`)
    const ratio = contrastRatio(bg, fg)
    assert(
      ratio >= 4.5,
      `WCAG AA failure in ${themeName}/${kind}: ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
    )
  }
}
console.log('✓ UI 2.0 foundation: all light & dark semantic palettes pass WCAG AA (>= 4.5:1)')
