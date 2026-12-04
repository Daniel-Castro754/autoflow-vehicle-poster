import { expect, type Page } from '@playwright/test'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`Missing ${name}. Set isolated E2E credentials before running Playwright.`)
  }
  return value
}

export const ADMIN_CREDENTIALS = {
  email: requiredEnv('AUTOFLOW_E2E_ADMIN_EMAIL'),
  password: requiredEnv('AUTOFLOW_E2E_ADMIN_PASSWORD'),
}

export const SELLER_CREDENTIALS = {
  email: requiredEnv('AUTOFLOW_E2E_SELLER_EMAIL'),
  password: requiredEnv('AUTOFLOW_E2E_SELLER_PASSWORD'),
}

export async function blockExternalFonts(page: Page) {
  await page.route('**/*', (route) => {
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
}

export async function authenticate(
  page: Page,
  credentials: { email: string; password: string },
  options?: { themeId?: string; sidebarCollapsed?: boolean },
) {
  await blockExternalFonts(page)
  const loginRes = await page.request.post('/api/auth/login', {
    data: credentials,
  })
  expect(loginRes.ok()).toBeTruthy()
  const body = (await loginRes.json()) as { token: string }
  expect(body.token).toBeTruthy()

  await page.addInitScript(
    ({ token, themeId, collapsed }) => {
      localStorage.setItem('autoflow_token', token)
      if (themeId) {
        localStorage.setItem('autoflow_theme_id', themeId)
      }
      localStorage.setItem('autoflow_sidebar_collapsed', collapsed ? '1' : '0')
    },
    {
      token: body.token,
      themeId: options?.themeId ?? 'autoflow-original',
      collapsed: options?.sidebarCollapsed ?? false,
    },
  )

  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.app-shell .sidebar nav button').first()).toBeVisible({
    timeout: 15_000,
  })
  await page.waitForTimeout(250)
}

export async function navigateSidebar(page: Page, label: string) {
  const btn = page.locator(`.app-shell .sidebar nav button[aria-label="${label}"]`)
  await expect(btn).toBeVisible()
  await btn.click()
  await expect(btn).toHaveAttribute('aria-current', 'page')
  await page.waitForTimeout(250)
}

export async function assertNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth + 2)
}

export function parseCssRgb(value: string): [number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex) {
    const raw = hex[1]!
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ]
  }
  const rgb = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i.exec(value)
  if (!rgb) {
    throw new Error(`Unable to parse CSS color: ${value}`)
  }
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
}

export function contrastRatioFromCss(colorA: string, colorB: string): number {
  const toLuminance = ([r, g, b]: [number, number, number]) => {
    const channels = [r, g, b].map((c) => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
  }
  const lumA = toLuminance(parseCssRgb(colorA))
  const lumB = toLuminance(parseCssRgb(colorB))
  const [hi, lo] = lumA >= lumB ? [lumA, lumB] : [lumB, lumA]
  return (hi + 0.05) / (lo + 0.05)
}

export function dynamicMasks(page: Page) {
  return [page.locator('.sync')]
}
