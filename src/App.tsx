import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import GoogleSignIn from './GoogleSignIn'
import { authFetch } from './auth-api'
import {
  AlertTriangle,
  BarChart3,
  Bell,
  Bot,
  Car,
  Check,
  CheckCheck,
  ChevronDown,
  CircleAlert,
  Info,
  Layers,
  LayoutDashboard,
  Laptop,
  LogOut,
  Menu,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Pencil,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import {
  ApiError,
  classifyApiFailure,
  createResilientRequestClient,
  inferToastTone,
  isAbortError,
  shouldUpdateSyncTimestamp,
  type ApiHealthStatus,
  type ToastTone,
} from './api-client'
import { formatSyncClock } from './ui/format'
import { CommandPalette } from './ui/CommandPalette'
import {
  NAV_GROUPS,
  canAccessPage,
  groupTitleForPage,
  resolveNavigationTarget,
  type CanonicalPage,
  type PublicationsTab,
  type SettingsArea,
} from './navigation'
import { OverviewView, PublicationsView, ReportsView, SettingsView } from './Views'
import { calculateTeamSummary } from './management-metrics'
import { DrawerFocusGuard } from './DrawerFocusGuard'
import VehiclesView, { type VehicleRecord } from './Vehicles'
import { AiCenterView } from './AiCenterView'
import { ReadinessDashboard } from './ReadinessDashboard'
import { ProfileCapacityEditor } from './ProfileCapacityEditor'
import { GroupsIntelligenceView } from './GroupsIntelligenceView'

type Vehicle = VehicleRecord & { updated?: string }
type TeamUser = {
  id: number
  name: string
  email: string
  role: 'admin' | 'seller'
  active: number
}
type CurrentUser = { id: number; name: string; email: string; role: 'admin' | 'seller' }
type SocialAccount = {
  id: number
  userId: number
  label: string
  platform: string
  status: string
  browserProfile: string
  lastSeenAt?: string
  automationPaused?: number
  automationPauseReason?: string
  automationPausedAt?: string
}
type OperationalStats = {
  vehicles: {
    total: number
    ready: number
    attention: number
    soldPendingRemoval: number
    soldRemovalOverdue: number
  }
}

const seed: Vehicle[] = [
  {
    id: 1,
    year: 2022,
    make: 'Toyota',
    model: 'Corolla',
    trim: 'XEi 2.0',
    price: 119900,
    km: 42500,
    seller: 'Marina Costa',
    initials: 'MC',
    status: 'Pronto',
    color: '#dce8ef',
    updated: 'há 12 min',
  },
  {
    id: 2,
    year: 2021,
    make: 'Jeep',
    model: 'Compass',
    trim: 'Longitude',
    price: 134500,
    km: 51820,
    seller: 'Rafael Lima',
    initials: 'RL',
    status: 'Publicado',
    color: '#dedbd3',
    updated: 'há 38 min',
  },
  {
    id: 3,
    year: 2023,
    make: 'Volkswagen',
    model: 'T-Cross',
    trim: 'Comfortline',
    price: 128900,
    km: 22300,
    seller: 'Marina Costa',
    initials: 'MC',
    status: 'Rascunho',
    color: '#d9e2e6',
    updated: 'há 1h',
  },
  {
    id: 4,
    year: 2020,
    make: 'Honda',
    model: 'Civic',
    trim: 'Touring',
    price: 139990,
    km: 68100,
    seller: 'Lucas Alves',
    initials: 'LA',
    status: 'Atenção',
    color: '#e7e4de',
    updated: 'há 2h',
  },
  {
    id: 5,
    year: 2024,
    make: 'Chevrolet',
    model: 'Tracker',
    trim: 'Premier',
    price: 154900,
    km: 8900,
    seller: 'Rafael Lima',
    initials: 'RL',
    status: 'Pronto',
    color: '#d9e0df',
    updated: 'há 3h',
  },
]

const API = import.meta.env.VITE_API_URL || '/api'
const apiClient = createResilientRequestClient({
  baseUrl: API,
  timeoutMs: 20_000,
  maxReadRetries: 2,
  baseBackoffMs: 250,
  maxBackoffMs: 1500,
})
const request = apiClient.request
const NAV_ICONS: Record<CanonicalPage, typeof Car> = {
  'Visão geral': LayoutDashboard,
  Veículos: Car,
  Publicações: Send,
  Grupos: Layers,
  'Central de automação': Bot,
  'Saúde do sistema': ShieldCheck,
  Relatórios: BarChart3,
  Configurações: Settings,
}

const navGroups = NAV_GROUPS.map((group) => ({
  id: group.id,
  title: group.title,
  items: group.items.map((item) => [item.label, NAV_ICONS[item.label]] as const),
}))

function storedStringList(key: string) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem('autoflow_token') || '')
  const [authError, setAuthError] = useState('')
  const [loading, setLoading] = useState(Boolean(token))
  const [active, setActive] = useState<CanonicalPage>('Veículos')
  const [publicationsTabRequest, setPublicationsTabRequest] = useState<{
    tab: PublicationsTab
    nonce: number
  }>({ tab: 'central', nonce: 0 })
  const [activePublicationsTab, setActivePublicationsTab] = useState<PublicationsTab>('central')
  const [settingsAreaRequest, setSettingsAreaRequest] = useState<{
    area: SettingsArea
    nonce: number
  }>({ area: 'general', nonce: 0 })
  const [activeSettingsArea, setActiveSettingsArea] = useState<SettingsArea>('general')
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [inventoryVersion, setInventoryVersion] = useState(0)
  const [vehicles, setVehicles] = useState<Vehicle[]>(token ? [] : seed)
  const [operationalStats, setOperationalStats] = useState<OperationalStats | null>(null)
  const [toast, setToast] = useState<{ message: string; tone: ToastTone } | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const [organizationName, setOrganizationName] = useState('AutoPrime Veículos')
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    localStorage.getItem('autoflow_theme') === 'dark' ? 'dark' : 'light',
  )
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [accountMenuOpen, setAccountMenuOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem('autoflow_sidebar_collapsed') === '1',
  )
  const [apiStatus, setApiStatus] = useState<ApiHealthStatus>('online')
  const apiStatusRef = useRef<ApiHealthStatus>('online')
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null)
  const lastSyncedAtRef = useRef<number | null>(null)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null)
  const mobileSidebarRef = useRef<HTMLElement>(null)

  const notify = useCallback((message: string, tone?: ToastTone, durationMs?: number) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
    const text = message.trim()
    if (!text) {
      setToast(null)
      return
    }
    const resolvedTone = tone ?? inferToastTone(text)
    setToast({ message: text, tone: resolvedTone })
    const ttl =
      durationMs ?? (resolvedTone === 'error' ? 5000 : resolvedTone === 'warning' ? 4000 : 3000)
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast(null)
    }, ttl)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
        toastTimerRef.current = null
      }
    }
  }, [])

  const markApiHealth = useCallback((next: ApiHealthStatus) => {
    if (apiStatusRef.current !== next) {
      apiStatusRef.current = next
      setApiStatus(next)
    }
  }, [])

  const markApiHealthy = useCallback((now = Date.now()) => {
    const prevStatus = apiStatusRef.current
    if (prevStatus !== 'online') {
      apiStatusRef.current = 'online'
      setApiStatus('online')
    }
    if (shouldUpdateSyncTimestamp(lastSyncedAtRef.current, now, prevStatus)) {
      lastSyncedAtRef.current = now
      setLastSyncedAt(now)
    }
  }, [])
  useEffect(() => {
    if (!mobileMenuOpen) return
    const wide = window.matchMedia('(min-width: 901px)')
    const onResize = () => {
      if (wide.matches) setMobileMenuOpen(false)
    }
    wide.addEventListener('change', onResize)
    return () => wide.removeEventListener('change', onResize)
  }, [mobileMenuOpen])
  useEffect(() => {
    if (!mobileMenuOpen) return
    const sidebar = mobileSidebarRef.current
    if (!sidebar) return
    const opener = mobileMenuButtonRef.current
    const oldOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const controls = () =>
      [...sidebar.querySelectorAll<HTMLButtonElement>('button:not([disabled])')].filter(
        (button) => button.getClientRects().length > 0,
      )
    ;(sidebar.querySelector<HTMLButtonElement>('.sidebar-close') || controls()[0])?.focus()
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMobileMenuOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const buttons = controls()
      const first = buttons[0]
      const last = buttons[buttons.length - 1]
      if (!first || !last) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    sidebar.addEventListener('keydown', handleKey)
    return () => {
      sidebar.removeEventListener('keydown', handleKey)
      document.body.style.overflow = oldOverflow
      opener?.focus()
    }
  }, [mobileMenuOpen])
  const [readNotificationIds, setReadNotificationIds] = useState<string[]>(() =>
    storedStringList('autoflow_notifications_read_ids'),
  )
  const [dismissedNotificationIds, setDismissedNotificationIds] = useState<string[]>(() =>
    storedStringList('autoflow_notifications_dismissed_ids'),
  )
  const [team, setTeam] = useState<TeamUser[]>([])
  const [accounts, setAccounts] = useState<SocialAccount[]>([])
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null)

  const navigate = useCallback(
    (destination: string) => {
      const target = resolveNavigationTarget(destination, currentUser?.role)
      setActive(target.page)
      if (target.publicationsTab) {
        setActivePublicationsTab(target.publicationsTab)
        setPublicationsTabRequest((prev) => ({
          tab: target.publicationsTab!,
          nonce: prev.nonce + 1,
        }))
      }
      if (target.settingsArea) {
        setActiveSettingsArea(target.settingsArea)
        setSettingsAreaRequest((prev) => ({
          area: target.settingsArea!,
          nonce: prev.nonce + 1,
        }))
      }
      setMobileMenuOpen(false)
      setAccountMenuOpen(false)
    },
    [currentUser?.role],
  )

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setNotificationsOpen(false)
        setAccountMenuOpen(false)
        setCommandPaletteOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [])

  const clearSession = useCallback((message = '') => {
    localStorage.removeItem('autoflow_token')
    setToken('')
    setLoading(false)
    setVehicles([])
    setTeam([])
    setAccounts([])
    setCurrentUser(null)
    setAuthError(message)
  }, [])

  const api = useCallback(
    async <T = Record<string, unknown>,>(path: string, options: RequestInit = {}): Promise<T> => {
      try {
        const result = await request<T>(token, path, options)
        markApiHealthy()
        return result
      } catch (error) {
        if (isAbortError(error)) {
          throw error
        }
        if (error instanceof ApiError && error.status === 401) {
          const message = 'Sua sessão expirou. Entre novamente.'
          clearSession(message)
          throw new Error(message, { cause: error })
        }
        const nextHealth = classifyApiFailure(error, options)
        if (nextHealth !== null) {
          markApiHealth(nextHealth)
        }
        if (error instanceof ApiError) throw Object.assign(error, { missing: error.missing })
        console.error('AutoFlow: falha inesperada na API', {
          path: path.split('?')[0],
          type: error instanceof Error ? error.name : 'UnknownError',
        })
        throw error
      }
    },
    [token, clearSession, markApiHealth, markApiHealthy],
  )

  // Bounded automatic recovery probe ONLY when API is marked offline or degraded.
  useEffect(() => {
    if (!token || apiStatus === 'online') return
    let active = true
    let attempt = 0
    let timer: number | null = null
    let controller: AbortController | null = null

    const schedule = () => {
      const delayMs = Math.min(30_000, 5_000 * 2 ** attempt)
      timer = window.setTimeout(async () => {
        if (!active) return
        controller = new AbortController()
        try {
          const res = await fetch(`${API}/health`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
          })
          if (active && res.ok) {
            markApiHealthy()
            return
          }
        } catch {
          // Still unavailable; schedule next bounded probe.
        }
        if (active) {
          attempt = Math.min(attempt + 1, 4)
          schedule()
        }
      }, delayMs)
    }
    schedule()

    return () => {
      active = false
      if (timer !== null) window.clearTimeout(timer)
      controller?.abort()
    }
  }, [token, apiStatus, markApiHealthy])

  const loadVehicles = useCallback(async () => {
    try {
      const [data, stats] = await Promise.all([
        api<{ vehicles: Vehicle[] }>('/vehicles/paged?page=1&limit=25'),
        api<OperationalStats>('/stats/global'),
      ])
      setVehicles(data.vehicles)
      setInventoryVersion((value) => value + 1)
      setOperationalStats(stats)
    } catch (error) {
      if (token && !isAbortError(error))
        notify(
          error instanceof Error ? error.message : 'Não foi possível atualizar o estoque.',
          'error',
        )
    } finally {
      setLoading(false)
    }
  }, [api, token, notify])

  const loadTeam = useCallback(async () => {
    try {
      const data = await api<{ users: TeamUser[]; accounts: SocialAccount[] }>('/team')
      setTeam(data.users)
      setAccounts(data.accounts)
    } catch (error) {
      if (!isAbortError(error))
        notify(error instanceof Error ? error.message : 'Erro ao carregar equipe', 'error')
    }
  }, [api, notify])

  const loadOrganizationName = useCallback(async () => {
    try {
      const data = await api<{ organization: { name: string } }>('/settings')
      setOrganizationName(data.organization.name)
    } catch {
      /* login flow handles invalid sessions */
    }
  }, [api])

  useEffect(() => {
    if (!token) return
    let active = true
    const controller = new AbortController()
    const opts = { signal: controller.signal }
    // Independent resources must not hide a successfully loaded account when
    // inventory, reports or team endpoints fail. Always leave loading state.
    void Promise.allSettled([
      request<{ vehicles: Vehicle[] }>(token, '/vehicles/paged?page=1&limit=25', opts),
      request<OperationalStats>(token, '/stats/global', opts),
      request<{ organization: { name: string } }>(token, '/settings', opts),
      request<{ users: TeamUser[]; accounts: SocialAccount[] }>(token, '/team', opts),
      request<{ user: CurrentUser }>(token, '/me', opts),
    ])
      .then(([stock, stats, settings, teamData, me]) => {
        if (!active) return
        if (stock.status === 'fulfilled') setVehicles(stock.value.vehicles)
        if (stats.status === 'fulfilled') setOperationalStats(stats.value)
        if (settings.status === 'fulfilled') setOrganizationName(settings.value.organization.name)
        if (teamData.status === 'fulfilled') {
          setTeam(teamData.value.users)
          setAccounts(teamData.value.accounts)
        }
        if (me.status === 'fulfilled') setCurrentUser(me.value.user)
        const failures = [stock, stats, settings, teamData, me].filter(
          (result) => result.status === 'rejected' && !isAbortError(result.reason),
        ) as PromiseRejectedResult[]
        if (failures.length === 0) {
          markApiHealthy()
        } else if (
          failures.some(
            (result) => result.reason instanceof ApiError && result.reason.status === 401,
          )
        ) {
          clearSession('Sua sessão expirou. Entre novamente.')
        } else if (failures.length) {
          if (failures.length >= 5) {
            markApiHealth('offline')
          } else {
            markApiHealth('degraded')
            const now = Date.now()
            lastSyncedAtRef.current = now
            setLastSyncedAt(now)
          }
          const reason: unknown = failures[0]?.reason
          const detail = reason instanceof Error ? reason.message : 'Verifique a conexão da API.'
          notify(
            `Alguns dados não foram carregados (${failures.length}/5). ${detail}`,
            failures.length >= 5 ? 'error' : 'warning',
            5000,
          )
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [token, clearSession, markApiHealth, markApiHealthy, notify])

  function changeTheme(next: 'light' | 'dark') {
    setTheme(next)
    localStorage.setItem('autoflow_theme', next)
  }

  function toggleSidebarCollapsed() {
    setSidebarCollapsed((prev) => {
      const next = !prev
      localStorage.setItem('autoflow_sidebar_collapsed', next ? '1' : '0')
      return next
    })
  }

  const notifications = useMemo(() => {
    const items: { id: string; title: string; detail: string; page: string; tone: string }[] = []
    const attention =
      operationalStats?.vehicles.attention ?? vehicles.filter((v) => v.status === 'Atenção').length
    const ready =
      operationalStats?.vehicles.ready ?? vehicles.filter((v) => v.status === 'Pronto').length
    const waiting = accounts.filter((a) => {
      const stamp = a.lastSeenAt
        ? Date.parse(
            /(?:Z|[+-]\d\d:\d\d)$/.test(a.lastSeenAt)
              ? a.lastSeenAt
              : a.lastSeenAt.replace(' ', 'T') + 'Z',
          )
        : NaN
      return a.status !== 'connected' || !Number.isFinite(stamp) || Date.now() - stamp > 5 * 60_000
    }).length
    const soldPendingRemoval = operationalStats?.vehicles.soldPendingRemoval ?? 0
    const overdue = operationalStats?.vehicles.soldRemovalOverdue ?? 0
    if (attention)
      items.push({
        id: `attention-${attention}`,
        title: `${attention} veículo${attention > 1 ? 's' : ''} precisa${attention > 1 ? 'm' : ''} de atenção`,
        detail: 'Revise os dados antes de colocar na fila.',
        page: 'Veículos',
        tone: 'red',
      })
    if (ready)
      items.push({
        id: `ready-${ready}`,
        title: `${ready} veículo${ready > 1 ? 's' : ''} pronto${ready > 1 ? 's' : ''} para publicar`,
        detail: 'Distribua o estoque entre os perfis disponíveis.',
        page: 'Publicações',
        tone: 'amber',
      })
    if (soldPendingRemoval)
      items.push({
        id: `sold-removal-${soldPendingRemoval}-${overdue}`,
        title: `${soldPendingRemoval} veículo${soldPendingRemoval > 1 ? 's' : ''} vendido${soldPendingRemoval > 1 ? 's' : ''} aguardando remoção do anúncio`,
        detail: overdue
          ? 'Já passou de 24h: remova o anúncio no Facebook e confirme em Publicações.'
          : 'A Meta exige remover o anúncio em até 24h após a venda.',
        page: 'Publicações',
        tone: overdue ? 'red' : 'amber',
      })
    if (waiting)
      items.push({
        id: `profiles-${waiting}`,
        title: `${waiting} perfil${waiting > 1 ? 's' : ''} aguardando extensão`,
        detail: 'Abra a extensão no Brave para confirmar a conexão.',
        page: 'Equipe e contas',
        tone: 'blue',
      })
    return items
  }, [vehicles, accounts, operationalStats])
  const visibleNotifications = notifications.filter(
    (item) => !dismissedNotificationIds.includes(item.id),
  )
  const unreadCount = visibleNotifications.filter(
    (item) => !readNotificationIds.includes(item.id),
  ).length
  function saveRead(ids: string[]) {
    setReadNotificationIds(ids)
    localStorage.setItem('autoflow_notifications_read_ids', JSON.stringify(ids))
  }
  function saveDismissed(ids: string[]) {
    setDismissedNotificationIds(ids)
    localStorage.setItem('autoflow_notifications_dismissed_ids', JSON.stringify(ids))
  }
  function markNotificationRead(id: string) {
    if (!readNotificationIds.includes(id)) saveRead([...readNotificationIds, id])
  }
  function markAllNotificationsRead() {
    saveRead([...new Set([...readNotificationIds, ...visibleNotifications.map((item) => item.id)])])
  }
  function dismissNotification(id: string) {
    if (!dismissedNotificationIds.includes(id)) saveDismissed([...dismissedNotificationIds, id])
  }
  function dismissAllNotifications() {
    saveDismissed([
      ...new Set([...dismissedNotificationIds, ...visibleNotifications.map((item) => item.id)]),
    ])
  }

  async function addUser(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    try {
      await api('/team/users', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) })
      await loadTeam()
      notify('Vendedor adicionado', 'success', 2500)
      return true
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Erro ao adicionar usuário', 'error')
      return false
    }
  }

  async function addAccount(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    try {
      await api('/social-accounts', {
        method: 'POST',
        body: JSON.stringify({
          userId: Number(form.get('userId')),
          label: form.get('label'),
          browserProfile: form.get('browserProfile'),
        }),
      })
      await loadTeam()
      notify('Perfil local associado', 'success', 2500)
      return true
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Erro ao associar perfil', 'error')
      return false
    }
  }

  async function updateAccount(e: React.FormEvent<HTMLFormElement>, account: SocialAccount) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    try {
      await api(`/social-accounts/${account.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          userId: Number(form.get('userId')),
          label: form.get('label'),
          browserProfile: form.get('browserProfile'),
        }),
      })
      await loadTeam()
      notify('Perfil Brave atualizado.', 'success')
      return true
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Não foi possível atualizar o perfil.',
        'error',
        4000,
      )
      return false
    }
  }

  async function deleteAccount(account: SocialAccount) {
    if (
      !window.confirm(
        `Excluir a associação "${account.label}"? Esta operação não apaga o perfil do Brave nem a conta do Facebook. Se houver publicações ou histórico, a exclusão será bloqueada.`,
      )
    )
      return
    try {
      await api(`/social-accounts/${account.id}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmLabel: account.label }),
      })
      await loadTeam()
      notify('Associação do perfil excluída.', 'success')
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Não foi possível excluir o perfil.',
        'error',
        5000,
      )
    }
  }

  async function setAccountAutomation(account: SocialAccount, paused: boolean) {
    if (
      !window.confirm(
        paused
          ? `Pausar a automação de ${account.label}?`
          : `Retomar a automação de ${account.label}? Os trabalhos pendentes voltarão a ficar disponíveis para a extensão.`,
      )
    )
      return
    try {
      await api(`/social-accounts/${account.id}/automation`, {
        method: 'PATCH',
        body: JSON.stringify({ paused }),
      })
      await loadTeam()
      notify(
        paused
          ? 'Automação do perfil pausada.'
          : 'Automação retomada. Trabalhos pausados manualmente permanecem pausados.',
        paused ? 'warning' : 'success',
      )
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Erro ao alterar a automação do perfil',
        'error',
      )
    }
  }

  async function toggleUser(user: TeamUser) {
    const active = user.active !== 1
    if (
      !window.confirm(
        `${active ? 'Reativar' : 'Desativar'} o acesso de ${user.name}?${active ? '' : ' As sessões abertas serão encerradas.'}`,
      )
    )
      return
    try {
      await api(`/team/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ active }) })
      await loadTeam()
      notify(
        active ? 'Acesso reativado' : 'Acesso desativado',
        active ? 'success' : 'warning',
        2500,
      )
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Não foi possível alterar o acesso.', 'error')
    }
  }

  const acceptGoogleLogin = useCallback((sessionToken: string) => {
    localStorage.setItem('autoflow_token', sessionToken)
    setAuthError('')
    setToken(sessionToken)
    setLoading(true)
  }, [])

  async function login(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setAuthError('')
    setLoading(true)
    const form = new FormData(e.currentTarget)
    try {
      const data = await authFetch<{ token: string }>(`${API}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') }),
      })
      if (typeof data.token !== 'string' || !data.token)
        throw new Error('A API não retornou uma sessão válida. Confira o servidor local.')
      localStorage.setItem('autoflow_token', data.token)
      setToken(data.token)
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Falha no acesso.')
      setLoading(false)
    }
  }

  function logout() {
    void api('/auth/logout', { method: 'POST' })
      .then(() => clearSession())
      .catch((error) => {
        console.warn(
          'AutoFlow: não foi possível revogar a sessão no servidor',
          error instanceof Error ? error.message : String(error),
        )
        clearSession()
      })
  }

  if (!token)
    return (
      <Login
        onSubmit={login}
        onGoogleLogin={acceptGoogleLogin}
        onBusyChange={setLoading}
        error={authError}
        loading={loading}
        theme={theme}
      />
    )
  if (loading)
    return (
      <div className={`loading ${theme === 'dark' ? 'theme-dark' : ''}`}>
        <span />
        <p>Carregando seu estoque...</p>
      </div>
    )

  const userInitials = currentUser
    ? currentUser.name
        .split(' ')
        .map((n) => n[0])
        .slice(0, 2)
        .join('')
    : ''
  const syncClock = formatSyncClock(lastSyncedAt)
  const syncLabel =
    apiStatus === 'offline'
      ? 'API indisponível'
      : apiStatus === 'degraded'
        ? syncClock
          ? `Parcial · ${syncClock}`
          : 'Conexão parcial'
        : syncClock
          ? `Online · ${syncClock}`
          : 'Conectado'
  const activeGroup = groupTitleForPage(active)

  return (
    <div
      className={`app-shell ${theme === 'dark' ? 'theme-dark' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`.trim()}
    >
      <aside
        ref={mobileSidebarRef}
        id="mobile-navigation"
        className={`sidebar ${mobileMenuOpen ? 'mobile-open' : ''}`}
        role={mobileMenuOpen ? 'dialog' : undefined}
        aria-modal={mobileMenuOpen || undefined}
        aria-label={mobileMenuOpen ? 'Menu principal' : 'Navegação lateral'}
      >
        <div className="brand">
          <span className="brand-mark">
            <Car size={18} />
          </span>
          <span className="brand-label">AutoFlow</span>
          <button
            type="button"
            className="sidebar-collapse-btn"
            onClick={toggleSidebarCollapsed}
            aria-label={sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral'}
            aria-pressed={sidebarCollapsed}
            title={sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral'}
          >
            {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
          </button>
          <button
            className="sidebar-close"
            type="button"
            aria-label="Fechar menu"
            onClick={() => setMobileMenuOpen(false)}
          >
            <X size={20} />
          </button>
        </div>
        <button
          className="workspace"
          type="button"
          title={organizationName}
          data-tooltip={organizationName}
          aria-label={`Empresa: ${organizationName}`}
          onClick={() => {
            navigate('Configurações')
          }}
        >
          <span className="workspace-logo">
            {organizationName
              .split(' ')
              .map((n) => n[0])
              .slice(0, 2)
              .join('')}
          </span>
          <div>
            <small>Empresa</small>
            <strong>{organizationName}</strong>
          </div>
          <ChevronDown size={15} />
        </button>
        <nav aria-label="Páginas principais">
          {navGroups.map((group) => {
            const items = group.items.filter(([label]) => canAccessPage(label, currentUser?.role))
            if (!items.length) return null
            return (
              <div className="nav-group" key={group.id}>
                <span className="nav-group-label">{group.title}</span>
                {items.map(([label, Icon]) => (
                  <button
                    key={label}
                    type="button"
                    className={active === label ? 'active' : ''}
                    aria-current={active === label ? 'page' : undefined}
                    aria-label={label}
                    title={sidebarCollapsed ? label : undefined}
                    data-tooltip={label}
                    onClick={() => {
                      navigate(label)
                    }}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span className="nav-label">{label}</span>
                    {label === 'Publicações' && (operationalStats?.vehicles.ready || 0) > 0 && (
                      <span className="count">{operationalStats?.vehicles.ready}</span>
                    )}
                  </button>
                ))}
              </div>
            )
          })}
        </nav>
        <div className="sidebar-foot">
          <div className="profile">
            <span aria-hidden="true">{userInitials}</span>
            <div>
              <strong>{currentUser?.name || 'Conta indisponível — tente recarregar'}</strong>
              <small>
                {currentUser?.role === 'admin'
                  ? 'Administrador'
                  : currentUser?.role === 'seller'
                    ? 'Vendedor'
                    : ''}
              </small>
            </div>
            <button
              type="button"
              className="logout"
              onClick={logout}
              title="Sair"
              aria-label="Sair da conta"
            >
              <MoreHorizontal size={17} />
            </button>
          </div>
        </div>
      </aside>
      {mobileMenuOpen && (
        <button
          className="mobile-overlay"
          onClick={() => setMobileMenuOpen(false)}
          aria-label="Fechar menu"
        />
      )}

      <main>
        <header>
          <button
            ref={mobileMenuButtonRef}
            type="button"
            className="mobile-menu"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Abrir menu"
            aria-controls="mobile-navigation"
            aria-expanded={mobileMenuOpen}
          >
            <Menu size={18} />
          </button>
          <div className="crumb" aria-label="Localização atual">
            <span className="crumb-brand">AutoFlow</span>
            <b className="crumb-brand-sep">/</b>
            <span className="crumb-group">{activeGroup}</span>
            <b className="crumb-group-sep">/</b>
            <strong title={active}>{active}</strong>
            {active === 'Publicações' && activePublicationsTab === 'campaigns' && (
              <>
                <b className="crumb-group-sep">/</b>
                <span className="crumb-sub">Campanhas</span>
              </>
            )}
            {active === 'Configurações' && activeSettingsArea === 'team' && (
              <>
                <b className="crumb-group-sep">/</b>
                <span className="crumb-sub">Equipe e contas</span>
              </>
            )}
          </div>
          <div className="header-actions">
            <button
              type="button"
              className="af-cmd-trigger"
              onClick={() => {
                setNotificationsOpen(false)
                setAccountMenuOpen(false)
                setCommandPaletteOpen(true)
              }}
              aria-label="Abrir menu rápido de navegação"
              title="Navegação rápida (Ctrl+K)"
            >
              <Search size={14} aria-hidden="true" />
              <span className="af-cmd-trigger__label">Ir para…</span>
              <kbd>Ctrl K</kbd>
            </button>
            <span
              className={`sync-pill sync-pill--${apiStatus}`}
              role="status"
              title={
                apiStatus === 'offline'
                  ? 'Sem resposta da API local. Verifique se o serviço está ativo.'
                  : apiStatus === 'degraded'
                    ? 'Alguns endpoints falharam na última consulta.'
                    : syncClock
                      ? `Comunicação confirmada com a API às ${syncClock}.`
                      : 'Comunicação com a API ativa.'
              }
            >
              <i aria-hidden="true" />
              <span className="sync-pill-text">{syncLabel}</span>
            </span>
            <button
              type="button"
              className="theme-quick"
              onClick={() => changeTheme(theme === 'light' ? 'dark' : 'light')}
              aria-label={theme === 'light' ? 'Ativar tema escuro' : 'Ativar tema claro'}
              title={theme === 'light' ? 'Tema escuro' : 'Tema claro'}
            >
              {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
            <div className="notification-wrap">
              <button
                type="button"
                className="icon-btn"
                onClick={() => {
                  setAccountMenuOpen(false)
                  setNotificationsOpen((open) => !open)
                }}
                aria-label={notificationsOpen ? 'Fechar notificações' : 'Abrir notificações'}
                aria-expanded={notificationsOpen}
              >
                <Bell size={17} />
                {unreadCount > 0 && <span className="notification-count">{unreadCount}</span>}
              </button>
              {notificationsOpen && (
                <NotificationCenter
                  notifications={visibleNotifications}
                  readIds={readNotificationIds}
                  syncClock={syncClock}
                  onClose={() => setNotificationsOpen(false)}
                  onReadAll={markAllNotificationsRead}
                  onDismiss={dismissNotification}
                  onDismissAll={dismissAllNotifications}
                  onNavigate={(id, page) => {
                    markNotificationRead(id)
                    navigate(page)
                    setNotificationsOpen(false)
                  }}
                />
              )}
            </div>
            <div className="af-account-wrap">
              <button
                type="button"
                className="af-account-trigger"
                aria-label="Menu da conta"
                aria-expanded={accountMenuOpen}
                onClick={() => {
                  setNotificationsOpen(false)
                  setAccountMenuOpen((open) => !open)
                }}
              >
                <span className="af-account-avatar" aria-hidden="true">
                  {userInitials || 'U'}
                </span>
                <span className="af-account-name">{currentUser?.name || 'Conta'}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              {accountMenuOpen && (
                <div
                  className="af-account-menu"
                  role="menu"
                  aria-label="Opções da conta"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.stopPropagation()
                      setAccountMenuOpen(false)
                    }
                  }}
                >
                  <div className="af-account-menu__info">
                    <strong>{currentUser?.name || 'Conta indisponível'}</strong>
                    <small>{currentUser?.email || ''}</small>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      navigate('Equipe e contas')
                    }}
                  >
                    <Users size={15} aria-hidden="true" />
                    Equipe e contas
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      navigate('Configurações')
                    }}
                  >
                    <Settings size={15} aria-hidden="true" />
                    Configurações
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="af-account-menu__danger"
                    onClick={() => {
                      setAccountMenuOpen(false)
                      logout()
                    }}
                  >
                    <LogOut size={15} aria-hidden="true" />
                    Sair da conta
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>
        {active === 'Visão geral' ? (
          <OverviewView
            api={api}
            vehicles={vehicles}
            navigate={navigate}
            canManage={currentUser?.role === 'admin'}
            notify={notify}
          />
        ) : active === 'Central de automação' ? (
          <AiCenterView
            api={api}
            vehicles={vehicles}
            reloadVehicles={loadVehicles}
            navigate={navigate}
          />
        ) : active === 'Saúde do sistema' && currentUser?.role === 'admin' ? (
          <ReadinessDashboard api={api} navigate={navigate} />
        ) : active === 'Publicações' ? (
          <PublicationsView
            api={api}
            reload={loadVehicles}
            canManage={currentUser?.role === 'admin'}
            notify={notify}
            navigate={navigate}
            requestedTab={publicationsTabRequest}
            onTabChange={setActivePublicationsTab}
          />
        ) : active === 'Grupos' ? (
          <GroupsIntelligenceView
            api={api}
            token={token}
            canManage={currentUser?.role === 'admin'}
            notify={notify}
            onOpenSettings={() => navigate('Configurações')}
          />
        ) : active === 'Relatórios' ? (
          <ReportsView api={api} vehicles={vehicles} />
        ) : active === 'Configurações' ? (
          <SettingsView
            api={api}
            onSaved={loadOrganizationName}
            theme={theme}
            onThemeChange={changeTheme}
            requestedArea={settingsAreaRequest}
            onAreaChange={setActiveSettingsArea}
            teamArea={
              <TeamView
                api={api}
                team={team}
                accounts={accounts}
                canManage={currentUser?.role === 'admin'}
                onToggleUser={toggleUser}
                onAddUser={addUser}
                onAddAccount={addAccount}
                onRefreshProfiles={loadTeam}
                onUpdateAccount={updateAccount}
                onDeleteAccount={deleteAccount}
                onSetAccountAutomation={setAccountAutomation}
                embedded
              />
            }
          />
        ) : (
          <VehiclesView
            canManage={currentUser?.role === 'admin'}
            refreshVersion={inventoryVersion}
            api={api}
            vehicles={vehicles}
            accounts={accounts}
            reload={loadVehicles}
            notify={notify}
          />
        )}
      </main>
      <CommandPalette
        open={commandPaletteOpen}
        role={currentUser?.role}
        theme={theme}
        sidebarCollapsed={sidebarCollapsed}
        onClose={() => setCommandPaletteOpen(false)}
        onNavigate={navigate}
        onToggleTheme={() => changeTheme(theme === 'light' ? 'dark' : 'light')}
        onToggleSidebar={toggleSidebarCollapsed}
      />
      {toast && (
        <div className={`toast toast--${toast.tone}`} data-tone={toast.tone}>
          {toast.tone === 'error' ? (
            <CircleAlert size={17} aria-hidden="true" />
          ) : toast.tone === 'warning' ? (
            <AlertTriangle size={17} aria-hidden="true" />
          ) : toast.tone === 'info' ? (
            <Info size={17} aria-hidden="true" />
          ) : (
            <Check size={17} aria-hidden="true" />
          )}
          <span role="status" aria-live="polite">
            {toast.message}
          </span>
        </div>
      )}
    </div>
  )
}

