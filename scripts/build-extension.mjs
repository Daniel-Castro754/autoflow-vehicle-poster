import { cp, mkdir, readFile, readdir, rm, rename, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = join(root, 'extension')
const distDir = join(root, 'dist')
const unpackedDir = join(distDir, 'extension')
const checkOnly = process.argv.includes('--check')

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.html', '.css', '.svg', '.txt'])
const EXCLUDED_RUNTIME_FILES = new Set(['build-info.js', 'build-manifest.json', 'README.md'])

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function walkSorted(dir) {
  const files = []
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walkSorted(path)))
    else if (entry.isFile()) files.push(path)
  }
  return files
}

async function hashFileNormalized(filePath) {
  const raw = await readFile(filePath)
  const payload = TEXT_EXTENSIONS.has(extname(filePath).toLowerCase())
    ? Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    : raw
  return createHash('sha256').update(payload).digest('hex')
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function sanitizeToken(value, max = 50) {
  const clean = String(value || '')
    .trim()
    .slice(0, max)
  return /^[a-zA-Z0-9._-]{1,50}$/.test(clean) ? clean : ''
}

function sanitizeCommit(value) {
  const clean = String(value || '')
    .trim()
    .toLowerCase()
    .slice(0, 40)
  return /^[a-f0-9]{7,40}$/.test(clean) ? clean : ''
}

async function resolveGitCommit() {
  const envCommit = sanitizeCommit(process.env.AUTOFLOW_BUILD_COMMIT)
  if (envCommit) return envCommit
  try {
    const gitPath = join(root, '.git')
    if (!(await exists(gitPath))) return ''
    let gitDir = gitPath
    const gitStat = await stat(gitPath)
    if (gitStat.isFile()) {
      const text = await readFile(gitPath, 'utf8')
      const match = text.match(/^gitdir:\s*(.+)$/im)
      if (match?.[1]) gitDir = resolve(root, match[1].trim())
    }
    const headRaw = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim()
    if (!headRaw.startsWith('ref:')) return sanitizeCommit(headRaw).slice(0, 7)
    const refRel = headRaw.slice(4).trim()
    const directRef = join(gitDir, refRel)
    if (await exists(directRef)) {
      return sanitizeCommit(await readFile(directRef, 'utf8')).slice(0, 7)
    }
    const commonDirFile = join(gitDir, 'commondir')
    const commonDir = (await exists(commonDirFile))
      ? resolve(gitDir, (await readFile(commonDirFile, 'utf8')).trim())
      : gitDir
    const commonRef = join(commonDir, refRel)
    if (await exists(commonRef)) {
      return sanitizeCommit(await readFile(commonRef, 'utf8')).slice(0, 7)
    }
    const packed = join(commonDir, 'packed-refs')
    if (await exists(packed)) {
      const line = (await readFile(packed, 'utf8'))
        .split(/\r?\n/)
        .find((item) => item.endsWith(` ${refRel}`))
      if (line) return sanitizeCommit(line.split(/\s+/)[0]).slice(0, 7)
    }
  } catch {
    // Non-git environment.
  }
  return ''
}

async function computeBuildMetadata(dir, buildCommit) {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  if (!manifest || typeof manifest !== 'object' || !sanitizeToken(manifest.version)) {
    throw new Error('extension/manifest.json inválido: campo "version" ausente ou malformado.')
  }

  // Validate all files explicitly referenced by manifest.json exist (except generated build-info.js).
  const declaredFiles = new Set()
  if (manifest.background?.service_worker) declaredFiles.add(manifest.background.service_worker)
  if (manifest.action?.default_popup) declaredFiles.add(manifest.action.default_popup)
  for (const icon of Object.values(manifest.action?.default_icon || {})) declaredFiles.add(icon)
  for (const icon of Object.values(manifest.icons || {})) declaredFiles.add(icon)
  for (const cs of manifest.content_scripts || []) {
    for (const jsFile of cs.js || []) declaredFiles.add(jsFile)
    for (const cssFile of cs.css || []) declaredFiles.add(cssFile)
  }
  for (const rel of declaredFiles) {
    if (rel === 'build-info.js') continue
    if (!(await exists(join(dir, rel)))) {
      throw new Error(`Arquivo declarado no manifest.json não encontrado em extension/: ${rel}`)
    }
  }

  const fileHashes = {}
  for (const fullPath of await walkSorted(dir)) {
    const rel = relative(dir, fullPath).replaceAll('\\', '/')
    if (EXCLUDED_RUNTIME_FILES.has(rel)) continue
    fileHashes[rel] = await hashFileNormalized(fullPath)
  }

  const hashGroup = (predicate) => {
    const lines = Object.entries(fileHashes)
      .filter(([rel]) => predicate(rel))
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([rel, hash]) => `${rel}:${hash}`)
    return lines.length ? sha256Text(lines.join('\n')).slice(0, 12) : ''
  }

  let selectorConfigVersion = ''
  if (await exists(join(dir, 'selector-config.js'))) {
    const selectorSrc = await readFile(join(dir, 'selector-config.js'), 'utf8')
    selectorConfigVersion = sanitizeToken(
      selectorSrc.match(/\bversion\s*:\s*['"]([^'"]+)['"]/)?.[1],
    )
  }

  let executionEngineVersion = ''
  let evidenceContractVersion = ''
  if (await exists(join(dir, 'content.js'))) {
    const contentSrc = await readFile(join(dir, 'content.js'), 'utf8')
    executionEngineVersion = sanitizeToken(
      contentSrc.match(/\bEXECUTION_ENGINE_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1],
    )
    evidenceContractVersion = sanitizeToken(
      contentSrc.match(/\bEVIDENCE_CONTRACT_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1],
    )
  }

  const componentHashes = {
    selectorsHash: hashGroup((rel) => rel === 'selector-config.js' || rel === 'geo-catalog.js'),
    engineHash: hashGroup((rel) => rel === 'content.js'),
    backgroundHash: hashGroup((rel) => rel === 'background.js'),
    manifestHash: hashGroup((rel) => rel === 'manifest.json'),
    uiHash: hashGroup(
      (rel) =>
        rel === 'popup.html' ||
        rel === 'popup.js' ||
        rel === 'popup.css' ||
        rel.startsWith('icons/'),
    ),
  }

  const digestInput = Object.entries(fileHashes)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([rel, hash]) => `${rel}:${hash}`)
    .join('\n')
  const buildFingerprint = Object.keys(fileHashes).length
    ? sha256Text(digestInput).slice(0, 16)
    : ''

  const identity = {
    extensionVersion: sanitizeToken(manifest.version),
    selectorConfigVersion,
    executionEngineVersion,
    evidenceContractVersion,
    protocolVersion: 3,
    buildCommit: sanitizeCommit(buildCommit),
    buildFingerprint,
    componentHashes,
  }
  return { manifest, identity, fileHashes, declaredFiles }
}

