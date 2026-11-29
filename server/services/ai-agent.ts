import { randomInt } from 'node:crypto'
import { getAiCredentials } from './credential-vault.ts'
import type { DatabaseSync } from 'node:sqlite'
import {
  generateVehicleDescription,
  generateProceduralDescription,
  resolveAIProviderSettings,
  type VehicleInput,
  type CopyTone,
} from './description-generator.ts'
import { generateVehicleHashtags } from './trending-hashtags.ts'
import { calculateOptimalSchedule } from './smart-scheduler.ts'
import { profileCapacity, profileLimits, lastProfileActivityAt } from './profile-capacity.ts'
import { organizationScheduleHistory } from './schedule-history.ts'
import { consumerRoutingEligible, findBestAccountForVehicle } from '../modules/accounts.ts'
import { centralManaged, centralProfileEligibleForRouting } from './autonomy-guard.ts'
import { consumerOperationalBlock, consumerState } from './execution-diagnostics.ts'
import { redistributeOfflinePendingJobs } from './pending-job-reassignment.ts'
import { logger } from '../lib/logger.ts'
import { coordinateAutopilot, skippedAutopilot } from './autopilot-coordinator.ts'
import { previewGroupCuration } from './group-curation-worker.ts'
import { publicationDuplicateRisk, publicationReadinessIssues } from './publication-policy.ts'
import {
  calculateListingHash,
  findDuplicateListingHash,
  listingSnapshotForVehicle,
  reserveListingHash,
} from './duplicate-checker.ts'

export interface ParsedVehicle {
  year: number
  make: string
  model: string
  trim: string
  km: number
  price: number
  transmission: string
  fuelType: string
  exteriorColor: string
  location: string
  description: string
  confidence: number
}

export interface InventoryAudit {
  healthScore: number
  totalVehicles: number
  readyVehicles: number
  publishedVehicles: number
  unoptimizedDescriptions: number
  missingPhotos: number
  readyUnscheduled: number
  activeAccounts: number
  peakWindowAvailable: string
  recommendations: Array<{
    severity: 'info' | 'warning' | 'critical'
    title: string
    description: string
    actionText?: string
    actionIntent?: string
  }>
}

export interface AutopilotResult {
  ok: boolean
  processedCount: number
  jobsCreated: number
  descriptionsOptimized: number
  assignments: Array<{
    vehicleId: number
    title: string
    accountId: number
    accountLabel: string
    scheduledAt: string
    window: string
  }>
  message: string
  transfers?: ReturnType<typeof redistributeOfflinePendingJobs>
}

export interface AgentCommandResult {
  ok: boolean
  intent: string
  reply: string
  actionTaken?: string
  details?: unknown
}

const BRAZILIAN_MAKES = [
  'Chevrolet',
  'Volkswagen',
  'Fiat',
  'Ford',
  'Toyota',
  'Honda',
  'Hyundai',
  'Jeep',
  'Renault',
  'Nissan',
  'BMW',
  'Mercedes-Benz',
  'Mercedes',
  'Audi',
  'Peugeot',
  'Citroën',
  'Citroen',
  'Mitsubishi',
  'Caoa Chery',
  'Chery',
  'Kia',
  'Volvo',
  'Land Rover',
  'RAM',
  'Porsche',
  'BYD',
  'GWM',
  'JAC',
]

const POPULAR_MODELS: Record<string, string[]> = {
  Toyota: ['Corolla', 'Hilux', 'Yaris', 'Etios', 'RAV4', 'Corolla Cross', 'SW4'],
  Honda: ['Civic', 'Fit', 'HR-V', 'City', 'WR-V', 'CR-V'],
  Jeep: ['Compass', 'Renegade', 'Commander'],
  Volkswagen: [
    'Gol',
    'Polo',
    'T-Cross',
    'Nivus',
    'Virtus',
    'Taos',
    'Jetta',
    'Fox',
    'Saveiro',
    'Amarok',
    'Up',
  ],
  Chevrolet: ['Onix', 'Tracker', 'Prisma', 'Cruze', 'Spin', 'S10', 'Montana', 'Cobalt'],
  Fiat: ['Strada', 'Toro', 'Mobi', 'Argo', 'Cronos', 'Pulse', 'Fastback', 'Uno', 'Palio', 'Siena'],
  Hyundai: ['HB20', 'Creta', 'Tucson', 'i30'],
  Renault: ['Kwid', 'Sandero', 'Duster', 'Logan', 'Captur', 'Oroch'],
  Nissan: ['Kicks', 'Versa', 'March', 'Sentra', 'Frontier'],
  Ford: ['Ka', 'EcoSport', 'Ranger', 'Fiesta', 'Focus', 'Fusion'],
  BMW: ['320i', 'X1', 'X3', '328i', '118i'],
  'Mercedes-Benz': ['C180', 'C200', 'C300', 'GLA', 'GLC', 'GLE', 'A200'],
  Citroën: ['C3', 'C4 Cactus', 'C4', 'Berlingo'],
  Peugeot: ['208', '2008', '3008', '408'],
  Mitsubishi: ['L200', 'Outlander', 'ASX', 'Eclipse Cross'],
  Kia: ['Sportage', 'Seltos', 'Cerato', 'Stonic'],
  Volvo: ['XC40', 'XC60', 'XC90'],
  'Land Rover': ['Discovery', 'Defender', 'Evoque'],
  RAM: ['Rampage', '1500'],
  JAC: ['T40', 'T60', 'E-JS4'],
  GWM: ['Haval H6', 'Ora 03', 'Poer'],
}

