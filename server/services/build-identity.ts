import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compareSelectorVersions,
  parseSelectorVersion,
  sanitizeVersionToken,
} from './selector-health.ts'

export type ExtensionComponentHashes = {
  selectorsHash: string
  engineHash: string
  backgroundHash: string
  manifestHash: string
  uiHash: string
}

export type ExtensionBuildIdentity = {
  extensionVersion: string
  selectorConfigVersion: string
  executionEngineVersion: string
  evidenceContractVersion: string
  protocolVersion: number
  buildCommit: string
  buildFingerprint: string
  componentHashes: ExtensionComponentHashes
}

export type FailureDomain =
  | 'selectors'
  | 'engine'
  | 'evidence_contract'
  | 'background_dispatch'
  | 'audience_identity'
  | 'audience_availability'
  | 'unknown'

export type BuildComparisonVerdict = {
  status:
    | 'relevant_fix'
    | 'same_build'
    | 'unrelated_change'
    | 'stale_build'
    | 'incompatible_build'
    | 'unverified'
  relevantChangedComponents: string[]
  unrelatedChangedComponents: string[]
  reason: string
  matchesExpectedBuild: boolean | null
}

export type DistributionSyncReport = {
  checked: boolean
  inSync: boolean
  distExists: boolean
  manifestPresent: boolean
  sourceFingerprint: string
  distFingerprint: string
  missingInDist: string[]
  extraInDist: string[]
  mismatchedFiles: string[]
  manifestErrors: string[]
}

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.html', '.css', '.svg', '.txt'])
const EXCLUDED_RUNTIME_FILES = new Set(['build-info.js', 'build-manifest.json', 'README.md'])
const MIN_SUPPORTED_EVIDENCE_CONTRACT = '2026.12.1'

let cachedExpectedIdentity: ExtensionBuildIdentity | null = null
let cachedServerCommit: string | null = null

export function sanitizeFingerprintToken(value: unknown): string {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .slice(0, 64)
  return /^[a-f0-9]{8,64}$/.test(raw) ? raw : ''
}

export function sanitizeCommitToken(value: unknown): string {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .slice(0, 40)
  return /^[a-f0-9]{7,40}$/.test(raw) ? raw : ''
}

export function sanitizeComponentHashes(value: unknown): ExtensionComponentHashes {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  return {
    selectorsHash: sanitizeFingerprintToken(raw.selectorsHash).slice(0, 16),
    engineHash: sanitizeFingerprintToken(raw.engineHash).slice(0, 16),
    backgroundHash: sanitizeFingerprintToken(raw.backgroundHash).slice(0, 16),
    manifestHash: sanitizeFingerprintToken(raw.manifestHash).slice(0, 16),
    uiHash: sanitizeFingerprintToken(raw.uiHash).slice(0, 16),
  }
}

export function sanitizeBuildIdentity(value: unknown): Partial<ExtensionBuildIdentity> {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const protocolRaw = Number(raw.protocolVersion ?? raw.protocol)
  const out: Partial<ExtensionBuildIdentity> = {}
  const extensionVersion = sanitizeVersionToken(raw.extensionVersion)
  const selectorConfigVersion = sanitizeVersionToken(raw.selectorConfigVersion)
  const executionEngineVersion = sanitizeVersionToken(raw.executionEngineVersion)
  const evidenceContractVersion = sanitizeVersionToken(raw.evidenceContractVersion)
  const buildCommit = sanitizeCommitToken(raw.buildCommit)
  const buildFingerprint = sanitizeFingerprintToken(raw.buildFingerprint)
  if (extensionVersion) out.extensionVersion = extensionVersion
  if (selectorConfigVersion) out.selectorConfigVersion = selectorConfigVersion
  if (executionEngineVersion) out.executionEngineVersion = executionEngineVersion
  if (evidenceContractVersion) out.evidenceContractVersion = evidenceContractVersion
  if (Number.isSafeInteger(protocolRaw) && protocolRaw >= 1 && protocolRaw <= 20)
    out.protocolVersion = protocolRaw
  if (buildCommit) out.buildCommit = buildCommit
  if (buildFingerprint) out.buildFingerprint = buildFingerprint
  if (raw.componentHashes && typeof raw.componentHashes === 'object') {
    const hashes = sanitizeComponentHashes(raw.componentHashes)
    if (Object.values(hashes).some(Boolean)) out.componentHashes = hashes
  }
  return out
}

