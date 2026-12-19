/**
 * 中转站余额（dsh-go 原生半区）。
 *
 * 与 PC 版相比：不再有网页客户端，也不再注册回环 HTTP 路由；条目在 App 里是
 * 输入框上方一行状态条，点开是原生面板（概览 / 设置）。所有网络请求由引擎发出。
 */
import { ConfigStore, maskKey, normalizeConfig, queryWith } from './store.js'
import { appendFileSync } from 'node:fs'

export const name = 'local-beichen-balance'

const store = new ConfigStore()
const cache = { snapshot: null, error: null, at: 0 }
let stripPaint = null
let inflight = null
let lastQueryAt = 0

// ------------------------------------------------------------------ 数字格式

function money(value, symbol) {
  if (value === undefined || value === null || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  const sign = n < 0 ? '-' : ''
  const size = Math.abs(n)
  const s = symbol || '$'
  if (size >= 1000) return `${sign}${s}${size.toFixed(0)}`
  if (size > 0 && size < 0.01) {
    const decimals = Math.min(6, Math.max(3, Math.ceil(-Math.log10(size)) + 1))
    return `${sign}${s}${String(Number(size.toFixed(decimals)))}`
  }
  return `${sign}${s}${size.toFixed(2)}`
}

function compactNumber(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  const a = Math.abs(n)
  if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n * 100) / 100)
}

function clockText(ms) {
  if (!ms) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const isZh = (locale) => !String(locale || '').startsWith('en')

// ---------------------------------------------------------------- 查询调度

function remember(result) {
  cache.at = Date.now()
  lastQueryAt = cache.at
  if (result.ok) {
    cache.snapshot = result.snapshot
    cache.error = null
  } else {
    cache.error = result.error
  }
  return result
}

async function ensureQuery(force = false) {
  await store.load()
  if (store.apiKey === '') {
    return { ok: false, error: { code: 'config', message: '尚未填写 API Key', hint: '在设置里填 Key，或用「+」里的「导入余额Key」。', status: 0 } }
  }
  const fresh = cache.at > 0 && Date.now() - lastQueryAt < 20000
  if (!force && fresh) {
    return cache.snapshot ? { ok: true, snapshot: cache.snapshot } : { ok: false, error: cache.error }
  }
  if (inflight) return inflight
  inflight = queryWith(store.full())
    .then((r) => { remember(r); return r })
    .finally(() => { inflight = null })
  return inflight
}

// -------------------------------------------------------------- 状态条文案

function tokenShort(n, digits = 1) {
  const a = Math.abs(n)
  if (a >= 1e9) return `${(n / 1e9).toFixed(digits)}B`
  if (a >= 1e6) return `${(n / 1e6).toFixed(digits)}M`
  if (a >= 1e3) return `${(n / 1e3).toFixed(digits)}K`
  return String(Math.round(n * 100) / 100)
}

/** 紧凑版：24 字以内塞下四项（App 端状态条按宽度截断，默认用它）。 */
function compactStrip(zh, s) {
  const sym = s.currencySymbol || '$'
  const bal = money(s.balance ?? s.remaining, sym)
  const today = money(s.todayActual, sym)
  const todayNoSym = today.startsWith(sym) ? today.slice(sym.length) : today
  const req = s.todayRequests != null ? String(s.todayRequests) : '—'
  const tok = s.todayTokens != null ? tokenShort(s.todayTokens) : '—'
  const reqC = s.todayRequests != null ? tokenShort(s.todayRequests) : '—'
  const req0 = s.todayRequests != null ? tokenShort(s.todayRequests, 0) : '—'
  const tok0 = s.todayTokens != null ? tokenShort(s.todayTokens, 0) : '—'
  const make = (b, t, r, k) => zh ? `余${b} 今${t} 请${r} 词${k}` : `B${b} T${t} R${r} K${k}`
  const intMoney = (v) => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
    return `${sym}${Math.round(Math.abs(Number(v)))}`
  }
  const intPlain = (v) => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
    return String(Math.round(Number(v)))
  }
  const candidates = [
    make(bal, todayNoSym, req, tok),
    make(bal, todayNoSym, reqC, tok),
    make(intMoney(s.balance ?? s.remaining), todayNoSym, reqC, tok),
    make(intMoney(s.balance ?? s.remaining), intPlain(s.todayActual), req0, tok0),
  ]
  for (const text of candidates) if (text.length <= 24) return text
  return `${candidates[candidates.length - 1].slice(0, 23)}…`
}

