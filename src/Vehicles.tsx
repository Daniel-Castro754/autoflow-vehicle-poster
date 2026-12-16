import { useDeferredValue, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Car,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  Edit3,
  FolderOpen,
  ImagePlus,
  LayoutGrid,
  List,
  MoreHorizontal,
  Plus,
  Search,
  Send,
  Sparkles,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { isAbortError, type ToastTone } from './api-client'
import { FieldLabel, HelpTip } from './HelpTip'
import { DrawerFocusGuard } from './DrawerFocusGuard'
import { PublicationAudienceField } from './PublicationAudienceField'
import { publicationAudienceFields } from './publication-audience'
import { KpiCard, KpiGrid } from './ui'
import { ListingVariantsPanel } from './ListingVariantsPanel'
import { PhotoCurationPanel } from './PhotoCurationPanel'
import { enqueueSelectedVehicles, type BulkQueueOutcome } from './bulk-publication-queue'
import { buildVehicleFolderZip } from './vehicle-folder-package'
import {
  BODY_TYPES,
  FUEL_TYPES,
  TRANSMISSIONS,
  VEHICLE_COLORS,
  VEHICLE_CONDITIONS,
  VEHICLE_MAKES,
  VEHICLE_STATUSES,
  VEHICLE_TYPES,
  VEHICLE_YEARS,
  withLegacyOption,
} from './vehicleOptions'

type ApiFn = <T = Record<string, unknown>>(path: string, options?: RequestInit) => Promise<T>
type AccountOption = {
  id: number
  label: string
  browserProfile?: string
  automationPaused?: number
  automationPauseReason?: string
}
type MenuState = { vehicleId: number; top: number; left: number }
type VehiclePage = {
  vehicles: VehicleRecord[]
  pagination: { totalItems: number; totalPages: number; currentPage: number; pageSize: number }
}
type VehicleSummary = {
  total: number
  published: number
  readyStatus: number
  attention: number
  noPhotos?: number
}

export type VehicleRecord = {
  id: number
  year: number
  make: string
  model: string
  trim: string
  price: number
  km: number
  stockCode?: string
  vin?: string
  seller: string
  initials: string
  status: 'Pronto' | 'Publicado' | 'Rascunho' | 'Atenção' | 'Vendido'
  color: string
  updatedAt?: string
  vehicleType?: string
  location?: string
  transmission?: string
  fuelType?: string
  bodyType?: string
  condition?: string
  exteriorColor?: string
  interiorColor?: string
  description?: string
  imageCount?: number
  thumbnailUrl?: string
  soldAt?: string
  pendingRemovalCount?: number
}

type ImageRecord = { id: number; originalName: string; url: string; mimeType: string }
type ImportSummary = {
  total: number
  created: number
  updated: number
  skipped: number
  failed: number
  photos?: number
  previewDigest?: string
  photoRows?: Array<{
    row: number
    stockCode: string
    label: string
    images: number
    action: string
  }>
  errors: Array<{ row: number; error: string }>
}
type ZipPreview = { zipBase64: string; mode: 'skip' | 'update'; summary: ImportSummary }
const money = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
  maximumFractionDigits: 0,
})

function Badge({ status }: { status: VehicleRecord['status'] }) {
  const icon =
    status === 'Publicado' ? (
      <Check size={13} />
    ) : status === 'Atenção' ? (
      <CircleAlert size={13} />
    ) : status === 'Rascunho' ? (
      <Clock3 size={13} />
    ) : status === 'Vendido' ? (
      <Tag size={13} />
    ) : (
      <span className="dot" />
    )
  return (
    <span
      className={`badge ${status
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')}`}
    >
      {icon}
      {status}
    </span>
  )
}

function Thumb({ vehicle }: { vehicle: VehicleRecord }) {
  return (
    <div className="car-thumb" style={{ background: vehicle.color }}>
      {vehicle.thumbnailUrl ? (
        <img src={vehicle.thumbnailUrl} alt="" />
      ) : (
        <Car size={30} strokeWidth={1.4} />
      )}
      {Boolean(vehicle.imageCount) && <span className="photo-count">{vehicle.imageCount}</span>}
    </div>
  )
}

async function filePayload(file: File) {
  if (file.size > 12 * 1024 * 1024) throw new Error(`${file.name} excede o limite de 12 MB.`)
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return { name: file.name, mimeType: file.type, dataBase64 }
}

