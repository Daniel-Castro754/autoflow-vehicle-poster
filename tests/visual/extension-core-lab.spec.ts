import { expect, test } from '@playwright/test'

const fixture = `
<main>
  <button>Duplicado</button><button>Duplicado</button>
  <button hidden>Visível</button><button>Visível</button>
  <button disabled>Indisponível</button>
  <label for="record">Registro</label><input id="record" value="">
  <section data-testid="identity" data-record-id="A">
    <input type="checkbox" aria-label="Item de teste" data-record-id="B">
  </section>
  <input type="checkbox" data-testid="recreated" aria-label="Revisão" checked>
  <section aria-label="Etapa de revisão" aria-busy="true">
    <p>Carregando</p>
  </section>
</main>
`

test.describe('Extension Core: laboratório local de evidências', () => {
  test('nomes, estados e evidências contraditórias não equivalem a autorização', async ({ page }) => {
    await page.route('**/*', (route) => route.abort())
    await page.setContent(fixture)

    await expect(page.getByRole('button', { name: 'Duplicado', exact: true })).toHaveCount(2)
    await expect(page.getByRole('button', { name: 'Visível', exact: true })).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Indisponível' })).toBeDisabled()
    await expect(page.getByLabel('Registro', { exact: true })).toHaveValue('')

    const identity = await page.getByTestId('identity').evaluate((row) => {
      const control = row.querySelector('input')
      return {
        rowId: row.getAttribute('data-record-id'),
        controlId: control?.getAttribute('data-record-id'),
      }
    })
    expect(identity).toEqual({ rowId: 'A', controlId: 'B' })
    expect(identity.rowId).not.toBe(identity.controlId)

    const review = page.getByTestId('recreated')
    await expect(review).toBeChecked()
    const oldControl = await review.elementHandle()
    if (!oldControl) throw new Error('Fixture control missing')
    await review.evaluate((element) => {
      const replacement = element.cloneNode(true) as HTMLInputElement
      replacement.checked = false
      element.replaceWith(replacement)
    })
    expect(await oldControl.evaluate((element) => element.isConnected)).toBe(false)
    await oldControl.dispose()
    await expect(review).not.toBeChecked()

    const stage = page.getByRole('region', { name: 'Etapa de revisão' })
    await expect(stage).toHaveAttribute('aria-busy', 'true')
    await expect(stage.getByRole('button')).toHaveCount(0)
  })

  test('coleta monotônica em 30 fixtures locais por cenário', async ({ page }, testInfo) => {
    await page.route('**/*', (route) => route.abort())
    const samples = []
    for (const count of [1, 20, 100]) {
      for (let index = 0; index < 30; index++) {
        const rows = '<div data-sample>Item sintético</div>'.repeat(count)
        await page.setContent('<main>' + rows + '</main>')
        const driverStart = performance.now()
        const observation = await page.evaluate(async () => {
          const browserPerformance = performance as Performance & {
            memory?: { usedJSHeapSize: number }
          }
          const heapBefore = browserPerformance.memory?.usedJSHeapSize
          const entries: PerformanceEntry[] = []
          const supported = PerformanceObserver.supportedEntryTypes.includes('longtask')
          const observer = supported
            ? new PerformanceObserver((list) => entries.push(...list.getEntries()))
            : null
          observer?.observe({ entryTypes: ['longtask'] })
          let observedCount = 0
          let durationMs = 0
          try {
            const start = performance.now()
            observedCount = document.querySelectorAll('[data-sample]').length
            durationMs = performance.now() - start
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
            if (observer) entries.push(...observer.takeRecords())
          } finally {
            observer?.disconnect()
          }
          const heapAfter = browserPerformance.memory?.usedJSHeapSize
          const heapDeltaBytes =
            typeof heapBefore === 'number' && typeof heapAfter === 'number'
              ? heapAfter - heapBefore
              : null
          return {
            observedCount,
            durationMs,
            domQueries: 1,
            heapDeltaBytes,
            longTasks: supported ? entries.length : null,
          }
        })
        const driverDurationMs = performance.now() - driverStart
        expect(observation.observedCount).toBe(count)
        expect(observation.durationMs).toBeGreaterThanOrEqual(0)
        samples.push({
          scenario: 'synthetic-dom-' + count,
          sampleId: String(index),
          result: 'correct',
          driverDurationMs,
          ...observation,
        })
      }
    }
    expect(samples).toHaveLength(90)
    await testInfo.attach('extension-core-local-measurements', {
      body: JSON.stringify({ schema: 1, kind: 'instrumentation-smoke', samples }, null, 2),
      contentType: 'application/json',
    })
  })
})