/** 完整版：保留标签与分隔；App 端状态条宽度不够时会截断。 */
export function formatStrip(zh, s, hasKey, hasError, style = 'simple') {
  if (!hasKey) return { text: zh ? '未配置 Key · 点此设置' : 'No key · tap to set', tone: 'warn' }
  if (hasError) return { text: zh ? '查询失败 · 点此查看' : 'Query failed · tap', tone: 'bad' }
  if (!s) return { text: zh ? '正在查询余额…' : 'Loading balance…', tone: 'info' }
  const bal = money(s.balance ?? s.remaining, s.currencySymbol)
  const today = money(s.todayActual, s.currencySymbol)
  const low = Number.isFinite(s.balance) && Number.isFinite(s.lowBalance) && s.balance < s.lowBalance
  const tone = low ? 'warn' : 'info'
  if (style === 'simple') {
    const text = zh ? `余额 ${bal} · 今日 ${today}` : `Bal ${bal} · Today ${today}`
    return { text, tone }
  }
  if (style !== 'full') return { text: compactStrip(zh, s), tone }
  const req = s.todayRequests != null ? String(s.todayRequests) : '—'
  const tok = s.todayTokens != null ? compactNumber(s.todayTokens) : '—'
  const text = zh
    ? `余额 ${bal} · 今日 ${today} · 请求 ${req} · 词元 ${tok}`
    : `Bal ${bal} · Today ${today} · Req ${req} · Tok ${tok}`
  return { text, tone }
}

function stripState(locale) {
  return formatStrip(isZh(locale), cache.snapshot, store.apiKey !== '', cache.error !== null, store.config.stripStyle)
}

// ---------------------------------------------------------------- 面板数据

function chartWindow(snapshot) {
  const map = new Map()
  for (const day of snapshot?.days ?? []) if (day.date) map.set(day.date, day)
  const categories = []
  const values = []
  const now = new Date()
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const row = map.get(key)
    categories.push(key.slice(5))
    values.push(row ? Number(row.actual ?? row.cost ?? 0) || 0 : 0)
  }
  return { dates: categories, series: [{ name: '实际扣费', values }], sum: values.reduce((a, b) => a + b, 0) }
}

function balanceData(locale) {
  const zh = isZh(locale)
  const s = cache.snapshot
  const err = cache.error
  const cfg = store.config
  const key = store.apiKey

  let banner
  let bannerTone = 'info'
  if (key === '') {
    banner = zh
      ? '还没配置 Key：在「设置」里手动填，或复制 Key 后用输入框上方「+」里的「导入余额Key」。'
      : 'No API key yet: fill it in Settings, or copy it and use “Import key” in the + menu.'
    bannerTone = 'warn'
  } else if (err) {
    banner = `${err.message}${err.hint ? ` —— ${err.hint}` : ''}`
    bannerTone = 'bad'
  } else if (!s) {
    banner = zh ? '正在查询上游…' : 'Querying upstream…'
  } else {
    banner = zh ? `已连接 ${cfg.baseUrl}` : `Connected to ${cfg.baseUrl}`
  }

  const balNumber = s?.balance ?? s?.remaining
  const low = Number.isFinite(balNumber) && Number.isFinite(s?.lowBalance) && balNumber < s.lowBalance
  const interval = Number(cfg.intervalSec) || 0
  const chart = chartWindow(s)

  const items = [
    ['请求（今日）', s?.todayRequests != null ? String(s.todayRequests) : '—'],
    ['词元（今日）', s?.todayTokens != null ? compactNumber(s.todayTokens) : '—'],
    ['RPM / TPM', `${s?.rpm != null ? compactNumber(s.rpm) : '—'} / ${s?.tpm != null ? compactNumber(s.tpm) : '—'}`],
    ['累计实际扣费', money(s?.totalActual, cfg.currencySymbol)],
    ['接口耗时', s?.latencyMs != null ? `${s.latencyMs} ms` : '—'],
    ['方案', s?.planName ? s.planName : '—'],
    ['更新时间', s ? clockText(cache.at) : '—'],
  ]

  return {
    banner: String(banner).slice(0, 200),
    bannerTone,
    balanceText: money(balNumber, cfg.currencySymbol),
    balanceTone: balNumber == null ? 'info' : (low ? 'bad' : 'good'),
    balanceCaption: `${zh ? '低余额阈值' : 'Low threshold'} ${money(cfg.lowBalance, cfg.currencySymbol)}`,
    todayText: money(s?.todayActual, cfg.currencySymbol),
    todayCaption: s?.todayRequests != null
      ? `${zh ? '请求' : 'req'} ${s.todayRequests}`
      : (zh ? '今日暂无记录' : 'No usage today'),
    items,
    chart: { dates: chart.dates, series: chart.series },
    footer: [
      interval > 0 ? (zh ? `每 ${interval} 秒自动刷新` : `Auto refresh ${interval}s`) : (zh ? '仅手动刷新' : 'Manual refresh only'),
      s ? (zh ? `来自 ${cfg.path}` : `from ${cfg.path}`) : '',
    ].filter(Boolean).join(' · '),
  }
}