function NotificationCenter({
  notifications,
  readIds,
  syncClock,
  onClose,
  onReadAll,
  onDismiss,
  onDismissAll,
  onNavigate,
}: {
  notifications: { id: string; title: string; detail: string; page: string; tone: string }[]
  readIds: string[]
  syncClock: string
  onClose: () => void
  onReadAll: () => void
  onDismiss: (id: string) => void
  onDismissAll: () => void
  onNavigate: (id: string, page: string) => void
}) {
  const unread = notifications.filter((item) => !readIds.includes(item.id)).length
  const critical = notifications.filter((item) => item.tone === 'red')
  const general = notifications.filter((item) => item.tone !== 'red')
  const renderItem = (item: {
    id: string
    title: string
    detail: string
    page: string
    tone: string
  }) => (
    <article key={item.id} className={readIds.includes(item.id) ? 'read' : ''}>
      <button className="notification-main" onClick={() => onNavigate(item.id, item.page)}>
        <i className={item.tone} />
        <div>
          <strong>{item.title}</strong>
          <span>{item.detail}</span>
          <div className="notification-meta-row">
            <span>Origem: {item.page}</span>
            {syncClock && <span>· {syncClock}</span>}
          </div>
        </div>
        <ChevronDown className="notification-arrow" />
      </button>
      <button
        className="notification-delete"
        onClick={() => onDismiss(item.id)}
        aria-label={`Excluir notificação: ${item.title}`}
        title="Excluir notificação"
      >
        <Trash2 />
      </button>
    </article>
  )
  return (
    <div
      className="notification-panel"
      role="region"
      aria-label="Central de notificações"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="notification-head">
        <div>
          <strong>Notificações</strong>
          <span>
            {notifications.length
              ? `${unread} não lida${unread === 1 ? '' : 's'}${critical.length ? ` · ${critical.length} crítico(s)` : ''}`
              : 'Tudo em ordem'}
          </span>
        </div>
        <button onClick={onClose} aria-label="Fechar notificações">
          <X />
        </button>
      </div>
      <div className="notification-actions">
        <button onClick={onReadAll} disabled={!unread}>
          <CheckCheck />
          Marcar todas como lidas
        </button>
        <button onClick={onDismissAll} disabled={!notifications.length}>
          <Trash2 />
          Limpar todas
        </button>
      </div>
      <div className="notification-list">
        {critical.length > 0 && (
          <>
            <div className="notification-group-label">Alertas críticos ({critical.length})</div>
            {critical.map(renderItem)}
          </>
        )}
        {general.length > 0 && (
          <>
            <div className="notification-group-label">Avisos operacionais ({general.length})</div>
            {general.map(renderItem)}
          </>
        )}
        {!notifications.length && (
          <div className="notification-empty">
            <Check />
            <strong>Nenhuma pendência</strong>
            <span>Você receberá avisos importantes aqui.</span>
          </div>
        )}
      </div>
      <div className="notification-foot">
        {syncClock ? `Leitura confirmada às ${syncClock}` : 'Atualizado com os dados do painel'}
      </div>
    </div>
  )
}

