export type CanonicalPage =
  | 'Visão geral'
  | 'Veículos'
  | 'Publicações'
  | 'Grupos'
  | 'Central de automação'
  | 'Saúde do sistema'
  | 'Relatórios'
  | 'Configurações'

export type NavGroupId = 'principal' | 'automation' | 'management'
export type PublicationsTab = 'central' | 'queue' | 'campaigns'
export type SettingsArea = 'general' | 'team'
export type UserRole = 'admin' | 'seller' | undefined

export type NavItemSpec = {
  id: string
  label: CanonicalPage
  groupId: NavGroupId
  adminOnly?: boolean
  keywords: readonly string[]
}

export type NavGroupSpec = {
  id: NavGroupId
  title: 'Principal' | 'Automação' | 'Gestão'
  items: readonly NavItemSpec[]
}

export const NAV_GROUPS: readonly NavGroupSpec[] = [
  {
    id: 'principal',
    title: 'Principal',
    items: [
      {
        id: 'overview',
        label: 'Visão geral',
        groupId: 'principal',
        keywords: ['dashboard', 'inicio', 'resumo', 'visao geral'],
      },
      {
        id: 'vehicles',
        label: 'Veículos',
        groupId: 'principal',
        keywords: ['estoque', 'carros', 'inventario', 'veiculos'],
      },
      {
        id: 'publications',
        label: 'Publicações',
        groupId: 'principal',
        keywords: ['fila', 'marketplace', 'anuncios', 'campanhas', 'publicacoes'],
      },
      {
        id: 'groups',
        label: 'Grupos',
        groupId: 'principal',
        keywords: ['central de grupos', 'comunidades', 'membros', 'grupos'],
      },
    ],
  },
  {
    id: 'automation',
    title: 'Automação',
    items: [
      {
        id: 'automation-center',
        label: 'Central de automação',
        groupId: 'automation',
        keywords: ['central de ia', 'ia', 'piloto', 'descricoes', 'automacao'],
      },
      {
        id: 'system-health',
        label: 'Saúde do sistema',
        groupId: 'automation',
        adminOnly: true,
        keywords: ['saude e autonomia', 'prontidao', 'backups', 'autonomia', 'diagnostico'],
      },
    ],
  },
  {
    id: 'management',
    title: 'Gestão',
    items: [
      {
        id: 'reports',
        label: 'Relatórios',
        groupId: 'management',
        keywords: ['desempenho', 'ocorrencias', 'metricas', 'relatorios'],
      },
      {
        id: 'settings',
        label: 'Configurações',
        groupId: 'management',
        keywords: ['equipe e contas', 'perfis', 'vendedores', 'empresa', 'tema', 'configuracoes'],
      },
    ],
  },
] as const

export type ResolvedNavigation = {
  page: CanonicalPage
  publicationsTab?: PublicationsTab
  settingsArea?: SettingsArea
}

export function canAccessPage(page: CanonicalPage, role: UserRole): boolean {
  if (page === 'Saúde do sistema') return role === 'admin'
  return true
}

export function groupTitleForPage(page: string): 'Principal' | 'Automação' | 'Gestão' {
  const resolved = resolveNavigationTarget(page, 'admin')
  for (const group of NAV_GROUPS) {
    if (group.items.some((item) => item.label === resolved.page)) return group.title
  }
  return 'Principal'
}

export function resolveNavigationTarget(
  destination: string,
  role: UserRole = 'admin',
): ResolvedNavigation {
  const key = destination.trim()
  switch (key) {
    case 'Visão geral':
      return { page: 'Visão geral' }
    case 'Veículos':
      return { page: 'Veículos' }
    case 'Publicações':
      return { page: 'Publicações' }
    case 'Central de Campanhas':
    case 'Campanhas':
      return { page: 'Publicações', publicationsTab: 'campaigns' }
    case 'Grupos':
    case 'Central de Grupos':
      return { page: 'Grupos' }
    case 'Central de automação':
    case 'Central de IA':
      return { page: 'Central de automação' }
    case 'Saúde do sistema':
    case 'Saúde e autonomia':
      return canAccessPage('Saúde do sistema', role)
        ? { page: 'Saúde do sistema' }
        : { page: 'Visão geral' }
    case 'Relatórios':
      return { page: 'Relatórios' }
    case 'Configurações':
      return { page: 'Configurações', settingsArea: 'general' }
    case 'Equipe e contas':
      return { page: 'Configurações', settingsArea: 'team' }
    default:
      return { page: 'Veículos' }
  }
}
