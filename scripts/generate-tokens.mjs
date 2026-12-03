import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tokensPath = path.join(rootDir, 'design-system', 'tokens.json')
const generatedPath = path.join(rootDir, 'src', 'tokens.generated.css')
const designSystemPath = path.join(rootDir, 'src', 'design-system.css')
const primitivesPath = path.join(rootDir, 'src', 'ui', 'primitives.css')

const MARKER_START =
  '/* @generated-tokens:start — Fonte única: design-system/tokens.json (npm run tokens:build) */'
const MARKER_END = '/* @generated-tokens:end */'

const cssHex = (value) =>
  typeof value === 'string' && value.startsWith('#') ? value.toLowerCase() : value

function buildCoreVariables(tokens) {
  const { light, dark } = tokens.color
  const { typography, spacing, radius, layout, motion } = tokens
  return `${MARKER_START}
:root {
  --af-font-sans: ${typography.fontSans};
  --af-font-mono: ${typography.fontMono};

  --af-bg: ${cssHex(light.bg)};
  --af-surface: ${cssHex(light.surface)};
  --af-surface-raised: ${cssHex(light.elevated)};
  --af-surface-muted: ${cssHex(light.surfaceMuted)};
  --af-border: ${cssHex(light.border)};
  --af-border-strong: ${cssHex(light.borderStrong)};
  --af-text: ${cssHex(light.text)};
  --af-muted: ${cssHex(light.muted)};
  --af-primary: ${cssHex(light.primary)};
  --af-primary-hover: ${cssHex(light.primaryHover)};
  --af-primary-text: ${cssHex(light.primaryText)};
  --af-focus: ${cssHex(light.focus)};
  --af-success: ${cssHex(light.success)};
  --af-info: ${cssHex(light.info)};
  --af-warning: ${cssHex(light.warning)};
  --af-danger: ${cssHex(light.danger)};
  --af-shadow: ${light.shadow};

  --af-sidebar-bg: ${cssHex(light.sidebar.bg)};
  --af-sidebar-surface: ${cssHex(light.sidebar.surface)};
  --af-sidebar-border: ${cssHex(light.sidebar.border)};
  --af-sidebar-text: ${cssHex(light.sidebar.text)};
  --af-sidebar-muted: ${cssHex(light.sidebar.muted)};
  --af-sidebar-hover: ${cssHex(light.sidebar.hoverBg)};
  --af-sidebar-active-bg: ${cssHex(light.sidebar.activeBg)};
  --af-sidebar-active-text: ${cssHex(light.sidebar.activeText)};
  --af-sidebar-accent: ${cssHex(light.sidebar.accent)};

  --af-space-1: ${spacing['1']};
  --af-space-2: ${spacing['2']};
  --af-space-3: ${spacing['3']};
  --af-space-4: ${spacing['4']};
  --af-space-5: ${spacing['4']};
  --af-space-6: ${spacing['6']};
  --af-space-8: ${spacing['8']};

  --af-text-xs: ${typography.scale.xs};
  --af-text-sm: ${typography.scale.sm};
  --af-text-body-sm: ${typography.scale.bodySm};
  --af-text-base: ${typography.scale.base};
  --af-text-md: ${typography.scale.md};
  --af-text-lg: ${typography.scale.lg};
  --af-text-xl: ${typography.scale.title};
  --af-text-title: ${typography.scale.title};
  --af-text-title-lg: ${typography.scale.titleLg};

  --af-radius-xs: ${radius.xs};
  --af-radius-sm: ${radius.sm};
  --af-radius: ${radius.md};
  --af-radius-lg: ${radius.lg};
  --af-radius-pill: ${radius.pill};

  --af-sidebar-w: ${layout.sidebarWidth};
  --af-sidebar-collapsed-w: ${layout.sidebarCollapsedWidth};
  --af-topbar-h: ${layout.topbarHeight};
  --af-control-h: ${layout.buttonHeight};
  --af-control-h-sm: ${layout.buttonHeightSm};
  --af-table-row-h: ${layout.tableRowHeight};
  --af-card-pad: ${layout.cardPadding};
  --af-content-max-w: ${layout.contentMaxWidth};

  --af-motion-fast: ${motion.fast};
  --af-motion-normal: ${motion.normal};

  --surface: var(--af-surface);
  --border: var(--af-border);
  --text-muted: var(--af-muted);
}

.theme-dark {
  --af-bg: ${cssHex(dark.bg)};
  --af-surface: ${cssHex(dark.surface)};
  --af-surface-raised: ${cssHex(dark.elevated)};
  --af-surface-muted: ${cssHex(dark.surfaceMuted)};
  --af-border: ${cssHex(dark.border)};
  --af-border-strong: ${cssHex(dark.borderStrong)};
  --af-text: ${cssHex(dark.text)};
  --af-muted: ${cssHex(dark.muted)};
  --af-primary: ${cssHex(dark.primary)};
  --af-primary-hover: ${cssHex(dark.primaryHover)};
  --af-primary-text: ${cssHex(dark.primaryText)};
  --af-focus: ${cssHex(dark.focus)};
  --af-success: ${cssHex(dark.success)};
  --af-info: ${cssHex(dark.info)};
  --af-warning: ${cssHex(dark.warning)};
  --af-danger: ${cssHex(dark.danger)};
  --af-shadow: ${dark.shadow};

  --af-sidebar-bg: ${cssHex(dark.sidebar.bg)};
  --af-sidebar-surface: ${cssHex(dark.sidebar.surface)};
  --af-sidebar-border: ${cssHex(dark.sidebar.border)};
  --af-sidebar-text: ${cssHex(dark.sidebar.text)};
  --af-sidebar-muted: ${cssHex(dark.sidebar.muted)};
  --af-sidebar-hover: ${cssHex(dark.sidebar.hoverBg)};
  --af-sidebar-active-bg: ${cssHex(dark.sidebar.activeBg)};
  --af-sidebar-active-text: ${cssHex(dark.sidebar.activeText)};
  --af-sidebar-accent: ${cssHex(dark.sidebar.accent)};
}
${MARKER_END}`
}

