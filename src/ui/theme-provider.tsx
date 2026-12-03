import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { applyThemeToDocument, ThemeContext, type ThemeContextValue } from './theme-context'
import {
  DEFAULT_THEME_ID,
  LAST_DARK_THEME_STORAGE_KEY,
  LAST_LIGHT_THEME_STORAGE_KEY,
  LEGACY_MODE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  getThemeLabel,
  getThemeMode,
  isValidThemeId,
  resolveDarkFallback,
  resolveLightFallback,
  resolveStoredTheme,
  type ThemeId,
  type ThemeMode,
} from './themes'

function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* ignore storage restrictions */
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [themeId, setThemeIdState] = useState<ThemeId>(() => {
    const resolved = resolveStoredTheme(
      safeGet(THEME_STORAGE_KEY),
      safeGet(LEGACY_MODE_STORAGE_KEY),
    )
    applyThemeToDocument(resolved)
    return resolved
  })

  const mode = getThemeMode(themeId)

  useEffect(() => {
    applyThemeToDocument(themeId)
    safeSet(THEME_STORAGE_KEY, themeId)
    safeSet(LEGACY_MODE_STORAGE_KEY, mode)
    if (mode === 'dark') {
      safeSet(LAST_DARK_THEME_STORAGE_KEY, themeId)
    } else {
      safeSet(LAST_LIGHT_THEME_STORAGE_KEY, themeId)
    }
  }, [themeId, mode])

  const setThemeId = useCallback((next: ThemeId) => {
    const safeNext = isValidThemeId(next) ? next : DEFAULT_THEME_ID
    applyThemeToDocument(safeNext)
    setThemeIdState(safeNext)
  }, [])

  const setMode = useCallback((nextMode: ThemeMode) => {
    setThemeIdState((current) => {
      if (getThemeMode(current) === nextMode) return current
      const target =
        nextMode === 'dark'
          ? resolveDarkFallback(safeGet(LAST_DARK_THEME_STORAGE_KEY))
          : resolveLightFallback(safeGet(LAST_LIGHT_THEME_STORAGE_KEY))
      applyThemeToDocument(target)
      return target
    })
  }, [])

  const toggleMode = useCallback(() => {
    setMode(mode === 'dark' ? 'light' : 'dark')
  }, [mode, setMode])

  const resetTheme = useCallback(() => {
    safeSet(LAST_DARK_THEME_STORAGE_KEY, DEFAULT_THEME_ID)
    applyThemeToDocument(DEFAULT_THEME_ID)
    setThemeIdState(DEFAULT_THEME_ID)
  }, [])

  const value = useMemo<ThemeContextValue>(
    () => ({
      themeId,
      themeLabel: getThemeLabel(themeId),
      mode,
      setThemeId,
      setMode,
      toggleMode,
      resetTheme,
    }),
    [themeId, mode, setThemeId, setMode, toggleMode, resetTheme],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}
