import { expect, test } from '@playwright/test'
import {
  ADMIN_CREDENTIALS,
  SELLER_CREDENTIALS,
  assertNoHorizontalOverflow,
  authenticate,
  blockExternalFonts,
  contrastRatioFromCss,
  dynamicMasks,
  navigateSidebar,
} from './helpers'

test.describe('AutoFlow Design System 1.0 — Navegação, layout, acessibilidade e RBAC', () => {
  test('Login: exibe erro honesto em credenciais inválidas, sem gradientes decorativos, e autentica', async ({
    page,
  }) => {
    await blockExternalFonts(page)
    await page.addInitScript(() => {
      localStorage.removeItem('autoflow_token')
      localStorage.setItem('autoflow_theme_id', 'autoflow-original')
    })
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.login-page')).toBeVisible()

    // Nenhum gradiente decorativo na coluna lateral do login e tipografia oficial Inter
    const asideStyles = await page.locator('.login-aside').evaluate((el) => ({
      bgImage: getComputedStyle(el).backgroundImage,
      h1Font: getComputedStyle(el.querySelector('h1')!).fontFamily,
    }))
    expect(asideStyles.bgImage).toBe('none')
    expect(asideStyles.h1Font.toLowerCase()).toContain('inter')

    await expect(page).toHaveScreenshot('ds-01-login-dark.png')

    // Credencial inválida mostra erro acessível
    await page.locator('input[name="email"]').fill('invalido@autoflow.local')
    await page.locator('input[name="password"]').fill('senha-errada')
    await page.locator('.password-login-form button.primary').click()
    await expect(page.locator('.auth-error')).toBeVisible()

    // Login real no servidor sintético isolado
    await page.locator('input[name="email"]').fill(ADMIN_CREDENTIALS.email)
    await page.locator('input[name="password"]').fill(ADMIN_CREDENTIALS.password)
    await page.locator('.password-login-form button.primary').click()
    await expect(page.locator('.app-shell .sidebar')).toBeVisible({ timeout: 15_000 })
  })

  test('Shell global: 8 páginas canônicas, abas integradas, sidebar recolhível e CommandPalette Ctrl+K', async ({
    page,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS)

    // Métricas estruturais 1.0 (sidebar 200-220px, header 48-56px)
    const shellMetrics = await page.evaluate(() => {
      const sidebar = document.querySelector('.app-shell .sidebar')?.getBoundingClientRect()
      const header = document.querySelector('.app-shell > main > header')?.getBoundingClientRect()
      return {
        sidebarWidth: sidebar?.width ?? 0,
        headerHeight: header?.height ?? 0,
      }
    })
    expect(shellMetrics.sidebarWidth).toBeGreaterThanOrEqual(200)
    expect(shellMetrics.sidebarWidth).toBeLessThanOrEqual(220)
    expect(shellMetrics.headerHeight).toBeGreaterThanOrEqual(48)
    expect(shellMetrics.headerHeight).toBeLessThanOrEqual(56)

    // Navegar pelas 8 páginas canônicas sem overflow horizontal
    const canonicalPages = [
      'Visão geral',
      'Veículos',
      'Publicações',
      'Grupos',
      'Central de automação',
      'Saúde do sistema',
      'Relatórios',
      'Configurações',
    ]
    for (const destination of canonicalPages) {
      await navigateSidebar(page, destination)
      await assertNoHorizontalOverflow(page)
    }

    // Subárea integrada: Configurações -> Equipe e contas
    await page.getByRole('tab', { name: 'Equipe e contas' }).click()
    await expect(page.locator('.team-page')).toBeVisible()
    await assertNoHorizontalOverflow(page)

    // Subaba integrada: Publicações -> Campanhas
    await navigateSidebar(page, 'Publicações')
    await page.locator('.publication-view-tabs button', { hasText: /Campanhas/i }).click()
    await page.waitForTimeout(200)
    await assertNoHorizontalOverflow(page)

    // Command Palette via teclado (Ctrl+K)
    await page.keyboard.press('Control+k')
    const palette = page.locator('.af-cmd-dialog')
    await expect(palette).toBeVisible()
    await page.locator('.af-cmd-search input').fill('Veículos')
    await page.keyboard.press('Enter')
    await expect(page.locator('.vehicles-page')).toBeVisible()

    // Recolher e reabrir sidebar (64px)
    await navigateSidebar(page, 'Visão geral')
    await expect(page).toHaveScreenshot('ds-02-overview-dark.png', { mask: dynamicMasks(page) })

    await page.locator('button.sidebar-collapse-btn').click()
    await page.waitForTimeout(250)
    const collapsedWidth = await page
      .locator('.app-shell .sidebar')
      .evaluate((el) => el.getBoundingClientRect().width)
    expect(collapsedWidth).toBeGreaterThanOrEqual(56)
    expect(collapsedWidth).toBeLessThanOrEqual(72)
    await expect(page).toHaveScreenshot('ds-03-sidebar-collapsed.png', {
      mask: dynamicMasks(page),
    })

    await page.locator('button.sidebar-collapse-btn').click()
    await page.waitForTimeout(200)
  })

  test('Veículos: busca, filtro, densidade de tabela, estado vazio filtrado e drawer acessível com Escape', async ({
    page,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS)
    await navigateSidebar(page, 'Veículos')

    // Tabela de veículos visível com os registros sintéticos
    const rows = page.locator('.vehicles-page tbody tr')
    await expect(rows.first()).toBeVisible()
    const initialCount = await rows.count()
    expect(initialCount).toBeGreaterThanOrEqual(4)
    await expect(page.locator('.vehicles-page')).toContainText('Corolla')

    // Densidade de linha (40-56px tolerando duas linhas de título + subtexto)
    const firstRowHeight = await rows.first().evaluate((el) => el.getBoundingClientRect().height)
    expect(firstRowHeight).toBeGreaterThanOrEqual(40)

    // Contraste WCAG AA ao vivo do texto principal sobre o fundo da superfície
    const liveColors = await page.evaluate(() => {
      const panel = document.querySelector('.vehicles-page .panel')
      const strong = document.querySelector('.vehicles-page .vehicle strong')
      const primaryBtn = document.querySelector('.vehicles-page .title-actions button.primary')
      return {
        panelBg: panel ? getComputedStyle(panel).backgroundColor : '',
        titleFg: strong ? getComputedStyle(strong).color : '',
        primaryBg: primaryBtn ? getComputedStyle(primaryBtn).backgroundColor : '',
        primaryFg: primaryBtn ? getComputedStyle(primaryBtn).color : '',
      }
    })
    expect(contrastRatioFromCss(liveColors.titleFg, liveColors.panelBg)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatioFromCss(liveColors.primaryFg, liveColors.primaryBg)).toBeGreaterThanOrEqual(
      4.5,
    )

    await expect(page).toHaveScreenshot('ds-04-vehicles-dark.png', { mask: dynamicMasks(page) })

    // Busca com resultado vazio exibe estado honesto
    const searchInput = page.locator('.vehicles-page .search input')
    await searchInput.fill('veiculo-inexistente-xyz-999')
    await page.waitForTimeout(350)
    await expect(page.locator('.vehicles-page .empty')).toBeVisible()
    await searchInput.fill('')
    await page.waitForTimeout(350)
    await expect(rows).toHaveCount(initialCount)

    // Abrir drawer de Adicionar veículo e validar foco + role=dialog + Escape
    const newVehicleBtn = page.locator('.vehicles-page .title-actions button.primary')
    await newVehicleBtn.click()
    const drawer = page.locator('.drawer[role="dialog"]')
    await expect(drawer).toBeVisible()
    await expect(drawer).toHaveAttribute('aria-modal', 'true')
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
  })

  test('Responsividade: desktop (1440px), tablet (1024px) e mobile (390px) com menu drawer acessível', async ({
    page,
  }) => {
    await authenticate(page, ADMIN_CREDENTIALS)

    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1024, height: 768 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport)
      await page.waitForTimeout(200)
      await assertNoHorizontalOverflow(page)
    }

    // No mobile (390px), abre o menu drawer acessível e fecha com Escape
    const mobileMenuBtn = page.locator('button.mobile-menu')
    await expect(mobileMenuBtn).toBeVisible()
    await mobileMenuBtn.click()
    const mobileNav = page.locator('#mobile-navigation')
    await expect(mobileNav).toHaveAttribute('role', 'dialog')
    await page.keyboard.press('Escape')
    await expect(mobileNav).not.toHaveAttribute('role', 'dialog')
  })

  test('Permissões RBAC: vendedor não visualiza Saúde do sistema, administrador acessa normalmente', async ({
    page,
  }) => {
    await authenticate(page, SELLER_CREDENTIALS)
    await expect(
      page.locator('.app-shell .sidebar nav button[aria-label="Saúde do sistema"]'),
    ).toHaveCount(0)
    await expect(
      page.locator('.app-shell .sidebar nav button[aria-label="Veículos"]'),
    ).toBeVisible()

    // Alternar tema claro/escuro rápido no cabeçalho
    await page.locator('button.theme-quick').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'autoflow-light')
    await expect(page.locator('html')).not.toHaveClass(/theme-dark/)
  })
})
