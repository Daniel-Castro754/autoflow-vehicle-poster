import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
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

function hexHue(hex) {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const delta = max - min
  if (delta === 0) return 0
  let hue
  if (max === r) hue = ((g - b) / delta) % 6
  else if (max === g) hue = (b - r) / delta + 2
  else hue = (r - g) / delta + 4
  hue = Math.round(hue * 60)
  return hue < 0 ? hue + 360 : hue
}

// 1. Verify exact 10 official themes + synchronization with src/ui/themes.css
const { drifted, tokens } = await syncTokens({ checkOnly: true })
assert.deepEqual(drifted, [], `Generated theme CSS out of sync: ${drifted.join(', ')}`)

const expectedIds = [
  'autoflow-original',
  'tokyo-night',
  'nord',
  'dracula',
  'catppuccin-mocha',
  'gruvbox-dark',
  'ruby-racing',
  'orange-ignite',
  'hot-pink',
  'rose-pine-dawn',
]
assert.equal(tokens.themes.length, 10, 'Catalog must contain exactly 10 official themes')
assert.deepEqual(
  tokens.themes.map((t) => t.id),
  expectedIds,
  'Official theme IDs must match the 10-theme specification',
)
assert.equal(
  tokens.meta.defaultTheme,
  'autoflow-original',
  'Default theme must be AutoFlow Original',
)

// 2. Verify complementary semantic tokens & WCAG AA (>= 4.5:1) across ALL 10 themes + light fallback
const requiredScalarKeys = [
  'bg',
  'surface',
  'elevated',
  'surfaceMuted',
  'border',
  'borderStrong',
  'text',
  'muted',
  'textDisabled',
  'primary',
  'primaryHover',
  'primaryActive',
  'primaryText',
  'accentText',
  'accentMuted',
  'accentBorder',
  'link',
  'linkHover',
  'focus',
  'selectionBg',
  'selectionFg',
  'success',
  'info',
  'warning',
  'danger',
  'inputBg',
  'inputBorder',
  'inputDisabledBg',
  'tooltipBg',
  'tooltipFg',
  'menuBg',
  'scrollbarThumb',
  'scrollbarTrack',
  'overlayBg',
  'shadow',
  'chart1',
  'chart2',
  'chart3',
  'chart4',
  'skeletonBg',
  'skeletonShimmer',
]

const requiredSidebarKeys = [
  'bg',
  'surface',
  'border',
  'text',
  'muted',
  'hoverBg',
  'activeBg',
  'activeText',
  'accent',
  'accentText',
]

const allPalettes = [
  ...tokens.themes.map((t) => ({ id: t.id, mode: t.mode, palette: t.tokens })),
  { id: 'autoflow-light', mode: 'light', palette: tokens.color.light },
]

