import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  ADMIN_CREDENTIALS,
  assertNoHorizontalOverflow,
  authenticate,
  contrastRatioFromCss,
  dynamicMasks,
  navigateSidebar,
  parseCssRgb,
} from './helpers'

type ThemePalette = {
  bg: string
  surface: string
  elevated: string
  surfaceMuted: string
  border: string
  text: string
  muted: string
  primary: string
  primaryText: string
  accentText: string
  accentMuted: string
  accentBorder: string
  link: string
  inputBg: string
  inputBorder: string
  success: string
  sidebar: {
    bg: string
    accent: string
    accentText: string
  }
}

type ThemeEntry = {
  id: string
  name: string
  mode: 'dark' | 'light'
  tokens: ThemePalette
}

const tokensFile = JSON.parse(
  readFileSync(new URL('../../design-system/tokens.json', import.meta.url), 'utf8'),
) as {
  color: { light: ThemePalette }
  themes: ThemeEntry[]
}

const ALL_THEMES: ThemeEntry[] = [
  ...tokensFile.themes,
  {
    id: 'autoflow-light',
    name: 'AutoFlow Claro',
    mode: 'light',
    tokens: tokensFile.color.light,
  },
]

const CANONICAL_PAGES = [
  { key: 'overview', label: 'Visão geral' },
  { key: 'vehicles', label: 'Veículos' },
  { key: 'publications', label: 'Publicações' },
  { key: 'groups', label: 'Grupos' },
  { key: 'automation', label: 'Central de automação' },
  { key: 'health', label: 'Saúde do sistema' },
  { key: 'reports', label: 'Relatórios' },
  { key: 'settings', label: 'Configurações' },
] as const

const GREEN_IDENTITY_THEMES = new Set(['autoflow-original', 'autoflow-light'])

function rgbEqual(cssColor: string, expectedHex: string): boolean {
  const [r1, g1, b1] = parseCssRgb(cssColor)
  const [r2, g2, b2] = parseCssRgb(expectedHex)
  return Math.abs(r1 - r2) <= 2 && Math.abs(g1 - g2) <= 2 && Math.abs(b1 - b2) <= 2
}