export default function VehiclesView({
  api,
  vehicles,
  accounts,
  reload,
  notify,
  refreshVersion,
  canManage,
}: {
  api: ApiFn
  canManage: boolean
  refreshVersion: number
  vehicles: VehicleRecord[]
  accounts: AccountOption[]
  reload: () => Promise<void>
  notify: (message: string, tone?: ToastTone, durationMs?: number) => void
}) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('Todos')
  const [viewMode, setViewMode] = useState<'table' | 'cards'>('table')
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [editor, setEditor] = useState<VehicleRecord | null | undefined>(undefined)
  const [queueVehicle, setQueueVehicle] = useState<VehicleRecord | null>(null)
  const [bulkQueueVehicles, setBulkQueueVehicles] = useState<VehicleRecord[] | null>(null)
  const [pageVehicles, setPageVehicles] = useState<VehicleRecord[]>(vehicles.slice(0, 25))
  const [page, setPage] = useState(1)
  const [pageLoading, setPageLoading] = useState(true)
  const [pagination, setPagination] = useState({
    totalItems: vehicles.length,
    totalPages: Math.max(1, Math.ceil(vehicles.length / 25)),
    currentPage: 1,
    pageSize: 25,
  })
  const [summary, setSummary] = useState<VehicleSummary | null>(null)
  const [importing, setImporting] = useState(false)
  const [packagePreview, setPackagePreview] = useState<ZipPreview | null>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const photoInputRef = useRef<HTMLInputElement>(null)
  const [importingPhotos, setImportingPhotos] = useState(false)
  // The folder picker is supported by Brave/Chromium. Nothing is read or
  // synchronized in the background; the user explicitly picks each folder.
  useEffect(() => {
    folderInputRef.current?.setAttribute('webkitdirectory', '')
  }, [])
  const deferredQuery = useDeferredValue(query)
  const notifyRef = useRef(notify)
  useEffect(() => {
    notifyRef.current = notify
  }, [notify])

  function changeStatusFilter(next: string) {
    setStatus(next)
    setPage(1)
    setPageLoading(true)
    setSelected(new Set())
  }

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const params = new URLSearchParams({
      page: String(page),
      limit: '25',
      query: deferredQuery,
      status,
    })
    void Promise.all([
      api<VehiclePage>(`/vehicles/paged?${params}`, { signal: controller.signal }),
      api<VehicleSummary>('/vehicles/summary', { signal: controller.signal }),
    ])
      .then(([result, counts]) => {
        if (!active) return
        setPageVehicles(result.vehicles)
        setPagination(result.pagination)
        setSummary(counts)
        if (result.pagination.currentPage !== page) setPage(result.pagination.currentPage)
      })
      .catch((error) => {
        if (!active || isAbortError(error)) return
        notifyRef.current(
          error instanceof Error ? error.message : 'Erro ao carregar veículos',
          'error',
        )
      })
      .finally(() => {
        if (active) setPageLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [api, deferredQuery, status, page, refreshVersion])

  const filtered = pageVehicles
  const allSelected = filtered.length > 0 && filtered.every((vehicle) => selected.has(vehicle.id))
  const menuVehicle = menu
    ? pageVehicles.find((vehicle) => vehicle.id === menu.vehicleId)
    : undefined

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(filtered.map((vehicle) => vehicle.id)))
  }

  function toggleOne(id: number) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleMenu(event: React.MouseEvent<HTMLButtonElement>, vehicleId: number) {
    event.stopPropagation()
    if (menu?.vehicleId === vehicleId) return setMenu(null)
    const rect = event.currentTarget.getBoundingClientRect()
    const width = 238
    const estimatedHeight = 174
    const left = Math.max(10, Math.min(window.innerWidth - width - 10, rect.right - width))
    const top =
      rect.bottom + estimatedHeight + 8 > window.innerHeight
        ? Math.max(10, rect.top - estimatedHeight - 8)
        : rect.bottom + 8
    setMenu({ vehicleId, top, left })
  }

  async function remove(ids: number[]) {
    if (
      !ids.length ||
      !window.confirm(
        `Excluir ${ids.length} veículo${ids.length > 1 ? 's' : ''}? Fotos e publicações relacionadas também serão removidas.`,
      )
    )
      return
    try {
      const result = await api<{ deleted: number }>('/vehicles', {
        method: 'DELETE',
        body: JSON.stringify({ ids }),
      })
      setSelected(new Set())
      setMenu(null)
      notify(
        `${result.deleted} veículo${result.deleted === 1 ? '' : 's'} excluído${result.deleted === 1 ? '' : 's'}.`,
        'success',
      )
      await reload()
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Erro ao excluir veículos', 'error')
    }
  }

  async function markSold(vehicleId: number) {
    setMenu(null)
    try {
      const result = await api<{ reviewJobs: number }>(`/vehicles/${vehicleId}/mark-sold`, {
        method: 'POST',
      })
      notify(
        result.reviewJobs
          ? 'Veículo vendido. Há publicações em andamento para conferir no Facebook; revise em Publicações.'
          : 'Veículo vendido. Trabalhos pendentes foram cancelados; remova os anúncios que já estavam publicados.',
        result.reviewJobs ? 'warning' : 'success',
      )
      await reload()
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Erro ao marcar veículo como vendido',
        'error',
      )
    }
  }

  async function importVehiclePhotos(selectedFiles?: FileList | null) {
    if (!selectedFiles?.length) return
    // Require an explicit stock code to avoid attaching photos to the wrong car.
    const files = Array.from(selectedFiles)
    const parseName = (name: string) => {
      const match = name.match(/^([A-Za-z0-9._-]+)__(\d{1,2})\.(jpg|jpeg|png|webp)$/i)
      return match?.[1] ? { code: match[1].toUpperCase(), order: Number(match[2]) } : null
    }
    const invalid = files.filter((file) => !parseName(file.name))
    if (invalid.length) {
      notify(
        'Use o padrão CODIGO__01.jpg para cada foto. Arquivos com nome inválido: ' + invalid.length,
        'warning',
      )
      return
    }
    setImportingPhotos(true)
    try {
      const stock = await api<{ vehicles: VehicleRecord[] }>('/vehicles')
      const byCode = new Map<string, VehicleRecord>()
      for (const vehicle of stock.vehicles) {
        if (vehicle.stockCode) byCode.set(vehicle.stockCode.toUpperCase(), vehicle)
      }
      const groups = new Map<number, Array<{ file: File; order: number }>>()
      const unmatched = new Set<string>()
      for (const file of files) {
        const parsed = parseName(file.name)!
        const vehicle = byCode.get(parsed.code)
        if (!vehicle) {
          unmatched.add(parsed.code)
          continue
        }
        const group = groups.get(vehicle.id) || []
        group.push({ file, order: parsed.order })
        groups.set(vehicle.id, group)
      }
      const planned = [...groups.entries()].reduce((total, [id, images]) => {
        const count = stock.vehicles.find((v) => v.id === id)?.imageCount || 0
        return total + Math.min(images.length, Math.max(0, 20 - count))
      }, 0)
      if (!planned) {
        notify('Nenhuma foto corresponde a um código de estoque com espaço disponível.', 'warning')
        return
      }
      if (
        !window.confirm(
          'Importar até ' +
            planned +
            ' foto(s) para ' +
            groups.size +
            ' veículo(s)?\nCódigos não encontrados: ' +
            unmatched.size +
            '.\nFotos existentes serão preservadas.',
        )
      )
        return
      let uploaded = 0
      let duplicates = 0
      let failures = 0
      for (const [vehicleId, images] of groups) {
        const vehicle = stock.vehicles.find((v) => v.id === vehicleId)!
        let remaining = Math.max(0, 20 - (vehicle.imageCount || 0))
        for (const { file } of images.sort((a, b) => a.order - b.order)) {
          if (!remaining) break
          try {
            const response = await api<{ duplicate?: boolean }>(`/vehicles/${vehicleId}/images`, {
              method: 'POST',
              body: JSON.stringify(await filePayload(file)),
            })
            if (response.duplicate) duplicates++
            else {
              uploaded++
              remaining--
            }
          } catch {
            failures++
          }
        }
      }
      notify(
        'Fotos: ' +
          uploaded +
          ' adicionada(s), ' +
          duplicates +
          ' duplicada(s), ' +
          failures +
          ' falha(s), ' +
          unmatched.size +
          ' código(s) não localizado(s).',
        failures > 0 ? 'warning' : 'success',
      )
      await reload()
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Não foi possível importar as fotos.',
        'error',
      )
    } finally {
      setImportingPhotos(false)
      if (photoInputRef.current) photoInputRef.current.value = ''
    }
  }

  async function importCsv(file?: File) {
    if (!file) return
    const isZip = file.name.toLowerCase().endsWith('.zip')
    if (!isZip && !file.name.toLowerCase().endsWith('.csv')) {
      notify('Selecione um arquivo CSV ou ZIP.', 'warning')
      return
    }
    if (file.size > (isZip ? 48 : 2) * 1024 * 1024) {
      notify(
        isZip ? 'O ZIP deve ter no máximo 48 MB.' : 'O CSV deve ter no máximo 2 MB.',
        'warning',
      )
      return
    }
    const mode = window.confirm(
      'Deseja atualizar veículos existentes quando o ID de estoque ou VIN já estiver cadastrado?\n\nOK = atualizar existentes\nCancelar = importar somente novos',
    )
      ? 'update'
      : 'skip'
    setImporting(true)
    try {
      const zipBase64 = isZip
        ? await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
            reader.onerror = () => reject(reader.error || new Error('Não foi possível ler o ZIP.'))
            reader.readAsDataURL(file)
          })
        : ''
      const csv = isZip ? '' : await file.text()
      const preview = await api<ImportSummary>('/vehicles/import', {
        method: 'POST',
        body: JSON.stringify(
          isZip ? { zipBase64, mode, dryRun: true } : { csv, mode, dryRun: true },
        ),
      })
      if (isZip) {
        if (!preview.previewDigest) throw new Error('Não foi possível validar a prévia do ZIP.')
        setPackagePreview({ zipBase64, mode, summary: preview })
        return
      }
      const proceed = window.confirm(
        [
          'PRÉVIA — nenhuma alteração foi gravada.',
          `Total: ${preview.total} | Novos: ${preview.created} | Atualizações: ${preview.updated}`,
          `Ignorados: ${preview.skipped} | Erros: ${preview.failed}`,
          preview.failed ? 'Há linhas com erro, que serão ignoradas.' : '',
          'Confirmar sincronização do estoque com estes resultados?',
        ]
          .filter(Boolean)
          .join('\n'),
      )
      if (!proceed) {
        notify('Sincronização cancelada: nenhuma alteração realizada.', 'info')
        return
      }
      const result = await api<ImportSummary>('/vehicles/import', {
        method: 'POST',
        body: JSON.stringify({ csv, mode, previewDigest: preview.previewDigest }),
      })
      notify(
        `CSV processado: ${result.created} novo(s), ${result.updated} atualizado(s), ${result.skipped} ignorado(s), ${result.failed} com erro.`,
        result.failed > 0 ? 'warning' : 'success',
      )
      if (result.errors.length) {
        window.alert(
          [
            'Linhas que precisam de revisão:',
            ...result.errors.slice(0, 12).map((item) => `Linha ${item.row}: ${item.error}`),
          ].join('\n'),
        )
      }
      setPage(1)
      await reload()
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Erro ao importar CSV', 'error')
    } finally {
      setImporting(false)
      if (importInputRef.current) importInputRef.current.value = ''
    }
  }

  async function importFolder(files?: FileList | null) {
    if (!files?.length || importing) return
    const mode = window.confirm(
      'Importar a pasta selecionada e atualizar veículos existentes?\\n\\nOK = atualizar existentes\\nCancelar = importar somente novos',
    )
      ? 'update'
      : 'skip'
    setImporting(true)
    setPackagePreview(null)
    try {
      // Exact filename-to-stock matching only. Any ambiguous photo is rejected
      // by the builder or the existing server ZIP parser before confirmation.
      const packageData = await buildVehicleFolderZip(Array.from(files))
      const zipBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
        reader.onerror = () => reject(reader.error || new Error('Não foi possível ler a pasta.'))
        reader.readAsDataURL(packageData.blob)
      })
      const preview = await api<ImportSummary>('/vehicles/import', {
        method: 'POST',
        body: JSON.stringify({ zipBase64, mode, dryRun: true }),
      })
      if (!preview.previewDigest) throw new Error('Não foi possível validar a prévia da pasta.')
      setPackagePreview({ zipBase64, mode, summary: preview })
    } catch (error) {
      notify(
        error instanceof Error ? error.message : 'Falha ao preparar a pasta de estoque.',
        'error',
      )
    } finally {
      setImporting(false)
      if (folderInputRef.current) folderInputRef.current.value = ''
    }
  }

  async function confirmPackageImport() {
    if (!packagePreview || importing) return
    setImporting(true)
    try {
      const result = await api<ImportSummary>('/vehicles/import', {
        method: 'POST',
        body: JSON.stringify({
          zipBase64: packagePreview.zipBase64,
          mode: packagePreview.mode,
          previewDigest: packagePreview.summary.previewDigest,
        }),
      })
      setPackagePreview(null)
      notify(
        `Pacote importado: ${result.created} novos, ${result.updated} atualizados, ${result.photos || 0} fotos, ${result.skipped} ignorados, ${result.failed} erros.`,
        result.failed > 0 ? 'warning' : 'success',
      )
      if (result.errors.length)
        window.alert(
          result.errors
            .slice(0, 15)
            .map((item) => `Linha ${item.row}: ${item.error}`)
            .join('\n'),
        )
      setPage(1)
      await reload()
    } catch (error) {
      setPackagePreview(null)
      notify(
        error instanceof Error ? error.message : 'Falha na importação. Gere uma nova prévia.',
        'error',
      )
    } finally {
      setImporting(false)
    }
  }

  return (
    <section className="content vehicles-page">
      <div className="title-row">
        <div>
          <span className="page-kicker">GESTÃO DE ESTOQUE</span>
          <h1>Veículos</h1>
          <p>Consulte os registros, corrija pendências e prepare os anúncios.</p>
        </div>
        <div className="title-actions">
          <input
            ref={importInputRef}
            type="file"
            accept=".csv,.zip,text/csv,application/zip"
            hidden
            onChange={(event) => void importCsv(event.target.files?.[0])}
          />
          <button
            className="secondary"
            onClick={() => importInputRef.current?.click()}
            disabled={importing}
          >
            <Upload size={18} />
            {importing ? 'Processando...' : 'Importar CSV ou ZIP'}
          </button>
          <input
            ref={folderInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => void importFolder(event.target.files)}
          />
          <button
            className="secondary"
            type="button"
            onClick={() => folderInputRef.current?.click()}
            disabled={importing || importingPhotos}
            title="Selecione uma pasta com um CSV e fotos/CODIGO/01.jpg ou fotos nomeadas CODIGO__01.jpg"
          >
            <FolderOpen size={18} />
            {importing ? 'Preparando pasta...' : 'Importar pasta'}
          </button>
          <input
            ref={photoInputRef}
            type="file"
            accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
            multiple
            hidden
            onChange={(event) => void importVehiclePhotos(event.target.files)}
          />
          <button
            className="secondary"
            onClick={() => photoInputRef.current?.click()}
            disabled={importing || importingPhotos}
            title="Associe fotos pelo código de estoque: CODIGO__01.jpg"
          >
            <ImagePlus size={18} />
            {importingPhotos ? 'Importando fotos...' : 'Importar fotos'}
          </button>
          <div className="action-with-help">
            <button className="primary" onClick={() => setEditor(null)}>
              <Plus size={18} />
              Adicionar veículo
            </button>
            <HelpTip
              text="Cadastre todos os dados e as fotos antes de colocar o veículo na fila de publicação."
              placement="bottom"
            />
          </div>
        </div>
      </div>
      {packagePreview &&
        createPortal(
          <div
            className="overlay package-import-overlay"
            onMouseDown={() => !importing && setPackagePreview(null)}
          >
            <aside
              className="drawer package-import-drawer"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <DrawerFocusGuard
                label="Prévia de importação de veículos com fotos"
                onClose={() => !importing && setPackagePreview(null)}
              />
              <button
                className="close"
                type="button"
                aria-label="Fechar prévia"
                disabled={importing}
                onClick={() => setPackagePreview(null)}
              >
                <X size={20} />
              </button>
              <span className="page-kicker">IMPORTAÇÃO EM LOTE</span>
              <h2>Confira os veículos e suas fotos</h2>
              <p>
                Nenhuma alteração foi gravada. A importação só começa após sua confirmação. Fotos
                são vinculadas apenas ao código exato de estoque.
              </p>
              <div className="package-import-totals">
                <div>
                  <strong>{packagePreview.summary.created}</strong>
                  <span>Novos</span>
                </div>
                <div>
                  <strong>{packagePreview.summary.updated}</strong>
                  <span>Atualizados</span>
                </div>
                <div>
                  <strong>{packagePreview.summary.photos || 0}</strong>
                  <span>Fotos novas</span>
                </div>
                <div>
                  <strong>{packagePreview.summary.failed}</strong>
                  <span>Erros</span>
                </div>
              </div>
              <div
                className="package-import-list"
                role="region"
                aria-label="Veículos encontrados no pacote"
              >
                {(packagePreview.summary.photoRows || []).map((row) => (
                  <div className="package-import-row" key={row.row}>
                    <div>
                      <strong>{row.label}</strong>
                      <small>
                        Estoque {row.stockCode} · Linha {row.row}
                      </small>
                    </div>
                    <span>
                      {row.action} · {row.images} {row.images === 1 ? 'foto' : 'fotos'}
                    </span>
                  </div>
                ))}
              </div>
              {packagePreview.summary.errors.length > 0 && (
                <div className="package-import-errors" role="alert">
                  <strong>
                    {packagePreview.summary.failed} linha(s) com erro serão ignoradas.
                  </strong>
                  {packagePreview.summary.errors.slice(0, 10).map((item) => (
                    <p key={item.row}>
                      Linha {item.row}: {item.error}
                    </p>
                  ))}
                </div>
              )}
              <p className="package-import-disclaimer">
                Fotos novas serão associadas ao código de estoque. Fotos existentes não serão
                substituídas; registros duplicados ou com anúncios ativos permanecem protegidos. O
                pacote não publica anúncios.
              </p>
              <div className="package-import-actions">
                <button
                  className="secondary"
                  type="button"
                  disabled={importing}
                  onClick={() => setPackagePreview(null)}
                >
                  Cancelar
                </button>
                <button
                  className="primary"
                  type="button"
                  disabled={
                    importing ||
                    packagePreview.summary.created + packagePreview.summary.updated === 0
                  }
                  onClick={() => void confirmPackageImport()}
                >
                  <Upload size={17} />
                  {importing ? 'Importando fotos e veículos...' : 'Confirmar importação'}
                </button>
              </div>
            </aside>
          </div>,
          document.body,
        )}
      <KpiGrid columns={6} ariaLabel="Indicadores do estoque">
        <KpiCard
          label="Estoque total"
          value={summary?.total ?? pagination.totalItems}
          sub="veículos ativos"
          icon={<Car size={15} />}
          onClick={() => changeStatusFilter('Todos')}
        />
        <KpiCard
          label="Prontos"
          value={summary?.readyStatus ?? vehicles.filter((v) => v.status === 'Pronto').length}
          sub="aptos para fila"
          tone="info"
          icon={<Clock3 size={15} />}
          onClick={() => changeStatusFilter('Pronto')}
        />
        <KpiCard
          label="Publicados"
          value={summary?.published ?? vehicles.filter((v) => v.status === 'Publicado').length}
          sub="anúncios ativos"
          tone="ok"
          icon={<Check size={15} />}
          onClick={() => changeStatusFilter('Publicado')}
        />
        <KpiCard
          label="Atenção"
          value={summary?.attention ?? vehicles.filter((v) => v.status === 'Atenção').length}
          sub="revisar cadastro"
          tone={(summary?.attention ?? 0) > 0 ? 'danger' : 'neutral'}
          icon={<CircleAlert size={15} />}
          onClick={() => changeStatusFilter('Atenção')}
        />
        <KpiCard
          label="Sem fotos"
          value={summary?.noPhotos ?? 0}
          sub="pendentes de mídia"
          tone={(summary?.noPhotos ?? 0) > 0 ? 'warning' : 'ok'}
          icon={<ImagePlus size={15} />}
        />
        <KpiCard
          label="Vendidos"
          value={vehicles.filter((v) => v.status === 'Vendido').length}
          sub="na listagem atual"
          icon={<Tag size={15} />}
          onClick={() => changeStatusFilter('Vendido')}
        />
      </KpiGrid>

      <div className="vehicle-filter-section">
        <div
          className="vehicle-status-filters"
          role="group"
          aria-label="Filtrar veículos por situação"
        >
          {[
            { label: 'Todos', value: 'Todos', count: summary?.total },
            { label: 'Prontos', value: 'Pronto', count: summary?.readyStatus },
            { label: 'Publicados', value: 'Publicado', count: summary?.published },
            { label: 'Atenção', value: 'Atenção', count: summary?.attention },
            { label: 'Rascunhos', value: 'Rascunho' },
            { label: 'Vendidos', value: 'Vendido' },
          ].map((option) => (
            <button
              type="button"
              key={option.value}
              className={status === option.value ? 'active' : ''}
              aria-pressed={status === option.value}
              onClick={() => changeStatusFilter(option.value)}
            >
              {option.label}
              {option.count !== undefined && <span>{option.count}</span>}
            </button>
          ))}
        </div>
        <div className="vehicle-filter-meta">
          {(query || status !== 'Todos') && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setQuery('')
                changeStatusFilter('Todos')
              }}
            >
              <X size={14} /> Limpar filtros
            </button>
          )}
          <div
            className="vehicle-view-toggle"
            role="group"
            aria-label="Modo de visualização do estoque"
          >
            <button
              type="button"
              className={viewMode === 'table' ? 'active' : ''}
              aria-pressed={viewMode === 'table'}
              onClick={() => setViewMode('table')}
            >
              <List size={14} /> Tabela
            </button>
            <button
              type="button"
              className={viewMode === 'cards' ? 'active' : ''}
              aria-pressed={viewMode === 'cards'}
              onClick={() => setViewMode('cards')}
            >
              <LayoutGrid size={14} /> Cards
            </button>
          </div>
          <span
            className="vehicle-scope-note"
            title="A consulta inclui os veículos da organização atual"
          >
            <Car size={14} />
            Organização atual
          </span>
        </div>
      </div>
      <div className="panel vehicle-inventory-panel">
        <div className="toolbar">
          <div className="search">
            <Search size={17} />
            <input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(1)
                setPageLoading(true)
                setSelected(new Set())
              }}
              placeholder="Buscar marca, modelo, código ou responsável..."
              aria-label="Buscar veículos no estoque"
            />
          </div>
        </div>
        {selected.size > 0 && (
          <div className="bulk-bar">
            <div>
              <Check />
              <strong>{selected.size}</strong>
              <span>selecionado{selected.size > 1 ? 's' : ''}</span>
            </div>
            <HelpTip
              tone="warning"
              text="A exclusão remove os veículos, suas fotos e os registros de publicação relacionados. Uma confirmação será solicitada."
              placement="bottom"
            />
            <button
              type="button"
              className="bulk-queue-action"
              disabled={pageLoading}
              onClick={() => {
                setBulkQueueVehicles(filtered.filter((vehicle) => selected.has(vehicle.id)))
              }}
            >
              <Send />
              Adicionar à fila ({selected.size})
            </button>
            <button onClick={() => remove([...selected])}>
              <Trash2 />
              Excluir selecionados
            </button>
            <button className="bulk-clear" onClick={() => setSelected(new Set())}>
              <X />
              Limpar
            </button>
          </div>
        )}
        {viewMode === 'table' ? (
          <div className="table-wrap" role="region" aria-label="Tabela de veículos" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th className="check-cell">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleAll}
                      aria-label="Selecionar todos os veículos desta página"
                    />
                  </th>
                  <th>VEÍCULO</th>
                  <th>PREÇO</th>
                  <th>QUILOMETRAGEM</th>
                  <th>RESPONSÁVEL</th>
                  <th>STATUS</th>
                  <th>FOTOS</th>
                  <th>ATUALIZADO</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((vehicle) => (
                  <tr key={vehicle.id} className={selected.has(vehicle.id) ? 'selected-row' : ''}>
                    <td className="check-cell">
                      <input
                        type="checkbox"
                        checked={selected.has(vehicle.id)}
                        onChange={() => toggleOne(vehicle.id)}
                        aria-label={`Selecionar ${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                      />
                    </td>
                    <td>
                      <div className="vehicle">
                        <Thumb vehicle={vehicle} />
                        <div>
                          <strong>
                            {vehicle.year} {vehicle.make} {vehicle.model}
                          </strong>
                          <small>
                            {vehicle.trim}
                            {vehicle.stockCode ? ` · Estoque ${vehicle.stockCode}` : ''}
                          </small>
                        </div>
                      </div>
                    </td>
                    <td>
                      <strong>{money.format(vehicle.price)}</strong>
                    </td>
                    <td>{vehicle.km.toLocaleString('pt-BR')} km</td>
                    <td>
                      <div className="seller">
                        <span>{vehicle.initials}</span>
                        {vehicle.seller}
                      </div>
                    </td>
                    <td>
                      <Badge status={vehicle.status} />
                    </td>
                    <td>
                      <span className={`image-status ${vehicle.imageCount ? 'has-images' : ''}`}>
                        {vehicle.imageCount || 0}/20
                      </span>
                    </td>
                    <td className="muted">
                      {vehicle.updatedAt
                        ? new Date(vehicle.updatedAt + 'Z').toLocaleDateString('pt-BR')
                        : 'agora'}
                    </td>
                    <td className="actions-cell">
                      <button
                        className="row-more"
                        onClick={(event) => toggleMenu(event, vehicle.id)}
                        aria-label={`Ações de ${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                        aria-expanded={menu?.vehicleId === vehicle.id}
                      >
                        <MoreHorizontal />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!filtered.length && (
              <div className="empty" role="status">
                {pageLoading
                  ? 'Carregando veículos...'
                  : query || status !== 'Todos'
                    ? 'Nenhum veículo corresponde aos filtros selecionados.'
                    : 'Seu estoque está vazio. Cadastre o primeiro veículo para começar.'}
              </div>
            )}
          </div>
        ) : (
          <div className="vehicle-card-grid" role="region" aria-label="Grade de veículos">
            {filtered.map((vehicle) => (
              <article key={vehicle.id} className="vehicle-grid-card">
                <div className="vehicle-grid-card__media" style={{ background: vehicle.color }}>
                  {vehicle.thumbnailUrl ? (
                    <img src={vehicle.thumbnailUrl} alt="" />
                  ) : (
                    <Car size={28} strokeWidth={1.4} />
                  )}
                  {Boolean(vehicle.imageCount) && (
                    <span className="photo-count">{vehicle.imageCount}/20</span>
                  )}
                </div>
                <div className="vehicle-grid-card__top">
                  <div className="vehicle-grid-card__body">
                    <strong>
                      {vehicle.year} {vehicle.make} {vehicle.model}
                    </strong>
                    <small>
                      {vehicle.trim || 'Sem versão'} · {vehicle.km.toLocaleString('pt-BR')} km
                    </small>
                  </div>
                  <input
                    type="checkbox"
                    checked={selected.has(vehicle.id)}
                    onChange={() => toggleOne(vehicle.id)}
                    aria-label={`Selecionar ${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                  />
                </div>
                <div className="vehicle-grid-card__price">
                  <span>{money.format(vehicle.price)}</span>
                  <Badge status={vehicle.status} />
                </div>
                <div className="vehicle-grid-card__foot">
                  <small>{vehicle.seller}</small>
                  <button
                    type="button"
                    className="row-more"
                    onClick={(event) => toggleMenu(event, vehicle.id)}
                    aria-label={`Ações de ${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                    aria-expanded={menu?.vehicleId === vehicle.id}
                  >
                    <MoreHorizontal />
                  </button>
                </div>
              </article>
            ))}
            {!filtered.length && (
              <div className="empty" role="status">
                {pageLoading
                  ? 'Carregando veículos...'
                  : query || status !== 'Todos'
                    ? 'Nenhum veículo corresponde aos filtros selecionados.'
                    : 'Seu estoque está vazio. Cadastre o primeiro veículo para começar.'}
              </div>
            )}
          </div>
        )}
        <footer className="panel-foot">
          <span role="status">
            {pageLoading
              ? 'Atualizando resultados...'
              : `Exibindo ${filtered.length} de ${pagination.totalItems} veículos`}
          </span>
          <div>
            <button
              disabled={pageLoading || pagination.currentPage <= 1}
              onClick={() => {
                setPage((current) => Math.max(1, current - 1))
                setPageLoading(true)
                setSelected(new Set())
              }}
            >
              Anterior
            </button>
            <button className="page">
              {pagination.currentPage} / {pagination.totalPages}
            </button>
            <button
              disabled={pageLoading || pagination.currentPage >= pagination.totalPages}
              onClick={() => {
                setPage((current) => Math.min(pagination.totalPages, current + 1))
                setPageLoading(true)
                setSelected(new Set())
              }}
            >
              Próximo
            </button>
          </div>
        </footer>
      </div>

      {menu &&
        menuVehicle &&
        createPortal(
          <>
            <button
              className="row-menu-backdrop"
              onClick={() => setMenu(null)}
              aria-label="Fechar ações"
            />
            <div
              className="row-menu floating-row-menu"
              style={{ top: menu.top, left: menu.left }}
              role="menu"
            >
              <div className="row-menu-action">
                <button
                  onClick={() => {
                    setEditor(menuVehicle)
                    setMenu(null)
                  }}
                >
                  <Edit3 />
                  Editar e gerenciar fotos
                </button>
              </div>
              {menuVehicle.status !== 'Vendido' && (
                <div className="row-menu-action">
                  <button
                    onClick={() => {
                      setQueueVehicle(menuVehicle)
                      setMenu(null)
                    }}
                  >
                    <Send />
                    Adicionar à fila
                  </button>
                  <HelpTip
                    text="Escolha o perfil do Brave. A extensão seguirá as etapas de avanço, grupos e publicação definidas em Configurações."
                    placement="bottom"
                  />
                </div>
              )}
              {menuVehicle.status !== 'Vendido' && (
                <div className="row-menu-action">
                  <button onClick={() => markSold(menuVehicle.id)}>
                    <Tag />
                    Marcar como vendido
                  </button>
                  <HelpTip
                    tone="warning"
                    text="Remova o anúncio do Facebook em até 24h após a venda. O AutoFlow vai lembrar você."
                    placement="bottom"
                  />
                </div>
              )}
              <div className="row-menu-action danger">
                <button onClick={() => remove([menuVehicle.id])}>
                  <Trash2 />
                  Excluir veículo
                </button>
                <HelpTip
                  tone="warning"
                  text="Também remove fotos e históricos de publicação deste veículo."
                  placement="bottom"
                />
              </div>
            </div>
          </>,
          document.body,
        )}
      {editor !== undefined && (
        <VehicleDrawer
          api={api}
          vehicle={editor}
          canManage={canManage}
          onClose={() => setEditor(undefined)}
          onSaved={async (message) => {
            setEditor(undefined)
            notify(message)
            await reload()
          }}
        />
      )}
      {bulkQueueVehicles && (
        <BulkQueueDrawer
          api={api}
          vehicles={bulkQueueVehicles}
          accounts={accounts}
          onClose={() => setBulkQueueVehicles(null)}
          onDone={async (outcome) => {
            setBulkQueueVehicles(null)
            setSelected(new Set(outcome.failed.map((failure) => failure.vehicleId)))
            notify(
              outcome.failed.length
                ? `${outcome.succeeded.length} veículo(s) na fila; ${outcome.failed.length} não enviado(s). Revise os motivos no resumo.`
                : `${outcome.succeeded.length} veículo(s) adicionado(s) à fila do perfil Brave selecionado.`,
            )
            await reload()
          }}
        />
      )}
      {queueVehicle && (
        <QueueDrawer
          api={api}
          vehicle={queueVehicle}
          accounts={accounts}
          onClose={() => setQueueVehicle(null)}
          onQueued={async () => {
            setQueueVehicle(null)
            notify('Veículo adicionado à fila do perfil selecionado. Abra ou atualize a extensão.')
            await reload()
          }}
        />
      )}
    </section>
  )
}

function BulkQueueDrawer({
  api,
  vehicles,
  accounts,
  onClose,
  onDone,
}: {
  api: ApiFn
  vehicles: VehicleRecord[]
  accounts: AccountOption[]
  onClose: () => void
  onDone: (outcome: BulkQueueOutcome) => Promise<void>
}) {
  const [accountId, setAccountId] = useState(
    accounts.find((account) => !account.automationPaused)?.id || 0,
  )
  const [sending, setSending] = useState(false)
  const [progress, setProgress] = useState(0)
  const [outcome, setOutcome] = useState<BulkQueueOutcome | null>(null)
  const [error, setError] = useState('')
  const missingPhotos = vehicles.filter((vehicle) => !vehicle.imageCount).length
  const accountReady = accounts.some(
    (account) => account.id === accountId && !account.automationPaused,
  )

  async function finish() {
    if (sending) return
    if (outcome) await onDone(outcome)
    else onClose()
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sending || !accountReady) return
    setSending(true)
    setError('')
    setProgress(0)
    try {
      const result = await enqueueSelectedVehicles({
        vehicles: vehicles.map((vehicle) => ({
          id: vehicle.id,
          label: `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
          imageCount: vehicle.imageCount,
        })),
        accountId,
        create: (vehicleId, profileId) =>
          api('/publications', {
            method: 'POST',
            body: JSON.stringify({ vehicleId, accountId: profileId }),
          }),
        onProgress: (done) => setProgress(done),
      })
      setOutcome(result)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Erro ao adicionar em lote.')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="overlay" onMouseDown={() => void finish()}>
      <aside
        className="drawer queue-drawer bulk-queue-drawer"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <DrawerFocusGuard label="Adicionar veículos em lote à fila" onClose={() => void finish()} />
        <button
          type="button"
          className="close"
          disabled={sending}
          onClick={() => void finish()}
          aria-label="Fechar envio em lote"
        >
          <X />
        </button>
        <span className="eyebrow">FILA DA EXTENSÃO · EM LOTE</span>
        <h2>Adicionar {vehicles.length} veículos à fila</h2>
        <p>
          Escolha o perfil do Brave. Cada veículo será validado separadamente, seguindo a ordem
          selecionada. Nenhuma publicação será feita diretamente por este botão.
        </p>
        {missingPhotos > 0 && (
          <div className="bulk-queue-warning">
            <CircleAlert size={17} />
            <span>
              {missingPhotos} veículo(s) sem fotos. Esses veículos não poderão entrar na fila até
              terem fotos e os demais dados obrigatórios cadastrados.
            </span>
          </div>
        )}
        {error && (
          <div className="auth-error" role="alert">
            {error}
          </div>
        )}
        {!outcome &&
          (accounts.length ? (
            <form onSubmit={(event) => void submit(event)}>
              <label>
                Perfil Brave de destino (todos os veículos)
                <select
                  value={accountId}
                  onChange={(event) => setAccountId(Number(event.target.value))}
                  disabled={sending}
                  required
                >
                  {accounts.map((account) => (
                    <option
                      key={account.id}
                      value={account.id}
                      disabled={Boolean(account.automationPaused)}
                    >
                      {account.label}
                      {account.browserProfile ? ` · ${account.browserProfile}` : ''}
                      {account.automationPaused ? ' · pausado' : ''}
                    </option>
                  ))}
                </select>
              </label>
              {!accountReady && (
                <div className="auth-error" role="alert">
                  Selecione um perfil ativo. Perfis pausados não recebem novos trabalhos.
                </div>
              )}
              {sending && (
                <div className="bulk-queue-progress" role="status" aria-live="polite">
                  Enviando {progress} de {vehicles.length} veículos...
                  <progress value={progress} max={vehicles.length} />
                </div>
              )}
              <button className="primary" disabled={!accountReady || sending}>
                {sending ? 'Enviando para a fila...' : `Adicionar ${vehicles.length} à fila`}
              </button>
            </form>
          ) : (
            <div className="account-empty">
              <Send />
              <h3>Nenhum perfil Brave associado</h3>
              <p>Associe um perfil em Equipe e contas para usar o envio em lote.</p>
            </div>
          ))}
        {outcome && (
          <div className="bulk-queue-result" role="status">
            <strong>
              {outcome.succeeded.length} enviado(s) · {outcome.failed.length} recusado(s)
            </strong>
            {outcome.failed.length > 0 && (
              <>
                <p>
                  Os veículos abaixo não entraram na fila. Corrija as pendências e tente novamente.
                </p>
                <ul className="bulk-queue-errors">
                  {outcome.failed.map((failure) => (
                    <li key={failure.vehicleId}>
                      <strong>{failure.label}</strong>
                      <span>{failure.reason}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <button className="primary" onClick={() => void finish()}>
              Concluir e atualizar estoque
            </button>
          </div>
        )}
      </aside>
    </div>
  )
}

function QueueDrawer({
  api,
  vehicle,
  accounts,
  onClose,
  onQueued,
}: {
  api: ApiFn
  vehicle: VehicleRecord
  accounts: AccountOption[]
  onClose: () => void
  onQueued: () => Promise<void>
}) {
  const [accountId, setAccountId] = useState(
    accounts.find((account) => !account.automationPaused)?.id || 0,
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      await api('/publications', {
        method: 'POST',
        body: JSON.stringify({
          vehicleId: vehicle.id,
          accountId,
          ...publicationAudienceFields(new FormData(event.currentTarget)),
        }),
      })
      await onQueued()
    } catch (caught) {
      const missing = (caught as { missing?: string[] })?.missing
      setError(
        missing?.length
          ? `Complete antes de publicar: ${missing.join(', ')}.`
          : caught instanceof Error
            ? caught.message
            : 'Erro ao adicionar à fila',
      )
      setSaving(false)
    }
  }

  return (
    <div className="overlay" onMouseDown={onClose}>
      <aside className="drawer queue-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <DrawerFocusGuard label="Escolher perfil do Brave" onClose={onClose} />
        <button className="close" onClick={onClose} aria-label="Fechar fila">
          <X />
        </button>
        <span className="eyebrow">FILA DA EXTENSÃO</span>
        <h2>Escolher perfil do Brave</h2>
        <p>
          {vehicle.year} {vehicle.make} {vehicle.model} será exibido somente na fila do perfil
          selecionado. Cada tarefa tem seu próprio histórico. Confirme que a publicação é permitida
          na plataforma e que não existe anúncio equivalente ativo.
        </p>
        {error && (
          <div className="auth-error">
            <CircleAlert />
            {error}
          </div>
        )}
        {accounts.length ? (
          <form onSubmit={submit}>
            <label>
              Perfil que fará o preenchimento
              <select
                value={accountId}
                onChange={(event) => setAccountId(Number(event.target.value))}
                required
              >
                {accounts.map((account) => (
                  <option
                    key={account.id}
                    value={account.id}
                    disabled={Boolean(account.automationPaused)}
                  >
                    {account.label}
                    {account.browserProfile ? ` · ${account.browserProfile}` : ''}
                    {account.automationPaused ? ' · pausado' : ''}
                  </option>
                ))}
              </select>
            </label>
            <PublicationAudienceField />
            {!accounts.some((account) => !account.automationPaused) && (
              <div className="auth-error">
                <CircleAlert />
                Todos os perfis estão com a automação pausada. Revise o motivo em Equipe e contas.
              </div>
            )}
            <div className="queue-explanation">
              <Send />
              <div>
                <strong>Depois de adicionar</strong>
                <span>
                  No modo autônomo, o servidor despacha o trabalho quando estiver elegível. Nos
                  demais modos, siga a ação indicada na extensão.
                </span>
              </div>
            </div>
            <button className="primary" disabled={saving || !accountId}>
              {saving ? 'Adicionando...' : 'Adicionar à fila deste perfil'}
            </button>
          </form>
        ) : (
          <div className="account-empty">
            <Send />
            <h3>Nenhum perfil associado</h3>
            <p>Cadastre um perfil em Equipe e contas antes de criar a tarefa da extensão.</p>
          </div>
        )}
      </aside>
    </div>
  )
}

function VehicleDrawer({
  api,
  vehicle,
  canManage,
  onClose,
  onSaved,
}: {
  api: ApiFn
  vehicle: VehicleRecord | null
  canManage: boolean
  onClose: () => void
  onSaved: (message: string) => Promise<void>
}) {
  const [images, setImages] = useState<ImageRecord[]>([])
  const [files, setFiles] = useState<File[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [persistedVehicleId, setPersistedVehicleId] = useState<number | undefined>(vehicle?.id)
  const [description, setDescription] = useState(vehicle?.description || '')
  const [aiLoading, setAiLoading] = useState(false)
  const [aiTone, setAiTone] = useState<'vendedor' | 'profissional' | 'amigável' | 'direto'>(
    'vendedor',
  )

  const vehicleId = vehicle?.id
  useEffect(() => {
    if (!vehicleId) return
    let active = true
    const controller = new AbortController()
    api<{ images: ImageRecord[] }>(`/vehicles/${vehicleId}/images`, { signal: controller.signal })
      .then((data) => {
        if (active) setImages(data.images)
      })
      .catch((cause) => {
        if (active && !isAbortError(cause)) setImages([])
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [api, vehicleId])

  async function upload(vehicleId: number) {
    for (const file of files.slice(0, 20 - images.length)) {
      const image = await api<{ id: number; url: string }>(`/vehicles/${vehicleId}/images`, {
        method: 'POST',
        body: JSON.stringify(await filePayload(file)),
      })
      setImages((current) => [
        ...current,
        { id: image.id, originalName: file.name, url: image.url, mimeType: file.type },
      ])
      setFiles((current) => current.filter((item) => item !== file))
    }
  }

  async function generateAiDescription(formElement: HTMLFormElement) {
    setAiLoading(true)
    setError('')
    const form = new FormData(formElement)
    const vehicleData = {
      year: Number(form.get('year')),
      make: form.get('make'),
      model: form.get('model'),
      trim: form.get('trim'),
      price: Number(form.get('price')),
      km: Number(form.get('km')),
      stockCode: form.get('stockCode'),
      vin: form.get('vin'),
      vehicleType: form.get('vehicleType'),
      location: form.get('location'),
      transmission: form.get('transmission'),
      fuelType: form.get('fuelType'),
      bodyType: form.get('bodyType'),
      exteriorColor: form.get('exteriorColor'),
      interiorColor: form.get('interiorColor'),
      condition: form.get('condition'),
    }
    if (!vehicleData.make || !vehicleData.model) {
      setError('Selecione a fabricante e informe o modelo antes de gerar a descrição com IA.')
      setAiLoading(false)
      return
    }
    try {
      const res = await api<{
        ok: boolean
        description: string
        provider: string
        hashtags?: string[]
      }>('/ai/generate-description', {
        method: 'POST',
        body: JSON.stringify({ vehicle: vehicleData, tone: aiTone }),
      })
      if (res.description) {
        const textWithTags = res.hashtags?.length
          ? `${res.description}\n\n${res.hashtags.join(' ')}`
          : res.description
        setDescription(textWithTags)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao gerar descrição com IA')
    } finally {
      setAiLoading(false)
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError('')
    const form = new FormData(event.currentTarget)
    const payload = {
      year: Number(form.get('year')),
      make: form.get('make'),
      model: form.get('model'),
      trim: form.get('trim'),
      price: Number(form.get('price')),
      km: Number(form.get('km')),
      vehicleType: form.get('vehicleType'),
      location: form.get('location'),
      transmission: form.get('transmission'),
      fuelType: form.get('fuelType'),
      bodyType: form.get('bodyType'),
      exteriorColor: form.get('exteriorColor'),
      interiorColor: form.get('interiorColor'),
      condition: form.get('condition'),
      description: form.get('description'),
      status: form.get('status'),
    }
    try {
      let id = persistedVehicleId
      if (id) await api(`/vehicles/${id}`, { method: 'PATCH', body: JSON.stringify(payload) })
      else {
        id = (
          await api<{ id: number }>('/vehicles', { method: 'POST', body: JSON.stringify(payload) })
        ).id
        setPersistedVehicleId(id)
      }
      await upload(id!)
      await onSaved(
        vehicle || persistedVehicleId
          ? 'Veículo atualizado com sucesso.'
          : 'Veículo adicionado ao estoque.',
      )
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'Erro ao salvar veículo. O cadastro foi preservado para retomada.',
      )
      setSaving(false)
    }
  }

  async function removeImage(image: ImageRecord) {
    await api(`/vehicle-images/${image.id}`, { method: 'DELETE' })
    setImages((current) => current.filter((item) => item.id !== image.id))
  }

  async function moveImage(index: number, direction: -1 | 1) {
    const target = index + direction
    if (target < 0 || target >= images.length || !vehicle) return
    const sourceImage = images[index],
      targetImage = images[target]
    if (!sourceImage || !targetImage) return
    const next = [...images]
    ;[next[index], next[target]] = [targetImage, sourceImage]
    const previous = images
    setImages(next)
    try {
      await api(`/vehicles/${vehicle.id}/images/reorder`, {
        method: 'PATCH',
        body: JSON.stringify({ order: next.map((item) => item.id) }),
      })
    } catch (caught) {
      setImages(previous)
      setError(caught instanceof Error ? caught.message : 'Erro ao reordenar fotos')
    }
  }

  return (
    <div className="overlay" onMouseDown={onClose}>
      <aside className="drawer vehicle-drawer" onMouseDown={(event) => event.stopPropagation()}>
        <DrawerFocusGuard
          label={vehicle ? 'Editar veículo' : 'Adicionar veículo'}
          onClose={onClose}
        />
        <button className="close" onClick={onClose} aria-label="Fechar veículo">
          <X />
        </button>
        <span className="eyebrow">{vehicle ? 'EDITAR ESTOQUE' : 'NOVO REGISTRO'}</span>
        <h2>{vehicle ? 'Editar veículo' : 'Adicionar veículo'}</h2>
        <p>Escolha os mesmos valores usados pelo Marketplace e adicione até 20 fotos.</p>
        {error && (
          <div className="auth-error">
            <CircleAlert />
            {error}
          </div>
        )}
        <form onSubmit={submit}>
          <div className="drawer-section">
            <h3>Identificação</h3>
            <div className="vehicle-form-grid">
              <label>
                <FieldLabel help="Define a categoria inicial do formulário do Marketplace.">
                  Tipo de veículo
                </FieldLabel>
                <select
                  name="vehicleType"
                  defaultValue={vehicle?.vehicleType || 'Carro/picape'}
                  required
                >
                  {withLegacyOption(VEHICLE_TYPES, vehicle?.vehicleType).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Ano/modelo anunciado. A lista acompanha os anos aceitos pelo Marketplace.">
                  Ano
                </FieldLabel>
                <select
                  name="year"
                  defaultValue={vehicle?.year || new Date().getFullYear()}
                  required
                >
                  {VEHICLE_YEARS.map((year) => (
                    <option key={year} value={year}>
                      {year}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Selecione a montadora exatamente como aparece no Marketplace.">
                  Fabricante
                </FieldLabel>
                <select name="make" defaultValue={vehicle?.make || ''} required>
                  <option value="" disabled>
                    Selecione a fabricante
                  </option>
                  {withLegacyOption(VEHICLE_MAKES, vehicle?.make).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Informe o modelo sem repetir fabricante ou ano. A extensão tentará escolher a sugestão correspondente.">
                  Modelo
                </FieldLabel>
                <input
                  name="model"
                  defaultValue={vehicle?.model || ''}
                  placeholder="Corolla"
                  required
                />
              </label>
              <label>
                <FieldLabel help="Versão ou acabamento, por exemplo XEi 2.0.">Versão</FieldLabel>
                <input name="trim" defaultValue={vehicle?.trim || ''} placeholder="XEi 2.0" />
              </label>
              <label>
                <FieldLabel help="Código interno único do estoque. É usado para evitar importações e cadastros duplicados.">
                  ID de estoque
                </FieldLabel>
                <input
                  name="stockCode"
                  defaultValue={vehicle?.stockCode || ''}
                  placeholder="Ex.: LJ-004218"
                  maxLength={64}
                />
              </label>
              <label>
                <FieldLabel help="VIN ou chassi. Quando informado, também é tratado como identificador único dentro da empresa.">
                  VIN / chassi
                </FieldLabel>
                <input
                  name="vin"
                  defaultValue={vehicle?.vin || ''}
                  placeholder="Ex.: 9BW..."
                  maxLength={32}
                  autoCapitalize="characters"
                />
              </label>
              <label>
                <FieldLabel help="Cidade usada no anúncio. Se ficar em branco, será aplicada a localização padrão das Configurações. O Facebook pode pedir a confirmação de uma sugestão.">
                  Localização
                </FieldLabel>
                <input
                  name="location"
                  defaultValue={vehicle?.location || ''}
                  placeholder="Usar localização padrão das Configurações"
                />
              </label>
            </div>
          </div>
          <div className="drawer-section">
            <h3>Detalhes</h3>
            <div className="vehicle-form-grid">
              <label>
                <FieldLabel help="Valor total anunciado, sem pontos ou símbolo de moeda.">
                  Preço
                </FieldLabel>
                <input
                  name="price"
                  type="number"
                  min="1"
                  defaultValue={vehicle?.price || 0}
                  required
                />
              </label>
              <label>
                <FieldLabel help="Quilometragem atual em números inteiros. Veículo zero km pode usar 0.">
                  Quilometragem
                </FieldLabel>
                <input name="km" type="number" min="0" defaultValue={vehicle?.km || 0} required />
              </label>
              <label>
                <FieldLabel help="Opções limitadas aos valores aceitos pelo Marketplace.">
                  Câmbio
                </FieldLabel>
                <select
                  name="transmission"
                  defaultValue={vehicle?.transmission || 'Automático'}
                  required
                >
                  {withLegacyOption(TRANSMISSIONS, vehicle?.transmission).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Informe o combustível principal aceito pelo veículo.">
                  Combustível
                </FieldLabel>
                <select name="fuelType" defaultValue={vehicle?.fuelType || 'Flex'} required>
                  {withLegacyOption(FUEL_TYPES, vehicle?.fuelType).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Formato da carroceria conforme a lista do Facebook.">
                  Carroceria
                </FieldLabel>
                <select name="bodyType" defaultValue={vehicle?.bodyType || 'Sedã'} required>
                  {withLegacyOption(BODY_TYPES, vehicle?.bodyType).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Estado geral do veículo conforme as opções fixas exibidas pelo Marketplace.">
                  Condição do veículo
                </FieldLabel>
                <select name="condition" defaultValue={vehicle?.condition || ''} required>
                  <option value="" disabled>
                    Selecione a condição
                  </option>
                  {withLegacyOption(VEHICLE_CONDITIONS, vehicle?.condition).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Selecione a cor externa exatamente como aparece no Marketplace.">
                  Cor externa
                </FieldLabel>
                <select name="exteriorColor" defaultValue={vehicle?.exteriorColor || ''} required>
                  <option value="" disabled>
                    Selecione a cor externa
                  </option>
                  {withLegacyOption(VEHICLE_COLORS, vehicle?.exteriorColor).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="Selecione a cor predominante do interior. Este campo também é uma lista fixa no Marketplace.">
                  Cor interna
                </FieldLabel>
                <select name="interiorColor" defaultValue={vehicle?.interiorColor || ''} required>
                  <option value="" disabled>
                    Selecione a cor interna
                  </option>
                  {withLegacyOption(VEHICLE_COLORS, vehicle?.interiorColor).map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label>
                <FieldLabel help="O status muda automaticamente ao entrar na fila e ao confirmar a publicação.">
                  Status
                </FieldLabel>
                <select name="status" defaultValue={vehicle?.status || 'Rascunho'}>
                  {VEHICLE_STATUSES.map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="description-header-actions">
              <FieldLabel help="Inclua conservação, opcionais e condições reais. Evite promessas não verificáveis.">
                Descrição
              </FieldLabel>
              <div className="ai-gen-controls">
                <select
                  value={aiTone}
                  onChange={(e) => setAiTone(e.target.value as typeof aiTone)}
                  className="ai-tone-select"
                  aria-label="Tom da descrição com IA"
                  disabled={aiLoading}
                >
                  <option value="vendedor">Tom Vendedor</option>
                  <option value="profissional">Tom Profissional</option>
                  <option value="amigável">Tom Amigável</option>
                  <option value="direto">Tom Direto</option>
                </select>
                <button
                  type="button"
                  className="ai-gen-button"
                  disabled={aiLoading}
                  onClick={(e) => {
                    const form = e.currentTarget.closest('form')
                    if (form) void generateAiDescription(form)
                  }}
                >
                  <Sparkles size={13} />
                  {aiLoading ? 'Gerando...' : 'Gerar com IA'}
                </button>
              </div>
            </div>
            <textarea
              name="description"
              rows={5}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Se ficar em branco, será usado o modelo definido nas Configurações."
            />
            {canManage && vehicle && (
              <ListingVariantsPanel
                api={api}
                vehicleId={vehicle.id}
                onApproved={async () => {
                  await onSaved('Descrição revisada e aprovada para o veículo.')
                }}
              />
            )}
          </div>
          <div className="drawer-section">
            <h3 className="section-title-help">
              Fotos <span>{images.length + files.length}/20</span>
              <HelpTip text="Sem curadoria, a primeira foto será a capa e até 20 imagens serão enviadas. Com curadoria aprovada, a seleção define a capa e a ordem." />
            </h3>
            {images.length > 0 && (
              <div className="image-grid">
                {images.map((image, index) => (
                  <div key={image.id}>
                    {index === 0 && <span className="cover-badge">Primeira da galeria</span>}
                    <img src={image.url} alt={image.originalName} />
                    <button
                      type="button"
                      onClick={() => removeImage(image)}
                      aria-label={`Excluir ${image.originalName}`}
                    >
                      <X />
                    </button>
                    <div className="move-controls">
                      <button
                        type="button"
                        disabled={index === 0}
                        onClick={() => moveImage(index, -1)}
                        aria-label={`Mover ${image.originalName} para a esquerda`}
                      >
                        <ChevronLeft />
                      </button>
                      <button
                        type="button"
                        disabled={index === images.length - 1}
                        onClick={() => moveImage(index, 1)}
                        aria-label={`Mover ${image.originalName} para a direita`}
                      >
                        <ChevronRight />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {images.length < 20 && (
              <label className="image-upload">
                <ImagePlus />
                <strong>Adicionar fotos</strong>
                <span>JPG, PNG ou WebP · até 12 MB cada</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  onChange={(event) =>
                    setFiles((current) =>
                      [...current, ...[...(event.target.files || [])]].slice(0, 20 - images.length),
                    )
                  }
                />
              </label>
            )}
            {vehicle && (
              <PhotoCurationPanel
                api={api}
                vehicleId={vehicle.id}
                photoVersion={images.map((image) => image.id).join(',')}
              />
            )}
            {files.length > 0 && (
              <div className="pending-files">
                {files.map((file) => (
                  <span key={file.name}>{file.name}</span>
                ))}
              </div>
            )}
          </div>
          <button className="primary save-vehicle" disabled={saving}>
            {saving ? 'Salvando...' : vehicle ? 'Salvar alterações' : 'Adicionar ao estoque'}
          </button>
        </form>
      </aside>
    </div>
  )
}
