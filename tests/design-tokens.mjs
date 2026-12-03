import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { syncTokens } from '../scripts/generate-tokens.mjs'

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

function px(value) {
  const match = /^(\d+(?:\.\d+)?)px$/.exec(String(value).trim())
  assert.ok(match, `Expected pixel measurement, got: ${value}`)
  return Number(match[1])
}

// 1. Single source of truth synchronization check (zero drift across JSON and generated CSS)
const { drifted, tokens } = await syncTokens({ checkOnly: true })
assert.deepEqual(
  drifted,
  [],
  `Design tokens out of sync with design-system/tokens.json: ${drifted.join(', ')}`,
)
console.log('✓ Tokens: fonte única design-system/tokens.json sincronizada com todo o CSS gerado.')

// 2. Verify exact Design System 1.0 dark palette, typography, spacing, and layout dimensions
const dark = tokens.color.dark
assert.equal(dark.bg.toUpperCase(), '#0B1117')
assert.equal(dark.surface.toUpperCase(), '#121C24')
assert.equal(dark.elevated.toUpperCase(), '#1A2832')
assert.equal(dark.border.toUpperCase(), '#293740')
assert.equal(dark.primary.toUpperCase(), '#10C98B')
assert.equal(dark.info.toUpperCase(), '#3B82F6')
assert.equal(dark.warning.toUpperCase(), '#F5B942')
assert.equal(dark.danger.toUpperCase(), '#EF626C')

assert.ok(tokens.typography.fontSans.includes('Inter'), 'Primary font must be Inter with fallbacks')
assert.deepEqual(
  Object.values(tokens.spacing).map(px),
  [4, 8, 12, 16, 24, 32],
  'Spacing scale must strictly be 4, 8, 12, 16, 24, 32 px',
)
const sidebarW = px(tokens.layout.sidebarWidth)
assert.ok(sidebarW >= 200 && sidebarW <= 220, `Sidebar width ${sidebarW}px must be 200-220px`)
const topbarH = px(tokens.layout.topbarHeight)
assert.ok(topbarH >= 48 && topbarH <= 56, `Header height ${topbarH}px must be 48-56px`)
const btnH = px(tokens.layout.buttonHeight)
const btnHSm = px(tokens.layout.buttonHeightSm)
assert.ok(btnH >= 32 && btnH <= 36, `Button height ${btnH}px must be 32-36px`)
assert.ok(btnHSm >= 32 && btnHSm <= 36, `Compact button height ${btnHSm}px must be 32-36px`)
const rowH = px(tokens.layout.tableRowHeight)
assert.ok(rowH >= 40 && rowH <= 48, `Table row height ${rowH}px must be 40-48px`)
assert.ok(px(tokens.typography.scale.bodySm) >= 13 && px(tokens.typography.scale.base) <= 14)
assert.ok(px(tokens.typography.scale.title) >= 24 && px(tokens.typography.scale.titleLg) <= 28)
console.log(
  '✓ Especificação 1.0: paleta escura, Inter, espaçamentos e métricas estruturais válidas.',
)

// 3. Automated WCAG AA contrast validation (>= 4.5:1) for light and dark palettes
for (const [themeName, palette] of [
  ['dark', tokens.color.dark],
  ['light', tokens.color.light],
]) {
  const corePairs = [
    ['text on bg', palette.text, palette.bg],
    ['text on surface', palette.text, palette.surface],
    ['text on elevated', palette.text, palette.elevated],
    ['muted on bg', palette.muted, palette.bg],
    ['muted on surface', palette.muted, palette.surface],
    ['primaryText on primary', palette.primaryText, palette.primary],
    ['primaryText on primaryHover', palette.primaryText, palette.primaryHover],
    ['sidebar text on sidebar bg', palette.sidebar.text, palette.sidebar.bg],
    ['sidebar activeText on activeBg', palette.sidebar.activeText, palette.sidebar.activeBg],
  ]
  for (const [label, fg, bg] of corePairs) {
    const ratio = contrastRatio(fg, bg)
    assert.ok(
      ratio >= 4.5,
      `WCAG AA contrast failure (${themeName} · ${label}): ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
    )
  }
  for (const [kind, badge] of Object.entries(palette.badges)) {
    const ratio = contrastRatio(badge.fg, badge.bg)
    assert.ok(
      ratio >= 4.5,
      `WCAG AA badge failure (${themeName} · ${kind}): ${badge.fg} on ${badge.bg} = ${ratio.toFixed(2)}:1`,
    )
  }
}
console.log(
  '✓ Contraste WCAG AA: 100% dos pares claro/escuro de superfície, botões e badges >= 4.5:1.',
)

// 4. Permanent Design System documentation and AGENTS.md governance checks
const requiredDocs = [
  'AGENTS.md',
  'DESIGN.md',
  'design-system/MASTER.md',
  'design-system/THEMES.md',
  'design-system/tokens.json',
  'design-system/COMPONENTS.md',
  'design-system/LAYOUT.md',
  'design-system/UX-RULES.md',
  'design-system/CHECKLIST.md',
  'design-system/pages/overview.md',
  'design-system/pages/vehicles.md',
  'design-system/pages/publications.md',
  'design-system/pages/groups.md',
  'design-system/pages/automation-center.md',
  'design-system/pages/system-health.md',
  'design-system/pages/reports.md',
  'design-system/pages/settings.md',
  'design-system/references/AUDIT.md',
  'design-system/references/EXTERNAL_TOOLS.md',
]
for (const docPath of requiredDocs) {
  await access(new URL('../' + docPath, import.meta.url))
}

const agentsMd = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
assert.ok(agentsMd.includes('DESIGN.md'), 'AGENTS.md must reference DESIGN.md')
assert.ok(
  agentsMd.includes('design-system/tokens.json'),
  'AGENTS.md must enforce tokens.json single source of truth',
)
assert.ok(
  agentsMd.includes('design-system/MASTER.md'),
  'AGENTS.md must require reading design-system/MASTER.md',
)
assert.ok(
  agentsMd.includes('design-system/CHECKLIST.md'),
  'AGENTS.md must require design-system/CHECKLIST.md',
)
console.log(
  '✓ Documentação permanente: AGENTS.md, DESIGN.md e toda a árvore design-system/ íntegros.',
)