function rgbHue(cssColor: string): number {
  const [r, g, b] = parseCssRgb(cssColor).map((v) => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return 0
  const rawH = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  const h = Math.round(rawH * 60)
  return h < 0 ? h + 360 : h
}

test.describe('AutoFlow Design System 1.1 — Matriz integral 88 combinações (8 páginas × 10 temas + modo claro)', () => {
  test('Audita estilos computados reais, contraste WCAG AA e regressões em todas as 88 combinações', async ({
    page,
  }) => {
    const captureDir = process.env.AUTOFLOW_DS11_CAPTURE_DIR?.trim() || ''
    if (captureDir) mkdirSync(captureDir, { recursive: true })

    await authenticate(page, ADMIN_CREDENTIALS)

    // Garantir fonte Inter local carregada sem Google Fonts
    const fontCheck = await page.evaluate(async () => {
      await document.fonts.ready
      const loaded = [...document.fonts]
        .filter((f) => f.status === 'loaded')
        .map((f) => f.family.replace(/['"]/g, ''))
      const bodyFont = getComputedStyle(document.body).fontFamily
      return { loaded, bodyFont }
    })
    expect(fontCheck.bodyFont.toLowerCase()).toContain('inter')
    expect(fontCheck.loaded.some((f) => f.toLowerCase() === 'inter')).toBeTruthy()

    let combinationsVerified = 0

    for (const theme of ALL_THEMES) {
      // Aplicar tema via UI oficial (Configurações > Aparência ou toggle rápido)
      await navigateSidebar(page, 'Configurações')
      const appearanceCard = page.locator('#settings-appearance')
      await appearanceCard.scrollIntoViewIfNeeded()

      if (theme.id === 'autoflow-light') {
        // Garantir que o toggle rápido abra o modo claro auxiliar (autoflow-light), e não o último tema claro (rose-pine-dawn)
        await page.evaluate(() => {
          localStorage.removeItem('autoflow_last_light_theme')
        })
        await appearanceCard.locator('[data-theme-option="autoflow-original"]').click()
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'autoflow-original')
        await page.locator('button.theme-quick').click()
      } else {
        await appearanceCard.locator(`[data-theme-option="${theme.id}"]`).click()
      }

      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id)
      await expect(page.locator('html')).toHaveAttribute('data-theme-mode', theme.mode)

      for (const pg of CANONICAL_PAGES) {
        await navigateSidebar(page, pg.label)
        await page.evaluate(() => window.scrollTo(0, 0))
        await assertNoHorizontalOverflow(page)

        if (captureDir) {
          await page.screenshot({
            path: path.join(captureDir, `after-${pg.key}-${theme.id}.png`),
          })
        }

        const live = await page.evaluate(() => {
          const readEl = (selector: string) => {
            const el = document.querySelector(selector)
            if (!el) return null
            const s = getComputedStyle(el)
            return {
              color: s.color,
              bg: s.backgroundColor,
              borderColor: s.borderColor,
              fontFamily: s.fontFamily,
            }
          }
          return {
            bodyBg: getComputedStyle(document.body).backgroundColor,
            mainBg: readEl('.app-shell main')?.bg ?? '',
            sidebarBg: readEl('.app-shell .sidebar')?.bg ?? '',
            brandMark: readEl('.app-shell .sidebar .brand-mark'),
            sidebarCount: readEl('.app-shell .sidebar .count'),
            accountAvatar: readEl('.af-account-avatar'),
            kicker: readEl('.app-shell .page-kicker, .app-shell .eyebrow'),
            heading: readEl('.app-shell main h1'),
            subtitle: readEl('.app-shell .title-row p, .app-shell .sa-header-copy p'),
            primaryBtn: readEl('.app-shell main button.primary, .readiness-button--primary'),
            surfaceCard: readEl(
              '.app-shell .panel, .app-shell .module-card, .app-shell .settings-card, .app-shell .sa-control-card, .app-shell .af-section-card',
            ),
            // Regressões específicas por página
            readinessCard: readEl('.sa-kpi-card, .sa-control-card'),
            readinessPrimaryBtn: readEl('.readiness-button--primary'),
            reportKpiIcon: readEl('.rich-kpis .kpi-icon'),
            reportFilters: readEl('.report-filters'),
            vehiclesSearchWrap: readEl('.vehicles-page .search'),
            vehiclesSearchInput: readEl('.vehicles-page .search input'),
            groupsSearchWrap: readEl('.gi-search-input'),
            groupsSearchInput: readEl('.gi-search-input input'),
            aiActiveTab: readEl('.ai-hub-tabs button.active'),
            aiWorkflowNum: readEl('.ai-workflow-steps strong'),
            aiRecItem: readEl('.ai-rec-item'),
            aiRecAction: readEl('.ai-rec-item .small-action'),
            pubSummaryIcon: readEl('.publications-page .automation-summary > div > svg'),
            pubBrowserIcon: readEl('.publications-page .browser-icon'),
            settingsAreaActiveTab: readEl('.af-area-tabs button.active'),
            settingsIcon: readEl('.settings-page .settings-icon'),
          }
        })

        const ctxLabel = `${theme.id} × ${pg.key}`

        // 1. Canvas e Sidebar respeitam estritamente a paleta ativa
        expect(
          rgbEqual(live.bodyBg, theme.tokens.bg),
          `[${ctxLabel}] body bg ${live.bodyBg} !== ${theme.tokens.bg}`,
        ).toBeTruthy()
        expect(
          rgbEqual(live.sidebarBg, theme.tokens.sidebar.bg),
          `[${ctxLabel}] sidebar bg ${live.sidebarBg} !== ${theme.tokens.sidebar.bg}`,
        ).toBeTruthy()

        // 2. Superfície de cards nunca herda verde legado (#18241f / #1c2c25)
        if (live.surfaceCard) {
          expect(
            rgbEqual(live.surfaceCard.bg, theme.tokens.surface),
            `[${ctxLabel}] surface card bg ${live.surfaceCard.bg} !== ${theme.tokens.surface}`,
          ).toBeTruthy()
          expect(live.surfaceCard.bg).not.toBe('rgb(24, 36, 31)')
          expect(live.surfaceCard.bg).not.toBe('rgb(28, 44, 37)')
        }

        // 3. Títulos auxiliares (.page-kicker / .eyebrow) usam --af-accent-text, passam WCAG AA (>= 4.5:1)
        //    e NUNCA ficam verdes em temas não verdes
        expect(live.kicker, `[${ctxLabel}] page-kicker/eyebrow não encontrado`).not.toBeNull()
        expect(
          rgbEqual(live.kicker!.color, theme.tokens.accentText),
          `[${ctxLabel}] kicker color ${live.kicker!.color} !== accentText ${theme.tokens.accentText}`,
        ).toBeTruthy()
        const kickerContrast = contrastRatioFromCss(live.kicker!.color, live.bodyBg)
        expect(
          kickerContrast,
          `[${ctxLabel}] kicker contrast ${kickerContrast.toFixed(2)}:1 < 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5)
        if (!GREEN_IDENTITY_THEMES.has(theme.id)) {
          const hue = rgbHue(live.kicker!.color)
          expect(
            hue < 115 || hue > 175,
            `[${ctxLabel}] kicker ficou verde indevido (hue=${hue}, ${live.kicker!.color})`,
          ).toBeTruthy()
        }

        // 4. Tipografia principal & secundária: Inter + WCAG AA >= 4.5:1
        if (live.heading) {
          expect(live.heading.fontFamily.toLowerCase()).toContain('inter')
          expect(live.heading.fontFamily.toLowerCase()).not.toContain('manrope')
          expect(contrastRatioFromCss(live.heading.color, live.bodyBg)).toBeGreaterThanOrEqual(4.5)
        }
        if (live.subtitle) {
          expect(contrastRatioFromCss(live.subtitle.color, live.bodyBg)).toBeGreaterThanOrEqual(4.5)
        }

        // 5. Botão primário: --af-primary + --af-primary-text >= 4.5:1 (nunca branco fixo sobre primário claro)
        if (live.primaryBtn) {
          expect(
            rgbEqual(live.primaryBtn.bg, theme.tokens.primary),
            `[${ctxLabel}] primary btn bg ${live.primaryBtn.bg} !== ${theme.tokens.primary}`,
          ).toBeTruthy()
          expect(
            rgbEqual(live.primaryBtn.color, theme.tokens.primaryText),
            `[${ctxLabel}] primary btn fg ${live.primaryBtn.color} !== ${theme.tokens.primaryText}`,
          ).toBeTruthy()
          expect(
            contrastRatioFromCss(live.primaryBtn.color, live.primaryBtn.bg),
          ).toBeGreaterThanOrEqual(4.5)
        }

        // 6. Menu lateral (.brand-mark, .count) & Avatar da conta (.af-account-avatar)
        if (live.brandMark) {
          expect(
            contrastRatioFromCss(live.brandMark.color, live.brandMark.bg),
          ).toBeGreaterThanOrEqual(4.5)
        }
        if (live.sidebarCount) {
          expect(
            contrastRatioFromCss(live.sidebarCount.color, live.sidebarCount.bg),
          ).toBeGreaterThanOrEqual(4.5)
        }
        if (live.accountAvatar) {
          expect(
            rgbEqual(live.accountAvatar.bg, theme.tokens.accentMuted),
            `[${ctxLabel}] account avatar bg ${live.accountAvatar.bg} !== accentMuted ${theme.tokens.accentMuted}`,
          ).toBeTruthy()
          expect(
            contrastRatioFromCss(live.accountAvatar.color, live.accountAvatar.bg),
          ).toBeGreaterThanOrEqual(4.5)
        }

        // 7. Regressões específicas por página
        if (pg.key === 'health') {
          expect(live.readinessCard, `[${ctxLabel}] readinessCard ausente`).not.toBeNull()
          expect(
            rgbEqual(live.readinessCard!.bg, theme.tokens.surface),
            `[${ctxLabel}] Saúde card bg ${live.readinessCard!.bg} !== ${theme.tokens.surface}`,
          ).toBeTruthy()
          if (live.readinessPrimaryBtn) {
            expect(
              rgbEqual(live.readinessPrimaryBtn.bg, theme.tokens.primary),
              `[${ctxLabel}] Saúde primary btn ${live.readinessPrimaryBtn.bg} !== ${theme.tokens.primary}`,
            ).toBeTruthy()
            expect(
              contrastRatioFromCss(live.readinessPrimaryBtn.color, live.readinessPrimaryBtn.bg),
            ).toBeGreaterThanOrEqual(4.5)
          }
        }

        if (pg.key === 'reports') {
          expect(live.reportKpiIcon, `[${ctxLabel}] report kpi-icon ausente`).not.toBeNull()
          expect(
            rgbEqual(live.reportKpiIcon!.bg, theme.tokens.accentMuted),
            `[${ctxLabel}] Relatórios kpi-icon bg ${live.reportKpiIcon!.bg} !== accentMuted ${theme.tokens.accentMuted}`,
          ).toBeTruthy()
          expect(
            rgbEqual(live.reportKpiIcon!.color, theme.tokens.accentText),
            `[${ctxLabel}] Relatórios kpi-icon fg ${live.reportKpiIcon!.color} !== accentText ${theme.tokens.accentText}`,
          ).toBeTruthy()
          expect(
            contrastRatioFromCss(live.reportKpiIcon!.color, live.reportKpiIcon!.bg),
          ).toBeGreaterThanOrEqual(4.5)
        }

        if (pg.key === 'vehicles') {
          expect(live.vehiclesSearchWrap, `[${ctxLabel}] search wrap ausente`).not.toBeNull()
          expect(live.vehiclesSearchInput, `[${ctxLabel}] search input ausente`).not.toBeNull()
          expect(
            rgbEqual(live.vehiclesSearchWrap!.bg, theme.tokens.inputBg),
            `[${ctxLabel}] Veículos .search bg ${live.vehiclesSearchWrap!.bg} !== inputBg ${theme.tokens.inputBg}`,
          ).toBeTruthy()
          expect(
            live.vehiclesSearchInput!.bg,
            `[${ctxLabel}] Veículos .search input deve ser transparente sobre o container`,
          ).toBe('rgba(0, 0, 0, 0)')
        }

        if (pg.key === 'groups') {
          expect(live.groupsSearchWrap, `[${ctxLabel}] gi-search-input ausente`).not.toBeNull()
          expect(
            rgbEqual(live.groupsSearchWrap!.bg, theme.tokens.inputBg),
            `[${ctxLabel}] Grupos search bg ${live.groupsSearchWrap!.bg} !== inputBg ${theme.tokens.inputBg}`,
          ).toBeTruthy()
          expect(live.groupsSearchInput!.bg).toBe('rgba(0, 0, 0, 0)')
        }

        if (pg.key === 'automation') {
          expect(live.aiActiveTab, `[${ctxLabel}] ai-hub-tabs active ausente`).not.toBeNull()
          expect(
            rgbEqual(live.aiActiveTab!.bg, theme.tokens.accentMuted),
            `[${ctxLabel}] Central IA active tab bg ${live.aiActiveTab!.bg} !== accentMuted ${theme.tokens.accentMuted}`,
          ).toBeTruthy()
          expect(
            contrastRatioFromCss(live.aiActiveTab!.color, live.aiActiveTab!.bg),
          ).toBeGreaterThanOrEqual(4.5)
          if (live.aiRecItem && live.aiRecAction) {
            expect(
              contrastRatioFromCss(live.aiRecAction.color, live.aiRecItem.bg),
              `[${ctxLabel}] AI rec small-action ilegível sobre ${live.aiRecItem.bg}`,
            ).toBeGreaterThanOrEqual(4.5)
          }
        }

        if (pg.key === 'publications' && live.pubSummaryIcon) {
          expect(
            rgbEqual(live.pubSummaryIcon.color, theme.tokens.accentText),
            `[${ctxLabel}] Publicações summary icon ${live.pubSummaryIcon.color} !== accentText`,
          ).toBeTruthy()
        }

        if (pg.key === 'settings') {
          if (live.settingsAreaActiveTab) {
            expect(
              contrastRatioFromCss(live.settingsAreaActiveTab.color, live.settingsAreaActiveTab.bg),
              `[${ctxLabel}] Settings active tab contrast < 4.5:1`,
            ).toBeGreaterThanOrEqual(4.5)
          }
          if (live.settingsIcon) {
            expect(
              rgbEqual(live.settingsIcon.bg, theme.tokens.accentMuted),
              `[${ctxLabel}] Settings icon bg ${live.settingsIcon.bg} !== accentMuted`,
            ).toBeTruthy()
          }
        }

        combinationsVerified += 1
      }
    }

    expect(combinationsVerified).toBe(88)
  })

  test('Interfaces complementares, modais, drawers, abas Campanhas/Equipe, foco por teclado e snapshots críticos DS 1.1', async ({
    page,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS, { themeId: 'ruby-racing' })

    // 1. Snapshot representativo de Saúde do sistema em Ruby Racing (protege contra regressão verde #18241f)
    await navigateSidebar(page, 'Saúde do sistema')
    await expect(page).toHaveScreenshot('ds11-health-ruby-racing.png', { mask: dynamicMasks(page) })

    // 2. Snapshot representativo de Relatórios em Ruby Racing (protege kpi-icon, filtros e gráficos)
    await navigateSidebar(page, 'Relatórios')
    await expect(page).toHaveScreenshot('ds11-reports-ruby-racing.png', {
      mask: dynamicMasks(page),
    })

    // 3. Snapshot representativo de Veículos em Hot Pink (protege campo de busca e contraste magenta)
    await navigateSidebar(page, 'Configurações')
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()
    await page.locator('[data-theme-option="hot-pink"]').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'hot-pink')
    await navigateSidebar(page, 'Veículos')
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(page).toHaveScreenshot('ds11-vehicles-hot-pink.png', { mask: dynamicMasks(page) })

    // 4. Drawer de Veículos respeita o tema ativo (Hot Pink) e mantém contraste em título auxiliar (.eyebrow)
    await page.locator('.vehicles-page .title-actions button.primary').click()
    const drawer = page.locator('.drawer[role="dialog"]')
    await expect(drawer).toBeVisible()
    const drawerStyles = await page.evaluate(() => {
      const d = document.querySelector('.drawer[role="dialog"]')!
      const eyebrow = d.querySelector('.eyebrow')
      return {
        bg: getComputedStyle(d).backgroundColor,
        fg: getComputedStyle(d).color,
        eyebrowColor: eyebrow ? getComputedStyle(eyebrow).color : null,
      }
    })
    const hotPink = ALL_THEMES.find((t) => t.id === 'hot-pink')!
    expect(contrastRatioFromCss(drawerStyles.fg, drawerStyles.bg)).toBeGreaterThanOrEqual(4.5)
    if (drawerStyles.eyebrowColor) {
      expect(rgbEqual(drawerStyles.eyebrowColor, hotPink.tokens.accentText)).toBeTruthy()
      expect(
        contrastRatioFromCss(drawerStyles.eyebrowColor, drawerStyles.bg),
      ).toBeGreaterThanOrEqual(4.5)
    }
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()

    // 5. CommandPalette (Ctrl+K) respeita o tema ativo (Hot Pink)
    await page.keyboard.press('Control+k')
    const palette = page.locator('.af-cmd-dialog')
    await expect(palette).toBeVisible()
    await expect(palette.locator('input')).toBeFocused()
    const palStyles = await palette.evaluate((el) => ({
      bg: getComputedStyle(el).backgroundColor,
      fg: getComputedStyle(el).color,
    }))
    expect(contrastRatioFromCss(palStyles.fg, palStyles.bg)).toBeGreaterThanOrEqual(4.5)
    await page.keyboard.press('Escape')
    await expect(palette).toBeHidden()

    // 6. Aba Publicações > Campanhas: validar contraste da aba ativa (.camp-tab--active)
    await navigateSidebar(page, 'Publicações')
    await page.locator('.publication-view-tabs button', { hasText: /Campanhas/i }).click()
    await page.waitForTimeout(250)
    const campTab = page.locator('.camp-tab--active').first()
    if (await campTab.isVisible()) {
      const campTabStyles = await campTab.evaluate((el) => ({
        bg: getComputedStyle(el).backgroundColor,
        fg: getComputedStyle(el).color,
      }))
      expect(contrastRatioFromCss(campTabStyles.fg, campTabStyles.bg)).toBeGreaterThanOrEqual(4.5)
    }

    // 7. Aba Configurações > Equipe e contas + foco por teclado preservado
    await navigateSidebar(page, 'Configurações')
    await page.getByRole('tab', { name: 'Equipe e contas' }).click()
    await expect(page.locator('.team-page')).toBeVisible()
    await assertNoHorizontalOverflow(page)

    // 8. Logout e Login preservam tema escolhido (Hot Pink) sem flash de tema errado
    await page.locator('.sidebar .profile .logout').click()
    await expect(page.locator('.login-page')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'hot-pink')
  })
})
