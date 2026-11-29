import type {
  McpFieldInputType,
  McpItemStatus,
  McpModeConfig,
  McpModeField,
  McpModeRuntimeType,
  McpRiskLevel,
  McpRuntimeType,
  McpSourceType,
  McpThresholdLevel,
  McpToolSpec
} from '@/api/admin/donebot-mcp-market'

export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 // 2 MB

export function utf8ByteLength(text: string): number {
  if (!text) return 0
  return new TextEncoder().encode(text).length
}

export function formatBytes(bytes: number): string {
  const n = Number(bytes || 0)
  if (n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export function shortSha(sha?: string): string {
  const clean = (sha || '').trim()
  return clean ? clean.slice(0, 8) : '—'
}

export function formatProbeRate(ok: number, fail: number, fallbackRate?: number): string {
  const total = Number(ok || 0) + Number(fail || 0)
  if (total > 0) {
    return `${((Number(ok || 0) / total) * 100).toFixed(1)}%`
  }
  if (typeof fallbackRate === 'number' && Number.isFinite(fallbackRate) && fallbackRate > 0) {
    const pct = fallbackRate <= 1 ? fallbackRate * 100 : fallbackRate
    return `${pct.toFixed(1)}%`
  }
  return '—'
}

export function bumpPatchVersion(version: string): string {
  const clean = (version || '').trim().replace(/^v/i, '')
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(.*)$/)
  if (match) {
    return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
  }
  const two = clean.match(/^(\d+)\.(\d+)$/)
  if (two) {
    return `${two[1]}.${two[2]}.1`
  }
  return clean ? `${clean}.1` : '1.0.1'
}

export function sourceLabel(source: McpSourceType | string): string {
  return source === 'official' ? '平台官方' : source === 'donebot' ? 'DoneBot 精选' : source
}

export function sourceBadge(source: McpSourceType | string): string {
  if (source === 'official') {
    return 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300'
  }
  return 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'
}

export function thresholdShortLabel(level: McpThresholdLevel | string): string {
  const map: Record<string, string> = {
    L1_FREE: 'L1 个人免费',
    L2_OAUTH: 'L2 扫码授权',
    L3_BUSINESS: 'L3 企业商家'
  }
  return map[level] || level
}

export function defaultThresholdCopy(level: McpThresholdLevel): string {
  const map: Record<McpThresholdLevel, string> = {
    L1_FREE: '个人免费 · 3 分钟拿 Key',
    L2_OAUTH: '扫码授权 · 需建自建应用或官方链接',
    L3_BUSINESS: '企业商家 · 需开放平台凭证'
  }
  return map[level]
}

export function thresholdBadge(level: McpThresholdLevel | string): string {
  if (level === 'L1_FREE') {
    return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  }
  if (level === 'L2_OAUTH') {
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  }
  return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
}

export function runtimeLabel(runtime: McpRuntimeType | McpModeRuntimeType | string): string {
  const map: Record<string, string> = {
    remote_http: '远程 HTTP',
    managed_bundle: '托管脚本包',
    dual: '双模式'
  }
  return map[runtime] || runtime
}

export function runtimeBadge(runtime: McpRuntimeType | McpModeRuntimeType | string): string {
  if (runtime === 'remote_http') {
    return 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/30 dark:text-cyan-300'
  }
  if (runtime === 'managed_bundle') {
    return 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300'
  }
  return 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/30 dark:text-fuchsia-300'
}

export function statusLabel(status: McpItemStatus | string): string {
  const map: Record<string, string> = {
    published: '已发布',
    draft: '草稿',
    disabled: '已停用'
  }
  return map[status] || status
}

export function statusBadge(status: McpItemStatus | string): string {
  if (status === 'published') {
    return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  }
  if (status === 'draft') {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
  }
  return 'bg-gray-100 text-gray-600 dark:bg-dark-700 dark:text-gray-300'
}

export function riskLabel(risk: McpRiskLevel | string): string {
  const map: Record<string, string> = {
    L0_READ: 'L0 只读',
    L1_WRITE: 'L1 写入',
    L2_FUNDS: 'L2 资金高危'
  }
  return map[risk] || risk
}

export function riskBadge(risk: McpRiskLevel | string): string {
  if (risk === 'L0_READ') {
    return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
  }
  if (risk === 'L1_WRITE') {
    return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
  }
  return 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
}

const VALID_INPUT_TYPES: McpFieldInputType[] = ['text', 'password', 'url']
const VALID_RISK_LEVELS: McpRiskLevel[] = ['L0_READ', 'L1_WRITE', 'L2_FUNDS']
const MODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
const FIELD_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function validateModesConfig(
  raw: unknown
): { ok: true; value: McpModeConfig[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'modes 必须是数组（JSON Array）' }
  }
  const seenModeIds = new Set<string>()
  const normalized: McpModeConfig[] = []

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `第 ${i + 1} 个 mode 必须是对象` }
    }
    const m = item as Record<string, unknown>
    const id = typeof m.id === 'string' ? m.id.trim().toLowerCase() : ''
    const label = typeof m.label === 'string' ? m.label.trim() : ''
    const runtimeType = m.runtime_type
    if (!id) return { ok: false, error: `第 ${i + 1} 个 mode 缺少 id` }
    if (!MODE_ID_PATTERN.test(id)) {
      return { ok: false, error: `mode id「${id}」仅支持小写字母、数字、短横线或下划线` }
    }
    if (seenModeIds.has(id)) return { ok: false, error: `mode id 重复：${id}` }
    seenModeIds.add(id)
    if (!label) return { ok: false, error: `mode「${id}」缺少 label（展示名称）` }
    if (runtimeType !== 'remote_http' && runtimeType !== 'managed_bundle') {
      return {
        ok: false,
        error: `mode「${id}」的 runtime_type 必须为 remote_http 或 managed_bundle`
      }
    }

    let remoteConfig: McpModeConfig['remote_config']
    if (runtimeType === 'remote_http') {
      if (!m.remote_config || typeof m.remote_config !== 'object' || Array.isArray(m.remote_config)) {
        return { ok: false, error: `远程模式「${id}」必须配置 remote_config` }
      }
      const rc = m.remote_config as Record<string, unknown>
      const transport = rc.transport === 'sse' ? 'sse' : rc.transport === 'http' ? 'http' : ''
      const urlTemplate = typeof rc.url_template === 'string' ? rc.url_template.trim() : ''
      if (!transport) {
        return { ok: false, error: `远程模式「${id}」的 remote_config.transport 必须为 http 或 sse` }
      }
      if (!urlTemplate) {
        return { ok: false, error: `远程模式「${id}」缺少 remote_config.url_template` }
      }
      const headers: Record<string, string> = {}
      if (rc.headers_template !== undefined && rc.headers_template !== null) {
        if (typeof rc.headers_template !== 'object' || Array.isArray(rc.headers_template)) {
          return { ok: false, error: `远程模式「${id}」的 headers_template 必须是键值对对象` }
        }
        for (const [k, v] of Object.entries(rc.headers_template as Record<string, unknown>)) {
          const hk = k.trim()
          if (hk) headers[hk] = String(v ?? '')
        }
      }
      remoteConfig = {
        transport,
        url_template: urlTemplate,
        ...(Object.keys(headers).length ? { headers_template: headers } : {})
      }
    }

    const rawFields = m.fields ?? []
    if (!Array.isArray(rawFields)) {
      return { ok: false, error: `mode「${id}」的 fields 必须是数组` }
    }
    const seenFieldKeys = new Set<string>()
    const fields: McpModeField[] = []
    for (let j = 0; j < rawFields.length; j++) {
      const fItem = rawFields[j]
      if (!fItem || typeof fItem !== 'object' || Array.isArray(fItem)) {
        return { ok: false, error: `mode「${id}」第 ${j + 1} 个字段必须是对象` }
      }
      const f = fItem as Record<string, unknown>
      const key = typeof f.key === 'string' ? f.key.trim() : ''
      const fLabel = typeof f.label === 'string' ? f.label.trim() : ''
      if (!key) return { ok: false, error: `mode「${id}」第 ${j + 1} 个字段缺少 key` }
      if (!FIELD_KEY_PATTERN.test(key)) {
        return { ok: false, error: `mode「${id}」字段 key「${key}」须为合法环境变量名（字母/下划线开头）` }
      }
      if (seenFieldKeys.has(key)) return { ok: false, error: `mode「${id}」字段 key 重复：${key}` }
      seenFieldKeys.add(key)
      if (!fLabel) return { ok: false, error: `mode「${id}」字段「${key}」缺少 label` }
      const rawInputType = typeof f.input_type === 'string' ? f.input_type.trim() : ''
      if (rawInputType && !VALID_INPUT_TYPES.includes(rawInputType as McpFieldInputType)) {
        return {
          ok: false,
          error: `mode「${id}」字段「${key}」的 input_type 必须为 text / password / url`
        }
      }
      const field: McpModeField = {
        key,
        label: fLabel,
        required: Boolean(f.required),
        secret: Boolean(f.secret)
      }
      if (typeof f.placeholder === 'string' && f.placeholder.trim()) field.placeholder = f.placeholder.trim()
      if (typeof f.help_text === 'string' && f.help_text.trim()) field.help_text = f.help_text.trim()
      if (rawInputType) field.input_type = rawInputType as McpFieldInputType
      if (typeof f.default === 'string' && f.default.trim()) field.default = f.default.trim()
      fields.push(field)
    }

    const modeOut: McpModeConfig = {
      id,
      label,
      runtime_type: runtimeType,
      fields
    }
    if (typeof m.description === 'string' && m.description.trim()) modeOut.description = m.description.trim()
    if (m.recommended) modeOut.recommended = true
    if (remoteConfig) modeOut.remote_config = remoteConfig
    normalized.push(modeOut)
  }

  return { ok: true, value: normalized }
}

