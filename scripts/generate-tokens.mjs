import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tokensPath = path.join(rootDir, 'design-system', 'tokens.json')
const generatedPath = path.join(rootDir, 'src', 'tokens.generated.css')
const themesCssPath = path.join(rootDir, 'src', 'ui', 'themes.css')
const designSystemPath = path.join(rootDir, 'src', 'design-system.css')
const primitivesPath = path.join(rootDir, 'src', 'ui', 'primitives.css')
const indexHtmlPath = path.join(rootDir, 'index.html')

const MARKER_START =
  '/* @generated-tokens:start — Fonte única: design-system/tokens.json (npm run tokens:build) */'
const MARKER_END = '/* @generated-tokens:end */'
const HTML_THEMES_START = '/* @generated-themes:start */'
const HTML_THEMES_END = '/* @generated-themes:end */'

const cssHex = (value) =>
  typeof value === 'string' && value.startsWith('#') ? value.toLowerCase() : value

function buildPaletteLines(p) {
  return `  --af-bg: ${cssHex(p.bg)};
  --af-surface: ${cssHex(p.surface)};
  --af-surface-raised: ${cssHex(p.elevated)};
  --af-surface-muted: ${cssHex(p.surfaceMuted)};
  --af-border: ${cssHex(p.border)};
  --af-border-strong: ${cssHex(p.borderStrong)};
  --af-text: ${cssHex(p.text)};
  --af-muted: ${cssHex(p.muted)};
  --af-text-disabled: ${cssHex(p.textDisabled)};
  --af-primary: ${cssHex(p.primary)};
  --af-primary-hover: ${cssHex(p.primaryHover)};
  --af-primary-active: ${cssHex(p.primaryActive)};
  --af-primary-text: ${cssHex(p.primaryText)};
  --af-accent-text: ${cssHex(p.accentText)};
  --af-accent-muted: ${cssHex(p.accentMuted)};
  --af-accent-border: ${cssHex(p.accentBorder)};
  --af-link: ${cssHex(p.link)};
  --af-link-hover: ${cssHex(p.linkHover)};
  --af-focus: ${cssHex(p.focus)};
  --af-selection-bg: ${cssHex(p.selectionBg)};
  --af-selection-fg: ${cssHex(p.selectionFg)};
  --af-success: ${cssHex(p.success)};
  --af-info: ${cssHex(p.info)};
  --af-warning: ${cssHex(p.warning)};
  --af-danger: ${cssHex(p.danger)};
  --af-input-bg: ${cssHex(p.inputBg)};
  --af-input-border: ${cssHex(p.inputBorder)};
  --af-input-disabled-bg: ${cssHex(p.inputDisabledBg)};
  --af-tooltip-bg: ${cssHex(p.tooltipBg)};
  --af-tooltip-fg: ${cssHex(p.tooltipFg)};
  --af-menu-bg: ${cssHex(p.menuBg)};
  --af-scrollbar-thumb: ${cssHex(p.scrollbarThumb)};
  --af-scrollbar-track: ${cssHex(p.scrollbarTrack)};
  --af-overlay-bg: ${p.overlayBg};
  --af-shadow: ${p.shadow};
  --af-chart-1: ${cssHex(p.chart1)};
  --af-chart-2: ${cssHex(p.chart2)};
  --af-chart-3: ${cssHex(p.chart3)};
  --af-chart-4: ${cssHex(p.chart4)};
  --af-skeleton-bg: ${cssHex(p.skeletonBg)};
  --af-skeleton-shimmer: ${cssHex(p.skeletonShimmer)};

  --af-sidebar-bg: ${cssHex(p.sidebar.bg)};
  --af-sidebar-surface: ${cssHex(p.sidebar.surface)};
  --af-sidebar-border: ${cssHex(p.sidebar.border)};
  --af-sidebar-text: ${cssHex(p.sidebar.text)};
  --af-sidebar-muted: ${cssHex(p.sidebar.muted)};
  --af-sidebar-hover: ${cssHex(p.sidebar.hoverBg)};
  --af-sidebar-active-bg: ${cssHex(p.sidebar.activeBg)};
  --af-sidebar-active-text: ${cssHex(p.sidebar.activeText)};
  --af-sidebar-accent: ${cssHex(p.sidebar.accent)};
  --af-sidebar-accent-text: ${cssHex(p.sidebar.accentText)};`
}

function buildBadgeLines(badges) {
  return Object.entries(badges)
    .map(
      ([kind, pair]) =>
        `  --af-${kind}-bg: ${cssHex(pair.bg)};\n  --af-${kind}-border: ${cssHex(pair.border)};\n  --af-${kind}-fg: ${cssHex(pair.fg)};`,
    )
    .join('\n\n')
}