function normalizedFileBytes(filePath: string): Buffer {
  const buf = readFileSync(filePath)
  if (TEXT_EXTENSIONS.has(extname(filePath).toLowerCase())) {
    return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
  }
  return buf
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function walkFilesSorted(dir: string): string[] {
  if (!existsSync(dir)) return []
  const files: string[] = []
  const visit = (current: string) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  visit(dir)
  return files
}

function hashGroup(fileHashes: Map<string, string>, predicate: (rel: string) => boolean): string {
  const parts = [...fileHashes.entries()]
    .filter(([rel]) => predicate(rel))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([rel, hash]) => `${rel}:${hash}`)
  if (!parts.length) return ''
  return sha256Hex(parts.join('\n')).slice(0, 12)
}

function resolveProjectRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..', '..')
}

export function getServerBuildCommit(rootDir = resolveProjectRoot()): string {
  if (rootDir === resolveProjectRoot() && cachedServerCommit !== null) return cachedServerCommit
  const envCommit = sanitizeCommitToken(process.env.AUTOFLOW_BUILD_COMMIT)
  if (envCommit) {
    if (rootDir === resolveProjectRoot()) cachedServerCommit = envCommit
    return envCommit
  }
  let resolved = ''
  try {
    const commitFile = join(rootDir, 'dist', 'build-commit.txt')
    if (existsSync(commitFile)) {
      resolved = sanitizeCommitToken(readFileSync(commitFile, 'utf8'))
    }
  } catch {
    // Ignore optional commit file errors.
  }
  if (!resolved) {
    try {
      const gitPath = join(rootDir, '.git')
      if (existsSync(gitPath)) {
        let gitDir = gitPath
        if (statSync(gitPath).isFile()) {
          const content = readFileSync(gitPath, 'utf8')
          const match = content.match(/^gitdir:\s*(.+)$/im)
          if (match?.[1]) gitDir = resolve(rootDir, match[1].trim())
        }
        const headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
        if (headRaw.startsWith('ref:')) {
          const refRel = headRaw.slice(4).trim()
          const directRef = join(gitDir, refRel)
          if (existsSync(directRef)) {
            resolved = sanitizeCommitToken(readFileSync(directRef, 'utf8')).slice(0, 7)
          } else {
            // Worktrees store packed-refs in commondir.
            const commonDirFile = join(gitDir, 'commondir')
            const commonDir = existsSync(commonDirFile)
              ? resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim())
              : gitDir
            const commonRef = join(commonDir, refRel)
            if (existsSync(commonRef)) {
              resolved = sanitizeCommitToken(readFileSync(commonRef, 'utf8')).slice(0, 7)
            } else {
              const packed = join(commonDir, 'packed-refs')
              if (existsSync(packed)) {
                const line = readFileSync(packed, 'utf8')
                  .split(/\r?\n/)
                  .find((l) => l.endsWith(` ${refRel}`))
                if (line) resolved = sanitizeCommitToken(line.split(/\s+/)[0]).slice(0, 7)
              }
            }
          }
        } else {
          resolved = sanitizeCommitToken(headRaw).slice(0, 7)
        }
      }
    } catch {
      // Running outside a git checkout (e.g. Docker without .git).
    }
  }
  if (rootDir === resolveProjectRoot()) cachedServerCommit = resolved
  return resolved
}