export function validateToolsConfig(
  raw: unknown
): { ok: true; value: McpToolSpec[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'tools 必须是数组（JSON Array）' }
  }
  const seenNames = new Set<string>()
  const normalized: McpToolSpec[] = []

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `第 ${i + 1} 个工具必须是对象` }
    }
    const t = item as Record<string, unknown>
    const name = typeof t.name === 'string' ? t.name.trim() : ''
    const description = typeof t.description === 'string' ? t.description.trim() : ''
    const risk = typeof t.risk_level === 'string' ? t.risk_level.trim() : ''
    if (!name) return { ok: false, error: `第 ${i + 1} 个工具缺少 name` }
    if (seenNames.has(name)) return { ok: false, error: `工具 name 重复：${name}` }
    seenNames.add(name)
    if (!description) return { ok: false, error: `工具「${name}」缺少 description` }
    if (!VALID_RISK_LEVELS.includes(risk as McpRiskLevel)) {
      return {
        ok: false,
        error: `工具「${name}」的 risk_level 必须为 L0_READ / L1_WRITE / L2_FUNDS`
      }
    }
    const toolOut: McpToolSpec = {
      name,
      description,
      risk_level: risk as McpRiskLevel
    }
    if (typeof t.title === 'string' && t.title.trim()) toolOut.title = t.title.trim()
    if (typeof t.risk_note === 'string' && t.risk_note.trim()) toolOut.risk_note = t.risk_note.trim()
    normalized.push(toolOut)
  }

  return { ok: true, value: normalized }
}

