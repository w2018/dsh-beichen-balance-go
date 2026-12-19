/**
 * 配置与查询（引擎侧）。
 *
 * 与 PC 版的差别：没有任何回环 HTTP 路由——插件跑在引擎进程里，直接 fetch 上游，
 * 凭证只落在本机数据目录（0600），视图里只出现打码值。
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export const DEFAULTS = Object.freeze({
  baseUrl: 'https://api.beichenapi.com',
  path: '/v1/usage',
  intervalSec: 120,
  lowBalance: 5,
  currencySymbol: '$',
  timeoutMs: 15000,
  stripStyle: 'simple',
})

export const CONFIG_FILE = 'beichen-balance.json'
export const SECRETS_FILE = 'beichen-balance.secrets.json'

export class QueryError extends Error {
  constructor(code, message, hint = '', status = 0) {
    super(message)
    this.name = 'QueryError'
    this.code = code
    this.hint = hint
    this.status = status
  }
}

export function dataDir() {
  const custom = typeof process.env.DSH_BEICHEN_DIR === 'string' ? process.env.DSH_BEICHEN_DIR.trim() : ''
  if (custom !== '') return custom
  return join(HERE, '..', 'data')
}

const clamp = (value, fallback, min, max) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

export function normalizeConfig(input = {}) {
  const baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() !== ''
    ? input.baseUrl.trim().replace(/\/+$/, '')
    : DEFAULTS.baseUrl
  let path = typeof input.path === 'string' && input.path.trim() !== '' ? input.path.trim() : DEFAULTS.path
  if (!path.startsWith('/')) path = `/${path}`
  return {
    baseUrl,
    path,
    intervalSec: clamp(input.intervalSec, DEFAULTS.intervalSec, 0, 86400),
    lowBalance: clamp(input.lowBalance, DEFAULTS.lowBalance, 0, 1e9),
    timeoutMs: clamp(input.timeoutMs, DEFAULTS.timeoutMs, 1000, 120000),
    currencySymbol: typeof input.currencySymbol === 'string' && input.currencySymbol !== ''
      ? input.currencySymbol
      : DEFAULTS.currencySymbol,
    stripStyle: input.stripStyle === 'full' ? 'full' : input.stripStyle === 'compact' ? 'compact' : 'simple',
  }
}

export function maskKey(key) {
  const text = String(key || '')
  if (text === '') return ''
  if (text.length <= 8) return `${text.slice(0, 2)}****`
  return `${text.slice(0, 4)}****${text.slice(-4)}`
}

async function readJson(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw new Error(`读取 ${path} 失败：${error.message}`)
  }
}

async function atomicWrite(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, path)
  try { await chmod(path, 0o600) } catch { /* 非 POSIX 文件系统忽略 */ }
}

export class ConfigStore {
  constructor(dir = dataDir()) {
    this.dir = dir
    this.configPath = join(dir, CONFIG_FILE)
    this.secretsPath = join(dir, SECRETS_FILE)
    this.config = normalizeConfig(DEFAULTS)
    this.apiKey = ''
    this.keyFromEnv = false
    this.loaded = false
    this.loading = null
    this.queue = Promise.resolve()
  }

  async load() {
    if (this.loaded) return this
    if (this.loading === null) {
      this.loading = (async () => {
        await mkdir(this.dir, { recursive: true })
        const [saved, secrets] = await Promise.all([readJson(this.configPath), readJson(this.secretsPath)])
        this.config = normalizeConfig({ ...DEFAULTS, ...saved })
        const env = typeof process.env.BEICHEN_API_KEY === 'string' ? process.env.BEICHEN_API_KEY.trim() : ''
        const savedKey = typeof secrets.apiKey === 'string' ? secrets.apiKey.trim() : null
        this.apiKey = savedKey !== null ? savedKey : env
        this.keyFromEnv = savedKey === null && env !== ''
        this.loaded = true
      })()
    }
    try { await this.loading } finally { this.loading = null }
    return this
  }

  full() {
    return { ...this.config, apiKey: this.apiKey }
  }

  /** apiKey 三态：不传 → 保持；传字符串（含空串）→ 覆盖。 */
  update(patch = {}) {
    const run = async () => {
      await this.load()
      const nextKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : this.apiKey
      const merged = normalizeConfig({ ...this.config, ...patch })
      this.config = merged
      this.apiKey = nextKey
      if (typeof patch.apiKey === 'string') this.keyFromEnv = false
      await atomicWrite(this.configPath, merged)
      await atomicWrite(this.secretsPath, { apiKey: nextKey })
      return this.full()
    }
    const chained = this.queue.then(run, run)
    this.queue = chained.then(() => undefined, () => undefined)
    return chained
  }

