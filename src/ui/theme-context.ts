import { createContext, useContext } from 'react'
import { getThemeMode, type ThemeId, type ThemeMode } from './themes'

export type ThemeContextValue = {
  themeId: ThemeId
  themeLabel: string
  mode: ThemeMode
  setThemeId: (next: ThemeId) => void
  setMode: (next: ThemeMode) => void
  toggleMode: () => void
  resetTheme: () => void
}

export const ThemeContext = createContext<ThemeContextValue | null>(null)

export function applyThemeToDocument(themeId: ThemeId) {
  if (typeof document === 'undefined') return
  const mode = getThemeMode(themeId)
  const root = document.documentElement
  root.dataset.theme = themeId
  root.dataset.themeMode = mode
  root.classList.toggle('theme-dark', mode === 'dark')
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) {
    throw new Error('useTheme must be used inside ThemeProvider')
  }
  return ctx
}