function settingsData(probe) {
  const full = store.full()
  const hasKey = full.apiKey !== ''
  return {
    form: {
      baseUrl: full.baseUrl,
      path: full.path,
      apiKey: '',
      intervalSec: full.intervalSec,
      lowBalance: full.lowBalance,
      currencySymbol: full.currencySymbol,
      timeoutMs: full.timeoutMs,
      stripStyle: full.stripStyle,
    },
    keyItems: [
      ['当前 Key', hasKey ? maskKey(full.apiKey) : '未保存'],
      ['来源', hasKey ? (store.keyFromEnv ? '环境变量 BEICHEN_API_KEY' : '本机凭证文件（0600）') : '—'],
    ],
    probe: probe?.text ?? '',
    probeTone: probe?.tone ?? 'info',
    tips: `数据目录：${store.paths().config}`,
  }
}

function probeOf(result, zh) {
  if (result?.ok) {
    const s = result.snapshot
    return {
      tone: 'good',
      text: `${zh ? '连接成功' : 'Connected'} · ${zh ? '余额' : 'balance'} ${money(s.balance ?? s.remaining, s.currencySymbol)} · `
        + `${zh ? '今日' : 'today'} ${money(s.todayActual, s.currencySymbol)} · ${s.latencyMs} ms`,
    }
  }
  const e = result?.error ?? { message: '未知错误', hint: '' }
  return { tone: 'bad', text: `${e.message}${e.hint ? ` —— ${e.hint}` : ''}`.slice(0, 200) }
}

/**
 * 表单提交值：不同 App 版本把字段放在不同层（data 原样 / form / values /
 * {bind,value} 列表 / 扁平 "form.apiKey"），这里统一摊平成 { apiKey: '…' }。
 * 摊平不到就退回上一次推下去的表单值。
 */
let lastForm = null
let draft = {}

function flattenValues(input) {
  const out = {}
  const visit = (node, depth) => {
    if (node === null || node === undefined || depth > 8) return
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return }
    if (typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      if (value === null || value === undefined) continue
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        out[key] = value
        const dot = key.lastIndexOf('.')
        if (dot >= 0 && dot < key.length - 1) out[key.slice(dot + 1)] = value
      } else if (Array.isArray(value)) {
        visit(value, depth + 1)
      } else if (typeof value === 'object') {
        if (typeof value.bind === 'string' && value.value !== undefined) out[value.bind.split('.').pop()] = value.value
        for (const k of ['path', 'field', 'id']) {
          if (typeof value[k] === 'string' && value.value !== undefined) {
            out[value[k].split('.').pop()] = value.value
          }
        }
        if (typeof value.name === 'string' && value.value !== undefined) out[value.name] = value.value
        if (typeof value.key === 'string' && value.value !== undefined) out[value.key] = value.value
        visit(value, depth + 1)
      }
    }
  }
  visit(input, 0)
  return out
}

