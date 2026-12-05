import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BarChart3,
  Bot,
  Car,
  Layers,
  LayoutDashboard,
  Moon,
  PanelLeft,
  Rocket,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  X,
} from 'lucide-react'
import { canAccessPage, type UserRole } from '../navigation'

type CommandAction = {
  id: string
  label: string
  section: string
  detail: string
  keywords: string
  icon: typeof Car
  run: () => void
}

function normalizeQuery(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

export function CommandPalette(props: {
  open: boolean
  role: UserRole
  theme: 'light' | 'dark'
  sidebarCollapsed: boolean
  onClose: () => void
  onNavigate: (destination: string) => void
  onToggleTheme: () => void
  onToggleSidebar: () => void
}) {
  if (!props.open) return null
  return <CommandPaletteDialog {...props} />
}

function CommandPaletteDialog({
  role,
  theme,
  sidebarCollapsed,
  onClose,
  onNavigate,
  onToggleTheme,
  onToggleSidebar,
}: {
  role: UserRole
  theme: 'light' | 'dark'
  sidebarCollapsed: boolean
  onClose: () => void
  onNavigate: (destination: string) => void
  onToggleTheme: () => void
  onToggleSidebar: () => void
}) {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const actions = useMemo<CommandAction[]>(() => {
    const items: CommandAction[] = [
      {
        id: 'nav-overview',
        label: 'Visão geral',
        section: 'Principal',
        detail: 'Resumo executivo do estoque e prioridades',
        keywords: 'dashboard inicio resumo visao geral',
        icon: LayoutDashboard,
        run: () => onNavigate('Visão geral'),
      },
      {
        id: 'nav-vehicles',
        label: 'Veículos',
        section: 'Principal',
        detail: 'Estoque, filtros, fotos e envio em lote',
        keywords: 'estoque carros inventario veiculos',
        icon: Car,
        run: () => onNavigate('Veículos'),
      },
      {
        id: 'nav-publications',
        label: 'Publicações',
        section: 'Principal',
        detail: 'Acompanhamento de perfis, fila e histórico',
        keywords: 'fila anuncios marketplace publicacoes',
        icon: Send,
        run: () => onNavigate('Publicações'),
      },
      {
        id: 'nav-campaigns',
        label: 'Publicações → Campanhas',
        section: 'Principal',
        detail: 'Central de Campanhas e disparo imediato',
        keywords: 'central de campanhas disparo imediato distribuicao rotacao',
        icon: Rocket,
        run: () => onNavigate('Central de Campanhas'),
      },
      {
        id: 'nav-groups',
        label: 'Grupos',
        section: 'Principal',
        detail: 'Inteligência, membros e cobertura de grupos',
        keywords: 'central de grupos comunidades facebook grupos',
        icon: Layers,
        run: () => onNavigate('Grupos'),
      },
      {
        id: 'nav-automation',
        label: 'Central de automação',
        section: 'Automação',
        detail: 'Leitura de anúncios, descrições e piloto de IA',
        keywords: 'central de ia ia piloto descricoes automacao',
        icon: Bot,
        run: () => onNavigate('Central de automação'),
      },
    ]
    if (canAccessPage('Saúde do sistema', role)) {
      items.push({
        id: 'nav-health',
        label: 'Saúde do sistema',
        section: 'Automação',
        detail: 'Autonomia centralizada, prontidão e backups',
        keywords: 'saude e autonomia prontidao backups diagnostico',
        icon: ShieldCheck,
        run: () => onNavigate('Saúde do sistema'),
      })
    }
    items.push(
      {
        id: 'nav-reports',
        label: 'Relatórios',
        section: 'Gestão',
        detail: 'Desempenho de publicações e ocorrências',
        keywords: 'desempenho metricas ocorrencias relatorios',
        icon: BarChart3,
        run: () => onNavigate('Relatórios'),
      },
      {
        id: 'nav-settings',
        label: 'Configurações',
        section: 'Gestão',
        detail: 'Empresa, Marketplace, IA, notificações e segurança',
        keywords: 'parametros empresa chaves telegram configuracoes',
        icon: Settings,
        run: () => onNavigate('Configurações'),
      },
      {
        id: 'nav-team',
        label: 'Configurações → Equipe e contas',
        section: 'Gestão',
        detail: 'Usuários, permissões e perfis locais do Brave',
        keywords: 'equipe e contas vendedores perfis brave usuarios',
        icon: Users,
        run: () => onNavigate('Equipe e contas'),
      },
      {
        id: 'action-theme',
        label: theme === 'dark' ? 'Alternar para tema claro' : 'Alternar para tema escuro',
        section: 'Interface',
        detail: 'Troca imediata de paleta preservando contraste AA',
        keywords: 'tema claro escuro dark light aparencia',
        icon: theme === 'dark' ? Sun : Moon,
        run: onToggleTheme,
      },
      {
        id: 'action-sidebar',
        label: sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral',
        section: 'Interface',
        detail: 'Alterna a barra lateral entre 212 px e 64 px',
        keywords: 'menu lateral sidebar recolher expandir',
        icon: PanelLeft,
        run: onToggleSidebar,
      },
    )
    return items
  }, [role, theme, sidebarCollapsed, onNavigate, onToggleTheme, onToggleSidebar])

  const filtered = useMemo(() => {
    const q = normalizeQuery(query)
    if (!q) return actions
    return actions.filter((item) =>
      normalizeQuery(`${item.label} ${item.section} ${item.detail} ${item.keywords}`).includes(q),
    )
  }, [actions, query])

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      previousFocusRef.current?.focus?.()
    }
  }, [])

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onGlobalKeyDown, true)
    }
  }, [onClose])

  const activeIdx = Math.min(selectedIndex, Math.max(0, filtered.length - 1))

  const execute = (action: CommandAction | undefined) => {
    if (!action) return
    onClose()
    action.run()
  }

  return (
    <div
      className="af-cmd-backdrop"
      onMouseDown={onClose}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          setSelectedIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0))
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          setSelectedIndex((prev) =>
            filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0,
          )
        } else if (event.key === 'Enter') {
          event.preventDefault()
          execute(filtered[activeIdx])
        }
      }}
    >
      <div
        className="af-cmd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Menu rápido de navegação"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="af-cmd-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setSelectedIndex(0)
            }}
            placeholder="Ir para página, aba ou ação..."
            aria-label="Buscar página ou comando"
          />
          <button
            type="button"
            className="af-cmd-close"
            onClick={onClose}
            aria-label="Fechar menu rápido"
          >
            <X size={15} />
          </button>
        </div>
        <div className="af-cmd-list" role="listbox" aria-label="Resultados de navegação">
          {filtered.length ? (
            filtered.map((item, idx) => {
              const Icon = item.icon
              const isSelected = idx === activeIdx
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`af-cmd-item ${isSelected ? 'is-selected' : ''}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => execute(item)}
                >
                  <span className="af-cmd-item__icon" aria-hidden="true">
                    <Icon size={15} />
                  </span>
                  <span className="af-cmd-item__copy">
                    <strong>{item.label}</strong>
                    <small>{item.detail}</small>
                  </span>
                  <span className="af-cmd-item__section">{item.section}</span>
                </button>
              )
            })
          ) : (
            <div className="af-cmd-empty">
              Nenhum destino encontrado para &ldquo;{query}&rdquo;.
            </div>
          )}
        </div>
        <div className="af-cmd-foot">
          <span>↑↓ navegar</span>
          <span>Enter abrir</span>
          <span>Esc fechar</span>
        </div>
      </div>
    </div>
  )
}
