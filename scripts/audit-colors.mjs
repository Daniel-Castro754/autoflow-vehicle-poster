#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { syncTokens } from './generate-tokens.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(rootDir, 'src')

/**
 * Exceções tecnicamente justificadas e documentadas (Design System 1.1 §15).
 * Nenhuma exceção genérica é permitida.
 */
const JUSTIFIED_EXCEPTIONS = {
  generatedFiles: new Set(['src/tokens.generated.css', 'src/ui/themes.css']),
  // Miniaturas de paletas lidas dinamicamente do catálogo oficial (ThemeSelector)
  palettePreviewFiles: new Set(['src/ui/ThemeSelector.tsx', 'src/ui/themes.ts']),
  // Cores padrão de carroceria/placeholder de cadastro de veículo (conteúdo de domínio)
  vehicleDomainColorFiles: new Map([
    ['src/App.tsx', /^color:\s*'#[0-9a-f]{6}',?$/i],
    ['src/AiCenterView.tsx', /^color:\s*'#[0-9a-f]{6}',?$/i],
  ]),
}

const DECORATIVE_SUCCESS_SELECTORS = [
  /\.page-kicker\b/,
  /\.eyebrow\b/,
  /\.kpi-icon\b/,
  /\.ranking-avatar\b/,
  /\.brand-mark\b/,
  /\.settings-icon\b/,
  /\.af-account-avatar\b/,
  /\.af-area-tabs\b/,
  /\.ai-hub-tabs\b/,
  /\.ai-workflow-steps\b/,
  /\.ai-pipeline-steps\b/,
  /\.automation-summary\b/,
]

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

function stripGeneratedBlocks(css) {
  return css.replace(
    /\/\*\s*@generated-tokens:start[\s\S]*?@generated-tokens:end\s*\*\//g,
    (match) => match.replace(/[^\n]/g, ' '),
  )
}

