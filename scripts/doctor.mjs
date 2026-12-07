import { existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { verifyExtensionDistributionSync } from '../server/services/build-identity.ts'

const jsonMode = process.argv.includes('--json')
const port = Number(process.env.PORT || 3333)
const dataDir = resolve(process.env.DATA_DIR || './data')
const dbPath = join(dataDir, 'autoflow.db')
const secretOk = (process.env.AUTH_SECRET?.trim().length || 0) >= 32
const isValidPort = Number.isInteger(port) && port > 0 && port < 65536
const errors = []
const warnings = []
const report = {
  readOnly: true,
  sanitized: true,
  generatedAt: new Date().toISOString(),
  envPresent: existsSync(resolve('.env')),
  authSecretValidLength: secretOk,
  port: isValidPort ? port : null,
  database: {
    exists: existsSync(dbPath),
    schemaVersion: null,
    integrityOk: null,
    journalMode: null,
  },
  extension: { manifestPresent: false, identity: null, distributionSync: null },
  api: { reachable: false, ready: false, googleEnabled: null },
  warnings,
  errors,
}

const log = (msg) => {
  if (!jsonMode) console.log(msg)
}

log('AutoFlow — diagnóstico local consolidado (somente leitura, sem segredos)')
if (!report.envPresent) {
  errors.push('Arquivo .env não encontrado. Crie com: Copy-Item .env.example .env')
} else log('✓ Arquivo .env encontrado.')
if (!secretOk) {
  errors.push('AUTH_SECRET ausente ou com menos de 32 caracteres no ambiente carregado.')
} else log('✓ AUTH_SECRET presente e com comprimento válido.')
if (!isValidPort) {
  errors.push('PORT inválida: configure um número entre 1 e 65535.')
}
if (!report.database.exists) {
  if (
    !process.env.INITIAL_ADMIN_EMAIL?.trim() ||
    (process.env.INITIAL_ADMIN_PASSWORD?.length || 0) < 12
  )
    errors.push('Banco inicial inexistente e administrador inicial não configurado corretamente.')
  else log('✓ Dados do administrador inicial presentes (banco ainda não criado).')
} else {
  log('✓ Banco SQLite encontrado.')
  let roDb
  try {
    roDb = new DatabaseSync(dbPath, { readOnly: true })
    const schemaRow = roDb.prepare('SELECT MAX(version) v FROM schema_migrations').get()
    const checkRow = roDb.prepare('PRAGMA quick_check(1)').get()
    const walRow = roDb.prepare('PRAGMA journal_mode').get()
    report.database.schemaVersion = Number(schemaRow?.v || 0)
    report.database.integrityOk = String(checkRow?.quick_check || '').toLowerCase() === 'ok'
    report.database.journalMode = String(walRow?.journal_mode || 'unknown')
    if (!report.database.integrityOk) {
      errors.push('PRAGMA quick_check falhou no banco SQLite.')
    } else {
      log(
        `✓ SQLite íntegro (schema ${report.database.schemaVersion}, journal=${report.database.journalMode}).`,
      )
    }
  } catch (err) {
    warnings.push(
      `Não foi possível inspecionar SQLite em modo somente leitura: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    try {
      roDb?.close()
    } catch {
      /* ignore */
    }
  }
}

const distBuildManifest = resolve('dist/extension/build-manifest.json')
if (!existsSync(distBuildManifest)) {
  warnings.push(
    'Pacote dist/extension não compilado ou desatualizado. Execute: npm.cmd run build:extension',
  )
} else {
  report.extension.manifestPresent = true
  try {
    const manifest = JSON.parse(readFileSync(distBuildManifest, 'utf8'))
    report.extension.identity = {
      extensionVersion: manifest.extensionVersion || null,
      selectorConfigVersion: manifest.selectorConfigVersion || null,
      executionEngineVersion: manifest.executionEngineVersion || null,
      evidenceContractVersion: manifest.evidenceContractVersion || null,
      buildFingerprint: manifest.buildFingerprint || null,
      buildCommit: manifest.buildCommit || null,
    }
    log(
      `✓ Extensão compilada: v${manifest.extensionVersion || '?'} | seletores=${manifest.selectorConfigVersion || '?'} | motor=${manifest.executionEngineVersion || '?'} | contrato=${manifest.evidenceContractVersion || '?'} | fingerprint=${manifest.buildFingerprint || '?'}`,
    )
  } catch {
    warnings.push(
      'dist/extension/build-manifest.json ilegível. Execute: npm.cmd run build:extension',
    )
  }
}
try {
  const sync = verifyExtensionDistributionSync()
  report.extension.distributionSync = sync
  if (sync.checked && !sync.inSync) {
    warnings.push(
      `dist/extension fora de sincronia com extension/ (origem=${sync.sourceFingerprint}, dist=${sync.distFingerprint}). Execute: npm.cmd run build:extension`,
    )
  } else if (sync.checked && sync.inSync) {
    log(
      `✓ Origem extension/ e dist/extension sincronizadas (fingerprint=${sync.sourceFingerprint}).`,
    )
  }
} catch {
  /* ignore */
}

if (isValidPort) {
  try {
    const base = `http://127.0.0.1:${port}`
    const response = await fetch(`${base}/health/ready`, {
      signal: AbortSignal.timeout(3000),
    })
    report.api.reachable = true
    if (!response.ok) {
      errors.push(
        `API acessível, porém indisponível (HTTP ${response.status}). Confira o terminal do servidor.`,
      )
    } else {
      const health = await response.json()
      report.api.ready = health.status === 'ready'
      if (!report.api.ready) errors.push('A API respondeu, mas ainda não está pronta.')
      else log(`✓ API respondeu pronta em ${base}.`)
      try {
        const googleResponse = await fetch(`${base}/api/auth/google/config`, {
          signal: AbortSignal.timeout(3000),
        })
        const google = await googleResponse.json()
        if (!googleResponse.ok) errors.push('A consulta da configuração Google falhou.')
        else {
          report.api.googleEnabled = Boolean(google.enabled)
          if (!google.enabled)
            log('ℹ Login Google desativado: configure GOOGLE_CLIENT_ID no .env e reinicie a API.')
          else log('✓ Login Google habilitado na API (a conta ainda precisa ser vinculada).')
        }
      } catch {
        errors.push('Não foi possível consultar a configuração Google na API.')
      }
    }
  } catch {
    errors.push(
      `API local sem resposta na porta ${port}. Inicie npm.cmd run dev e confira erros no terminal [API].`,
    )
  }
}

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const warn of warnings) console.warn('⚠ ' + warn)
  for (const err of errors) console.error('✗ ' + err)
  if (errors.length) {
    console.log('Corrija os itens acima, salve .env e reinicie o servidor.')
  } else {
    console.log(
      'Diagnóstico local concluído. Para diagnóstico operacional completo e exportável (somente leitura), consulte GET /api/operations/diagnostics?download=1 autenticado como admin.',
    )
    console.log(
      'Dica PowerShell 5.1 (UTF-8): [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    )
  }
}
if (errors.length) process.exitCode = 1
