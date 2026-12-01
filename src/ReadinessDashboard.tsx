import { CentralAutonomyPanel } from './CentralAutonomyPanel'
import { useCallback, useEffect, useState } from 'react'
import { isAbortError } from './api-client'
import {
  ArrowRight,
  ChevronDown,
  ClipboardCheck,
  DatabaseBackup,
  FolderSearch,
  RefreshCcw,
  RotateCcw,
  ShieldCheck,
  Wrench,
} from 'lucide-react'
import type {
  ReadinessCheck,
  ReadinessSection,
  ReadinessStatus,
} from './central-autonomy-view-model'

type BackupEntry = { id: string; createdAt: string }
type VerifiedBackup = {
  id: string
  verifiedAt: string
  createdAt: string
  databaseBytes: number
  imageCount: number
  vaultIncluded: boolean
  integrity: 'verified'
  restoreTested: false
}

type RestoredBackupTest = {
  id: string
  testedAt: string
  createdAt: string
  databaseBytes: number
  imageCount: number
  vaultIncluded: boolean
  vehicleCount: number
  accountCount: number
  organizationCount: number
  restoredFiles: true
  databaseOpened: true
  applicationStarted: false
  bootProbePassed: true
  probeDatabaseReadOnly: true
  backgroundWorkersStarted: false
  dpapiValidated: false
  temporaryRemoved: true
}

type GuidedAction = {
  id: string
  checkId: string
  priority: 'critical' | 'high' | 'normal' | 'verification'
  title: string
  summary: string
  reason: string
  steps: string[]
  destination: string
  destinationLabel: string
  safety: string
  requiresHumanApproval: true
  performsChanges: false
}

const guidancePriority: Record<GuidedAction['priority'], string> = {
  critical: 'Prioridade alta · publicações e dados',
  high: 'Prioridade de operação',
  normal: 'Ajuste de configuração',
  verification: 'Verificação recomendada',
}

type Report = {
  generatedAt: string
  evidence: string
  status: 'ready' | 'attention' | 'idle'
  summary: { attention: number; configured: number; inactive: number; unverified: number }
  checks: ReadinessCheck[]
  guides: GuidedAction[]
  automation: {
    enabled: boolean
    autoPublish: boolean
    autoAdvance: boolean
    lastStatus: string | null
    basicCandidates: number
    activeGroups: number
    totalProfiles: number
    recentProfiles: number
    pausedProfiles: number
  }
}

const textByStatus: Record<ReadinessStatus, string> = {
  ok: 'Configurado',
  attention: 'Atenção',
  inactive: 'Desativado',
  unknown: 'Não verificado',
}

const pillByStatus: Record<ReadinessStatus, string> = {
  ok: 'sa-pill sa-pill--ok',
  attention: 'sa-pill sa-pill--warning',
  inactive: 'sa-pill',
  unknown: 'sa-pill',
}

const sectionTitles: Array<{ id: ReadinessSection; title: string }> = [
  { id: 'security', title: 'Segurança e recuperação' },
  { id: 'integrations', title: 'Integrações externas' },
  { id: 'automation', title: 'Autonomia e publicações' },
]

function displayMoment(iso: string) {
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime())
    ? '—'
    : parsed.toLocaleString('pt-BR', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
}