function buildCoreVariables(tokens) {
  const { light, dark } = tokens.color
  const { typography, spacing, radius, layout, motion } = tokens
  return `${MARKER_START}
:root {
  color-scheme: light;
  --af-font-sans: ${typography.fontSans};
  --af-font-mono: ${typography.fontMono};

${buildPaletteLines(light)}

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
  color-scheme: dark;
${buildPaletteLines(dark)}
}
${MARKER_END}`
}

function buildBadgeVariables(tokens) {
  const { light, dark } = tokens.color
  return `${MARKER_START}
:root {
${buildBadgeLines(light.badges)}
}

.theme-dark {
${buildBadgeLines(dark.badges)}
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

function buildThemeBlock(id, mode, palette) {
  const saVars = `  --sa-ok-bg: ${cssHex(palette.badges.ok.bg)};
  --sa-ok-border: ${cssHex(palette.badges.ok.border)};
  --sa-ok-fg: ${cssHex(palette.badges.ok.fg)};
  --sa-active-bg: ${cssHex(palette.badges.info.bg)};
  --sa-active-border: ${cssHex(palette.badges.info.border)};
  --sa-active-fg: ${cssHex(palette.badges.info.fg)};
  --sa-warn-bg: ${cssHex(palette.badges.warn.bg)};
  --sa-warn-border: ${cssHex(palette.badges.warn.border)};
  --sa-warn-fg: ${cssHex(palette.badges.warn.fg)};
  --sa-danger-bg: ${cssHex(palette.badges.danger.bg)};
  --sa-danger-border: ${cssHex(palette.badges.danger.border)};
  --sa-danger-fg: ${cssHex(palette.badges.danger.fg)};`

  return `:root[data-theme='${id}'],
:root[data-theme='${id}'] .theme-dark,
[data-theme='${id}'] {
  color-scheme: ${mode};
${buildPaletteLines(palette)}

${buildBadgeLines(palette.badges)}

${saVars}
}`
}

function buildThemesCss(tokens) {
  const blocks = [
    buildThemeBlock(
      tokens.meta.lightFallbackTheme || 'autoflow-light',
      'light',
      tokens.color.light,
    ),
    ...tokens.themes.map((theme) => buildThemeBlock(theme.id, theme.mode, theme.tokens)),
  ]

  return `/* AutoFlow Design System ${tokens.meta.version} — Paletas multi-tema geradas automaticamente.
 * NÃO EDITAR MANUALMENTE: altere design-system/tokens.json e execute "npm run tokens:build".
 */
${MARKER_START}
${blocks.join('\n\n')}
${MARKER_END}

/* Cobertura global dos tokens complementares (seleção, inputs, menus, scrollbars, overlays, esqueletos) */
::selection {
  background: var(--af-selection-bg);
  color: var(--af-selection-fg);
}

:root[data-theme]
  :is(
    h1,
    h2,
    h3,
    h4,
    .brand,
    .brand span,
    .module-head h2,
    .stats strong,
    .report-kpis strong,
    .login-aside h1,
    .login-card h2
  ) {
  font-family: var(--af-font-sans);
}

:root[data-theme] body,
:root[data-theme] .app-shell,
:root[data-theme] .app-shell main,
:root[data-theme] .app-shell .content {
  background: var(--af-bg);
  color: var(--af-text);
}

:root[data-theme] .app-shell > main > header {
  background: var(--af-surface);
  border-color: var(--af-border);
  color: var(--af-text);
}

:root[data-theme] .app-shell .sidebar {
  background: var(--af-sidebar-bg);
  border-color: var(--af-sidebar-border);
  color: var(--af-sidebar-text);
}

:root[data-theme] .app-shell .sidebar nav button {
  color: var(--af-sidebar-text);
}

:root[data-theme] .app-shell .sidebar nav button:hover {
  background: var(--af-sidebar-hover);
  color: var(--af-sidebar-active-text);
}

:root[data-theme] .app-shell .sidebar nav button.active,
:root[data-theme] .app-shell .sidebar nav button[aria-current='page'] {
  background: var(--af-sidebar-active-bg);
  color: var(--af-sidebar-active-text);
}

:root[data-theme] .app-shell .sidebar nav button.active svg,
:root[data-theme] .app-shell .sidebar nav button[aria-current='page'] svg {
  color: var(--af-sidebar-accent);
}

:root[data-theme]
  .app-shell
  :is(
    .stats article,
    .panel,
    .module-card,
    .team-panel,
    .settings-card,
    .report-kpis article,
    .ai-kpi-card,
    .ai-card,
    .account-card,
    .team-summary-card
  ) {
  background: var(--af-surface);
  border-color: var(--af-border);
  color: var(--af-text);
}

:root[data-theme]
  .app-shell
  :is(
    .crumb,
    .sync,
    .title-row p,
    .module-head span,
    .settings-content > p,
    .stats small,
    .stats em,
    .report-kpis span:not(.kpi-icon),
    .report-kpis small,
    .vehicle small,
    .person-row small,
    .account-card small,
    .compact-list small,
    .ai-kpi-label,
    .ai-sub-info,
    .ai-desc-text
  ) {
  color: var(--af-muted);
}

:root[data-theme]
  .app-shell
  :is(
    .crumb strong,
    .vehicle strong,
    .person-row strong,
    .account-card strong,
    .module-head h2,
    .settings-content h2,
    .compact-list strong,
    .quick-card > button strong,
    .ai-kpi-val strong,
    .ai-desc-text b,
    .settings-content label
  ) {
  color: var(--af-text);
}

:root[data-theme]
  .app-shell
  :is(
    .toolbar,
    .panel-heading,
    .module-head,
    .pub-tabs,
    .person-row,
    .compact-list > div,
    .notification-head
  ) {
  border-color: var(--af-border);
}

:root[data-theme] .app-shell .primary {
  background: var(--af-primary);
  border-color: var(--af-primary);
  color: var(--af-primary-text);
}

:root[data-theme] .app-shell .primary:hover:not(:disabled) {
  background: var(--af-primary-hover);
  border-color: var(--af-primary-hover);
  color: var(--af-primary-text);
}

:root[data-theme]
  .app-shell
  :is(
    .secondary,
    .theme-quick,
    .icon-btn,
    .team-user-toggle,
    .panel-foot button,
    .quick-card > button,
    .job-actions button,
    .pub-tabs button,
    .small-add,
    .toggle-label,
    .theme-options button
  ) {
  background: var(--af-surface-muted);
  border-color: var(--af-border);
  color: var(--af-text);
}

:root[data-theme]
  .app-shell
  :is(
    .secondary,
    .theme-quick,
    .icon-btn,
    .team-user-toggle,
    .quick-card > button,
    .theme-options button
  ):hover:not(:disabled) {
  background: var(--af-surface-raised);
  border-color: var(--af-border-strong);
}

:root[data-theme] .app-shell .theme-options button.selected {
  border-color: var(--af-primary);
  background: var(--af-surface-raised);
  box-shadow: 0 0 0 1px var(--af-primary);
}

:root[data-theme]
  .app-shell
  :is(
    .module-card .mini-car,
    .settings-icon,
    .browser-icon,
    .rich-kpis .kpi-icon,
    .ranking-avatar,
    .theme-options button > span
  ) {
  background: var(--af-accent-muted);
  border: 1px solid var(--af-accent-border);
  color: var(--af-accent-text);
}

:root[data-theme] .app-shell th {
  background: var(--af-surface-muted);
  color: var(--af-muted);
  border-color: var(--af-border);
}

:root[data-theme] .app-shell td {
  color: var(--af-text);
  border-color: var(--af-border);
}

:root[data-theme] .app-shell :is(.panel-foot, .notification-foot) {
  background: var(--af-surface-muted);
  border-color: var(--af-border);
  color: var(--af-muted);
}

:root[data-theme] .app-shell .panel-foot .page {
  background: var(--af-primary);
  border-color: var(--af-primary);
  color: var(--af-primary-text);
}

:root[data-theme] .app-shell :is(.connection.connected, .inline-message.success) {
  background: var(--af-ok-bg);
  border-color: var(--af-ok-border);
  color: var(--af-ok-fg);
}

:root[data-theme] .app-shell .connection.offline {
  background: var(--af-neutral-bg);
  border-color: var(--af-neutral-border);
  color: var(--af-neutral-fg);
}

:root[data-theme] .app-shell .security-note {
  background: var(--af-surface-muted);
  border-color: var(--af-border);
  color: var(--af-text);
}

:root[data-theme] .app-shell .security-note p {
  color: var(--af-muted);
}

:root[data-theme] .app-shell .role.seller {
  background: var(--af-ok-bg);
  color: var(--af-ok-fg);
}

:root[data-theme] .app-shell .role.admin {
  background: var(--af-info-bg);
  color: var(--af-info-fg);
}

.app-shell .readiness-dashboard,
.theme-dark .readiness-dashboard {
  --readiness-surface: var(--af-surface);
  --readiness-surface-muted: var(--af-surface-muted);
  --readiness-border: var(--af-border);
  --readiness-foreground: var(--af-text);
  --readiness-description: var(--af-muted);
  --readiness-accent: var(--af-accent-text);
  --readiness-accent-hover: var(--af-link-hover);
  --readiness-ring: var(--af-focus);
  --sa-ok-bg: var(--af-ok-bg);
  --sa-ok-border: var(--af-ok-border);
  --sa-ok-fg: var(--af-ok-fg);
  --sa-active-bg: var(--af-info-bg);
  --sa-active-border: var(--af-info-border);
  --sa-active-fg: var(--af-info-fg);
  --sa-warn-bg: var(--af-warn-bg);
  --sa-warn-border: var(--af-warn-border);
  --sa-warn-fg: var(--af-warn-fg);
  --sa-danger-bg: var(--af-danger-bg);
  --sa-danger-border: var(--af-danger-border);
  --sa-danger-fg: var(--af-danger-fg);
  --sa-neutral-bg: var(--af-neutral-bg);
  --sa-neutral-border: var(--af-neutral-border);
  --sa-neutral-fg: var(--af-neutral-fg);
}

.app-shell :is(input, select, textarea):not([type='checkbox']):not([type='radio']) {
  background-color: var(--af-input-bg);
  border-color: var(--af-input-border);
  color: var(--af-text);
}

.app-shell :is(.search, .queue-search, .gi-search-input) {
  background-color: var(--af-input-bg);
  border-color: var(--af-input-border);
  color: var(--af-muted);
}

.app-shell :is(.search, .queue-search, .gi-search-input):focus-within {
  border-color: var(--af-focus);
}

.app-shell
  :is(.search, .queue-search, .gi-search-input, .af-cmd-search)
  input:not([type='checkbox']):not([type='radio']) {
  background-color: transparent;
  border-color: transparent;
  color: var(--af-text);
}

.app-shell :is(input, select, textarea):disabled {
  background-color: var(--af-input-disabled-bg);
  color: var(--af-text-disabled);
}

.app-shell .overlay,
.af-cmd-backdrop {
  background: var(--af-overlay-bg);
}

.app-shell .drawer,
.app-shell .af-account-menu,
.app-shell .notification-panel,
.af-cmd-dialog {
  background: var(--af-menu-bg);
  border-color: var(--af-border);
  color: var(--af-text);
}

.app-shell .primary:active:not(:disabled) {
  background: var(--af-primary-active);
}

.app-shell.sidebar-collapsed .sidebar nav button[data-tooltip]:hover::after,
.app-shell.sidebar-collapsed .sidebar nav button[data-tooltip]:focus-visible::after,
.app-shell.sidebar-collapsed .sidebar .workspace[data-tooltip]:hover::after,
.app-shell.sidebar-collapsed .sidebar .workspace[data-tooltip]:focus-visible::after {
  background: var(--af-tooltip-bg);
  color: var(--af-tooltip-fg);
  border-color: var(--af-border);
}

* {
  scrollbar-color: var(--af-scrollbar-thumb) var(--af-scrollbar-track);
}

::-webkit-scrollbar {
  width: 9px;
  height: 9px;
}

::-webkit-scrollbar-track {
  background: var(--af-scrollbar-track);
}

::-webkit-scrollbar-thumb {
  background: var(--af-scrollbar-thumb);
  border-radius: 999px;
  border: 2px solid var(--af-scrollbar-track);
}

.af-skeleton {
  background: var(--af-skeleton-bg);
  border-radius: var(--af-radius-sm);
}

/* Seletor de Temas (Configurações > Aparência) */
.theme-gallery {
  display: grid;
  gap: var(--af-space-4);
  margin-top: var(--af-space-4);
}

.theme-gallery__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--af-space-3);
}