function quoteBuildString(value) {
  return `'${String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')}'`
}

function renderBuildValue(value, indent = 0) {
  if (typeof value === 'string') return quoteBuildString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const padding = ' '.repeat(indent)
    const childPadding = ' '.repeat(indent + 2)
    const lines = ['{']
    for (const [key, child] of Object.entries(value))
      lines.push(`${childPadding}${key}: ${renderBuildValue(child, indent + 2)},`)
    lines.push(`${padding}}`)
    return lines.join('\n')
  }
  return 'null'
}

function renderBuildInfoJs(identity, { includeCommit = true } = {}) {
  const payload = {
    extensionVersion: identity.extensionVersion,
    selectorConfigVersion: identity.selectorConfigVersion,
    executionEngineVersion: identity.executionEngineVersion,
    evidenceContractVersion: identity.evidenceContractVersion,
    protocolVersion: identity.protocolVersion,
    ...(includeCommit && identity.buildCommit ? { buildCommit: identity.buildCommit } : {}),
    buildFingerprint: identity.buildFingerprint,
    componentHashes: identity.componentHashes,
  }
  return (
    '// Auto-generated deterministically by scripts/build-extension.mjs. Do not edit manually.\n' +
    `globalThis.AUTOFLOW_EXTENSION_BUILD = Object.freeze(${renderBuildValue(payload)})\n`
  )
}