export function computeExtensionBuildIdentityFromDir(
  extensionDir: string,
  buildCommit = '',
): { identity: ExtensionBuildIdentity; fileHashes: Record<string, string> } {
  const fileHashMap = new Map<string, string>()
  for (const fullPath of walkFilesSorted(extensionDir)) {
    const rel = relative(extensionDir, fullPath).replaceAll('\\', '/')
    if (EXCLUDED_RUNTIME_FILES.has(rel)) continue
    fileHashMap.set(rel, sha256Hex(normalizedFileBytes(fullPath)))
  }

  let extensionVersion: string
  try {
    const manifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8')) as {
      version?: string
    }
    extensionVersion = sanitizeVersionToken(manifest.version)
  } catch {
    extensionVersion = ''
  }

  let selectorConfigVersion: string
  try {
    const selectorSrc = readFileSync(join(extensionDir, 'selector-config.js'), 'utf8')
    const match = selectorSrc.match(/\bversion\s*:\s*['"]([^'"]+)['"]/)
    selectorConfigVersion = sanitizeVersionToken(match?.[1])
  } catch {
    selectorConfigVersion = ''
  }

  let executionEngineVersion: string
  let evidenceContractVersion: string
  try {
    const contentSrc = readFileSync(join(extensionDir, 'content.js'), 'utf8')
    const engineMatch = contentSrc.match(/\bEXECUTION_ENGINE_VERSION\s*=\s*['"]([^'"]+)['"]/)
    const contractMatch = contentSrc.match(/\bEVIDENCE_CONTRACT_VERSION\s*=\s*['"]([^'"]+)['"]/)
    executionEngineVersion = sanitizeVersionToken(engineMatch?.[1])
    evidenceContractVersion = sanitizeVersionToken(contractMatch?.[1])
  } catch {
    executionEngineVersion = ''
    evidenceContractVersion = ''
  }

  const componentHashes: ExtensionComponentHashes = {
    selectorsHash: hashGroup(
      fileHashMap,
      (rel) => rel === 'selector-config.js' || rel === 'geo-catalog.js',
    ),
    engineHash: hashGroup(fileHashMap, (rel) => rel === 'content.js'),
    backgroundHash: hashGroup(fileHashMap, (rel) => rel === 'background.js'),
    manifestHash: hashGroup(fileHashMap, (rel) => rel === 'manifest.json'),
    uiHash: hashGroup(
      fileHashMap,
      (rel) =>
        rel === 'popup.html' ||
        rel === 'popup.js' ||
        rel === 'popup.css' ||
        rel.startsWith('icons/'),
    ),
  }

  const canonicalDigestInput = [...fileHashMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([rel, hash]) => `${rel}:${hash}`)
    .join('\n')
  const buildFingerprint = fileHashMap.size ? sha256Hex(canonicalDigestInput).slice(0, 16) : ''

  const identity: ExtensionBuildIdentity = {
    extensionVersion,
    selectorConfigVersion,
    executionEngineVersion,
    evidenceContractVersion,
    protocolVersion: 3,
    buildCommit: sanitizeCommitToken(buildCommit),
    buildFingerprint,
    componentHashes,
  }
  return { identity, fileHashes: Object.fromEntries(fileHashMap.entries()) }
}

export function getExpectedExtensionBuildIdentity(
  rootDir = resolveProjectRoot(),
): ExtensionBuildIdentity {
  const isDefault = rootDir === resolveProjectRoot()
  if (isDefault && cachedExpectedIdentity) return cachedExpectedIdentity
  const commit = getServerBuildCommit(rootDir)
  const extDir = join(rootDir, 'extension')
  const distDir = join(rootDir, 'dist', 'extension')
  const targetDir = existsSync(extDir) ? extDir : distDir
  const { identity } = computeExtensionBuildIdentityFromDir(targetDir, commit)
  if (isDefault) cachedExpectedIdentity = identity
  return identity
}

export function clearBuildIdentityCache() {
  cachedExpectedIdentity = null
  cachedServerCommit = null
}

