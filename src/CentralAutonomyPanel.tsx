import { useCallback, useEffect, useRef, useState } from 'react'

type Api = <T>(path: string, options?: RequestInit) => Promise<T>
type Mode = 'disabled' | 'manual' | 'supervised' | 'full'
type Profile = {
  accountId: number
  label: string
  browserProfile: string | null
  platform: string
  desiredMode: Mode
  observed: { state: string; activeJobs: number; reviewJobs: number; guidance: string } | null
  desiredAutomaticConsumption: boolean
  acknowledgedRevision: number | null
  synchronization: {
    state: string
    protocol: number | null
    localPause: string | null
    observedAt: string | null
  }
  application: { revision: number; running: boolean; reportedAt: string } | null
  pauseRelease: { eligible: boolean; pauseId: string | null; pending: boolean }
}
type Report = {
  enforcement: 'staged_only' | 'managed_guard'
  enabled: boolean
  revision: number
  truncated: boolean
  profiles: Profile[]
  activationReadiness: {
    ready: boolean
    blockers: string[]
    activeWork: number
    compatibleAccountIds: number[]
  }
}
const blockers: Record<string, string> = {
  legacy_automation_enabled:
    'Desative piloto recorrente e publicação automática nas Configurações.',
  active_work: 'Há trabalhos ou reservas ativos. Aguarde a conclusão.',
  inventory_limit: 'Inventário de perfis excede o limite.',
  compatible_extension_required: 'Aguardando extensão compatível com a revisão atual.',
  already_managed: 'Gerenciamento central já ativado.',
}
const pauses: Record<string, string> = {
  operator_pause: 'Pausa voluntária local',
  maintenance_pause: 'Manutenção local',
  authentication_required: 'Autenticação necessária',
  facebook_not_ready: 'Marketplace não pronto',
  dispatch_failed: 'Falha de execução',
  result_conflict: 'Conflito de resultado',
  legacy_unknown: 'Pausa antiga sem motivo identificado',
  emergency_pause: 'Pausa de emergência — revisão local obrigatória',
}
function status(profile: Profile, report: Report) {
  const sync = profile.synchronization
  if (report.enforcement === 'staged_only')
    return sync.protocol === 2 && sync.state === 'received'
      ? 'Compatibilidade reportada'
      : 'Aguardando compatibilidade'
  if (profile.observed?.state === 'execution_or_review') return 'Execução ou revisão pendente'
  if (profile.observed?.state === 'server_paused') return 'Pausa no servidor'
  if (sync.state === 'not_reported') return 'Sem sinal recente'
  if (profile.pauseRelease?.pending) return 'Retomada voluntária solicitada — aguardando extensão'
  if (sync.localPause && sync.localPause !== 'none') return pauses[sync.localPause] ?? 'Pausa local'
  if (profile.application?.revision === report.revision)
    return profile.application.running
      ? 'Aplicado: consumo autorizado'
      : profile.desiredAutomaticConsumption
        ? 'Aplicado: consumo impedido'
        : 'Aplicado: consumo parado'
  return sync.state === 'received'
    ? 'Recebido, aplicação não confirmada'
    : 'Aguardando sincronização'
}
export function CentralAutonomyPanel({ api }: { api: Api }) {
  const [report, setReport] = useState<Report | null>(null)
  const [selected, setSelected] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState<
    'activate' | 'enable' | 'authorize' | 'disable' | 'resume' | null
  >(null)
  const [resumeTargets, setResumeTargets] = useState<{ accountId: number; pauseId: string }[]>([])
  const revision = useRef<number | null>(null)
  const sequence = useRef(0)
  const mutation = useRef(false)
  const accept = useCallback((next: Report) => {
    if (revision.current !== next.revision) {
      setSelected([])
      setConfirmation(null)
    }
    revision.current = next.revision
    setReport(next)
  }, [])
  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (mutation.current || signal?.aborted) return
      const id = ++sequence.current
      try {
        const next = await api<Report>('/operations/autonomy', signal ? { signal } : {})
        if (!signal?.aborted && id === sequence.current && !mutation.current) {
          accept(next)
          setError('')
        }
      } catch {
        if (!signal?.aborted && id === sequence.current && !mutation.current) {
          setReport(null)
          setConfirmation(null)
          setSelected([])
          setError(
            'Não foi possível consultar a política central. Atualize antes de enviar comandos.',
          )
        }
      }
    },
    [api, accept],
  )
  useEffect(() => {
    // Schedule the initial read outside the effect body. Cancel this
    // polling lifetime on unmount/API change, including in-flight reads.
    const controller = new AbortController()
    const refresh = () => void load(controller.signal)
    const initial = window.setTimeout(refresh, 0)
    const timer = window.setInterval(refresh, 20000)
    return () => {
      controller.abort()
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [load])
  async function apply(
    action: 'activate' | 'enable' | 'authorize' | 'disable' | 'pause' | 'resume',
  ) {
    if (!report || mutation.current) return
    if (action === 'activate' && !report.activationReadiness.ready) return
    if (action !== 'activate' && report.enforcement !== 'managed_guard') return
    if ((action === 'authorize' || action === 'disable') && !selected.length) return
    if (
      action === 'resume' &&
      (!report.enabled ||
        !resumeTargets.length ||
        resumeTargets.some(
          (t) =>
            !report.profiles.some(
              (p) =>
                p.accountId === t.accountId &&
                p.pauseRelease?.eligible &&
                p.pauseRelease.pauseId === t.pauseId,
            ),
        ))
    ) {
      setConfirmation(null)
      setError('A pausa mudou ou expirou. Atualize e selecione novamente.')
      return
    }
    if (
      action === 'enable' &&
      !report.profiles.some((p) => p.desiredMode === 'supervised' || p.desiredMode === 'full')
    )
      return
    mutation.current = true
    sequence.current++
    setBusy(true)
    setError('')
    setConfirmation(null)
    try {
      const body =
        action === 'activate'
          ? { expectedRevision: report.revision, confirm: 'activate_managed_stopped' }
          : action === 'resume'
            ? {
                expectedRevision: report.revision,
                confirm: 'release_voluntary_pauses',
                profiles: resumeTargets,
              }
            : action === 'enable' || action === 'pause'
              ? { expectedRevision: report.revision, enabled: action === 'enable' }
              : {
                  expectedRevision: report.revision,
                  profiles: selected.map((accountId) => ({
                    accountId,
                    mode: action === 'authorize' ? 'supervised' : 'disabled',
                  })),
                }
      accept(
        await api<Report>(
          '/operations/autonomy' +
            (action === 'activate' ? '/activate' : action === 'resume' ? '/resume' : ''),
          {
            method: action === 'activate' || action === 'resume' ? 'POST' : 'PATCH',
            body: JSON.stringify(body),
          },
        ),
      )
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : 'Alteração não confirmada. Atualize antes de tentar novamente.',
      )
      setReport(null)
      setSelected([])
    } finally {
      mutation.current = false
      setBusy(false)
    }
  }
  const managed = report?.enforcement === 'managed_guard'
  const eligible =
    report?.profiles.filter((p) => p.platform === 'facebook' && p.browserProfile?.trim()) ?? []
  const resumable = eligible.filter(
    (p) => selected.includes(p.accountId) && p.pauseRelease?.eligible && p.pauseRelease.pauseId,
  )
  return (
    <article className="module-card" aria-label="Central de autonomia">
      <div className="module-head">
        <div>
          <h2>Central de autonomia</h2>
          <span>Controle dos consumidores por perfil</span>
        </div>
        <button
          type="button"
          className="readiness-button readiness-button--outline"
          disabled={busy}
          onClick={() => void load()}
        >
          Atualizar
        </button>
      </div>
      {error && (
        <p role="alert" className="health-error">
          {error}
        </p>
      )}
      {!report ? (
        <p className="health-note">
          Política indisponível ou aguardando leitura. Nenhum comando habilitado.
        </p>
      ) : (
        <>
          <p className="health-note">
            {managed
              ? report.enabled
                ? 'Autorização global ligada'
                : 'Autorização global desligada'
              : 'Modo legado — controle central ainda não ativado'}{' '}
            · Revisão {report.revision}.
          </p>
          <p className="health-note">
            Gerenciamento supervisionado. A publicação automática permanece bloqueada. Aplicação
            reportada não comprova login ou publicação.
          </p>
          {!managed ? (
            <div>
              {report.activationReadiness.blockers.map((code) => (
                <p className="health-note" key={code}>
                  {blockers[code] ?? code}
                </p>
              ))}
              <button
                type="button"
                className="readiness-button readiness-button--outline"
                disabled={busy || !report.activationReadiness.ready || report.truncated}
                onClick={() => setConfirmation('activate')}
              >
                Preparar controle central (inicialmente parado)
              </button>
            </div>
          ) : (
            <>
              <div className="module-head">
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || !report.enabled}
                  onClick={() => void apply('pause')}
                >
                  Pausar todos
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={
                    busy ||
                    report.enabled ||
                    report.truncated ||
                    !report.profiles.some(
                      (p) => p.desiredMode === 'supervised' || p.desiredMode === 'full',
                    )
                  }
                  onClick={() => setConfirmation('enable')}
                >
                  Autorizar consumo global
                </button>
              </div>
              <div className="module-head">
                <label>
                  <input
                    type="checkbox"
                    checked={
                      eligible.length > 0 && eligible.every((p) => selected.includes(p.accountId))
                    }
                    disabled={busy || report.truncated || !eligible.length}
                    onChange={(e) => {
                      setConfirmation(null)
                      setSelected(e.target.checked ? eligible.map((p) => p.accountId) : [])
                    }}
                  />{' '}
                  Selecionar todos os associados ({selected.length})
                </label>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !selected.length}
                  onClick={() => setConfirmation('authorize')}
                >
                  Autorizar selecionados
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !selected.length}
                  onClick={() => setConfirmation('disable')}
                >
                  Desautorizar selecionados
                </button>
                <button
                  type="button"
                  className="readiness-button readiness-button--outline"
                  disabled={busy || report.truncated || !report.enabled || !resumable.length}
                  onClick={() => {
                    setResumeTargets(
                      resumable.map((p) => ({
                        accountId: p.accountId,
                        pauseId: p.pauseRelease.pauseId!,
                      })),
                    )
                    setConfirmation('resume')
                  }}
                >
                  Retomar pausas voluntárias ({resumable.length})
                </button>
              </div>
            </>
          )}
          {confirmation && (
            <div
              className="readiness-backup-panel"
              role="group"
              aria-label="Confirmar alteração de autonomia"
            >
              <p>
                {confirmation === 'activate'
                  ? 'Ativar gerenciamento central sem iniciar consumo. A migração não retorna ao modo legado.'
                  : confirmation === 'enable'
                    ? 'Autorizar os perfis configurados a consumir novos trabalhos supervisionados.'
                    : confirmation === 'authorize'
                      ? 'Autorizar os perfis selecionados em modo supervisionado. Se a autorização global estiver ligada, podem iniciar novos trabalhos.'
                      : confirmation === 'resume'
                        ? 'Solicitar retomada de ' +
                          resumeTargets.length +
                          ' pausa(s) voluntária(s) identificada(s). Emergência, manutenção, autenticação e revisão continuam bloqueadas. A entrega pode expirar.'
                        : 'Desautorizar os perfis selecionados para novas reservas. Trabalhos existentes serão preservados.'}
              </p>
              <button
                type="button"
                className="readiness-button readiness-button--outline"
                onClick={() => void apply(confirmation)}
                disabled={busy}
              >
                Confirmar alteração
              </button>
              <button
                type="button"
                className="readiness-button readiness-button--quiet"
                onClick={() => setConfirmation(null)}
              >
                Cancelar
              </button>
            </div>
          )}
          {report.truncated && (
            <p role="status" className="health-note">
              Lista parcial; alterações coletivas indisponíveis.
            </p>
          )}
          <div className="readiness-backup-list">
            {report.profiles.map((profile) => (
              <div key={profile.accountId} className="readiness-backup-row">
                <div className="readiness-backup-info">
                  {managed && (
                    <label>
                      <input
                        type="checkbox"
                        disabled={
                          busy ||
                          report.truncated ||
                          profile.platform !== 'facebook' ||
                          !profile.browserProfile?.trim()
                        }
                        checked={selected.includes(profile.accountId)}
                        onChange={(e) => {
                          setConfirmation(null)
                          setSelected((ids) =>
                            e.target.checked
                              ? [...ids, profile.accountId]
                              : ids.filter((id) => id !== profile.accountId),
                          )
                        }}
                      />{' '}
                      Selecionar{' '}
                    </label>
                  )}
                  <strong>{profile.label}</strong>
                  <p className="health-note">{profile.browserProfile || 'Sem associação Brave'}</p>
                  <p className="health-note">
                    {profile.desiredAutomaticConsumption
                      ? 'Desejado: consumir'
                      : 'Desejado: parado'}{' '}
                    · {status(profile, report)}
                  </p>
                  {profile.observed?.guidance && (
                    <p className="health-note">{profile.observed.guidance}</p>
                  )}
                  <small>
                    {profile.application
                      ? 'Aplicação reportada: ' +
                        new Date(profile.application.reportedAt).toLocaleString('pt-BR')
                      : profile.synchronization.observedAt
                        ? 'Último sinal: ' +
                          new Date(profile.synchronization.observedAt).toLocaleString('pt-BR')
                        : 'Nenhum sinal recente'}
                  </small>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </article>
  )
}
