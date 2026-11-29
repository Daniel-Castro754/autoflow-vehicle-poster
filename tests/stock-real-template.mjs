import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  parseVehicleFolderId,
  parseRealStockRows,
  readRealStockSnapshot,
} from '../scripts/stock-real-template.mjs'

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
const root = 'root_folder_123',
  folder = 'vehicle_folder_123',
  model = 'model_folder_123',
  photo = 'photo_file_123',
  description = 'description_file_123',
  flag = 'marker_file_123'
const folderMime = 'application/vnd.google-apps.folder'
const row = [
  'AF-0001',
  'SIM',
  'https://drive.google.com/drive/folders/' + folder + '?hl=pt-br',
  2022,
  'Volkswagen',
  'Nivus',
  '',
  99000,
  45000,
  'Carro/picape',
  'Criciúma - SC',
  'Automático',
  'Flex',
  'SUV',
  'Branco',
  'Preto',
  'Bom',
  'Pronto',
  '',
  'nota interna privada',
]
const desc = Buffer.from('Descrição fornecida pelo vendedor', 'utf8'),
  bytes = Buffer.from('fixture photo')
const item = (id, name, mimeType, parent, extra = {}) => ({
  id,
  name,
  mimeType,
  parents: [parent],
  trashed: false,
  ...extra,
})
const json = (value) => new Response(JSON.stringify(value))
const calls = []
function fake(options = {}) {
  return async (url, init) => {
    assert.equal(url.origin, 'https://www.googleapis.com')
    assert.equal(init.headers.Authorization, 'Bearer test-token')
    assert.equal(init.redirect, 'error')
    calls.push(url.pathname + url.search)
    if (url.pathname.endsWith('/files/' + root))
      return json({ id: root, mimeType: folderMime, trashed: false })
    if (url.pathname.endsWith('/files/' + description)) return new Response(desc)
    if (url.pathname.endsWith('/files/' + photo)) return new Response(bytes)
    assert(url.pathname.endsWith('/files'))
    const q = url.searchParams.get('q')
    if (q.includes(root))
      return json({
        files: [
          item(model, 'MODELO - duplicar para novo veiculo (não sincronizar)', folderMime, root),
          ...(!options.missing ? [item(folder, 'Nome livre do carro', folderMime, root)] : []),
        ],
      })
    assert(q.includes(folder), 'Never read the template or unknown folders')
    return json({
      files: [
        ...(!options.pending
          ? [item(flag, 'PRONTO.flag', 'application/octet-stream', folder)]
          : []),
        ...(!options.noDescription
          ? [item(description, 'anuncio.txt', 'text/plain', folder, { size: String(desc.length) })]
          : []),
        item(photo, '01.jpg', 'image/jpeg', folder, { size: String(bytes.length) }),
      ],
    })
  }
}
assert.equal(parseVehicleFolderId(row[2]), folder)
assert.equal(parseVehicleFolderId(folder), folder)
assert.throws(() => parseVehicleFolderId('https://example.test/drive/folders/' + folder))
assert.throws(() => parseVehicleFolderId('https://drive.google.com/file/d/' + folder))
assert.deepEqual(parseRealStockRows([headers, ['', 'NÃO']]), { entries: [], ignored: 1 })
assert.throws(() => parseRealStockRows([headers, row, row]))
assert.throws(() => parseRealStockRows([headers, row, ['AF-0002', ...row.slice(1)]]))
assert.throws(() => parseRealStockRows([headers, ['AF-0001', 'MAYBE', ...row.slice(2)]]))
assert.throws(() => parseRealStockRows([headers.slice(1), row.slice(1)]))
assert.throws(() => parseRealStockRows([headers, [...row.slice(0, 7), '99000', ...row.slice(8)]]))
const result = await readRealStockSnapshot([headers, ['', 'NÃO'], row], root, 'test-token', fake())
assert.deepEqual(result.template, { selected: 1, ignored: 1, pending: 0, ready: 1 })
assert.equal(result.snapshot.sourceState, 'partial')
assert.equal(result.snapshot.rows[0].stockCode, 'AF-0001')
assert.equal(result.snapshot.rows[0].description, desc.toString('utf8'))
assert(!Object.hasOwn(result.snapshot.rows[0], 'commercialState'))
assert(!Object.hasOwn(result.snapshot.rows[0], 'status'))
assert(!JSON.stringify(result).includes('nota interna privada'))
assert.deepEqual(result.snapshot.photos, [
  { stockCode: 'AF-0001', sha256: createHash('sha256').update(bytes).digest('hex') },
])
calls.length = 0
const empty = await readRealStockSnapshot([headers, ['', 'NÃO']], root, 'test-token', fake())
assert.deepEqual(empty.snapshot.rows, [])
assert.equal(empty.snapshot.sourceState, 'partial')
assert.equal(calls.length, 2)
calls.length = 0
const pending = await readRealStockSnapshot(
  [headers, row],
  root,
  'test-token',
  fake({ pending: true }),
)
assert.equal(pending.template.pending, 1)
assert.equal(pending.snapshot.rows.length, 0)
assert(!calls.some((call) => call.includes('alt=media')))
await assert.rejects(
  readRealStockSnapshot([headers, row], root, 'test-token', fake({ missing: true })),
  /diretamente/,
)
await assert.rejects(
  readRealStockSnapshot([headers, row], root, 'test-token', fake({ noDescription: true })),
  /descrição/,
)
await assert.rejects(
  readRealStockSnapshot(
    [headers, [...row.slice(0, 2), model, ...row.slice(3)]],
    root,
    'test-token',
    fake(),
  ),
  /diretamente/,
)
for (const mode of ['--apply-drafts', '--upload-photos']) {
  const cli = spawnSync(process.execPath, ['scripts/stock-sheet.mjs', mode], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOFLOW_STOCK_LAYOUT: 'veiculos',
      AUTOFLOW_STOCK_DRIVE_FOLDER_ID: root,
    },
  })
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /somente prévia/)
}
console.log(
  '✓ Real stock template: Portuguese headers, explicit selection, folder identity, ready marker, private notes excluded and preview-only mode',
)
