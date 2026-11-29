import {
  children,
  verifyDriveRoot,
  readDriveDescription,
  readDrivePhoto,
} from './stock-drive-lib.mjs'

const headers = [
  'Estoque',
  'Sincronizar',
  'PastaDriveId',
  'Ano',
  'Marca',
  'Modelo',
  'Versão',
  'Preço',
  'KM',
  'TipoVeiculo',
  'Localização',
  'Câmbio',
  'Combustível',
  'Carroceria',
  'CorExterna',
  'CorInterna',
  'Condição',
  'Status',
  'VIN',
  'Observações internas',
]
const fields = {
  Estoque: 'stockCode',
  Ano: 'year',
  Marca: 'make',
  Modelo: 'model',
  Versão: 'trim',
  Preço: 'price',
  KM: 'km',
  TipoVeiculo: 'vehicleType',
  Localização: 'location',
  Câmbio: 'transmission',
  Combustível: 'fuelType',
  Carroceria: 'bodyType',
  CorExterna: 'exteriorColor',
  CorInterna: 'interiorColor',
  Condição: 'condition',
  VIN: 'vin',
}
const folderMime = 'application/vnd.google-apps.folder'
const imageMimes = new Set(['image/jpeg', 'image/png', 'image/webp'])
const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(value)
const empty = (value) => value === undefined || value === null || value === ''

export function parseVehicleFolderId(value) {
  if (typeof value !== 'string') throw new Error('PastaDriveId deve conter ID ou link de pasta.')
  const raw = value.trim()
  if (validId(raw)) return raw
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('PastaDriveId inválido.')
  }
  const match = /^\/drive\/folders\/([A-Za-z0-9_-]{10,200})\/?$/.exec(url.pathname)
  if (url.origin !== 'https://drive.google.com' || url.username || url.password || !match)
    throw new Error('PastaDriveId inválido.')
  return match[1]
}

export function parseRealStockRows(values) {
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > 1001 ||
    !values.every(Array.isArray)
  )
    throw new Error('A aba Veiculos excede o limite ou está inválida.')
  const columns = values[0]
  if (
    columns.length !== headers.length ||
    !headers.every((h) => columns.includes(h)) ||
    new Set(columns).size !== columns.length
  )
    throw new Error('Cabeçalhos da aba Veiculos incompatíveis.')
  const entries = []
  const stockCodes = new Set(),
    folderIds = new Set()
  let ignored = 0
  for (const [i, cells] of values.slice(1).entries()) {
    if (cells.every(empty)) continue
    if (cells.length > columns.length) throw new Error('Colunas extras na linha ' + (i + 2) + '.')
    const source = Object.fromEntries(columns.map((h, j) => [h, cells[j]]))
    const selected = source.Sincronizar
    if (empty(selected) || selected === 'NÃO') {
      ignored++
      continue
    }
    if (selected !== 'SIM') throw new Error('Sincronizar inválido na linha ' + (i + 2) + '.')
    if (entries.length >= 500) throw new Error('Limite de 500 veículos selecionados.')
    const row = {}
    for (const [header, field] of Object.entries(fields)) {
      const value = source[header]
      if (['vin', 'trim'].includes(field) && empty(value)) continue
      if (['year', 'price', 'km'].includes(field)) {
        if (typeof value !== 'number' || !Number.isFinite(value))
          throw new Error('Número inválido na linha ' + (i + 2) + ': ' + header)
        row[field] = value
      } else {
        if (typeof value !== 'string')
          throw new Error('Texto obrigatório na linha ' + (i + 2) + ': ' + header)
        row[field] = value.trim()
      }
    }
    row.stockCode = row.stockCode.toUpperCase().replace(/\s+/g, '')
    if (!/^[A-Z0-9._/-]{1,64}$/.test(row.stockCode) || stockCodes.has(row.stockCode))
      throw new Error('Código de estoque inválido ou repetido.')
    if (!empty(source.Status) && !['Rascunho', 'Pronto'].includes(source.Status))
      throw new Error('Status operacional inválido na linha ' + (i + 2) + '.')
    const folderId = parseVehicleFolderId(source.PastaDriveId)
    if (folderIds.has(folderId))
      throw new Error('Pasta compartilhada por mais de uma linha selecionada.')
    stockCodes.add(row.stockCode)
    folderIds.add(folderId)
    entries.push({ row, folderId })
  }
  return { entries, ignored }
}

// A filtered list is not a complete commercial inventory. Never synthesize
// commercialState from Sincronizar, Status, marker or presence in Drive.
export async function readRealStockSnapshot(values, rootId, token, fetcher = fetch) {
  const { entries, ignored } = parseRealStockRows(values)
  await verifyDriveRoot(rootId, token, fetcher)
  const folders = await children(rootId, token, fetcher, 500)
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const rows = [],
    photos = []
  let pending = 0,
    totalBytes = 0
  for (const entry of entries) {
    const folder = byId.get(entry.folderId)
    if (!folder || folder.mimeType !== folderMime || folder.name.startsWith('MODELO -'))
      throw new Error('Pasta selecionada não é uma pasta de veículo diretamente na raiz.')
    const files = await children(folder.id, token, fetcher, 100)
    const markers = files.filter((f) => f.name === 'PRONTO.flag')
    if (!markers.length) {
      pending++
      continue
    }
    if (
      markers.length !== 1 ||
      !['text/plain', 'application/octet-stream'].includes(markers[0].mimeType)
    )
      throw new Error('Marcador PRONTO.flag ambíguo ou inválido.')
    const descriptions = files.filter((f) => f.name === 'anuncio.txt')
    if (descriptions.length !== 1) throw new Error('Pasta pronta sem descrição única.')
    const images = files.filter((f) => f.name !== 'PRONTO.flag' && f.name !== 'anuncio.txt')
    if (images.length > 20 || images.some((f) => !imageMimes.has(f.mimeType)))
      throw new Error('Galeria da pasta pronta inválida.')
    const description = await readDriveDescription(descriptions[0], token, fetcher)
    for (const file of images) {
      if (typeof file.size !== 'string' || !/^\d{1,9}$/.test(file.size))
        throw new Error('Tamanho da foto não confirmado.')
      const size = Number(file.size)
      if (
        size < 1 ||
        size > 12 * 1024 * 1024 ||
        photos.length >= 2000 ||
        totalBytes + size > 256 * 1024 * 1024
      )
        throw new Error('Limite de fotos excedido.')
      const { sha256 } = await readDrivePhoto({ ...file, size }, token, fetcher)
      photos.push({ stockCode: entry.row.stockCode, sha256 })
      totalBytes += size
    }
    rows.push({ ...entry.row, description })
  }
  return {
    snapshot: { version: 1, source: 'sheets', sourceState: 'partial', rows, photos },
    template: { selected: entries.length, ignored, pending, ready: rows.length },
  }
}