function formOf(event) {
  const flat = flattenValues(event?.value ?? {})
  return { ...(lastForm ?? {}), ...draft, ...flat }
}

/** 输入框 onChange：把用户敲的值记进草稿，提交时 event.value 缺字段也能兜底。 */
function pickScalar(event, field) {
  const raw = event?.value
  if (typeof raw === 'string' || typeof raw === 'number') return String(raw)
  if (raw && typeof raw === 'object') {
    const flat = flattenValues(raw)
    const v = flat.value ?? flat[field] ?? flat[`form.${field}`]
      ?? (Object.keys(flat).length === 1 ? Object.values(flat)[0] : undefined)
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v)
  }
  return undefined
}

const capture = (field) => (scope, event) => {
  const v = pickScalar(event, field)
  if (v !== undefined) draft = { ...draft, [field]: v }
}

/** 只记形状（字段名与长度），不落任何密钥明文。 */
function shape(v, depth = 0) {
  if (depth > 4) return '…'
  if (typeof v === 'string') return `str(${v.length})`
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v)
  if (Array.isArray(v)) return v.slice(0, 6).map((x) => shape(x, depth + 1))
  if (typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).slice(0, 24).map(([k, x]) => [k, shape(x, depth + 1)]))
  }
  return typeof v
}

function noteShape(tag, value) {
  try {
    appendFileSync('/tmp/beichen-save.log', `${new Date().toISOString()} ${tag} ${JSON.stringify(shape(value))}\n`)
  } catch { /* 诊断日志失败不影响功能 */ }
}

// ---------------------------------------------------------------- 视图

function balanceView() {
  return {
    v: 2,
    type: 'stack',
    title: '中转站余额',
    children: [
      { type: 'callout', text: { $: 'data.banner' }, tone: { $: 'data.bannerTone' } },
      {
        type: 'metric',
        label: '余额',
        value: { $: 'data.balanceText' },
        tone: { $: 'data.balanceTone' },
        caption: { $: 'data.balanceCaption' },
      },
      { type: 'metric', label: '今日实际扣费', value: { $: 'data.todayText' }, caption: { $: 'data.todayCaption' } },
      { type: 'keyValue', items: { $: 'data.items' } },
      {
        type: 'chart',
        kind: 'bar',
        categories: { $: 'data.chart.dates' },
        series: { $: 'data.chart.series' },
        unit: 'USD',
        caption: '近 14 天实际扣费（当天无记录记 0）',
      },
      {
        type: 'actions',
        items: [
          { label: '刷新', action: 'refresh', icon: 'refresh', style: 'primary' },
          { label: '设置', action: 'settings', icon: 'settings' },
        ],
      },
      { type: 'text', text: { $: 'data.footer' }, tone: 'muted' },
    ],
  }
}

function settingsView() {
  return {
    v: 2,
    type: 'stack',
    title: '余额设置',
    children: [
      { type: 'text', text: '凭证只存本机数据目录（0600），不进对话、不进网页。', tone: 'muted' },
      { type: 'keyValue', items: { $: 'data.keyItems' } },
      {
        type: 'form',
        submit: 'save',
        submitLabel: '保存并查询',
        children: [
          { type: 'textField', label: '服务地址', bind: 'data.form.baseUrl', placeholder: 'https://api.beichenapi.com', onChange: 'chgBaseUrl' },
          { type: 'textField', label: '用量路径', bind: 'data.form.path', placeholder: '/v1/usage', onChange: 'chgPath' },
          { type: 'textField', label: 'API Key（留空保持原值）', bind: 'data.form.apiKey', placeholder: 'sk-…', onChange: 'chgApiKey' },
          { type: 'number', label: '刷新间隔（秒，0=手动）', bind: 'data.form.intervalSec', min: 0, max: 86400, onChange: 'chgIntervalSec' },
          { type: 'number', label: '低余额阈值', bind: 'data.form.lowBalance', min: 0, max: 1000000, onChange: 'chgLowBalance' },
          { type: 'textField', label: '货币符号', bind: 'data.form.currencySymbol', maxLength: 4, onChange: 'chgCurrencySymbol' },
          { type: 'number', label: '超时（毫秒）', bind: 'data.form.timeoutMs', min: 1000, max: 120000, onChange: 'chgTimeoutMs' },
          {
            type: 'select',
            label: '状态条样式',
            bind: 'data.form.stripStyle',
            onChange: 'chgStripStyle',
            options: [
              { label: '简洁（余额 + 今日）', value: 'simple' },
              { label: '紧凑（一行四项）', value: 'compact' },
              { label: '完整（可能被截断）', value: 'full' },
            ],
          },
        ],
      },
      { type: 'callout', text: { $: 'data.probe' }, tone: { $: 'data.probeTone' } },
      {
        type: 'actions',
        items: [
          { label: '测试连接', action: 'test', icon: 'check', style: 'primary' },
          { label: '清除 Key', action: 'clearKey', icon: 'delete' },
          { label: '看余额', action: 'back', icon: 'coin' },
        ],
      },
      { type: 'text', text: { $: 'data.tips' }, tone: 'muted' },
    ],
  }
}