/**
 * Parses unstructured text (WhatsApp ad, web copy, notes) into structured vehicle fields.
 */
export function parseVehicleRawText(rawText: string): ParsedVehicle {
  const text = String(rawText || '').trim()
  if (!text) {
    throw new Error('O texto para análise não pode estar vazio.')
  }

  // 1. Detect Year
  let year = 0
  const yearMatch = text.match(/\b(19\d{2}|20\d{2})(?:\/(?:19\d{2}|20\d{2}|\d{2}))?\b/)
  if (yearMatch) {
    year = Number.parseInt(yearMatch[1], 10)
  } else {
    const shortYearMatch = text.match(/\b(\d{2})\/(\d{2})\b/)
    if (shortYearMatch) {
      const parsed = Number.parseInt(shortYearMatch[1], 10)
      year = parsed > 50 ? 1900 + parsed : 2000 + parsed
    }
  }

  // 2. Detect Make & Model
  let detectedMake = ''
  let detectedModel = ''

  for (const make of BRAZILIAN_MAKES) {
    const makeRegex = new RegExp(`\\b${make.replace('-', '[- ]?')}\\b`, 'i')
    if (makeRegex.test(text)) {
      detectedMake = make === 'Citroen' ? 'Citroën' : make === 'Mercedes' ? 'Mercedes-Benz' : make
      break
    }
  }

  // If make found, search for its specific models first
  if (detectedMake && POPULAR_MODELS[detectedMake]) {
    for (const model of [...POPULAR_MODELS[detectedMake]].sort((a, b) => b.length - a.length)) {
      const modelRegex = new RegExp(`\\b${model.replace('-', '[- ]?')}\\b`, 'i')
      if (modelRegex.test(text)) {
        detectedModel = model
        break
      }
    }
  }

  // Fallback: search all known models
  if (!detectedModel && !detectedMake) {
    for (const [make, models] of Object.entries(POPULAR_MODELS)) {
      for (const model of [...models].sort((a, b) => b.length - a.length)) {
        const modelRegex = new RegExp(`\\b${model.replace('-', '[- ]?')}\\b`, 'i')
        if (modelRegex.test(text)) {
          detectedModel = model
          if (!detectedMake) detectedMake = make
          break
        }
      }
      if (detectedModel) break
    }
  }

  // 3. Detect Trim / Version
  const trims = [
    'Touring',
    'Comfortline',
    'Highline',
    'Longitude',
    'Limited',
    'Trailhawk',
    'XEi',
    'Altis',
    'GLi',
    'EXL',
    'EX',
    'LX',
    'Premier',
    'LTZ',
    'LT',
    'Sport',
    'Sense',
    'Evolution',
    'Iconic',
    'Diamond',
    'Prestige',
  ]
  let detectedTrim = ''
  for (const trim of trims) {
    const trimRegex = new RegExp(`\\b${trim}\\b`, 'i')
    if (trimRegex.test(text)) {
      detectedTrim = trim
      break
    }
  }
  // Check engine size e.g. 1.0, 1.4, 1.6, 2.0, 2.4, 2.8 Turbo
  const engineMatch = text.match(/\b([1-3]\.[0-9]|Turbo|TSI|T270|THP)\b/i)
  if (engineMatch && !detectedTrim.includes(engineMatch[1])) {
    detectedTrim = detectedTrim ? `${detectedTrim} ${engineMatch[1]}` : engineMatch[1]
  }

  // 4. Detect KM
  let km = 0
  const kmMatch =
    text.match(/\b([\d.]+)\s*(?:mil\s*)?km\b/i) || text.match(/\b([\d]+)\s*mil\s*(?:km)?\b/i)
  if (kmMatch) {
    const rawKm = kmMatch[1].replace(/\./g, '')
    const num = Number.parseInt(rawKm, 10)
    km = kmMatch[0].toLowerCase().includes('mil') && num < 1000 ? num * 1000 : num
  }

  // 5. Detect Price
  let price = 0
  const priceMatch =
    text.match(/(?:r\$\s*|valor:?\s*|preço:?\s*)([\d.]+)(?:,\d{2})?/i) ||
    text.match(/\b(\d{2,3}\.?\d{3})\b/)
  if (priceMatch) {
    const rawVal = priceMatch[1].replace(/\./g, '')
    const num = Number.parseInt(rawVal, 10)
    if (num >= 5000 && num <= 2000000) {
      price = num
    }
  }

  // 6. Detect Transmission
  let transmission = ''
  if (/\bmanual\b/i.test(text)) transmission = 'Manual'
  else if (/\bautom[aá]tico\b|\bcvt\b/i.test(text)) transmission = 'Automático'

  // 7. Detect Fuel
  let fuelType = ''
  if (/\bflex\b/i.test(text)) fuelType = 'Flex'
  else if (/\bdiesel\b/i.test(text)) fuelType = 'Diesel'
  else if (/\bh[íi]brido\b/i.test(text)) fuelType = 'Híbrido'
  else if (/\bel[ée]trico\b/i.test(text)) fuelType = 'Elétrico'
  else if (/\bgasolina\b/i.test(text)) fuelType = 'Gasolina'

  // 8. Detect Color
  const colors = [
    { label: 'Branco', regex: /\bbranc[oa]\b/i },
    { label: 'Preto', regex: /\bpret[oa]\b/i },
    { label: 'Prateado', regex: /\bprat[ae]?(?:ado)?\b/i },
    { label: 'Cinza', regex: /\bcinza\b/i },
    { label: 'Vermelho', regex: /\bvermelh[oa]\b/i },
    { label: 'Azul', regex: /\bazul\b/i },
    { label: 'Verde', regex: /\bverde\b/i },
  ]
  let exteriorColor = ''
  for (const c of colors) {
    if (c.regex.test(text)) {
      exteriorColor = c.label
      break
    }
  }

  // 9. Location detection
  let location = ''
  const locMatch = text.match(/\b([A-ZÀ-Ú][a-zà-ú\s]+)\s*[-/]\s*([A-Z]{2})\b/)
  if (locMatch) {
    location = `${locMatch[1].trim()}, ${locMatch[2].toUpperCase()}`
  }

  let confidence = 0
  if (detectedMake) confidence += 0.2
  if (detectedModel) confidence += 0.15
  if (year > 0) confidence += 0.1
  if (km > 0) confidence += 0.1
  if (price > 0) confidence += 0.05

  return {
    year,
    make: detectedMake,
    model: detectedModel,
    trim: detectedTrim.trim(),
    km,
    price,
    transmission,
    fuelType,
    exteriorColor,
    location,
    description: text,
    confidence: Math.min(1.0, confidence),
  }
}

