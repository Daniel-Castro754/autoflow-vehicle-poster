export type CampaignStrategy = 'balanced_rotation' | 'top_ranked' | 'round_robin'

export type CampaignProfileOption = {
  id: number
  label: string
  browserProfile: string
  status: string
  online: boolean
  autonomyMode: string
  centralManaged: boolean
  centralEnabled: boolean
  automationPaused: boolean
  automationPauseReason: string
  usedToday: number
  queuedToday: number
  dailyLimit: number
  remainingDaily: number
  retryAfterSeconds: number
  eligibleGroupCount: number
  grossEligibleMembers: number
  unknownMemberGroupCount: number
  eligibleForLaunch: boolean
  blockReason: string
  blockMessage: string
}

const BLOCK_REASON_LABELS: Record<string, string> = {
  vehicle_sold: 'Veículo vendido',
  vehicle_not_ready: 'Cadastro incompleto',
  already_published_on_profile: 'Já publicado no perfil',
  already_active_on_profile: 'Em execução no perfil',
  already_queued_immediate: 'Já na fila imediata',
  uncertain_or_review_on_profile: 'Em revisão / resultado incerto',
  daily_limit_reached: 'Limite diário atingido',
  profile_paused: 'Perfil pausado',
  profile_mode_disabled: 'Perfil desativado',
  profile_mode_manual: 'Perfil em modo manual',
  central_disabled: 'Central desligada',
  shared_photo_duplicate: 'Foto duplicada em outro veículo',
  existing_job_paused_or_hidden: 'Trabalho pausado/oculto',
  permission_denied: 'Sem permissão',
  profile_forbidden: 'Perfil sem acesso',
  insufficient_groups: 'Grupos insuficientes',
}

export function formatBlockReason(code: string): string {
  return BLOCK_REASON_LABELS[code] || code
}

export function formatMemberDisplay(memberCount: number | null, approximate = false): string {
  if (memberCount === null || !Number.isFinite(memberCount)) return 'Desconhecido'
  const formatted = memberCount.toLocaleString('pt-BR')
  return approximate ? `~${formatted}` : formatted
}