export function verifyExtensionDistributionSync(
  rootDir = resolveProjectRoot(),
): DistributionSyncReport {
  const sourceDir = join(rootDir, 'extension')
  const distDir = join(rootDir, 'dist', 'extension')
  const manifestErrors: string[] = []
  if (!existsSync(sourceDir)) {
    return {
      checked: false,
      inSync: false,
      distExists: existsSync(distDir),
      manifestPresent: false,
      sourceFingerprint: '',
      distFingerprint: '',
      missingInDist: [],
      extraInDist: [],
      mismatchedFiles: [],
      manifestErrors: ['Diretório extension/ de origem não encontrado.'],
    }
  }
  const source = computeExtensionBuildIdentityFromDir(sourceDir, '')
  if (!existsSync(distDir)) {
    return {
      checked: true,
      inSync: false,
      distExists: false,
      manifestPresent: false,
      sourceFingerprint: source.identity.buildFingerprint,
      distFingerprint: '',
      missingInDist: Object.keys(source.fileHashes),
      extraInDist: [],
      mismatchedFiles: [],
      manifestErrors: ['Diretório dist/extension/ ausente; execute npm.cmd run build:extension.'],
    }
  }
  const dist = computeExtensionBuildIdentityFromDir(distDir, '')
  const missingInDist: string[] = []
  const extraInDist: string[] = []
  const mismatchedFiles: string[] = []

  for (const [rel, hash] of Object.entries(source.fileHashes)) {
    if (!(rel in dist.fileHashes)) missingInDist.push(rel)
    else if (dist.fileHashes[rel] !== hash) mismatchedFiles.push(rel)
  }
  for (const rel of Object.keys(dist.fileHashes)) {
    if (!(rel in source.fileHashes)) extraInDist.push(rel)
  }

  const distManifestPath = join(distDir, 'build-manifest.json')
  const manifestPresent = existsSync(distManifestPath)
  if (!manifestPresent) {
    manifestErrors.push('dist/extension/build-manifest.json ausente.')
  } else {
    try {
      const parsed = JSON.parse(readFileSync(distManifestPath, 'utf8')) as {
        buildFingerprint?: string
        files?: Record<string, string>
      }
      if (sanitizeFingerprintToken(parsed.buildFingerprint) !== source.identity.buildFingerprint) {
        manifestErrors.push(
          `buildFingerprint em dist/extension/build-manifest.json (${parsed.buildFingerprint || 'vazio'}) diverge da origem (${source.identity.buildFingerprint}).`,
        )
      }
    } catch {
      manifestErrors.push('dist/extension/build-manifest.json inválido.')
    }
  }

  if (!existsSync(join(distDir, 'build-info.js'))) {
    manifestErrors.push('dist/extension/build-info.js ausente.')
  }

  const inSync =
    missingInDist.length === 0 &&
    extraInDist.length === 0 &&
    mismatchedFiles.length === 0 &&
    manifestErrors.length === 0 &&
    Boolean(source.identity.buildFingerprint) &&
    source.identity.buildFingerprint === dist.identity.buildFingerprint

  return {
    checked: true,
    inSync,
    distExists: true,
    manifestPresent,
    sourceFingerprint: source.identity.buildFingerprint,
    distFingerprint: dist.identity.buildFingerprint,
    missingInDist,
    extraInDist,
    mismatchedFiles,
    manifestErrors,
  }
}

export function isNewerVersionToken(loaded: unknown, baseline: unknown): boolean {
  return compareSelectorVersions(loaded, baseline) === 1
}

export function inferFailureDomain(evidence: {
  classification?: string | null
  missingFields?: string[]
  notFoundFields?: string[]
  groupOutcomesMissing?: boolean
  groupOutcomes?: Array<{
    status?: string
    identityMatched?: boolean
    availability?: string
    permission?: string
    failureReason?: string
  }>
  groupsStageRecognized?: boolean
  missingGroups?: string[]
  flowIssues?: string[]
  errorCode?: string | null
}): FailureDomain {
  const notFound = evidence.notFoundFields || []
  const error = String(evidence.errorCode || '').toLowerCase()
  const issues = (evidence.flowIssues || []).join(' ').toLowerCase()
  const outcomes = Array.isArray(evidence.groupOutcomes) ? evidence.groupOutcomes : []

  if (error.includes('dispatch_failed') || issues.includes('dispatch_failed')) {
    return 'background_dispatch'
  }
  if (evidence.groupOutcomesMissing) return 'evidence_contract'
  if (notFound.length >= 2) return 'selectors'
  if (outcomes.length > 0 && evidence.groupsStageRecognized !== false) {
    const hasIdentityIssue = outcomes.some((item) =>
      ['identity_unobservable', 'ambiguous_identity', 'identity_mismatch'].includes(
        String(item?.status || ''),
      ),
    )
    const hasAvailabilityOrPermissionIssue = outcomes.some((item) =>
      [
        'not_found',
        'unavailable',
        'platform_restricted',
        'permission_denied',
        'permission_unverified',
        'limit_reached',
      ].includes(String(item?.status || '')),
    )
    const hasUnknownControl = outcomes.some((item) =>
      ['confirmation_unknown', 'list_incomplete', 'selection_unverified'].includes(
        String(item?.status || ''),
      ),
    )
    if (hasIdentityIssue) return 'audience_identity'
    if (hasUnknownControl) return 'engine'
    if (hasAvailabilityOrPermissionIssue) return 'audience_availability'
  }
  if (
    evidence.missingGroups &&
    evidence.missingGroups.length > 0 &&
    evidence.groupsStageRecognized
  ) {
    return 'audience_availability'
  }
  if (
    (evidence.missingGroups && evidence.missingGroups.length > 0) ||
    issues.includes('grupo') ||
    issues.includes('etapa') ||
    issues.includes('foto') ||
    issues.includes('upload') ||
    issues.includes('stage') ||
    issues.includes('audience')
  ) {
    return 'engine'
  }
  if (
    evidence.classification === 'selector_or_form_failure' ||
    evidence.classification === 'pre_publish_fill_failure'
  ) {
    return notFound.length > 0 ? 'selectors' : 'engine'
  }
  return 'unknown'
}