function TeamView({
  api,
  team,
  accounts,
  canManage,
  onToggleUser,
  onAddUser,
  onAddAccount,
  onRefreshProfiles,
  onUpdateAccount,
  onDeleteAccount,
  onSetAccountAutomation,
  embedded = false,
}: {
  api: <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>
  team: TeamUser[]
  accounts: SocialAccount[]
  canManage: boolean
  onToggleUser: (user: TeamUser) => Promise<void>
  onAddUser: (e: React.FormEvent<HTMLFormElement>) => Promise<boolean>
  onAddAccount: (e: React.FormEvent<HTMLFormElement>) => Promise<boolean>
  onRefreshProfiles: () => Promise<void>
  onUpdateAccount: (e: React.FormEvent<HTMLFormElement>, account: SocialAccount) => Promise<boolean>
  onDeleteAccount: (account: SocialAccount) => Promise<void>
  onSetAccountAutomation: (account: SocialAccount, paused: boolean) => Promise<void>
  embedded?: boolean
}) {
  const [modal, setModal] = useState<'user' | 'account' | 'editAccount' | null>(null)
  const [editingAccount, setEditingAccount] = useState<SocialAccount | null>(null)
  const [presenceNow, setPresenceNow] = useState(() => Date.now())
  useEffect(() => {
    const refresh = () => {
      setPresenceNow(Date.now())
      void onRefreshProfiles()
    }
    const timer = setInterval(refresh, 60_000)
    return () => clearInterval(timer)
  }, [onRefreshProfiles])
  const { activeMembers, pausedProfiles, unassignedProfiles } = calculateTeamSummary(team, accounts)
  return (
    <section
      className={embedded ? 'team-page team-page--embedded' : 'content team-page'}
      aria-label="Equipe e contas"
    >
      <div className="title-row">
        <div>
          {!embedded && <span className="page-kicker">ACESSOS E PERFIS LOCAIS</span>}
          {embedded ? <h2>Equipe e contas</h2> : <h1>Equipe e contas</h1>}
          <p>Gerencie pessoas, atribuições e perfis Brave sem compartilhar credenciais pessoais.</p>
        </div>
        {canManage && (
          <div className="title-actions">
            <button className="secondary" onClick={() => setModal('account')}>
              <Laptop size={17} />
              Associar perfil
            </button>
            <button className="primary" onClick={() => setModal('user')}>
              <UserPlus size={18} />
              Adicionar vendedor
            </button>
          </div>
        )}
      </div>
      <div className="team-summary" aria-label="Resumo da equipe e perfis">
        <a href="#team-people" className="team-summary-card">
          <span>Pessoas ativas</span>
          <strong>{activeMembers}</strong>
          <small>de {team.length} acessos cadastrados</small>
        </a>
        <a href="#team-profiles" className="team-summary-card">
          <span>Perfis associados</span>
          <strong>{accounts.length}</strong>
          <small>associados à organização, não necessariamente online</small>
        </a>
        <a href="#team-profiles" className="team-summary-card">
          <span>Automação pausada</span>
          <strong>{pausedProfiles}</strong>
          <small>perfis com pausa ativa</small>
        </a>
        <a href="#team-profiles" className="team-summary-card">
          <span>Revisar responsáveis</span>
          <strong>{unassignedProfiles}</strong>
          <small>perfis sem responsável ativo</small>
        </a>
      </div>
      <div className="security-note">
        <ShieldCheck />
        <div>
          <strong>Sessões permanecem no computador do vendedor</strong>
          <p>
            O AutoFlow armazena somente o nome do perfil do navegador. Senhas, cookies e tokens do
            Facebook não são enviados ao servidor.
          </p>
        </div>
      </div>
      <div className="team-grid">
        <article id="team-people" className="team-panel">
          <div className="panel-heading">
            <div>
              <h2>Pessoas</h2>
              <span>
                {team.filter((user) => user.active === 1).length} ativos · {team.length} membros
              </span>
            </div>
          </div>
          <div className="people-list">
            {team.map((user) => (
              <div
                className={`person-row ${user.active === 1 ? '' : 'inactive-person'}`}
                key={user.id}
              >
                <span className="person-avatar">
                  {user.name
                    .split(' ')
                    .map((n) => n[0])
                    .slice(0, 2)
                    .join('')}
                </span>
                <div>
                  <strong>{user.name}</strong>
                  <small>{user.email}</small>
                </div>
                <span className={`role ${user.role}`}>
                  {user.role === 'admin' ? 'Administrador' : 'Vendedor'}
                </span>
                {canManage && (
                  <button
                    type="button"
                    className="team-user-toggle"
                    onClick={() => void onToggleUser(user)}
                    aria-label={`${user.active === 1 ? 'Desativar' : 'Reativar'} acesso de ${user.name}`}
                  >
                    {user.active === 1 ? 'Desativar' : 'Reativar'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </article>
        <article id="team-profiles" className="team-panel">
          <div className="panel-heading">
            <div>
              <h2>Perfis de publicação</h2>
              <span>{accounts.length} associados</span>
            </div>
            {canManage && (
              <button
                type="button"
                className="small-add"
                aria-label="Associar novo perfil do Brave"
                onClick={() => setModal('account')}
              >
                <Plus size={16} />
              </button>
            )}
          </div>
          {accounts.length ? (
            <div className="account-list">
              {accounts.map((account) => {
                const owner = team.find((u) => u.id === account.userId)
                const lastSeen = account.lastSeenAt
                  ? Date.parse(
                      /(?:Z|[+-]\d\d:\d\d)$/.test(account.lastSeenAt)
                        ? account.lastSeenAt
                        : account.lastSeenAt.replace(' ', 'T') + 'Z',
                    )
                  : NaN
                const recentlySeen =
                  account.status === 'connected' &&
                  Number.isFinite(lastSeen) &&
                  lastSeen <= presenceNow &&
                  presenceNow - lastSeen < 5 * 60_000
                const presenceLabel = account.automationPaused
                  ? 'Automação pausada'
                  : recentlySeen
                    ? 'Extensão conectada'
                    : account.lastSeenAt
                      ? 'Sem sinal recente'
                      : 'Aguardando extensão'
                return (
                  <div className="account-card" key={account.id}>
                    <div className="account-card-header">
                      <span className="browser-icon">
                        <Laptop />
                      </span>
                      <div className="account-card-identity">
                        <strong>{account.label}</strong>
                        <small>
                          {account.browserProfile} · {owner?.name || 'Sem responsável'}
                        </small>
                      </div>
                      <span
                        className={`connection ${account.automationPaused ? 'paused' : recentlySeen ? 'connected' : 'offline'}`}
                        title={
                          account.automationPauseReason ||
                          (Number.isFinite(lastSeen)
                            ? `Último contato da extensão: ${new Date(lastSeen).toLocaleString('pt-BR')}. Não confirma sessão no Facebook.`
                            : 'Nenhum contato registrado da extensão.')
                        }
                      >
                        <i />
                        {presenceLabel}
                      </span>
                      {canManage && (
                        <div className="account-card-actions">
                          <button
                            type="button"
                            className="account-action"
                            onClick={() => {
                              setEditingAccount(account)
                              setModal('editAccount')
                            }}
                            aria-label={`Editar perfil ${account.label}`}
                          >
                            <Pencil size={15} /> Editar
                          </button>
                          <button
                            type="button"
                            className="account-action account-action-danger"
                            onClick={() => void onDeleteAccount(account)}
                            aria-label={`Excluir perfil ${account.label}`}
                          >
                            <Trash2 size={15} /> Excluir
                          </button>
                        </div>
                      )}
                      {Boolean(account.automationPaused) && canManage && (
                        <button
                          className="team-user-toggle"
                          onClick={() => void onSetAccountAutomation(account, false)}
                          title={account.automationPauseReason || 'Retomar automação'}
                        >
                          Retomar
                        </button>
                      )}
                    </div>
                    {canManage && <ProfileCapacityEditor api={api} accountId={account.id} />}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="account-empty">
              <Laptop />
              <h3>Nenhum perfil associado</h3>
              <p>
                Cadastre o perfil do Brave usado por cada vendedor. A conexão será confirmada pela
                extensão.
              </p>
              {canManage && (
                <button className="secondary" onClick={() => setModal('account')}>
                  Associar primeiro perfil
                </button>
              )}
            </div>
          )}
        </article>
      </div>
      {modal && (
        <div className="overlay" onMouseDown={() => setModal(null)}>
          <aside className="drawer" onMouseDown={(e) => e.stopPropagation()}>
            <DrawerFocusGuard
              label={
                modal === 'user'
                  ? 'Adicionar vendedor'
                  : modal === 'editAccount'
                    ? 'Editar perfil Brave'
                    : 'Associar perfil Brave'
              }
              onClose={() => setModal(null)}
            />
            <button className="close" aria-label="Fechar formulário" onClick={() => setModal(null)}>
              <X />
            </button>
            {modal === 'user' ? (
              <>
                <span className="eyebrow">NOVA PESSOA</span>
                <h2>Adicionar vendedor</h2>
                <p>
                  Crie um acesso individual. A senha é temporária e deve ser enviada ao vendedor por
                  um canal seguro.
                </p>
                <form
                  onSubmit={async (e) => {
                    if (await onAddUser(e)) setModal(null)
                  }}
                >
                  <label>
                    Nome completo
                    <input name="name" required />
                  </label>
                  <label>
                    E-mail
                    <input name="email" type="email" required />
                  </label>
                  <label>
                    Senha temporária
                    <input name="password" type="password" minLength={8} required />
                  </label>
                  <label>
                    Função
                    <select name="role">
                      <option value="seller">Vendedor</option>
                      <option value="admin">Administrador</option>
                    </select>
                  </label>
                  <button className="primary">Criar acesso</button>
                </form>
              </>
            ) : (
              <>
                <span className="eyebrow">PERFIL LOCAL</span>
                <h2>
                  {modal === 'editAccount' ? 'Editar perfil do Brave' : 'Associar perfil do Brave'}
                </h2>
                <p>
                  Use um perfil separado para cada pessoa. Não informe e-mail, senha ou cookie do
                  Facebook.
                </p>
                <form
                  key={modal === 'editAccount' ? editingAccount?.id : 'new'}
                  onSubmit={async (e) => {
                    const saved =
                      modal === 'editAccount' && editingAccount
                        ? await onUpdateAccount(e, editingAccount)
                        : await onAddAccount(e)
                    if (saved) setModal(null)
                  }}
                >
                  <label>
                    Identificação
                    <input
                      name="label"
                      placeholder="Ex.: Facebook — Marina"
                      defaultValue={modal === 'editAccount' ? editingAccount?.label : ''}
                      maxLength={100}
                      required
                    />
                  </label>
                  <label>
                    Responsável
                    <select
                      name="userId"
                      defaultValue={modal === 'editAccount' ? editingAccount?.userId : ''}
                      required
                    >
                      <option value="">Selecione</option>
                      {team
                        .filter((user) => user.active === 1)
                        .map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    Nome do perfil no Brave
                    <input
                      name="browserProfile"
                      placeholder="Ex.: Perfil 2"
                      defaultValue={modal === 'editAccount' ? editingAccount?.browserProfile : ''}
                      maxLength={100}
                      required
                    />
                  </label>
                  <button className="primary">
                    {modal === 'editAccount' ? 'Salvar alterações' : 'Associar perfil'}
                  </button>
                </form>
              </>
            )}
          </aside>
        </div>
      )}
    </section>
  )
}

function Login({
  onSubmit,
  onGoogleLogin,
  onBusyChange,
  error,
  loading,
  theme,
}: {
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void
  onGoogleLogin: (token: string) => void
  onBusyChange: (busy: boolean) => void
  error: string
  loading: boolean
  theme: 'light' | 'dark'
}) {
  return (
    <div className={`login-page ${theme === 'dark' ? 'theme-dark' : ''}`}>
      <section className="login-aside">
        <div className="brand light">
          <span className="brand-mark">
            <Car size={20} />
          </span>
          <span>AutoFlow</span>
        </div>
        <div className="login-aside-body">
          <span className="eyebrow light-text">OPERAÇÃO MULTICONTA</span>
          <h1>Seu estoque pronto para publicar, com autonomia centralizada.</h1>
          <p>
            Gerencie veículos, perfis Brave e filas de publicação em um único painel, sem
            compartilhar credenciais pessoais.
          </p>
          <ul className="login-highlights">
            <li>
              <Check size={14} aria-hidden="true" />
              <span>Sessões do Facebook permanecem no perfil local do Brave</span>
            </li>
            <li>
              <Check size={14} aria-hidden="true" />
              <span>Orquestração central com limites operacionais e auditoria</span>
            </li>
            <li>
              <Check size={14} aria-hidden="true" />
              <span>Proteção contra duplicidade e recuperação automática</span>
            </li>
          </ul>
        </div>
        <small>AutoFlow Vehicle Poster · Painel operacional</small>
      </section>
      <main className="login-main">
        <div className="login-card">
          <span className="login-logo">
            <Car size={20} />
          </span>
          <h2>Entrar no AutoFlow</h2>
          <p>Acesse o painel operacional da sua empresa.</p>
          {error && (
            <div className="auth-error" role="alert">
              <CircleAlert size={16} />
              <span>{error}</span>
            </div>
          )}
          <form className="password-login-form" onSubmit={onSubmit}>
            <label>
              E-mail
              <input
                name="email"
                type="email"
                autoComplete="email"
                placeholder="nome@empresa.com"
                required
              />
            </label>
            <label>
              Senha
              <input
                name="password"
                type="password"
                autoComplete="current-password"
                placeholder="Digite sua senha"
                required
              />
            </label>
            <button className="primary" disabled={loading}>
              {loading ? 'Entrando...' : 'Entrar no painel'}
            </button>
          </form>
          <GoogleSignIn
            apiUrl={API}
            disabled={loading}
            theme={theme}
            onSuccess={onGoogleLogin}
            onBusyChange={onBusyChange}
          />
          <small className="login-footnote">
            Use as credenciais cadastradas pelo administrador da organização.
          </small>
        </div>
      </main>
    </div>
  )
}
