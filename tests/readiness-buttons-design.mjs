import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ui = readFileSync('src/ReadinessDashboard.tsx', 'utf8')
const css = readFileSync('src/styles.css', 'utf8')

// Visual refinements must not alter security confirmation or backend endpoints.
for (const path of [
  '/health/readiness',
  '/health/backups',
  '/health/backups/verify',
  '/health/backups/restore-drill',
])
  assert(ui.includes(path), 'Required endpoint unchanged: ' + path)

assert(ui.includes("confirmation: 'TESTAR_RESTAURACAO_ISOLADA'"))
assert(ui.includes('window.confirm('))
for (const action of [
  'onClick={() => void listBackups()}',
  'onClick={() => void verifyBackup(backup.id)}',
  'onClick={() => void restoreTest(backup.id)}',
  'onClick={() => navigate(guide.destination)}',
  'onClick={() => void load()}',
])
  assert(ui.includes(action), 'Interactive control not wired: ' + action)

for (const classname of [
  'readiness-guide-trigger',
  'readiness-guide-chevron',
  'readiness-guide-actions',
  'readiness-button--primary',
  'readiness-button--outline',
  'readiness-button--quiet',
  'readiness-backup-actions',
]) {
  assert(ui.includes(classname), 'UI must use class: ' + classname)
  assert(css.includes('.' + classname), 'Design style must define class: ' + classname)
}

assert(css.includes('.theme-dark .readiness-dashboard'), 'Provide dark-theme support')
assert(css.includes(':focus-visible'), 'Include keyboard focus')
assert(css.includes(':disabled'), 'Include disabled states')
assert(css.includes('@media (max-width: 700px)'), 'Include small-screen layouts')
console.log(
  '✓ Readiness buttons: actions preserved, backup confirmation retained, focus and dark theme styled',
)

const autonomy = readFileSync('src/CentralAutonomyPanel.tsx', 'utf8')
const normalizedAutonomy = autonomy.replace(/\s+/g, ' ')
assert(ui.includes('<CentralAutonomyPanel api={api} />'))
for (const fragment of [
  'expectedRevision: report.revision',
  "confirm: 'activate_managed_stopped'",
  "confirm: 'dispatch_manual_execution'",
  '/operations/autonomy/dispatch',
  "onClick={() => void apply('pause')}",
  'Confirmar alteração',
  'Selecionar todos os associados',
  'Autorização global desligada',
  'Recebido, aplicação não confirmada',
  'Sem sinal recente',
  'Estado desejado:',
  'Estado efetivo:',
  'Autônomo completo (full)',
  'Disparar execução manual',
  'Histórico do orquestrador',
  'command_state_unavailable',
  'Diagnóstico operacional:',
  'Política: enviada rev.',
  'Em recuperação',
  'report.activationReadiness.ready',
  'window.setInterval',
  'mutation.current',
  'report.truncated',
])
  assert(normalizedAutonomy.includes(fragment), 'Central autonomy panel missing: ' + fragment)
assert(!autonomy.includes('/extension/jobs/'), 'Panel must not dispatch jobs or publish')
console.log(
  '✓ Central autonomy panel: revision-bound actions, confirmation, batch selection and status wiring.',
)

for (const fragment of [
  'const controller = new AbortController()',
  'window.setTimeout(refresh, 0)',
  'window.setInterval(refresh, 20000)',
  'controller.abort()',
  'window.clearTimeout(initial)',
  'window.clearInterval(timer)',
  '!signal?.aborted && id === sequence.current && !mutation.current',
])
  assert(normalizedAutonomy.includes(fragment), 'Autonomy polling lifecycle missing: ' + fragment)
assert(!normalizedAutonomy.includes('window.clearInterval(timer); sequence.current++'))
assert(!autonomy.includes('window.clearInterval(timer);sequence.current++'))
console.log('✓ Central autonomy polling: deferred initial read, cleanup and stale response fences.')

for (const fragment of [
  'release_voluntary_pauses',
  'Retomar pausas voluntárias',
  'resumeTargets',
  'p.pauseRelease?.eligible && p.pauseRelease.pauseId === t.pauseId',
  "action === 'resume' ? '/resume'",
  'Pausa de emergência — revisão local obrigatória',
  'Retomada voluntária solicitada',
])
  assert(normalizedAutonomy.includes(fragment), 'Voluntary resume panel missing: ' + fragment)
const popup = readFileSync('extension/popup.js', 'utf8')
const normalizedPopup = popup.replace(/\s+/g, ' ')
for (const fragment of [
  "centralManagedSeen ? 'emergency_pause' : 'operator_pause'",
  'releasedEmergencyPause',
  'window.confirm(',
  'Revisar pausa de emergência',
])
  assert(normalizedPopup.includes(fragment), 'Emergency review control missing: ' + fragment)
console.log(
  '✓ Voluntary release UI: explicit confirmation, selected generations and separate emergency review.',
)