export function ReadinessDashboard({
  api,
  navigate,
}: {
  api: <T = unknown>(path: string, options?: RequestInit) => Promise<T>
  navigate: (page: string) => void
}) {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshSignal, setRefreshSignal] = useState(0)
  const [expandedGuide, setExpandedGuide] = useState<string | null>(null)
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({})
  const [integrationsExpanded, setIntegrationsExpanded] = useState<boolean | null>(null)
  const [backupCopies, setBackupCopies] = useState<BackupEntry[] | null>(null)
  const [backupListError, setBackupListError] = useState('')
  const [backupResult, setBackupResult] = useState<VerifiedBackup | null>(null)
  const [backupVerifying, setBackupVerifying] = useState<string | null>(null)
  const [backupLoading, setBackupLoading] = useState(false)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [restoredResult, setRestoredResult] = useState<RestoredBackupTest | null>(null)

  async function listBackups() {
    setBackupLoading(true)
    setBackupListError('')
    setBackupResult(null)
    setRestoredResult(null)
    try {
      const found = await api<{ available: boolean; backups: BackupEntry[] }>('/health/backups')
      setBackupCopies(found.backups)
      if (!found.available) setBackupListError('Pasta backups não encontrada neste servidor.')
    } catch {
      setBackupCopies(null)
      setBackupListError(
        'Não foi possível listar backups. Confira o acesso de administrador; cópias globais não são liberadas para instalações com várias empresas.',
      )
    } finally {
      setBackupLoading(false)
    }
  }

  async function verifyBackup(backupId: string) {
    if (
      !window.confirm(
        'Conferir somente a integridade da cópia ' +
          backupId +
          '? Nenhum arquivo será restaurado ou alterado. A leitura pode levar alguns minutos.',
      )
    )
      return
    setBackupVerifying(backupId)
    setBackupResult(null)
    setRestoredResult(null)
    setBackupListError('')
    try {
      const result = await api<VerifiedBackup>('/health/backups/verify', {
        method: 'POST',
        body: JSON.stringify({ backupId }),
      })
      setBackupResult(result)
    } catch {
      setBackupListError(
        'A cópia selecionada não foi validada. Verifique o resultado no servidor e preserve o backup original.',
      )
    } finally {
      setBackupVerifying(null)
    }
  }

  async function restoreTest(backupId: string) {
    if (
      !window.confirm(
        'Executar ENSAIO de restauração da cópia ' +
          backupId +
          ' em pasta temporária? O AutoFlow não será iniciado nem os seus dados atuais alterados. ' +
          'Os arquivos temporários serão eliminados depois da validação. Pode levar até três minutos.',
      )
    )
      return
    setRestoring(backupId)
    setRestoredResult(null)
    setBackupListError('')
    try {
      const result = await api<RestoredBackupTest>('/health/backups/restore-drill', {
        method: 'POST',
        body: JSON.stringify({ backupId, confirmation: 'TESTAR_RESTAURACAO_ISOLADA' }),
      })
      setRestoredResult(result)
    } catch {
      setBackupListError(
        'O ensaio de restauração não foi concluído. Mantenha o backup original e verifique o disco temporário do servidor se houve falha de limpeza.',
      )
    } finally {
      setRestoring(null)
    }
  }

  const load = useCallback(async () => {
    setRefreshing(true)
    setRefreshSignal((count) => count + 1)
    try {
      const response = await api<Report>('/health/readiness')
      setReport(response)
      setError('')
    } catch {
      setError('Não foi possível atualizar o diagnóstico. Confira a conexão e sua permissão.')
    } finally {
      setRefreshing(false)
    }
  }, [api])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    // Passive snapshots only; never trigger credential tests or publication actions.
    async function poll() {
      if (!active) return
      try {
        const result = await api<Report>('/health/readiness', { signal: controller.signal })
        if (active) {
          setReport(result)
          setError('')
        }
      } catch (cause) {
        if (active && !isAbortError(cause))
          setError('Não foi possível consultar o diagnóstico. Últimos dados exibidos.')
      } finally {
        if (active) timer = setTimeout(() => void poll(), 60_000)
      }
    }
    void poll()
    return () => {
      active = false
      controller.abort()
      clearTimeout(timer)
    }
  }, [api])

  const criticalChecks =
    report?.checks.filter(
      (item) => item.status === 'attention' && (item.id === 'vault' || item.id === 'jobs'),
    ) ?? []
  const attentionChecksCount = report?.summary.attention ?? 0
  const criticalGuidesCount =
    report?.guides.filter((g) => g.priority === 'critical' || g.priority === 'high').length ?? 0

  const renderBackupTools = () => (
    <div className="readiness-backup-panel" style={{ marginBottom: 0 }}>
      <h3 className="readiness-backup-heading">
        <DatabaseBackup size={16} aria-hidden="true" />
        Verificação e ensaio de restauração de backups
      </h3>
      <p className="health-note" style={{ marginBlock: '6px 10px' }}>
        Valida integridade de hashes, SQLite, fotos e cofre sem alterar dados em uso. O ensaio
        isolado restaura em pasta temporária somente leitura e remove a cópia após o teste.
      </p>
      <button
        className="readiness-button readiness-button--outline sa-button-compact"
        type="button"
        disabled={backupLoading || Boolean(backupVerifying) || Boolean(restoring)}
        onClick={() => void listBackups()}
      >
        <FolderSearch size={15} aria-hidden="true" />
        {backupLoading ? 'Buscando cópias...' : 'Localizar cópias disponíveis'}
      </button>
      {backupListError && (
        <p role="status" className="health-note" style={{ marginTop: 8, marginBottom: 0 }}>
          {backupListError}
        </p>
      )}
      {backupCopies && (
        <div className="readiness-backup-list">
          {!backupCopies.length && <p>Nenhum backup reconhecido na pasta configurada.</p>}
          {backupCopies.map((backup) => (
            <div key={backup.id} className="readiness-backup-row">
              <div className="readiness-backup-info">
                <strong>{displayMoment(backup.createdAt)}</strong>
                <small>{backup.id}</small>
              </div>
              <div className="readiness-backup-actions">
                <button
                  className="readiness-button readiness-button--outline sa-button-compact"
                  type="button"
                  disabled={Boolean(backupVerifying) || Boolean(restoring)}
                  onClick={() => void verifyBackup(backup.id)}
                >
                  <ClipboardCheck size={15} aria-hidden="true" />
                  {backupVerifying === backup.id ? 'Verificando...' : 'Verificar integridade'}
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--primary sa-button-compact"
                  disabled={Boolean(backupVerifying) || Boolean(restoring)}
                  onClick={() => void restoreTest(backup.id)}
                >
                  <DatabaseBackup size={15} aria-hidden="true" />
                  {restoring === backup.id
                    ? 'Testando restauração...'
                    : 'Ensaiar restauração isolada'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {restoredResult && (
        <p role="status" className="health-note" style={{ marginTop: 10, marginBottom: 0 }}>
          Cópia restaurada em ambiente temporário em {displayMoment(restoredResult.testedAt)}. Banco
          SQLite aberto, {restoredResult.vehicleCount} veículo(s), {restoredResult.accountCount}{' '}
          usuário(s), {restoredResult.imageCount} imagem(ns). Arquivos temporários removidos em modo
          somente leitura, sem trabalhadores de fundo.
        </p>
      )}
      {backupResult && (
        <p role="status" className="health-note" style={{ marginTop: 10, marginBottom: 0 }}>
          Integridade conferida em {displayMoment(backupResult.verifiedAt)}:{' '}
          {backupResult.imageCount} imagem(ns), banco de{' '}
          {backupResult.databaseBytes.toLocaleString('pt-BR')} bytes, cofre{' '}
          {backupResult.vaultIncluded ? 'incluído' : 'não incluído'}.
        </p>
      )}
    </div>
  )

  return (
    <section className="content readiness-dashboard" aria-label="Saúde e autonomia">
      {/* 1. Cabeçalho compacto */}
      <div className="sa-header">
        <div className="sa-header-copy">
          <span className="page-kicker">PAINEL OPERACIONAL</span>
          <h1>Saúde e autonomia</h1>
          <p>Acompanhe a orquestração central, os perfis executores e as pendências da operação.</p>
        </div>
        <div className="sa-header-actions">
          {report && (
            <span className="sa-meta-stamp">Leitura: {displayMoment(report.generatedAt)}</span>
          )}
          <button
            className="readiness-button readiness-button--outline sa-button-compact"
            type="button"
            disabled={refreshing}
            onClick={() => void load()}
          >
            <RefreshCcw size={15} aria-hidden="true" />{' '}
            {refreshing ? 'Atualizando...' : 'Atualizar tudo'}
          </button>
        </div>
      </div>

      {/* 2. Indicadores operacionais, 3. Controle central, 4. Perfis executores, 5. Pendências prioritárias, [children = 6 & 7], 8. Histórico */}
      <CentralAutonomyPanel
        api={api}
        readinessReport={report}
        readinessError={error}
        navigate={navigate}
        refreshSignal={refreshSignal}
      >
        {/* 6. Integrações, segurança e recuperação (expansível sem esconder alertas críticos) */}
        <details
          className={'sa-collapsible' + (criticalChecks.length > 0 ? ' sa-collapsible--alert' : '')}
          open={integrationsExpanded ?? criticalChecks.length > 0}
          onToggle={(event) => setIntegrationsExpanded(event.currentTarget.open)}
          aria-label="Integrações, segurança e recuperação"
        >
          <summary className="sa-collapsible-summary">
            <div className="sa-collapsible-title">
              <ShieldCheck size={16} aria-hidden="true" />
              <div>
                <strong>Integrações, segurança e recuperação</strong>
                <small>Backups, cofre de credenciais, banco, grupos e integrações externas</small>
              </div>
            </div>
            <div className="sa-collapsible-meta">
              {criticalChecks.length > 0 && (
                <span className="sa-pill sa-pill--danger">
                  {criticalChecks.length} alerta(s) crítico(s)
                </span>
              )}
              {report && attentionChecksCount > 0 && (
                <span className="sa-pill sa-pill--warning">{attentionChecksCount} atenção</span>
              )}
              {report && (
                <span className="sa-pill sa-pill--ok">{report.summary.configured} ok</span>
              )}
              <ChevronDown size={16} aria-hidden="true" />
            </div>
          </summary>
          <div className="sa-collapsible-body">
            {error && (
              <p role="status" className="health-error" style={{ margin: 0 }}>
                {error}
              </p>
            )}
            {report ? (
              <>
                <p className="health-note" style={{ margin: 0 }}>
                  {report.evidence} · Veículos candidatos:{' '}
                  <strong>{report.automation.basicCandidates}</strong> · Extensões recentes:{' '}
                  <strong>
                    {report.automation.recentProfiles}/{report.automation.totalProfiles}
                  </strong>
                  .
                </p>
                {sectionTitles.map(({ id, title }) => {
                  const checks = report.checks.filter((item) => item.section === id)
                  if (!checks.length) return null
                  return (
                    <div key={id} className="sa-pending-group">
                      <h3 className="sa-pending-group-title">{title}</h3>
                      <div className="sa-status-list">
                        {checks.map((item) => (
                          <div key={item.id} className="sa-status-row">
                            <strong>{item.title}</strong>
                            <span className={pillByStatus[item.status]}>
                              {textByStatus[item.status]}
                            </span>
                            <p>{item.detail}</p>
                            {item.page && item.page !== 'Saúde e autonomia' ? (
                              <button
                                type="button"
                                className="readiness-button readiness-button--quiet sa-button-compact"
                                onClick={() => navigate(item.page)}
                              >
                                Abrir {item.page} <ArrowRight size={13} aria-hidden="true" />
                              </button>
                            ) : (
                              <span />
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
                {renderBackupTools()}
              </>
            ) : !error ? (
              <p role="status" className="health-note" style={{ margin: 0 }}>
                Consultando indicadores do ambiente...
              </p>
            ) : null}
          </div>
        </details>

        {/* 7. Assistente de correção guiada (expansível sem esconder alertas críticos) */}
        <details
          className={'sa-collapsible' + (criticalGuidesCount > 0 ? ' sa-collapsible--alert' : '')}
          aria-label="Assistente de correção guiada"
        >
          <summary className="sa-collapsible-summary">
            <div className="sa-collapsible-title">
              <Wrench size={16} aria-hidden="true" />
              <div>
                <strong>Assistente de correção guiada</strong>
                <small>
                  Roteiros manuais passo a passo sem alterações automáticas de configuração
                </small>
              </div>
            </div>
            <div className="sa-collapsible-meta">
              {criticalGuidesCount > 0 && (
                <span className="sa-pill sa-pill--warning">
                  {criticalGuidesCount} prioritário(s)
                </span>
              )}
              <span className="sa-pill">{report?.guides.length ?? 0} roteiro(s)</span>
              <ChevronDown size={16} aria-hidden="true" />
            </div>
          </summary>
          <div className="sa-collapsible-body">
            <div className="sa-control-actions">
              <p className="health-note" style={{ margin: 0, flex: '1 1 320px' }}>
                Cada roteiro orienta a revisão manual. Marcar uma etapa apenas registra conferência
                nesta tela e não altera configurações, credenciais ou publicações.
              </p>
              {Object.values(reviewed).some(Boolean) && (
                <button
                  className="readiness-button readiness-button--quiet sa-button-compact"
                  type="button"
                  onClick={() => setReviewed({})}
                >
                  <RotateCcw size={14} aria-hidden="true" /> Limpar marcações
                </button>
              )}
            </div>

            {report && report.guides.length > 0 ? (
              <div style={{ display: 'grid', gap: 8 }}>
                {report.guides.map((guide, index) => {
                  const opened = expandedGuide === guide.id
                  const checked = guide.steps.filter(
                    (_, step) => reviewed[guide.id + ':' + step],
                  ).length
                  return (
                    <div
                      key={guide.id}
                      className={'readiness-guide' + (opened ? ' readiness-guide--open' : '')}
                    >
                      <button
                        type="button"
                        className="readiness-guide-trigger"
                        aria-expanded={opened}
                        aria-controls={'remediation-detail-' + guide.id}
                        onClick={() => setExpandedGuide(opened ? null : guide.id)}
                      >
                        <span className="readiness-guide-index" aria-hidden="true">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                        <span className="readiness-guide-copy">
                          <strong>{guide.title}</strong>
                          <small>{guide.summary}</small>
                        </span>
                        <span
                          className={
                            'readiness-guide-priority readiness-guide-priority--' + guide.priority
                          }
                        >
                          {guidancePriority[guide.priority]}
                        </span>
                        <ChevronDown
                          className="readiness-guide-chevron"
                          size={18}
                          aria-hidden="true"
                        />
                      </button>
                      {opened && (
                        <div
                          id={'remediation-detail-' + guide.id}
                          className="readiness-guide-detail"
                        >
                          <p style={{ marginTop: 0 }}>
                            <strong>Por que revisar:</strong> {guide.reason}
                          </p>
                          <ol style={{ display: 'grid', gap: 8, paddingLeft: 20 }}>
                            {guide.steps.map((step, i) => (
                              <li key={guide.id + ':' + i}>
                                <label
                                  style={{
                                    display: 'flex',
                                    gap: 8,
                                    alignItems: 'flex-start',
                                    cursor: 'pointer',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    aria-label={'Etapa ' + (i + 1) + ': ' + step}
                                    checked={Boolean(reviewed[guide.id + ':' + i])}
                                    onChange={(e) => {
                                      const value = e.target.checked
                                      setReviewed((current) => ({
                                        ...current,
                                        [guide.id + ':' + i]: value,
                                      }))
                                    }}
                                  />
                                  <span>{step}</span>
                                </label>
                              </li>
                            ))}
                          </ol>
                          <p className="health-note">
                            {checked} de {guide.steps.length} etapas conferidas ·{' '}
                            <strong>Limite de segurança:</strong> {guide.safety}
                          </p>
                          <div className="readiness-guide-actions">
                            <button
                              type="button"
                              className="readiness-button readiness-button--primary sa-button-compact"
                              onClick={() => navigate(guide.destination)}
                            >
                              {guide.destinationLabel} <ArrowRight size={15} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="readiness-button readiness-button--outline sa-button-compact"
                              disabled={refreshing}
                              onClick={() => void load()}
                            >
                              <RefreshCcw size={14} aria-hidden="true" /> Reavaliar diagnóstico
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <p className="health-note" style={{ margin: 0 }}>
                Nenhum roteiro de correção pendente no diagnóstico atual.
              </p>
            )}
          </div>
        </details>
      </CentralAutonomyPanel>
    </section>
  )
}