.theme-gallery__head h3 {
  margin: 0 0 2px;
  font-size: 14px;
  font-weight: 700;
  color: var(--af-text);
}

.theme-gallery__head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--af-muted);
}

.theme-category {
  display: grid;
  gap: var(--af-space-2);
}

.theme-category__title {
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--af-muted);
}

.theme-cards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--af-space-3);
}

.theme-card {
  display: flex;
  flex-direction: column;
  gap: var(--af-space-2);
  padding: var(--af-space-3);
  border-radius: var(--af-radius);
  border: 1px solid var(--af-border);
  background: var(--af-surface);
  color: var(--af-text);
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--af-motion-fast),
    background var(--af-motion-fast);
}

.theme-card:hover {
  border-color: var(--af-border-strong);
  background: var(--af-surface-raised);
}

.theme-card.is-active {
  border-color: var(--af-primary);
  box-shadow: 0 0 0 1px var(--af-primary);
}

.theme-card__preview {
  height: 76px;
  border-radius: var(--af-radius-sm);
  border: 1px solid;
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  overflow: hidden;
}

.theme-card__preview-side {
  padding: 7px 6px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  border-right: 1px solid;
}

.theme-card__preview-dot {
  width: 100%;
  height: 6px;
  border-radius: 3px;
}

.theme-card__preview-main {
  padding: 7px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.theme-card__preview-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.theme-card__preview-title {
  width: 52%;
  height: 6px;
  border-radius: 3px;
}

.theme-card__preview-btn {
  width: 28px;
  height: 10px;
  border-radius: 3px;
}

.theme-card__preview-panel {
  flex: 1 1 auto;
  border-radius: 5px;
  border: 1px solid;
  padding: 5px 6px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.theme-card__preview-lines {
  display: grid;
  gap: 4px;
  width: 62%;
}

.theme-card__preview-lines span {
  display: block;
  height: 4px;
  border-radius: 2px;
}

.theme-card__preview-pills {
  display: flex;
  gap: 3px;
}

.theme-card__preview-pills i {
  display: block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
}

.theme-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.theme-card__name {
  font-size: 12.5px;
  line-height: 1.25;
  font-weight: 700;
  white-space: nowrap;
  color: var(--af-text);
}

.theme-card__active {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 3px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--af-ok-bg);
  border: 1px solid var(--af-ok-border);
  color: var(--af-ok-fg);
}

.theme-card__desc {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--af-muted);
}