// ---------------------------------------------------------------- 插件挂载

export function apply(ctx) {
  // 尽早把配置读进内存，面板数据函数才能同步 emit。
  const ready = store.load().catch(() => {})
  void ready.then(() => stripPaint?.())

  ctx.inject(['dshGo'], (ctx) => {
    // 状态条：一行余额 + 今日扣费，点开余额面板
    ctx.dshGo.strip('bal', (scope, emit, caps) => {
      const locale = caps?.locale ?? 'zh'
      let stopped = false
      let timer = null
      const paint = () => {
        if (stopped) return
        try { emit(stripState(locale)) } catch { /* 连接已断 */ }
      }
      stripPaint = paint
      paint()

      const tick = async () => {
        if (stopped) return
        try { await ensureQuery() } catch { /* 错误已进 cache */ }
        paint()
        const sec = Number(store.config.intervalSec) || 0
        if (sec > 0 && !stopped) timer = setTimeout(tick, Math.max(30, sec) * 1000)
      }
      void tick()

      return () => {
        stopped = true
        if (timer) clearTimeout(timer)
        if (stripPaint === paint) stripPaint = null
      }
    })

    // 概览面板
    ctx.dshGo.panel('balance', {
      view: () => balanceView(),
      data: (scope, emit, caps) => {
        const locale = caps?.locale ?? 'zh'
        let stopped = false
        const paint = () => {
          if (stopped) return
          try { emit(balanceData(locale)) } catch { /* 连接已断 */ }
        }
        paint()
        void ensureQuery().then(paint).catch(() => {})
        return () => { stopped = true }
      },
      actions: {
        refresh: (scope, event) => {
          const zh = isZh(event?.locale)
          return {
            pending: { label: zh ? '正在刷新' : 'Refreshing', timeoutMs: 25000 },
            result: async () => {
              const r = await ensureQuery(true)
              stripPaint?.()
              return {
                toast: r.ok ? (zh ? '已刷新' : 'Refreshed') : String(r.error?.message ?? (zh ? '查询失败' : 'Failed')).slice(0, 40),
                patch: balanceData(zh ? 'zh' : 'en'),
              }
            },
          }
        },
        settings: () => ({ open: 'panel:settings' }),
      },
    })

    // 设置面板
    ctx.dshGo.panel('settings', {
      view: () => settingsView(),
      data: (scope, emit, caps) => {
        const locale = caps?.locale ?? 'zh'
        let stopped = false
        const idle = { tone: 'info', text: isZh(locale) ? '尚未测试连接' : 'Not tested yet' }
        const paint = () => {
          if (stopped) return
          const data = settingsData(idle)
          lastForm = { ...data.form }
          try { emit(data) } catch { /* 连接已断 */ }
        }
        if (store.loaded) paint()
        else void ready.then(paint).catch(() => {})
        return () => { stopped = true }
      },
      actions: {
        chgBaseUrl: capture('baseUrl'),
        chgPath: capture('path'),
        chgApiKey: capture('apiKey'),
        chgIntervalSec: capture('intervalSec'),
        chgLowBalance: capture('lowBalance'),
        chgCurrencySymbol: capture('currencySymbol'),
        chgTimeoutMs: capture('timeoutMs'),
        chgStripStyle: capture('stripStyle'),
        save: (scope, event) => {
          const zh = isZh(event?.locale)
          noteShape('save', event?.value)
          const form = formOf(event)
          return {
            pending: { label: zh ? '保存并查询…' : 'Saving…', timeoutMs: 30000 },
            result: async () => {
              const patch = normalizeConfig({ ...store.config, ...pickConfig(form) })
              const key = typeof form.apiKey === 'string' ? form.apiKey.trim() : ''
              const next = { ...patch }
              if (key !== '') next.apiKey = key
              await store.update(next)
              draft = {}
              noteShape('saved-key', { hasKey: store.apiKey !== '' })
              const r = await ensureQuery(true)
              stripPaint?.()
              const missing = store.apiKey === ''
              return {
                toast: missing
                  ? (zh ? '未收到 Key，请用「+」导入' : 'No key received, use Import')
                  : (r.ok ? (zh ? '已保存' : 'Saved') : (zh ? '已保存，查询失败' : 'Saved, query failed')),
                patch: { ...settingsData(probeOf(r, zh)), form: { ...settingsData(null).form } },
              }
            },
          }
        },
        test: (scope, event) => {
          const zh = isZh(event?.locale)
          noteShape('test', event?.value)
          const form = formOf(event)
          return {
            pending: { label: zh ? '正在测试' : 'Testing', timeoutMs: 25000 },
            result: async () => {
              const candidate = normalizeConfig({ ...store.config, ...pickConfig(form) })
              const key = typeof form.apiKey === 'string' ? form.apiKey.trim() : ''
              const probe = probeOf(await queryWith({ ...candidate, apiKey: key !== '' ? key : store.apiKey }), zh)
              return { patch: { probe: probe.text, probeTone: probe.tone }, toast: probe.tone === 'good' ? (zh ? '连接成功' : 'OK') : (zh ? '连接失败' : 'Failed') }
            },
          }
        },
        clearKey: (scope, event) => {
          const zh = isZh(event?.locale)
          return {
            pending: { label: zh ? '正在清除' : 'Clearing', timeoutMs: 15000 },
            result: async () => {
              await store.update({ apiKey: '' })
              draft = {}
              cache.snapshot = null
              cache.error = null
              cache.at = 0
              lastQueryAt = 0
              stripPaint?.()
              return { toast: zh ? '已清除 Key' : 'Key cleared', patch: { ...settingsData({ tone: 'info', text: zh ? '尚未测试连接' : 'Not tested yet' }), form: { ...settingsData(null).form } } }
            },
          }
        },
        back: () => ({ open: 'panel:balance' }),
      },
    })

    // 「+」里的导入：读剪贴板，本地校验后保存
    ctx.dshGo.on('importKey', (scope, event) => {
      const zh = isZh(event?.locale)
      const raw = String(scope?.clipboard ?? '').trim()
      noteShape('importKey', { event: event?.value, clipboard: raw })
      if (raw === '') return { toast: zh ? '剪贴板里没有文字' : 'Clipboard is empty' }
      const token = raw.split(/\s+/).find((t) => /^sk-[A-Za-z0-9._-]{8,}$/.test(t))
        ?? (/^\S{16,200}$/.test(raw) ? raw : '')
      if (token === '') return { toast: zh ? '剪贴板里不像 API Key' : 'No key found in clipboard' }
      return {
        pending: { label: zh ? '校验 Key 中' : 'Checking key', timeoutMs: 25000 },
        result: async () => {
          await store.load()
          const r = await queryWith({ ...store.full(), apiKey: token })
          if (!r.ok) return { toast: String(r.error?.message ?? (zh ? 'Key 不可用' : 'Key rejected')).slice(0, 40) }
          await store.update({ apiKey: token })
          remember(r)
          stripPaint?.()
          return { toast: zh ? '已导入并生效' : 'Key imported' }
        },
      }
    })
  })
}

function pickConfig(form) {
  const out = {}
  for (const key of ['baseUrl', 'path', 'intervalSec', 'lowBalance', 'currencySymbol', 'timeoutMs', 'stripStyle']) {
    if (form[key] !== undefined && form[key] !== null && form[key] !== '') out[key] = form[key]
  }
  return out
}