for (const { id, palette } of allPalettes) {
  for (const key of requiredScalarKeys) {
    assert.ok(
      typeof palette[key] === 'string' && palette[key].length > 0,
      `Theme "${id}" missing required token "${key}"`,
    )
  }
  for (const key of requiredSidebarKeys) {
    assert.ok(
      typeof palette.sidebar?.[key] === 'string' && palette.sidebar[key].length > 0,
      `Theme "${id}" missing required sidebar token "${key}"`,
    )
  }

  const aaPairs = [
    ['text on bg', palette.text, palette.bg],
    ['text on surface', palette.text, palette.surface],
    ['text on elevated', palette.text, palette.elevated],
    ['muted on bg', palette.muted, palette.bg],
    ['muted on surface', palette.muted, palette.surface],
    ['muted on elevated', palette.muted, palette.elevated],
    ['primaryText on primary', palette.primaryText, palette.primary],
    ['primaryText on primaryHover', palette.primaryText, palette.primaryHover],
    ['primaryText on primaryActive', palette.primaryText, palette.primaryActive],
    ['accentText on bg', palette.accentText, palette.bg],
    ['accentText on surface', palette.accentText, palette.surface],
    ['accentText on elevated', palette.accentText, palette.elevated],
    ['accentText on surfaceMuted', palette.accentText, palette.surfaceMuted],
    ['accentText on accentMuted', palette.accentText, palette.accentMuted],
    ['link on bg', palette.link, palette.bg],
    ['link on surface', palette.link, palette.surface],
    ['link on elevated', palette.link, palette.elevated],
    ['link on surfaceMuted', palette.link, palette.surfaceMuted],
    ['linkHover on surface', palette.linkHover, palette.surface],
    ['selectionFg on selectionBg', palette.selectionFg, palette.selectionBg],
    ['tooltipFg on tooltipBg', palette.tooltipFg, palette.tooltipBg],
    ['sidebar text on sidebar bg', palette.sidebar.text, palette.sidebar.bg],
    ['sidebar activeText on activeBg', palette.sidebar.activeText, palette.sidebar.activeBg],
    ['sidebar accentText on sidebar accent', palette.sidebar.accentText, palette.sidebar.accent],
  ]

  for (const [label, fg, bg] of aaPairs) {
    const ratio = contrastRatio(fg, bg)
    assert.ok(
      ratio >= 4.5,
      `WCAG AA failure (${id} · ${label}): ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
    )
  }

  // Non-text UI component contrast (>= 3.0:1): focus outline & chart series
  const focusRatio = contrastRatio(palette.focus, palette.surface)
  assert.ok(
    focusRatio >= 3.0,
    `WCAG AA focus ring contrast failure (${id}): ${palette.focus} on ${palette.surface} = ${focusRatio.toFixed(2)}:1`,
  )
  for (const chartKey of ['chart1', 'chart2', 'chart3', 'chart4']) {
    for (const [surfLabel, surfHex] of [
      ['surface', palette.surface],
      ['surfaceMuted', palette.surfaceMuted],
    ]) {
      const cRatio = contrastRatio(palette[chartKey], surfHex)
      assert.ok(
        cRatio >= 3.0,
        `WCAG AA chart contrast failure (${id} · ${chartKey} on ${surfLabel}): ${palette[chartKey]} on ${surfHex} = ${cRatio.toFixed(2)}:1`,
      )
    }
  }

  for (const kind of ['ok', 'info', 'warn', 'danger', 'neutral']) {
    const badge = palette.badges?.[kind]
    assert.ok(badge?.bg && badge?.border && badge?.fg, `Theme "${id}" missing badge "${kind}"`)
    const ratio = contrastRatio(badge.fg, badge.bg)
    assert.ok(
      ratio >= 4.5,
      `WCAG AA badge failure (${id} · ${kind}): ${badge.fg} on ${badge.bg} = ${ratio.toFixed(2)}:1`,
    )
    for (const [surfLabel, surfHex] of [
      ['bg', palette.bg],
      ['surface', palette.surface],
      ['elevated', palette.elevated],
      ['surfaceMuted', palette.surfaceMuted],
    ]) {
      const surfRatio = contrastRatio(badge.fg, surfHex)
      assert.ok(
        surfRatio >= 4.5,
        `WCAG AA semantic fg on ${surfLabel} failure (${id} · ${kind}): ${badge.fg} on ${surfHex} = ${surfRatio.toFixed(2)}:1`,
      )
    }
  }
}
console.log(
  '✓ 10 temas oficiais + modo claro: 35+ tokens complementares e 100% WCAG AA (>= 4.5:1) aprovados.',
)

// 3. Semantic green differentiation for warm/vibrant themes (Ruby Racing, Orange Ignite, Hot Pink)
for (const id of ['ruby-racing', 'orange-ignite', 'hot-pink']) {
  const entry = tokens.themes.find((t) => t.id === id)
  assert.ok(entry, `Missing vibrant theme: ${id}`)
  const successHue = hexHue(entry.tokens.success)
  const okFgHue = hexHue(entry.tokens.badges.ok.fg)
  assert.ok(
    successHue >= 120 && successHue <= 175,
    `Theme "${id}" success (${entry.tokens.success}, hue=${successHue}) must stay unmistakably green`,
  )
  assert.ok(
    okFgHue >= 120 && okFgHue <= 175,
    `Theme "${id}" ok badge fg (${entry.tokens.badges.ok.fg}, hue=${okFgHue}) must stay green`,
  )
  assert.notEqual(
    entry.tokens.primary.toLowerCase(),
    entry.tokens.success.toLowerCase(),
    `Theme "${id}" primary must stay distinct from semantic success`,
  )
}
console.log(
  '✓ Separação semântica: Ruby Racing, Orange Ignite e Hot Pink mantêm verde exclusivo para sucesso.',
)

// 4. Verify themes.css declarations, zero-FOUC boot script, ThemeProvider, and ThemeSelector wiring
const themesCss = await readFile(new URL('../src/ui/themes.css', import.meta.url), 'utf8')
for (const id of [...expectedIds, 'autoflow-light']) {
  assert.ok(
    themesCss.includes(`:root[data-theme='${id}']`),
    `src/ui/themes.css missing selector for ${id}`,
  )
}

const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8')
assert.ok(indexHtml.includes('autoflow_theme_id'), 'index.html missing zero-FOUC theme boot script')
assert.ok(
  !indexHtml.includes('fonts.googleapis.com') && !indexHtml.includes('fonts.gstatic.com'),
  'index.html must not depend on external Google Fonts; use local @fontsource/inter',
)
assert.ok(
  indexHtml.includes('data-theme="autoflow-original"') &&
    indexHtml.includes('root.dataset.theme ='),
  'index.html must apply data-theme before first paint',
)
for (const id of expectedIds) {
  assert.ok(indexHtml.includes(id), `index.html zero-FOUC allowlist missing theme "${id}"`)
}

const mainTsx = await readFile(new URL('../src/main.tsx', import.meta.url), 'utf8')
assert.ok(
  mainTsx.includes('@fontsource/inter/latin-400.css'),
  'src/main.tsx must bundle local Inter font',
)
assert.ok(mainTsx.includes('<ThemeProvider>'), 'src/main.tsx must wrap App with ThemeProvider')
assert.ok(mainTsx.includes("import './ui/themes.css'"), 'src/main.tsx must import ./ui/themes.css')

const viewsTsx = await readFile(new URL('../src/Views.tsx', import.meta.url), 'utf8')
assert.ok(
  viewsTsx.includes('<ThemeSelector'),
  'SettingsView must render ThemeSelector inside Configurações > Aparência',
)

const themesTs = await readFile(new URL('../src/ui/themes.ts', import.meta.url), 'utf8')
assert.ok(
  themesTs.includes('resolveStoredTheme') && themesTs.includes('DEFAULT_THEME_ID'),
  'src/ui/themes.ts must expose safe fallback resolver resolveStoredTheme',
)

// 5. Verify no decorative gradients in Login or complementary CSS
const compCss = await readFile(new URL('../src/ui/complementary.css', import.meta.url), 'utf8')
assert.ok(
  !compCss.includes('linear-gradient(') && !compCss.includes('radial-gradient('),
  'src/ui/complementary.css must not use decorative gradients',
)
console.log(
  '✓ Runtime & governança: zero-FOUC, ThemeProvider, ThemeSelector, fallback seguro e zero gradientes validados.',
)
