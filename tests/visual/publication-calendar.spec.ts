import { expect, test } from '@playwright/test'
import {
  ADMIN_CREDENTIALS,
  SELLER_CREDENTIALS,
  authenticate,
  navigateSidebar,
  assertNoHorizontalOverflow,
} from './helpers'

test('Agenda por canal respeita o mês, a largura da tela e as permissões', async ({ page }) => {
  await authenticate(page, ADMIN_CREDENTIALS)
  await navigateSidebar(page, 'Publicações')
  await page.getByRole('button', { name: 'Fila e histórico' }).click()
  await page.getByText('Calendário e canais', { exact: true }).click()
  const panel = page.locator('.channel-calendar')
  await expect(panel).toBeVisible()
  const month = panel.locator('.channel-toolbar strong').first()
  const original = await month.textContent()
  await panel.getByRole('button', { name: 'Próximo mês' }).click()
  await expect(month).not.toHaveText(original!)
  await panel.getByRole('button', { name: 'Mês anterior' }).click()
  await expect(month).toHaveText(original!)
  const first = panel.locator('.channel-calendar-grid button').first()
  await first.click()
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.getByText(/Canais adicionais desativados/)).toBeVisible()
  await expect(panel.locator('form')).toHaveCount(0)
  await assertNoHorizontalOverflow(page)
  await page.setViewportSize({ width: 390, height: 850 })
  await assertNoHorizontalOverflow(page)
})
test('Vendedor sem controles administrativos da agenda', async ({ page }) => {
  await authenticate(page, SELLER_CREDENTIALS)
  await navigateSidebar(page, 'Publicações')
  await page.getByRole('button', { name: 'Fila e histórico' }).click()
  await expect(page.getByText('Calendário e canais', { exact: true })).toHaveCount(0)
})
