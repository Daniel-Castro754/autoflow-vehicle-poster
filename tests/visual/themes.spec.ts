import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import {
  ADMIN_CREDENTIALS,
  assertNoHorizontalOverflow,
  authenticate,
  contrastRatioFromCss,
  dynamicMasks,
  navigateSidebar,
} from './helpers'

type ThemeTokenEntry = {
  id: string
  name: string
  mode: 'dark' | 'light'
  tokens: {
    bg: string
    surface: string
    text: string
    muted: string
    primary: string
    primaryText: string
    success: string
  }
}

const tokensFile = JSON.parse(
  readFileSync(new URL('../../design-system/tokens.json', import.meta.url), 'utf8'),
) as { themes: ThemeTokenEntry[] }

const OFFICIAL_THEMES = tokensFile.themes

test.describe('AutoFlow Multi-Theme System — 10 paletas oficiais, persistência, fallback e WCAG AA', () => {
  test('Troca instantânea, contraste WCAG AA ao vivo e regressão visual nos 10 temas oficiais', async ({
    page,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS)
    await navigateSidebar(page, 'Configurações')

    const appearanceCard = page.locator('#settings-appearance')
    await appearanceCard.evaluate((el) =>
      el.scrollIntoView({ block: 'start', behavior: 'instant' }),
    )
    await expect(appearanceCard.locator('.theme-gallery')).toBeVisible()
    await expect(appearanceCard.locator('[data-theme-option]')).toHaveCount(10)

    for (const theme of OFFICIAL_THEMES) {
      const cardBtn = appearanceCard.locator(`[data-theme-option="${theme.id}"]`)
      await expect(cardBtn).toBeVisible()
      await cardBtn.click()
      await page.waitForTimeout(150)

      // 1. Atributos no documento e classe .theme-dark coerente com o modo
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id)
      await expect(page.locator('html')).toHaveAttribute('data-theme-mode', theme.mode)
      if (theme.mode === 'dark') {
        await expect(page.locator('html')).toHaveClass(/theme-dark/)
      } else {
        await expect(page.locator('html')).not.toHaveClass(/theme-dark/)
      }
      await expect(cardBtn).toHaveAttribute('aria-pressed', 'true')

      // 2. Tokens CSS computados em tempo real e contraste WCAG AA (>= 4.5:1)
      const computed = await page.evaluate(() => {
        const rootStyle = getComputedStyle(document.documentElement)
        const card = document.querySelector('#settings-appearance')
        const cardStyle = card ? getComputedStyle(card) : null
        const primaryBtn = document.querySelector('.settings-save button.primary')
        const primaryStyle = primaryBtn ? getComputedStyle(primaryBtn) : null
        return {
          afBg: rootStyle.getPropertyValue('--af-bg').trim().toLowerCase(),
          afSurface: rootStyle.getPropertyValue('--af-surface').trim().toLowerCase(),
          afPrimary: rootStyle.getPropertyValue('--af-primary').trim().toLowerCase(),
          cardBg: cardStyle?.backgroundColor ?? '',
          cardFg: cardStyle?.color ?? '',
          primaryBg: primaryStyle?.backgroundColor ?? '',
          primaryFg: primaryStyle?.color ?? '',
        }
      })

      expect(computed.afBg).toBe(theme.tokens.bg.toLowerCase())
      expect(computed.afSurface).toBe(theme.tokens.surface.toLowerCase())
      expect(computed.afPrimary).toBe(theme.tokens.primary.toLowerCase())

      const surfaceContrast = contrastRatioFromCss(computed.cardFg, computed.cardBg)
      expect(
        surfaceContrast,
        `Surface WCAG AA failed on ${theme.id}: ${surfaceContrast.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5)

      const primaryContrast = contrastRatioFromCss(computed.primaryFg, computed.primaryBg)
      expect(
        primaryContrast,
        `Primary button WCAG AA failed on ${theme.id}: ${primaryContrast.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5)

      await assertNoHorizontalOverflow(page)

      // 3. Screenshot controlado de regressão visual para cada um dos 10 temas
      await appearanceCard.evaluate((el) =>
        el.scrollIntoView({ block: 'start', behavior: 'instant' }),
      )
      await expect(page).toHaveScreenshot(`theme-${theme.id}.png`, {
        mask: dynamicMasks(page),
      })
    }
  })

  test('Persistência após reload, ao reabrir nova aba, Restaurar padrão, fallback inválido e toggle claro/escuro', async ({
    page,
    context,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS)
    await navigateSidebar(page, 'Configurações')
    await page.locator('#settings-appearance').scrollIntoViewIfNeeded()

    // Selecionar Tokyo Night e validar persistência após reload()
    await page.locator('[data-theme-option="tokyo-night"]').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'tokyo-night')

    // Remover o initScript inicial fixando autoflow-original ao recarregar:
    // verificamos diretamente no localStorage e via nova aba no mesmo contexto
    const savedId = await page.evaluate(() => localStorage.getItem('autoflow_theme_id'))
    expect(savedId).toBe('tokyo-night')

    const freshPage = await context.newPage()
    await freshPage.route('**/*', (route) => {
      const url = route.request().url()
      if (
        url.startsWith('http://127.0.0.1') ||
        url.startsWith('http://localhost') ||
        url.startsWith('data:')
      ) {
        return route.continue()
      }
      return route.abort()
    })
    await freshPage.goto('/', { waitUntil: 'domcontentloaded' })
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'tokyo-night')
    await expect(freshPage.locator('.app-shell .sidebar')).toBeVisible({ timeout: 15_000 })

    // Reload na nova aba preserva Tokyo Night sem FOUC
    await freshPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'tokyo-night')
    await expect(freshPage.locator('html')).toHaveClass(/theme-dark/)

    // Alternância coerente claro/escuro: Tokyo Night -> Claro -> volta para Tokyo Night
    await freshPage.locator('button.theme-quick').click()
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'autoflow-light')
    await expect(freshPage.locator('html')).not.toHaveClass(/theme-dark/)
    await freshPage.locator('button.theme-quick').click()
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'tokyo-night')
    await expect(freshPage.locator('html')).toHaveClass(/theme-dark/)

    // Restaurar padrão volta para AutoFlow Original
    await navigateSidebar(freshPage, 'Configurações')
    await freshPage.locator('#settings-appearance').scrollIntoViewIfNeeded()
    await freshPage.getByRole('button', { name: /Restaurar tema padrão/i }).click()
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'autoflow-original')
    expect(await freshPage.evaluate(() => localStorage.getItem('autoflow_theme_id'))).toBe(
      'autoflow-original',
    )

    // Fallback seguro para preferência inválida/corrompida no localStorage
    await freshPage.evaluate(() => {
      localStorage.setItem('autoflow_theme_id', 'tema-corrompido-inexistente-999')
    })
    await freshPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(freshPage.locator('html')).toHaveAttribute('data-theme', 'autoflow-original')
    await expect(freshPage.locator('.app-shell .sidebar')).toBeVisible({ timeout: 15_000 })

    await freshPage.close()
  })
})
