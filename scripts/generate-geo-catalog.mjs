#!/usr/bin/env node
// Generates extension/geo-catalog.js from the official IBGE municipality catalog.
//
// Usage (offline, from a file previously downloaded from the official IBGE API):
//   curl -s -o municipios.json \
//     "https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado"
//   node scripts/generate-geo-catalog.mjs municipios.json
//
// The generated file only stores normalized municipality names grouped by UF. It is used by
// the content script as positive geographic evidence: a city-only Facebook suggestion is
// accepted only when the official catalog proves the name exists in exactly one UF and that
// UF is the vehicle's registered UF. Homonymous municipalities (e.g. Nova Veneza SC/GO,
// Palmas TO/PR) always require an explicit UF in the selected option.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const input = process.argv[2]
if (!input) {
  console.error('Uso: node scripts/generate-geo-catalog.mjs <municipios-ibge.json>')
  process.exit(1)
}

const normalize = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const raw = JSON.parse(readFileSync(input, 'utf8'))
if (!Array.isArray(raw) || raw.length < 5000) {
  console.error('Catálogo IBGE inválido ou incompleto.')
  process.exit(1)
}
const byState = {}
for (const item of raw) {
  const name = normalize(item['municipio-nome'] ?? item.nome)
  const uf = normalize(
    item['UF-sigla'] ?? item.microrregiao?.mesorregiao?.UF?.sigla ?? item.UF?.sigla,
  )
  if (!name || !/^[a-z]{2}$/.test(uf)) {
    console.error('Registro sem nome ou UF:', JSON.stringify(item).slice(0, 200))
    process.exit(1)
  }
  ;(byState[uf] ||= new Set()).add(name)
}
const states = Object.keys(byState).sort()
if (states.length !== 27) {
  console.error(`Esperadas 27 UFs, encontradas ${states.length}.`)
  process.exit(1)
}
const lines = states.map(
  (uf) => `      ${uf}: '${[...byState[uf]].sort().join('|').replace(/'/g, "\\'")}',`,
)
const output = `// GENERATED FILE — do not edit by hand.
// Source: IBGE API de localidades (municípios), ${raw.length} municípios.
// Regenerate with: node scripts/generate-geo-catalog.mjs <municipios-ibge.json>
;(function () {
  globalThis.AUTOFLOW_GEO_CATALOG = Object.freeze({
    source: 'ibge-localidades-municipios',
    municipalityCount: ${raw.length},
    byState: Object.freeze({
${lines.join('\n')}
    }),
  })
})()
`
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
writeFileSync(join(root, 'extension', 'geo-catalog.js'), output)
console.log(`extension/geo-catalog.js gerado: ${raw.length} municípios em ${states.length} UFs.`)