const buildCommit = await resolveGitCommit()
const { manifest, identity, fileHashes, declaredFiles } = await computeBuildMetadata(
  sourceDir,
  buildCommit,
)

if (checkOnly) {
  const problems = []
  if (!(await exists(unpackedDir))) {
    problems.push('dist/extension ausente. Execute npm.cmd run build:extension.')
  } else {
    const distMeta = await computeBuildMetadata(unpackedDir, '')
    for (const [rel, hash] of Object.entries(fileHashes)) {
      if (!(rel in distMeta.fileHashes)) problems.push(`Ausente em dist/extension: ${rel}`)
      else if (distMeta.fileHashes[rel] !== hash)
        problems.push(`Divergente em dist/extension: ${rel}`)
    }
    for (const rel of Object.keys(distMeta.fileHashes)) {
      if (!(rel in fileHashes)) problems.push(`Arquivo obsoleto em dist/extension: ${rel}`)
    }
    if (distMeta.identity.buildFingerprint !== identity.buildFingerprint) {
      problems.push(
        `Fingerprint divergente: origem=${identity.buildFingerprint}, dist=${distMeta.identity.buildFingerprint}`,
      )
    }
    if (!(await exists(join(unpackedDir, 'build-info.js')))) {
      problems.push('dist/extension/build-info.js ausente.')
    }
    if (!(await exists(join(unpackedDir, 'build-manifest.json')))) {
      problems.push('dist/extension/build-manifest.json ausente.')
    }
  }
  if (problems.length) {
    for (const issue of problems) console.error(`✗ ${issue}`)
    process.exit(1)
  }
  console.log(
    `✓ Extensão sincronizada (v${identity.extensionVersion}, seletores ${identity.selectorConfigVersion || '-'}, fingerprint ${identity.buildFingerprint}).`,
  )
  process.exit(0)
}

const zipPath = join(distDir, `autoflow-extension-v${manifest.version}.zip`)
const markerPath = join(distDir, '.autoflow-extension-build-pending')
const previousDir = join(distDir, '.autoflow-extension-previous')
const stageName = `.autoflow-extension-stage-${process.pid}-${randomUUID()}`
const stageDir = join(distDir, stageName)
const stagedZip = join(distDir, `${stageName}.zip`)

await mkdir(distDir, { recursive: true })
// A previous process may have crashed between renaming the old directory
// and publishing the replacement. Restore the old version before rebuilding.
if ((await exists(previousDir)) && !(await exists(unpackedDir))) {
  await rename(previousDir, unpackedDir)
}
await cp(sourceDir, stageDir, { recursive: true })

// Write deterministic build identity artifacts into staged distribution.
const distBuildInfoJs = renderBuildInfoJs(identity, { includeCommit: true })
const distBuildManifest =
  JSON.stringify(
    {
      ...identity,
      files: fileHashes,
    },
    null,
    2,
  ) + '\n'
await writeFile(join(stageDir, 'build-info.js'), distBuildInfoJs, 'utf8')
await writeFile(join(stageDir, 'build-manifest.json'), distBuildManifest, 'utf8')