  paths() {
    return { config: this.configPath, secrets: this.secretsPath }
  }
}

// ------------------------------------------------------------- 查询与解析

const toNumber = (value) => {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const pick = (source, keys) => {
  if (!source || typeof source !== 'object') return undefined
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

export function snapshotFrom(json, config, latencyMs) {
  const usage = json.usage && typeof json.usage === 'object' ? json.usage : {}
  const today = usage.today && typeof usage.today === 'object' ? usage.today : {}
  const total = usage.total && typeof usage.total === 'object' ? usage.total : {}
  const data = json.data && typeof json.data === 'object' ? json.data : {}
  const rawDays = Array.isArray(json.daily_usage) ? json.daily_usage : []
  const days = rawDays.slice(-30).map((item) => ({
    date: typeof item?.date === 'string' ? item.date : '',
    cost: toNumber(item?.cost),
    actual: toNumber(item?.actual_cost),
    requests: toNumber(item?.requests),
    tokens: toNumber(pick(item, ['total_tokens', 'tokens'])),
  }))
  const lastDay = days.length ? days[days.length - 1] : {}

  const balance = toNumber(pick(json, ['balance', 'remaining'])) ?? toNumber(pick(data, ['balance', 'remaining']))
  const remaining = toNumber(pick(json, ['remaining', 'balance'])) ?? balance

  return {
    at: Date.now(),
    balance,
    remaining,
    todayActual: toNumber(pick(today, ['actual_cost', 'cost'])) ?? lastDay.actual ?? null,
    todayCost: toNumber(today.cost) ?? lastDay.cost ?? null,
    todayRequests: toNumber(pick(today, ['requests', 'total_requests'])) ?? lastDay.requests ?? null,
    todayTokens: toNumber(pick(today, ['total_tokens', 'tokens'])) ?? lastDay.tokens ?? null,
    totalActual: toNumber(pick(total, ['actual_cost', 'cost'])),
    rpm: toNumber(usage.rpm),
    tpm: toNumber(usage.tpm),
    planName: typeof json.planName === 'string' ? json.planName : '',
    unit: typeof json.unit === 'string' ? json.unit : 'USD',
    currencySymbol: config.currencySymbol,
    lowBalance: config.lowBalance,
    latencyMs,
    days,
  }
}

export async function runQuery(config) {
  if (config.apiKey === '') {
    throw new QueryError('config', '尚未填写 API Key', '在面板「设置」里填 Key，或复制 Key 后在输入框上方「+」里点「导入余额Key」。')
  }
  const base = String(config.baseUrl || '').replace(/\/+$/, '')
  const suffix = String(config.path || '/v1/usage')
  const url = `${base}${suffix.startsWith('/') ? suffix : `/${suffix}`}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  const started = Date.now()

  let response
  let text
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: 'application/json',
        'User-Agent': 'dsh-go-beichen-balance/0.1',
      },
      signal: controller.signal,
    })
    text = await response.text()
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new QueryError('timeout', `上游请求超时（${config.timeoutMs}ms）`, '网络慢或服务地址不对，可调大超时。')
    }
    throw new QueryError('network', `请求上游失败：${error?.message ?? String(error)}`, '检查手机网络与服务地址。')
  } finally {
    clearTimeout(timer)
  }
  const latencyMs = Date.now() - started

  let hint = ''
  try {
    const parsed = JSON.parse(text)
    hint = String(parsed.message ?? parsed.error ?? parsed.msg ?? '')
  } catch { /* 非 JSON 错误体，忽略 */ }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new QueryError('auth', `上游鉴权失败（HTTP ${response.status}）${hint ? `：${hint}` : ''}`, 'Key 可能不正确或已过期，重新导入一次。', response.status)
    }
    throw new QueryError('upstream', `上游返回 HTTP ${response.status}${hint ? `：${hint}` : ''}`, '', response.status)
  }

  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new QueryError('parse', '上游响应不是合法 JSON', text.slice(0, 120), response.status)
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new QueryError('parse', '上游响应格式异常：期望 JSON 对象', '', response.status)
  }
  return snapshotFrom(json, config, latencyMs)
}

export async function queryWith(config) {
  try {
    return { ok: true, snapshot: await runQuery(config) }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof QueryError
        ? { code: error.code, message: error.message, hint: error.hint, status: error.status }
        : { code: 'internal', message: error?.message ?? String(error), hint: '这是插件自身的问题，重启引擎再试。', status: 0 },
    }
  }
}