/**
 * Evaluates whether the executor's currently loaded build carries a real, relevant fix for a
 * previous failure — distinguishing relevant component updates (selectors, engine, evidence
 * contract, background) from unrelated changes (UI/popup/docs), stale builds, and incompatible
 * builds. Arbitrary version bumps without actual component changes are not trusted blindly when
 * component hashes are available.
 */
export function compareBuildRelevance(
  loaded: Partial<ExtensionBuildIdentity>,
  baseline: Partial<ExtensionBuildIdentity>,
  failureDomain: FailureDomain,
  expected: ExtensionBuildIdentity | null = null,
): BuildComparisonVerdict {
  const loadedProtocol = loaded.protocolVersion ?? 3
  if (loadedProtocol < 3) {
    return {
      status: 'incompatible_build',
      relevantChangedComponents: [],
      unrelatedChangedComponents: [],
      reason: `Protocolo do executor (${loadedProtocol}) incompatível com o protocolo central 3.`,
      matchesExpectedBuild: false,
    }
  }

  const loadedSelector = sanitizeVersionToken(loaded.selectorConfigVersion)
  const baselineSelector = sanitizeVersionToken(baseline.selectorConfigVersion)
  const loadedEngine = sanitizeVersionToken(loaded.executionEngineVersion)
  const baselineEngine = sanitizeVersionToken(baseline.executionEngineVersion)
  const loadedContract = sanitizeVersionToken(loaded.evidenceContractVersion)
  const baselineContract = sanitizeVersionToken(baseline.evidenceContractVersion)
  const loadedFp = sanitizeFingerprintToken(loaded.buildFingerprint)
  const baselineFp = sanitizeFingerprintToken(baseline.buildFingerprint)

  if (
    loadedContract &&
    parseSelectorVersion(loadedContract) &&
    compareSelectorVersions(loadedContract, MIN_SUPPORTED_EVIDENCE_CONTRACT) === -1
  ) {
    return {
      status: 'incompatible_build',
      relevantChangedComponents: [],
      unrelatedChangedComponents: [],
      reason: `Contrato de evidências do executor (${loadedContract}) é inferior ao mínimo suportado (${MIN_SUPPORTED_EVIDENCE_CONTRACT}).`,
      matchesExpectedBuild: false,
    }
  }

  const matchesExpectedBuild =
    expected && expected.buildFingerprint
      ? loadedFp
        ? loadedFp === expected.buildFingerprint
        : null
      : null

  // Compare component hashes when both sides report them.
  const loadedHashes = loaded.componentHashes
  const baselineHashes = baseline.componentHashes
  const hasBothHashes = Boolean(
    loadedHashes &&
    baselineHashes &&
    (loadedHashes.engineHash || loadedHashes.selectorsHash || loadedHashes.backgroundHash) &&
    (baselineHashes.engineHash || baselineHashes.selectorsHash || baselineHashes.backgroundHash),
  )

  const changedComponents: string[] = []
  if (hasBothHashes && loadedHashes && baselineHashes) {
    if (
      loadedHashes.selectorsHash &&
      baselineHashes.selectorsHash &&
      loadedHashes.selectorsHash !== baselineHashes.selectorsHash
    )
      changedComponents.push('selectors')
    if (
      loadedHashes.engineHash &&
      baselineHashes.engineHash &&
      loadedHashes.engineHash !== baselineHashes.engineHash
    )
      changedComponents.push('engine')
    if (
      loadedHashes.backgroundHash &&
      baselineHashes.backgroundHash &&
      loadedHashes.backgroundHash !== baselineHashes.backgroundHash
    )
      changedComponents.push('background')
    if (
      loadedHashes.manifestHash &&
      baselineHashes.manifestHash &&
      loadedHashes.manifestHash !== baselineHashes.manifestHash
    )
      changedComponents.push('manifest')
    if (
      loadedHashes.uiHash &&
      baselineHashes.uiHash &&
      loadedHashes.uiHash !== baselineHashes.uiHash
    )
      changedComponents.push('ui')
  }

  const relevantSetByDomain: Record<FailureDomain, Set<string>> = {
    selectors: new Set(['selectors', 'engine']),
    engine: new Set(['selectors', 'engine']),
    evidence_contract: new Set(['selectors', 'engine', 'background']),
    background_dispatch: new Set(['background', 'engine']),
    audience_identity: new Set(['selectors', 'engine']),
    audience_availability: new Set(['selectors', 'engine']),
    unknown: new Set(['selectors', 'engine']),
  }
  const relevantTargets = relevantSetByDomain[failureDomain]

  // Check semantic version upgrades that apply to this failure domain.
  const selectorUpgraded = Boolean(
    loadedSelector && baselineSelector && isNewerVersionToken(loadedSelector, baselineSelector),
  )
  const engineUpgraded = Boolean(
    loadedEngine && baselineEngine && isNewerVersionToken(loadedEngine, baselineEngine),
  )
  const contractUpgraded = Boolean(
    loadedContract && baselineContract && isNewerVersionToken(loadedContract, baselineContract),
  )
  // Legacy baseline without engine/contract/fingerprint metadata: an executor that now reports
  // a verified fingerprint + modern engine/contract version (matching expected build) represents
  // a real upgrade from a pre-fingerprint legacy build.
  const upgradedFromLegacyUnfingerprinted = Boolean(
    !baselineFp &&
    !baselineEngine &&
    !baselineContract &&
    loadedFp &&
    loadedEngine &&
    loadedContract &&
    (matchesExpectedBuild === true || !expected?.buildFingerprint) &&
    (failureDomain === 'engine' || failureDomain === 'evidence_contract'),
  )

  const relevantChangedComponents = changedComponents.filter((c) => relevantTargets.has(c))
  const unrelatedChangedComponents = changedComponents.filter((c) => !relevantTargets.has(c))

  if (hasBothHashes) {
    // When component hashes are available on both sides, a change ONLY in unrelated components
    // (e.g. popup UI or manifest cosmetic edit) NEVER qualifies as a fix even if a version number
    // was bumped arbitrarily.
    if (relevantChangedComponents.length === 0 && unrelatedChangedComponents.length > 0) {
      return {
        status: 'unrelated_change',
        relevantChangedComponents: [],
        unrelatedChangedComponents,
        reason: `Apenas componentes não relacionados à falha mudaram (${unrelatedChangedComponents.join(', ')}); proteções mantidas.`,
        matchesExpectedBuild,
      }
    }
    if (relevantChangedComponents.length > 0) {
      return {
        status: 'relevant_fix',
        relevantChangedComponents,
        unrelatedChangedComponents,
        reason: `Compilação ${loadedFp || loadedSelector} alterou componente(s) relevante(s) (${relevantChangedComponents.join(', ')}).`,
        matchesExpectedBuild,
      }
    }
    if (loadedFp && baselineFp && loadedFp === baselineFp) {
      return {
        status: 'same_build',
        relevantChangedComponents: [],
        unrelatedChangedComponents: [],
        reason: `Executor executa a mesma compilação (${loadedFp}) em que a falha ocorreu.`,
        matchesExpectedBuild,
      }
    }
  }

  // Fallback when baseline predates component hashes.
  if (
    selectorUpgraded ||
    (failureDomain !== 'selectors' && (engineUpgraded || contractUpgraded)) ||
    upgradedFromLegacyUnfingerprinted
  ) {
    const reasons: string[] = []
    if (selectorUpgraded) reasons.push(`seletores ${baselineSelector} → ${loadedSelector}`)
    if (engineUpgraded) reasons.push(`motor ${baselineEngine} → ${loadedEngine}`)
    if (contractUpgraded) reasons.push(`contrato ${baselineContract} → ${loadedContract}`)
    if (upgradedFromLegacyUnfingerprinted)
      reasons.push(
        `build identificada (${loadedFp}, motor ${loadedEngine}, contrato ${loadedContract}) sobre falha legada sem contrato`,
      )
    return {
      status: 'relevant_fix',
      relevantChangedComponents: selectorUpgraded
        ? ['selectors']
        : contractUpgraded
          ? ['engine', 'evidence_contract']
          : ['engine'],
      unrelatedChangedComponents: [],
      reason: `Atualização relevante detectada: ${reasons.join(', ')}.`,
      matchesExpectedBuild,
    }
  }

  // Distinct buildFingerprint on same selectorConfigVersion when hashes weren't saved on baseline.
  if (loadedFp && baselineFp && loadedFp !== baselineFp && failureDomain !== 'selectors') {
    return {
      status: 'relevant_fix',
      relevantChangedComponents: ['engine'],
      unrelatedChangedComponents: [],
      reason: `Nova compilação carregada (${baselineFp} → ${loadedFp}) para falha de ${failureDomain}.`,
      matchesExpectedBuild,
    }
  }

  if (expected && matchesExpectedBuild === false) {
    return {
      status: 'stale_build',
      relevantChangedComponents: [],
      unrelatedChangedComponents: [],
      reason: `Executor carrega compilação ${loadedFp || loadedSelector || 'desconhecida'}, diferente da compilação esperada (${expected.buildFingerprint}). Recarregue a extensão compilada.`,
      matchesExpectedBuild: false,
    }
  }

  if (loadedFp && baselineFp && loadedFp === baselineFp) {
    return {
      status: 'same_build',
      relevantChangedComponents: [],
      unrelatedChangedComponents: [],
      reason: `Executor ainda executa a mesma compilação (${loadedFp}) da falha.`,
      matchesExpectedBuild,
    }
  }

  if (
    loadedSelector &&
    baselineSelector &&
    compareSelectorVersions(loadedSelector, baselineSelector) !== 1
  ) {
    return {
      status: 'same_build',
      relevantChangedComponents: [],
      unrelatedChangedComponents: [],
      reason: `Executor carrega seletores ${loadedSelector}, igual ou inferior à falha (${baselineSelector}), sem alteração comprovada de motor ou contrato.`,
      matchesExpectedBuild,
    }
  }

  return {
    status: 'unverified',
    relevantChangedComponents: [],
    unrelatedChangedComponents: [],
    reason: 'Identidade de compilação insuficiente para comprovar correção relevante.',
    matchesExpectedBuild,
  }
}

/**
 * Generates a stable validation budget key scoped by the functional components of the build
 * (selector version, engine version, evidence contract version, and functional fingerprint),
 * ensuring unrelated cosmetic updates do not reset validation attempts.
 */
export function functionalBuildBudgetKey(identity: Partial<ExtensionBuildIdentity>): string {
  const selector = sanitizeVersionToken(identity.selectorConfigVersion) || 'unknown'
  const engine = sanitizeVersionToken(identity.executionEngineVersion)
  const contract = sanitizeVersionToken(identity.evidenceContractVersion)
  const hashes = identity.componentHashes
  const functionalDigest =
    hashes && (hashes.selectorsHash || hashes.engineHash || hashes.backgroundHash)
      ? `${hashes.selectorsHash || '-'}:${hashes.engineHash || '-'}:${hashes.backgroundHash || '-'}`
      : sanitizeFingerprintToken(identity.buildFingerprint)
  if (!engine && !contract && !functionalDigest) return selector
  return `${selector}|e:${engine || '-'}|c:${contract || '-'}|h:${functionalDigest || '-'}`.slice(
    0,
    120,
  )
}