// Keep extension/build-info.js synchronized when declared in manifest.json (without volatile
// buildCommit so working trees remain clean after build:extension).
if (declaredFiles.has('build-info.js')) {
  const sourceBuildInfoJs = renderBuildInfoJs(identity, { includeCommit: false })
  const sourceBuildInfoPath = join(sourceDir, 'build-info.js')
  const currentSourceBuildInfo = (await exists(sourceBuildInfoPath))
    ? await readFile(sourceBuildInfoPath, 'utf8')
    : ''
  if (currentSourceBuildInfo.replace(/\r\n/g, '\n') !== sourceBuildInfoJs) {
    await writeFile(sourceBuildInfoPath, sourceBuildInfoJs, 'utf8')
  }
}

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let crc = n
  for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  crcTable[n] = crc >>> 0
}
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const DETERMINISTIC_ZIP_DATE = new Date('2026-01-01T00:00:00Z')
function dosDateTime(date = DETERMINISTIC_ZIP_DATE) {
  const year = Math.max(1980, date.getUTCFullYear())
  return {
    time:
      (date.getUTCHours() << 11) |
      (date.getUTCMinutes() << 5) |
      Math.floor(date.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  }
}

const localParts = []
const centralParts = []
let offset = 0
const stamp = dosDateTime(DETERMINISTIC_ZIP_DATE)
// Package directly from stageDir so build-info.js and build-manifest.json are inside the ZIP.
for (const path of await walkSorted(stageDir)) {
  const data = await readFile(path)
  const name = Buffer.from(relative(stageDir, path).replaceAll('\\', '/'))
  const crc = crc32(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(0, 8)
  local.writeUInt16LE(stamp.time, 10)
  local.writeUInt16LE(stamp.date, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(0, 28)
  localParts.push(local, name, data)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(stamp.time, 12)
  central.writeUInt16LE(stamp.date, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(offset, 42)
  centralParts.push(central, name)
  offset += local.length + name.length + data.length
}

const centralDirectory = Buffer.concat(centralParts)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0)
end.writeUInt16LE(0, 4)
end.writeUInt16LE(0, 6)
end.writeUInt16LE(centralParts.length / 2, 8)
end.writeUInt16LE(centralParts.length / 2, 10)
end.writeUInt32LE(centralDirectory.length, 12)
end.writeUInt32LE(offset, 16)
end.writeUInt16LE(0, 20)
// Package the ZIP in a temporary file before touching the current build.
await writeFile(stagedZip, Buffer.concat([...localParts, centralDirectory, end]))
await writeFile(markerPath, 'Atualização da extensão em andamento.\n')

let backedUp = false
let published = false
try {
  if (await exists(previousDir)) {
    // Stale backup from a previous completed-but-interrupted commit.
    // We can discard it only after the new outputs are fully staged.
    await rm(previousDir, { recursive: true })
  }
  if (await exists(unpackedDir)) {
    await rename(unpackedDir, previousDir)
    backedUp = true
  }
  await rename(stageDir, unpackedDir)
  published = true
  // Node's rename replaces an existing ZIP as part of one filesystem action.
  await rename(stagedZip, zipPath)

  // Post-publish integrity verification: source and published dist must match identically.
  const verified = await computeBuildMetadata(unpackedDir, '')
  if (verified.identity.buildFingerprint !== identity.buildFingerprint) {
    throw new Error(
      `Falha na verificação pós-compilação: fingerprint divergente (${verified.identity.buildFingerprint} !== ${identity.buildFingerprint}).`,
    )
  }
} catch (error) {
  // If the final ZIP or post-verification failed, restore the old unpacked extension.
  if (published) await rm(unpackedDir, { recursive: true, force: true })
  if (backedUp) await rename(previousDir, unpackedDir)
  throw error
} finally {
  await rm(stageDir, { recursive: true, force: true }).catch(() => {})
  await rm(stagedZip, { force: true }).catch(() => {})
}
// The new directory and ZIP are now published. Failure to delete an old
// backup must not report a working extension build as failed.
await rm(previousDir, { recursive: true, force: true }).catch(() => {})
await rm(markerPath, { force: true })

console.log(`Extensão MV3 pronta em ${relative(root, unpackedDir)}`)
console.log(`ZIP: ${relative(root, zipPath)}`)
console.log(
  `Identidade: v${identity.extensionVersion} | seletores=${identity.selectorConfigVersion || '-'} | motor=${identity.executionEngineVersion || '-'} | contrato=${identity.evidenceContractVersion || '-'} | fingerprint=${identity.buildFingerprint}`,
)