.theme-card__swatches {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: auto;
  padding-top: 4px;
}

.theme-card__swatch {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  border: 1px solid var(--af-border-strong);
}

.theme-card__mode {
  margin-left: auto;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--af-muted);
}

@media (max-width: 640px) {
  .theme-cards-grid {
    grid-template-columns: 1fr;
  }
}
`
}

function buildHtmlThemesBlock(tokens) {
  const entries = [
    ...tokens.themes.map((t) => [t.id, t.mode]),
    [tokens.meta.lightFallbackTheme || 'autoflow-light', 'light'],
  ]
  const lines = entries.map(([id, mode]) => {
    const key = /^[a-z]+$/.test(id) ? id : `'${id}'`
    return `            ${key}: '${mode}',`
  })
  return `${HTML_THEMES_START}\n          var valid = {\n${lines.join('\n')}\n          }\n          ${HTML_THEMES_END}`
}

function replaceBlock(
  source,
  replacement,
  fallbackRegex,
  fileLabel,
  start = MARKER_START,
  end = MARKER_END,
) {
  const startIdx = source.indexOf(start)
  const endIdx = source.indexOf(end)
  if (startIdx >= 0 && endIdx > startIdx) {
    return source.slice(0, startIdx) + replacement + source.slice(endIdx + end.length)
  }
  if (fallbackRegex && fallbackRegex.test(source)) {
    return source.replace(fallbackRegex, replacement)
  }
  throw new Error(`Unable to locate generated token block in ${fileLabel}`)
}

export async function syncTokens({ checkOnly = false } = {}) {
  const tokens = JSON.parse(await readFile(tokensPath, 'utf8'))
  const expectedGenerated = buildStandaloneCss(tokens)
  const expectedThemesCss = buildThemesCss(tokens)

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

  const htmlRaw = await readFile(indexHtmlPath, 'utf8')
  const expectedHtml = replaceBlock(
    htmlRaw,
    buildHtmlThemesBlock(tokens),
    null,
    'index.html',
    HTML_THEMES_START,
    HTML_THEMES_END,
  )

  const targets = [
    { filePath: generatedPath, label: 'src/tokens.generated.css', expected: expectedGenerated },
    { filePath: themesCssPath, label: 'src/ui/themes.css', expected: expectedThemesCss },
    { filePath: designSystemPath, label: 'src/design-system.css', expected: expectedDs },
    { filePath: primitivesPath, label: 'src/ui/primitives.css', expected: expectedPrim },
    { filePath: indexHtmlPath, label: 'index.html', expected: expectedHtml },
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
    console.log('✓ Design tokens e 10 temas sincronizados com design-system/tokens.json.')
  } else {
    console.log(
      drifted.length
        ? `✓ Tokens e temas gerados/atualizados: ${drifted.join(', ')}`
        : '✓ Tokens e temas já estavam sincronizados com design-system/tokens.json.',
    )
  }
}