function buildBadgeVariables(tokens) {
  const { light, dark } = tokens.color
  const fmt = (badges) =>
    Object.entries(badges)
      .map(
        ([kind, pair]) =>
          `  --af-${kind}-bg: ${cssHex(pair.bg)};\n  --af-${kind}-border: ${cssHex(pair.border)};\n  --af-${kind}-fg: ${cssHex(pair.fg)};`,
      )
      .join('\n\n')
  return `${MARKER_START}
:root {
${fmt(light.badges)}
}

.theme-dark {
${fmt(dark.badges)}
}
${MARKER_END}`
}

function buildStandaloneCss(tokens) {
  return `/* AutoFlow Design System ${tokens.meta.version} — Tokens gerados automaticamente.
 * NÃO EDITAR MANUALMENTE: altere design-system/tokens.json e execute "npm run tokens:build".
 */
${buildCoreVariables(tokens)}

${buildBadgeVariables(tokens)}
`
}

function replaceBlock(source, replacement, fallbackRegex, fileLabel) {
  const startIdx = source.indexOf(MARKER_START)
  const endIdx = source.indexOf(MARKER_END)
  if (startIdx >= 0 && endIdx > startIdx) {
    return source.slice(0, startIdx) + replacement + source.slice(endIdx + MARKER_END.length)
  }
  if (fallbackRegex && fallbackRegex.test(source)) {
    return source.replace(fallbackRegex, replacement)
  }
  throw new Error(`Unable to locate generated token block in ${fileLabel}`)
}

export async function syncTokens({ checkOnly = false } = {}) {
  const tokens = JSON.parse(await readFile(tokensPath, 'utf8'))
  const expectedGenerated = buildStandaloneCss(tokens)

  const dsRaw = await readFile(designSystemPath, 'utf8')
  const expectedDs = replaceBlock(
    dsRaw,
    buildCoreVariables(tokens),
    /:root\s*\{[\s\S]*?\n\}\s*\n+\.theme-dark\s*\{[\s\S]*?\n\}/,
    'src/design-system.css',
  )

  const primRaw = await readFile(primitivesPath, 'utf8')
  const expectedPrim = replaceBlock(
    primRaw,
    buildBadgeVariables(tokens),
    /:root\s*\{[\s\S]*?\n\}\s*\n+\.theme-dark\s*\{[\s\S]*?\n\}/,
    'src/ui/primitives.css',
  )

  const targets = [
    { filePath: generatedPath, label: 'src/tokens.generated.css', expected: expectedGenerated },
    { filePath: designSystemPath, label: 'src/design-system.css', expected: expectedDs },
    { filePath: primitivesPath, label: 'src/ui/primitives.css', expected: expectedPrim },
  ]

  const drifted = []
  for (const target of targets) {
    let current
    try {
      current = await readFile(target.filePath, 'utf8')
    } catch {
      current = ''
    }
    if (current.replace(/\r\n/g, '\n') !== target.expected.replace(/\r\n/g, '\n')) {
      drifted.push(target.label)
      if (!checkOnly) {
        await writeFile(target.filePath, target.expected, 'utf8')
      }
    }
  }

  return { drifted, tokens }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes('--check')
  const { drifted } = await syncTokens({ checkOnly })
  if (checkOnly && drifted.length > 0) {
    console.error(
      `Design tokens fora de sincronia com design-system/tokens.json: ${drifted.join(', ')}. Execute "npm run tokens:build".`,
    )
    process.exit(1)
  }
  if (checkOnly) {
    console.log('✓ Design tokens sincronizados com design-system/tokens.json (fonte única).')
  } else {
    console.log(
      drifted.length
        ? `✓ Tokens gerados/atualizados: ${drifted.join(', ')}`
        : '✓ Tokens já estavam sincronizados com design-system/tokens.json.',
    )
  }
}