function stripMediaPrintBlocks(css) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const idx = css.indexOf('@media print', i)
    if (idx === -1) {
      out += css.slice(i)
      break
    }
    out += css.slice(i, idx)
    const open = css.indexOf('{', idx)
    if (open === -1) {
      out += css.slice(idx)
      break
    }
    let depth = 0
    let j = open
    for (; j < css.length; j++) {
      if (css[j] === '{') depth++
      else if (css[j] === '}') {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    out += css.slice(idx, j).replace(/[^\n]/g, ' ')
    i = j
  }
  return out
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

function extractCssRules(css) {
  const clean = stripCssComments(css)
  const rules = []
  let i = 0
  let buf = ''
  const stack = []
  while (i < clean.length) {
    const ch = clean[i]
    if (ch === '{') {
      const header = buf.trim()
      if (header.startsWith('@')) {
        stack.push({ type: 'at', header })
      } else {
        stack.push({ type: 'rule', header, startLine: clean.slice(0, i).split('\n').length })
      }
      buf = ''
      i++
      continue
    }
    if (ch === '}') {
      const top = stack.pop()
      if (top && top.type === 'rule') {
        rules.push({ selector: top.header, body: buf, line: top.startLine })
      }
      buf = ''
      i++
      continue
    }
    buf += ch
    i++
  }
  return rules
}

const errors = []
const warnings = []

// 1. Verificar sincronia entre design-system/tokens.json, CSS gerado e index.html
const { drifted } = await syncTokens({ checkOnly: true })
if (drifted.length > 0) {
  errors.push(
    `[tokens-sync] Arquivos fora de sincronia com design-system/tokens.json: ${drifted.join(', ')}`,
  )
}

// 2. Coletar catálogo oficial de tokens --af-* definidos nos arquivos gerados
const generatedTokensCss = await readFile(path.join(srcDir, 'tokens.generated.css'), 'utf8')
const generatedThemesCss = await readFile(path.join(srcDir, 'ui', 'themes.css'), 'utf8')
const definedTokens = new Set()
for (const text of [generatedTokensCss, generatedThemesCss]) {
  for (const m of text.matchAll(/(--af-[a-z0-9-]+)\s*:/g)) {
    definedTokens.add(m[1])
  }
}

const usedTokens = new Set()
const allFiles = await walk(srcDir)
const cssFiles = allFiles.filter((f) => f.endsWith('.css')).sort()
const codeFiles = allFiles.filter((f) => f.endsWith('.tsx') || f.endsWith('.ts')).sort()

// 3. Auditar TODOS os arquivos CSS em src/
for (const filePath of cssFiles) {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/')
  const raw = await readFile(filePath, 'utf8')

  // Rastrear uso de tokens --af-* em todos os arquivos (inclusive regras em themes.css)
  for (const m of raw.matchAll(/var\(\s*(--af-[a-z0-9-]+)/g)) {
    const token = m[1]
    usedTokens.add(token)
    if (!definedTokens.has(token)) {
      errors.push(`[unknown-token] ${rel}: token inexistente "${token}"`)
    }
  }

  if (JUSTIFIED_EXCEPTIONS.generatedFiles.has(rel)) continue

  const cleanForAudit = stripCssComments(stripMediaPrintBlocks(stripGeneratedBlocks(raw)))
  const lines = cleanForAudit.split(/\r?\n/)

  lines.forEach((line, idx) => {
    const lineNo = idx + 1
    const trimmed = line.trim()
    if (!trimmed) return

    // 3a. Cores fixas (hex, rgb, rgba, hsl, hsla)
    if (/#[0-9a-fA-F]{3,8}\b/.test(trimmed) || /\b(?:rgba?|hsla?)\s*\(/i.test(trimmed)) {
      errors.push(`[hardcoded-color] ${rel}:${lineNo}: ${trimmed}`)
    }

    // 3b. Named white/black em propriedades de cor
    if (
      /^(?:color|background|background-color|border(?:-[a-z]+)?|outline(?:-color)?|fill|stroke)\s*:/.test(
        trimmed,
      ) &&
      /\b(?:white|black)\b/i.test(trimmed)
    ) {
      errors.push(`[named-color] ${rel}:${lineNo}: ${trimmed}`)
    }

    // 3c. Redefinições locais conflitantes de variáveis com valores fixos
    if (
      /^--(?:readiness|sa|health|surface|border|text-muted)[a-z0-9-]*\s*:/.test(trimmed) &&
      !trimmed.includes('var(--af-')
    ) {
      errors.push(`[conflicting-local-var] ${rel}:${lineNo}: ${trimmed}`)
    }

    // 3d. Fontes legadas (Manrope, DM Sans, serifadas fora de sans-serif)
    if (/\b(?:Manrope|DM Sans|Georgia|Times New Roman)\b/i.test(trimmed)) {
      errors.push(`[legacy-font] ${rel}:${lineNo}: ${trimmed}`)
    }
  })

  // 3e. Regras estruturais: uso decorativo de --af-success & texto branco sobre --af-primary
  for (const rule of extractCssRules(cleanForAudit)) {
    if (
      rule.body.includes('--af-success') &&
      DECORATIVE_SUCCESS_SELECTORS.some((rx) => rx.test(rule.selector))
    ) {
      errors.push(
        `[decorative-success] ${rel}:${rule.line}: seletor decorativo "${rule.selector.replace(/\s+/g, ' ')}" não deve usar --af-success`,
      )
    }
    if (
      /background(?:-color)?\s*:\s*var\(--af-primary\)/.test(rule.body) &&
      /color\s*:\s*(?:#fff(?:fff)?\b|white\b)/i.test(rule.body)
    ) {
      errors.push(
        `[white-on-primary] ${rel}:${rule.line}: "${rule.selector.replace(/\s+/g, ' ')}" usa texto branco fixo sobre --af-primary`,
      )
    }
  }
}

// 4. Auditar arquivos TSX/TS (estilos inline, cores fixas, tokens inexistentes)
for (const filePath of codeFiles) {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/')
  const raw = await readFile(filePath, 'utf8')

  for (const m of raw.matchAll(/var\(\s*(--af-[a-z0-9-]+)/g)) {
    const token = m[1]
    usedTokens.add(token)
    if (!definedTokens.has(token)) {
      errors.push(`[unknown-token] ${rel}: token inexistente "${token}"`)
    }
  }

  if (JUSTIFIED_EXCEPTIONS.palettePreviewFiles.has(rel)) continue

  const lines = raw.split(/\r?\n/)
  const domainRule = JUSTIFIED_EXCEPTIONS.vehicleDomainColorFiles.get(rel)
  lines.forEach((line, idx) => {
    const trimmed = line.trim()
    const lineNo = idx + 1
    if (domainRule && domainRule.test(trimmed)) return

    if (
      (/style=\{\{/.test(trimmed) || /\bcolor\s*:|\bbackground\s*:/.test(trimmed)) &&
      (/#[0-9a-fA-F]{3,8}\b/.test(trimmed) || /\b(?:rgba?|hsla?)\s*\(/i.test(trimmed))
    ) {
      errors.push(`[inline-hardcoded-color] ${rel}:${lineNo}: ${trimmed.slice(0, 140)}`)
    }
    if (/\b(?:Manrope|DM Sans)\b/i.test(trimmed)) {
      errors.push(`[legacy-font] ${rel}:${lineNo}: ${trimmed.slice(0, 140)}`)
    }
  })
}

// 5. Auditar index.html (dependência externa de fontes)
const indexHtml = await readFile(path.join(rootDir, 'index.html'), 'utf8')
if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(indexHtml)) {
  errors.push(
    '[external-font] index.html não deve depender de Google Fonts externo; use @fontsource/inter local',
  )
}

// 6. Relatar tokens declarados sem utilização direta em src/ (informativo)
const unusedTokens = [...definedTokens].filter((t) => !usedTokens.has(t)).sort()
if (unusedTokens.length > 0) {
  warnings.push(
    `[unused-tokens] ${unusedTokens.length} token(s) definidos sem referência direta em src/: ${unusedTokens.join(', ')}`,
  )
}

console.log(
  `Auditoria de cores AutoFlow DS 1.1: ${cssFiles.length} CSS, ${codeFiles.length} TS/TSX, ${definedTokens.size} tokens --af-* analisados.`,
)
if (warnings.length > 0) {
  for (const w of warnings) console.log(`ℹ ${w}`)
}
if (errors.length > 0) {
  console.error(`\n✗ ${errors.length} violação(ões) encontrada(s):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(
  '✓ Auditoria automatizada de cores aprovada: zero cores fixas fora da lista de exceções justificadas, zero tokens inexistentes, zero uso decorativo de --af-success e zero fontes legadas.',
)