export function createRemoteModeTemplate(): McpModeConfig {
  return {
    id: 'official-http',
    label: '官方远程 HTTP 连接',
    description: '直接使用平台官方远程 MCP 端点，零本地依赖。',
    recommended: true,
    runtime_type: 'remote_http',
    remote_config: {
      transport: 'http',
      url_template: 'https://example.com/mcp?key={{API_KEY}}',
      headers_template: {}
    },
    fields: [
      {
        key: 'API_KEY',
        label: 'API Key',
        placeholder: '粘贴从开放平台申请的 Key',
        help_text: '将加密保存于本地/专属云保险箱，不经公共网关。',
        input_type: 'password',
        required: true,
        secret: true
      }
    ]
  }
}

export function createBundleModeTemplate(): McpModeConfig {
  return {
    id: 'managed-bundle',
    label: '托管脚本包（推荐）',
    description: '由 DoneBot 官方维护的单文件 Node.js MCP 脚本，支持免发客户端热更新。',
    recommended: true,
    runtime_type: 'managed_bundle',
    fields: [
      {
        key: 'APP_ID',
        label: 'App ID',
        placeholder: '输入开放平台应用 ID',
        input_type: 'text',
        required: true,
        secret: false
      },
      {
        key: 'APP_SECRET',
        label: 'App Secret',
        placeholder: '输入应用密钥',
        input_type: 'password',
        required: true,
        secret: true
      }
    ]
  }
}
