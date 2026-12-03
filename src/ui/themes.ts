import tokensJson from '../../design-system/tokens.json'

export type OfficialThemeId =
  | 'autoflow-original'
  | 'tokyo-night'
  | 'nord'
  | 'dracula'
  | 'catppuccin-mocha'
  | 'gruvbox-dark'
  | 'rose-pine-dawn'
  | 'ruby-racing'
  | 'orange-ignite'
  | 'hot-pink'

export type ThemeId = OfficialThemeId | 'autoflow-light'
export type ThemeMode = 'dark' | 'light'
export type ThemeCategoryId = 'classic' | 'tech' | 'warm' | 'light'

export type ThemeSwatchSet = {
  bg: string
  surface: string
  elevated: string
  border: string
  text: string
  muted: string
  primary: string
  primaryText: string
  success: string
  info: string
  warning: string
  danger: string
  sidebarBg: string
  sidebarBorder: string
  sidebarAccent: string
}

export type ThemeDefinition = {
  id: OfficialThemeId
  name: string
  category: ThemeCategoryId
  categoryLabel: string
  mode: ThemeMode
  isDefault?: boolean
  description: string
  reference: string
  swatches: ThemeSwatchSet
}

export const DEFAULT_THEME_ID: OfficialThemeId = 'autoflow-original'
export const LIGHT_FALLBACK_THEME_ID: ThemeId = 'autoflow-light'

export const THEME_STORAGE_KEY = 'autoflow_theme_id'
export const LEGACY_MODE_STORAGE_KEY = 'autoflow_theme'
export const LAST_DARK_THEME_STORAGE_KEY = 'autoflow_last_dark_theme'
export const LAST_LIGHT_THEME_STORAGE_KEY = 'autoflow_last_light_theme'

export const THEME_CATEGORIES: ReadonlyArray<{ id: ThemeCategoryId; title: string }> = [
  { id: 'classic', title: 'Clássico' },
  { id: 'tech', title: 'Tecnológicos e corporativos' },
  { id: 'warm', title: 'Quentes e vibrantes' },
  { id: 'light', title: 'Claros' },
]

export const OFFICIAL_THEMES: readonly ThemeDefinition[] = tokensJson.themes.map((entry) => ({
  id: entry.id as OfficialThemeId,
  name: entry.name,
  category: entry.category as ThemeCategoryId,
  categoryLabel: entry.categoryLabel,
  mode: entry.mode as ThemeMode,
  ...(entry.isDefault ? { isDefault: true } : {}),
  description: entry.description,
  reference: entry.reference,
  swatches: {
    bg: entry.tokens.bg,
    surface: entry.tokens.surface,
    elevated: entry.tokens.elevated,
    border: entry.tokens.border,
    text: entry.tokens.text,
    muted: entry.tokens.muted,
    primary: entry.tokens.primary,
    primaryText: entry.tokens.primaryText,
    success: entry.tokens.success,
    info: entry.tokens.info,
    warning: entry.tokens.warning,
    danger: entry.tokens.danger,
    sidebarBg: entry.tokens.sidebar.bg,
    sidebarBorder: entry.tokens.sidebar.border,
    sidebarAccent: entry.tokens.sidebar.accent,
  },
}))

const VALID_THEME_IDS = new Set<string>([
  LIGHT_FALLBACK_THEME_ID,
  ...OFFICIAL_THEMES.map((t) => t.id),
])

const THEME_BY_ID = new Map<string, ThemeDefinition>(OFFICIAL_THEMES.map((t) => [t.id, t]))

export function isValidThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && VALID_THEME_IDS.has(value)
}

export function getThemeDefinition(id: ThemeId): ThemeDefinition | null {
  return THEME_BY_ID.get(id) ?? null
}

export function getThemeMode(id: ThemeId): ThemeMode {
  if (id === LIGHT_FALLBACK_THEME_ID) return 'light'
  return THEME_BY_ID.get(id)?.mode ?? 'dark'
}

export function getThemeLabel(id: ThemeId): string {
  if (id === LIGHT_FALLBACK_THEME_ID) return 'AutoFlow Claro'
  return THEME_BY_ID.get(id)?.name ?? 'AutoFlow Original'
}

export function resolveStoredTheme(
  storedThemeId: string | null | undefined,
  legacyMode: string | null | undefined,
): ThemeId {
  if (isValidThemeId(storedThemeId)) return storedThemeId
  if (legacyMode === 'light') return LIGHT_FALLBACK_THEME_ID
  return DEFAULT_THEME_ID
}

export function resolveDarkFallback(storedLastDark: string | null | undefined): OfficialThemeId {
  if (isValidThemeId(storedLastDark) && getThemeMode(storedLastDark) === 'dark') {
    return storedLastDark as OfficialThemeId
  }
  return DEFAULT_THEME_ID
}

export function resolveLightFallback(storedLastLight: string | null | undefined): ThemeId {
  if (isValidThemeId(storedLastLight) && getThemeMode(storedLastLight) === 'light') {
    return storedLastLight
  }
  return LIGHT_FALLBACK_THEME_ID
}