/**
 * Audits complete inventory and returns health metrics, issues, and AI recommendations.
 */
export function auditInventory(db: DatabaseSync, organizationId: number): InventoryAudit {
  const vehicles = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.trim, v.price, v.km, v.status, v.description,
    (SELECT COUNT(*) FROM vehicle_images WHERE vehicle_id = v.id) imageCount
    FROM vehicles v WHERE v.organization_id = ?`,
    )
    .all(organizationId) as Array<{
    id: number
    year: number
    make: string
    model: string
    trim: string
    price: number
    km: number
    status: string
    description: string
    imageCount: number
  }>

  const accounts = db
    .prepare('SELECT id, label, status FROM social_accounts WHERE organization_id = ?')
    .all(organizationId) as Array<{ id: number; label: string; status: string }>

  const activeJobs = db
    .prepare(
      `SELECT vehicle_id FROM publication_jobs
    WHERE organization_id = ? AND status IN ('pending', 'filling', 'awaiting_confirmation')`,
    )
    .all(organizationId) as Array<{ vehicle_id: number }>
  const activeVehicleIds = new Set(activeJobs.map((j) => j.vehicle_id))

  const total = vehicles.length
  const ready = vehicles.filter((v) => v.status === 'Pronto').length
  const published = vehicles.filter((v) => v.status === 'Publicado').length

  const unoptimizedDescriptions = vehicles.filter(
    (v) => !v.description || v.description.length < 50 || v.description.includes('{ano}'),
  ).length
  const missingPhotos = vehicles.filter((v) => v.imageCount === 0).length
  const readyUnscheduled = vehicles.filter(
    (v) => v.status === 'Pronto' && !activeVehicleIds.has(v.id),
  ).length

  // Calculate Health Score (0-100)
  let score = 100
  if (total === 0) score = 50
  else {
    if (unoptimizedDescriptions > 0)
      score -= Math.min(25, Math.round((unoptimizedDescriptions / total) * 30))
    if (missingPhotos > 0) score -= Math.min(30, Math.round((missingPhotos / total) * 40))
    if (accounts.length === 0) score -= 30
    if (readyUnscheduled > 0) score -= Math.min(15, readyUnscheduled * 3)
  }
  const healthScore = Math.max(0, Math.min(100, score))

  const recommendations: InventoryAudit['recommendations'] = []

  if (accounts.length === 0) {
    recommendations.push({
      severity: 'critical',
      title: 'Nenhum perfil de publicação associado',
      description:
        'Adicione ao menos um perfil local do Brave na aba "Equipe e contas" para habilitar as publicações.',
      actionText: 'Associar Perfil',
      actionIntent: 'navigate_team',
    })
  }

  if (readyUnscheduled > 0) {
    recommendations.push({
      severity: 'warning',
      title: `${readyUnscheduled} veículo${readyUnscheduled === 1 ? '' : 's'} pronto${readyUnscheduled === 1 ? '' : 's'} fora da fila`,
      description:
        'Veículos marcados como "Pronto" estão parados sem agendamento nas melhores janelas de tráfego.',
      actionText: 'Executar Piloto Automático',
      actionIntent: 'run_autopilot',
    })
  }

  if (unoptimizedDescriptions > 0) {
    recommendations.push({
      severity: 'info',
      title: `${unoptimizedDescriptions} veículo${unoptimizedDescriptions === 1 ? '' : 's'} com descrição padrão ou curta`,
      description:
        'Revise e aprove textos sugeridos para veículos com descrições curtas ou incompletas.',
      actionText: 'Otimizar com IA',
      actionIntent: 'optimize_descriptions',
    })
  }

  if (missingPhotos > 0) {
    recommendations.push({
      severity: 'warning',
      title: `${missingPhotos} veículo${missingPhotos === 1 ? '' : 's'} sem fotos cadastradas`,
      description:
        'O Facebook Marketplace não permite publicação de veículos sem pelo menos uma foto de capa.',
      actionText: 'Ver Veículos',
      actionIntent: 'navigate_vehicles',
    })
  }

  const optimalSchedule = calculateOptimalSchedule()

  return {
    healthScore,
    totalVehicles: total,
    readyVehicles: ready,
    publishedVehicles: published,
    unoptimizedDescriptions,
    missingPhotos,
    readyUnscheduled,
    activeAccounts: accounts.length,
    peakWindowAvailable: optimalSchedule.window,
    recommendations,
  }
}

/**
 * Autopilot: Automatically enriches unoptimized descriptions, selects ready vehicles,
 * pairs them with best available accounts and schedules them in peak automotive hours.
 */
export async function runAutopilotPipeline(
  db: DatabaseSync,
  organizationId: number,
  userId: number | null,
  { automatic = false } = {},
): Promise<AutopilotResult> {
  return coordinateAutopilot(db, organizationId, automatic, async (ownsLease) => {
    const transfers = automatic ? redistributeOfflinePendingJobs(db, organizationId, ownsLease) : []
    if (transfers.length)
      logger.info('Autopilot', 'Trabalhos pendentes redistribuídos', {
        organizationId,
        count: transfers.length,
        transfers,
      })
    const result = await planAutopilotJobs(db, organizationId, userId, automatic, ownsLease)
    return transfers.length
      ? {
          ...result,
          message: result.message + ' Trabalhos redistribuídos: ' + transfers.length + '.',
          transfers,
        }
      : result
  })
}

async function planAutopilotJobs(
  db: DatabaseSync,
  organizationId: number,
  userId: number | null,
  automatic: boolean,
  ownsLease: () => boolean,
): Promise<AutopilotResult> {
  const settings = db
    .prepare(
      `SELECT daily_limit dailyLimit, execution_interval_minutes executionIntervalMinutes
    FROM organization_settings WHERE organization_id = ?`,
    )
    .get(organizationId) as { dailyLimit?: number; executionIntervalMinutes?: number } | undefined
  const dailyLimit = Math.max(1, Number(settings?.dailyLimit) || 10)
  const routingMode = automatic ? 'autopilot_recurring' : 'autopilot_manual'
  const managed = centralManaged(db, organizationId)
  const eligibleConsumer = (id: number) =>
    managed
      ? centralProfileEligibleForRouting(db, organizationId, id).eligible
      : consumerRoutingEligible(consumerState(db, organizationId, id).state, routingMode) &&
        !consumerOperationalBlock(db, organizationId, id)
  const accountCapacity = db
    .prepare(
      `SELECT a.id,MAX(0,MIN(COALESCE(a.daily_limit_override,?),?)-COALESCE(SUM(CASE WHEN autoflow_day(j.created_at)=autoflow_day(CURRENT_TIMESTAMP) AND j.status!='canceled' THEN 1 ELSE 0 END),0)) remaining
    FROM social_accounts a LEFT JOIN publication_jobs j ON j.organization_id=a.organization_id AND j.social_account_id=a.id
    WHERE a.organization_id=? AND a.status='connected' AND COALESCE(a.automation_paused,0)=0
      AND a.last_seen_at IS NOT NULL AND datetime(a.last_seen_at)>=datetime('now','-5 minutes') GROUP BY a.id`,
    )
    .all(dailyLimit, dailyLimit, organizationId) as Array<{ id: number; remaining: number }>
  const remainingCapacity = accountCapacity
    .filter((account) => eligibleConsumer(account.id))
    .reduce((total, account) => total + Math.max(0, Number(account.remaining) || 0), 0)

  // 1. Fetch available accounts
  const accounts = db
    .prepare(
      `SELECT id, label, browser_profile browserProfile, status FROM social_accounts
    WHERE organization_id = ? AND status='connected' AND COALESCE(automation_paused,0)=0
      AND last_seen_at IS NOT NULL AND datetime(last_seen_at)>=datetime('now','-5 minutes')`,
    )
    .all(organizationId) as Array<{
    id: number
    label: string
    browserProfile: string
    status: string
  }>

  const eligibleAccounts = accounts.filter((account) => eligibleConsumer(account.id))
  if (!eligibleAccounts.length) {
    return {
      ok: true,
      processedCount: 0,
      jobsCreated: 0,
      descriptionsOptimized: 0,
      assignments: [],
      message: automatic
        ? 'Nenhum perfil conectado confirmou consumo automático ativo. A rodada não criou trabalhos.'
        : 'Nenhum perfil conectado elegível: confira a conexão e o estado do consumo na extensão.',
    }
  }

  // 2. Fetch ready vehicles not in active jobs
  const vehicles = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.trim, v.price, v.km, v.status, v.description,
    v.exterior_color exteriorColor, v.interior_color interiorColor, v.transmission, v.fuel_type fuelType,
    v.vehicle_condition condition, v.vehicle_type vehicleType, v.body_type bodyType, v.location, v.sold_at soldAt,
    (SELECT COUNT(*) FROM vehicle_images WHERE vehicle_id = v.id AND organization_id = v.organization_id) imageCount
    FROM vehicles v
    WHERE v.organization_id = ? AND v.status = 'Pronto' AND v.sold_at IS NULL
      AND v.id NOT IN (
        SELECT vehicle_id FROM publication_jobs
        WHERE organization_id = ? AND status IN ('pending', 'filling', 'error', 'awaiting_confirmation', 'completed')
      )`,
    )
    .all(organizationId, organizationId) as Array<{
    id: number
    year: number
    make: string
    model: string
    trim: string
    price: number
    km: number
    status: string
    description: string
    exteriorColor: string
    interiorColor: string
    transmission: string
    fuelType: string
    vehicleType: string
    bodyType: string
    condition: string
    location: string
    soldAt: string | null
    imageCount: number
  }>

  if (!vehicles.length || remainingCapacity === 0) {
    return {
      ok: true,
      processedCount: 0,
      jobsCreated: 0,
      descriptionsOptimized: 0,
      assignments: [],
      message:
        remainingCapacity === 0
          ? 'A capacidade diária de publicações já foi atingida; nenhum novo trabalho foi agendado.'
          : 'Todos os veículos prontos já estão agendados ou em publicação.',
    }
  }

  const eligibleVehicles = vehicles
    .filter(
      (vehicle) => publicationReadinessIssues(vehicle, vehicle.imageCount, false).length === 0,
    )
    .filter((vehicle) => !publicationDuplicateRisk(db, organizationId, vehicle.id))
    .filter(
      (vehicle) => findBestAccountForVehicle(db, organizationId, vehicle.id, routingMode) !== null,
    )
    .slice(0, automatic ? Math.min(20, remainingCapacity) : remainingCapacity)
  if (!eligibleVehicles.length) {
    return {
      ok: true,
      processedCount: 0,
      jobsCreated: 0,
      descriptionsOptimized: 0,
      assignments: [],
      message:
        'Nenhum veículo pronto tem cadastro completo, fotos e perfil elegível para publicação.',
    }
  }

  // Missing descriptions are proposed before taking the write lock. This
  // asynchronous boundary lets concurrent stock changes be observed by the
  // mandatory fresh read/revalidation inside the transaction below.
  const factualDescriptions = new Map<number, string>()
  if (automatic) {
    for (const vehicle of eligibleVehicles) {
      if (!String(vehicle.description || '').trim())
        factualDescriptions.set(
          vehicle.id,
          await Promise.resolve().then(() => generateProceduralDescription(vehicle)),
        )
    }
  }

  const assignments: AutopilotResult['assignments'] = []
  let descriptionsOptimized = 0

  // Existing seller text is immutable. For recurring autonomous runs only,
  // missing descriptions may be filled with a factual procedural template,
  // never speculative details or an unreviewed AI-generated claim.

  if (!ownsLease())
    return skippedAutopilot('Rodada interrompida: configuração alterada ou execução expirada.')
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!ownsLease()) {
      db.exec('COMMIT')
      return skippedAutopilot('Rodada interrompida: configuração alterada ou execução expirada.')
    }
    // Existing upcoming jobs to avoid schedule collision
    const existingJobs = db
      .prepare(
        `SELECT social_account_id accountId, scheduled_at scheduledAt FROM publication_jobs
    WHERE organization_id = ? AND scheduled_at IS NOT NULL AND datetime(scheduled_at) > CURRENT_TIMESTAMP
    AND status IN ('pending', 'filling', 'error', 'awaiting_confirmation')`,
      )
      .all(organizationId) as Array<{ accountId: number; scheduledAt: string }>

    const accountSchedules = new Map<number, number[]>()
    const accountNextAllowedAt = new Map<number, number>()
    for (const item of existingJobs) {
      const ts = Date.parse(item.scheduledAt)
      if (Number.isFinite(ts)) {
        accountSchedules.set(item.accountId, [...(accountSchedules.get(item.accountId) || []), ts])
        accountNextAllowedAt.set(
          item.accountId,
          Math.max(accountNextAllowedAt.get(item.accountId) || 0, ts),
        )
      }
    }
    // Refresh pacing for profiles that may have connected during description
    // preparation. Final routing also rechecks eligibility in this transaction.
    const currentAccounts = db
      .prepare('SELECT id FROM social_accounts WHERE organization_id=?')
      .all(organizationId) as Array<{ id: number }>
    for (const account of currentAccounts) {
      const lastActivity = lastProfileActivityAt(db, organizationId, account.id)
      const pacing = profileCapacity(db, organizationId, account.id)
      const baseAllowed = lastActivity == null ? 0 : lastActivity + pacing.intervalMinutes * 60000
      const cooldownAllowed = pacing.nextAllowedAt ? Date.parse(pacing.nextAllowedAt) : 0
      accountNextAllowedAt.set(
        account.id,
        Math.max(accountNextAllowedAt.get(account.id) || 0, baseAllowed, cooldownAllowed),
      )
    }

    const historicalData = organizationScheduleHistory(db, organizationId)
    for (const candidate of eligibleVehicles) {
      const vehicle = db
        .prepare(
          `SELECT v.id,v.year,v.make,v.model,v.trim,v.price,v.km,v.status,v.description,
        v.exterior_color exteriorColor,v.interior_color interiorColor,v.transmission,v.fuel_type fuelType,
        v.vehicle_condition condition,v.vehicle_type vehicleType,v.body_type bodyType,v.location,v.sold_at soldAt,
        (SELECT COUNT(*) FROM vehicle_images WHERE vehicle_id=v.id AND organization_id=v.organization_id) imageCount
        FROM vehicles v WHERE v.id=? AND v.organization_id=? AND v.status='Pronto' AND v.sold_at IS NULL`,
        )
        .get(candidate.id, organizationId) as typeof candidate | undefined
      if (!vehicle) continue
      // Stock can be edited or sold while an AI provider is responding.
      const descriptionFields = [
        'year',
        'make',
        'model',
        'trim',
        'price',
        'km',
        'exteriorColor',
        'transmission',
        'fuelType',
        'condition',
        'location',
      ] as const
      if (descriptionFields.some((field) => vehicle[field] !== candidate[field])) continue
      if (vehicle.description !== candidate.description) continue
      if (publicationReadinessIssues(vehicle, vehicle.imageCount, !automatic).length) continue
      if (publicationDuplicateRisk(db, organizationId, vehicle.id)) continue
      if (automatic && !String(vehicle.description || '').trim()) {
        const generated = factualDescriptions.get(vehicle.id)
        if (!generated) continue
        const updated = db
          .prepare(
            `UPDATE vehicles SET description=?,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND organization_id=? AND status='Pronto' AND sold_at IS NULL
            AND TRIM(COALESCE(description,''))=''`,
          )
          .run(generated, vehicle.id, organizationId)
        if (!updated.changes) continue
        vehicle.description = generated
        descriptionsOptimized++
      }
      if (publicationReadinessIssues(vehicle, vehicle.imageCount).length) continue
      // Keep automated jobs consistent with manually created publications:
      // their editorial snapshot and reserved hash use the same persisted seed.
      const variantSeed = randomInt(1, 2_147_483_646)
      const listingContent = listingSnapshotForVehicle(db, organizationId, vehicle.id, variantSeed)
      if (!listingContent) continue
      const listingHash = calculateListingHash(listingContent)
      if (findDuplicateListingHash(db, organizationId, listingHash)) continue
      const active = db
        .prepare(
          `SELECT 1 FROM publication_jobs WHERE organization_id=? AND vehicle_id=?
        AND status IN ('pending','filling','error','awaiting_confirmation','completed')`,
        )
        .get(organizationId, vehicle.id)
      if (active) continue
      const best = findBestAccountForVehicle(db, organizationId, vehicle.id, routingMode)
      if (!best) continue
      const targetAccountId = best.id
      const targetAccountLabel = best.label
      const profileIntervalMinutes = profileLimits(
        db,
        organizationId,
        targetAccountId,
      ).intervalMinutes

      // Step C: Calculate optimal schedule
      const existingTimestamps = accountSchedules.get(targetAccountId) || []
      const referenceTime = Math.max(Date.now(), accountNextAllowedAt.get(targetAccountId) || 0)
      const optimal = calculateOptimalSchedule({
        existingTimestamps,
        accountId: targetAccountId,
        referenceDate: new Date(referenceTime),
        historicalData,
        spacingMinutes: profileIntervalMinutes,
      })
      accountSchedules.set(targetAccountId, [...existingTimestamps, optimal.scheduledAt.getTime()])
      accountNextAllowedAt.set(
        targetAccountId,
        optimal.scheduledAt.getTime() + profileIntervalMinutes * 60000,
      )

      // Step D: Insert into publication jobs
      const priorityRow = db
        .prepare(
          `SELECT COALESCE(MAX(queue_priority), 0) + 1 val FROM publication_jobs
        WHERE organization_id = ? AND social_account_id = ? AND status IN ('pending', 'filling', 'error', 'awaiting_confirmation')`,
        )
        .get(organizationId, targetAccountId) as { val: number }

      const insert = db
        .prepare(
          `INSERT INTO publication_jobs (
        organization_id, vehicle_id, social_account_id, status, scheduled_at, queue_priority, retry_count, max_retries, variant_seed
      ) VALUES (?, ?, ?, 'pending', ?, ?, 0, MAX(1,MIN(10,COALESCE((SELECT max_retries FROM organization_settings WHERE organization_id=?),3))), ?)`,
        )
        .run(
          organizationId,
          vehicle.id,
          targetAccountId,
          optimal.isoString,
          priorityRow.val,
          organizationId,
          variantSeed,
        )

      const jobId = Number(insert.lastInsertRowid)
      reserveListingHash(db, organizationId, vehicle.id, jobId, listingHash)

      // Record event
      db.prepare(
        `INSERT INTO publication_job_events (organization_id, publication_job_id, created_by, event_type, details)
        VALUES (?, ?, ?, 'autopilot_scheduled', ?)`,
      ).run(
        organizationId,
        jobId,
        userId,
        JSON.stringify({
          scheduledAt: optimal.isoString,
          window: optimal.window,
          automated: true,
          trigger: automatic ? 'recurring' : 'manual',
          routingMode,
          consumer: best.consumer,
          pendingCount: best.pendingCount,
          queuedToday: best.todayCount,
        }),
      )

      assignments.push({
        vehicleId: vehicle.id,
        title: `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
        accountId: targetAccountId,
        accountLabel: targetAccountLabel,
        scheduledAt: optimal.isoString,
        window: optimal.window,
      })
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return {
    ok: true,
    processedCount: assignments.length,
    jobsCreated: assignments.length,
    descriptionsOptimized,
    assignments,
    message: `${assignments.length} veículo${assignments.length === 1 ? '' : 's'} agendado${assignments.length === 1 ? '' : 's'} com sucesso nos horários de pico.`,
  }
}

/**
 * Optimizes descriptions for all vehicles in inventory that have weak or missing text.
 */
export async function batchOptimizeDescriptions(
  db: DatabaseSync,
  organizationId: number,
  tone: CopyTone = 'vendedor',
) {
  const vehicles = db
    .prepare(
      `SELECT id, year, make, model, trim, price, km, description,
    exterior_color exteriorColor, transmission, fuel_type fuelType, vehicle_condition condition, location
    FROM vehicles WHERE organization_id = ?`,
    )
    .all(organizationId) as Array<{
    id: number
    year: number
    make: string
    model: string
    trim: string
    price: number
    km: number
    description: string
    exteriorColor: string
    transmission: string
    fuelType: string
    condition: string
    location: string
  }>

  const aiConf = getAiCredentials(db, organizationId)
  const aiProviderSettings = resolveAIProviderSettings(aiConf)

  let updated = 0
  for (const v of vehicles) {
    if (!v.description || v.description.length < 60 || v.description.includes('{ano}')) {
      const input: VehicleInput = {
        year: v.year,
        make: v.make,
        model: v.model,
        trim: v.trim,
        km: v.km,
        price: v.price,
        exteriorColor: v.exteriorColor,
        transmission: v.transmission,
        fuelType: v.fuelType,
        condition: v.condition,
        location: v.location,
      }
      const generated = await generateVehicleDescription(input, { tone, ...aiProviderSettings })
      const tags = generateVehicleHashtags(input)
      const fullDesc = `${generated.description}\n\n${tags.join(' ')}`
      db.prepare(
        'UPDATE vehicles SET description = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND organization_id = ?',
      ).run(fullDesc, v.id, organizationId)
      updated++
    }
  }
  return { ok: true, updated }
}

/**
 * Natural language command dispatcher for conversational operations.
 */
export async function executeAgentCommand(
  db: DatabaseSync,
  organizationId: number,
  userId: number,
  prompt: string,
): Promise<AgentCommandResult> {
  const p = prompt.toLowerCase().trim()
  const isQuestion =
    p.includes('?') ||
    /^(como|qual|quais|o que|por que|porque|quando|onde|quem)\b/.test(p) ||
    /\b(me explique|me diga|explique como|pode explicar|poderia explicar|gostaria de saber|gostaria de entender|quero saber|quero entender|pode me dizer)\b/.test(
      p,
    ) ||
    /\bcomo (posso|poderia|devo|funciona)\b/.test(p)
  const hasExplicitCommand =
    /\b(executar|execute|rodar|rode|iniciar|inicie|agendar|agende|publicar|publique|colocar|coloque|adicionar|adicione|otimizar|otimize|melhorar|melhore|gerar|gere|reescrever|reescreva|reordenar|reordene|curar|cure|reorganizar|reorganize)\b/.test(
      p,
    )

  // Operational commands are suggestions only. Never mutate data from free-form text.
  // Execution requires a dedicated, reviewed and one-use approval in the UI.
  if (
    !isQuestion &&
    hasExplicitCommand &&
    (p.includes('agendar') ||
      p.includes('publicar') ||
      p.includes('piloto') ||
      p.includes('autopilot') ||
      p.includes('fila'))
  ) {
    return {
      ok: true,
      intent: 'autopilot_preview',
      reply:
        'Nenhum trabalho foi agendado. Abra Piloto automático, revise os veículos candidatos e confirme a operação antes de executar.',
      actionTaken: 'preview_autopilot',
    }
  }

  if (
    !isQuestion &&
    hasExplicitCommand &&
    (p.includes('otimiz') ||
      p.includes('descriç') ||
      p.includes('texto') ||
      p.includes('copy') ||
      p.includes('hashtag'))
  ) {
    return {
      ok: true,
      intent: 'optimize_descriptions_preview',
      reply:
        'Nenhuma descrição foi alterada. Use Otimizar descrições para gerar propostas e aprovar individualmente os textos.',
      actionTaken: 'preview_descriptions',
    }
  }

  // Intent 3: Audit Inventory
  if (
    p.includes('audit') ||
    p.includes('saúde') ||
    p.includes('diagnóst') ||
    p.includes('status') ||
    p.includes('estoque')
  ) {
    const audit = auditInventory(db, organizationId)
    return {
      ok: true,
      intent: 'audit',
      reply: `Saúde operacional do estoque: ${audit.healthScore}%. Há ${audit.readyVehicles} veículos prontos (${audit.readyUnscheduled} fora da fila) e ${audit.unoptimizedDescriptions} veículos precisando de copy com IA.`,
      actionTaken: 'audit_inventory',
      details: audit,
    }
  }

  // Intent 4: Group-ranking commands are read-only suggestions.
  // The administrator must approve the preview in Marketplace settings.
  if (
    !isQuestion &&
    hasExplicitCommand &&
    (p.includes('grupo') || p.includes('curador') || p.includes('reordenar'))
  ) {
    const preview = previewGroupCuration(db, organizationId)
    return {
      ok: true,
      intent: 'curate_groups_preview',
      reply:
        'Prévia calculada: ' +
        preview.total +
        ' grupos cadastrados, ' +
        preview.activeCount +
        ' ativos e ' +
        preview.changedOrder +
        ' posições a reorganizar. Nenhum registro foi alterado. Confirme em Configurações > Marketplace > Reordenar grupos.',
      actionTaken: 'preview_group_ranking',
      details: { total: preview.total, changedOrder: preview.changedOrder },
    }
  }
  // Default Fallback
  return {
    ok: true,
    intent: 'general_assistance',
    reply: isQuestion
      ? `Posso explicar as operações sem alterar o estoque. Ações que alteram o estoque exigem aprovação na Central de IA. Use os botões de prévia do piloto e das descrições.`
      : `Comando compreendido. Posso orientar operações, mas nenhuma ação será executada sem revisão:
1. "Revisar piloto automático no estoque pronto"
2. "Revisar descrições dos veículos"
3. "Auditar saúde do estoque e identificar pendências"
4. "Reordenar grupos do Marketplace por conversão"`,
    actionTaken: 'help',
  }
}
