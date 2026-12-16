import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const port = Number(process.env.AUTOFLOW_E2E_PORT || 3499)
const origin = `http://127.0.0.1:${port}`
const apiBase = `${origin}/api`

function requiredEnv(name) {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`Missing ${name}. Set isolated E2E credentials before running Playwright.`)
  }
  return value
}

const ADMIN_EMAIL = requiredEnv('AUTOFLOW_E2E_ADMIN_EMAIL')
const ADMIN_PASSWORD = requiredEnv('AUTOFLOW_E2E_ADMIN_PASSWORD')
const SELLER_EMAIL = requiredEnv('AUTOFLOW_E2E_SELLER_EMAIL')
const SELLER_PASSWORD = requiredEnv('AUTOFLOW_E2E_SELLER_PASSWORD')
const AUTH_SECRET = requiredEnv('AUTOFLOW_E2E_AUTH_SECRET')

const dataDir = await mkdtemp(join(tmpdir(), 'autoflow-e2e-'))
const child = spawn(process.execPath, ['server/server.ts'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    AUTOFLOW_CHANNEL_ORG_ID: '',
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    AUTH_SECRET,
    INITIAL_ADMIN_EMAIL: ADMIN_EMAIL,
    INITIAL_ADMIN_PASSWORD: ADMIN_PASSWORD,
    GOOGLE_CLIENT_ID: '',
    NODE_ENV: 'production',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let cleaned = false
async function shutdown(code = 0) {
  if (cleaned) return
  cleaned = true
  try {
    if (child.exitCode === null && !child.killed) {
      child.kill()
    }
  } catch {
    /* ignore */
  }
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  process.exit(code)
}

process.on('SIGINT', () => void shutdown(0))
process.on('SIGTERM', () => void shutdown(0))

child.stdout.on('data', (chunk) => process.stdout.write(chunk))
child.stderr.on('data', (chunk) => process.stderr.write(chunk))
child.on('exit', (code) => {
  if (!cleaned) void shutdown(code ?? 1)
})

async function waitForHealth() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${apiBase}/health`)
      if (res.ok) return
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('E2E server did not become healthy in time')
}

async function seedSyntheticData() {
  const loginRes = await fetch(`${apiBase}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  })
  if (!loginRes.ok) {
    throw new Error(`Admin login failed during E2E seed: ${loginRes.status}`)
  }
  const { token } = await loginRes.json()
  const api = async (path, options = {}) => {
    const res = await fetch(`${apiBase}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    })
    return res.json()
  }

  const seller = await api('/team/users', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Marina Costa',
      email: SELLER_EMAIL,
      password: SELLER_PASSWORD,
      role: 'seller',
    }),
  })
  const me = await api('/me')
  if (me?.user?.id) {
    await api('/social-accounts', {
      method: 'POST',
      body: JSON.stringify({
        userId: me.user.id,
        label: 'Facebook — Matriz',
        browserProfile: 'Profile 1',
      }),
    })
  }
  if (seller?.user?.id) {
    await api('/social-accounts', {
      method: 'POST',
      body: JSON.stringify({
        userId: seller.user.id,
        label: 'Facebook — Marina',
        browserProfile: 'Profile 2',
      }),
    })
  }

  const vehicles = [
    {
      year: 2024,
      make: 'Toyota',
      model: 'Corolla',
      stockCode: 'E2E-COROLLA',
      trim: 'XEi 2.0 Flex',
      vehicleType: 'Carro/picape',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      price: 138900,
      km: 18400,
      status: 'Pronto',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'Sedã',
      condition: 'Excelente',
      location: 'Criciúma - SC',
      description: 'Único dono, revisões em concessionária, garantia de fábrica.',
    },
    {
      year: 2023,
      make: 'Jeep',
      model: 'Compass',
      stockCode: 'E2E-COMPASS',
      trim: 'Longitude T270',
      vehicleType: 'Carro/picape',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      price: 149500,
      km: 27900,
      status: 'Pronto',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'SUV',
      condition: 'Excelente',
      location: 'Criciúma - SC',
      description: 'Teto solar panorâmico, multimídia 10 polegadas, manual e chave reserva.',
    },
    {
      year: 2022,
      make: 'Honda',
      model: 'HR-V',
      stockCode: 'E2E-HRV',
      trim: 'EXL 1.8',
      vehicleType: 'Carro/picape',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      price: 124900,
      km: 41200,
      status: 'Atenção',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'SUV',
      condition: 'Muito bom',
      location: 'Criciúma - SC',
      description: 'Bancos em couro, câmera de ré, pneus novos.',
    },
    {
      year: 2024,
      make: 'Volkswagen',
      model: 'T-Cross',
      stockCode: 'E2E-TCROSS',
      trim: 'Highline 250 TSI',
      vehicleType: 'Carro/picape',
      exteriorColor: 'Branco',
      interiorColor: 'Preto',
      price: 152000,
      km: 11200,
      status: 'Pronto',
      transmission: 'Automático',
      fuelType: 'Flex',
      bodyType: 'SUV',
      condition: 'Excelente',
      location: 'Criciúma - SC',
      description: 'Painel digital Active Info Display, pacote Tech & Beats.',
    },
  ]

  for (const vehicle of vehicles) {
    await api('/vehicles', { method: 'POST', body: JSON.stringify(vehicle) })
  }
}

await waitForHealth()
await seedSyntheticData()
console.log(`✓ AutoFlow E2E synthetic server ready on ${origin} (DATA_DIR=${dataDir})`)
