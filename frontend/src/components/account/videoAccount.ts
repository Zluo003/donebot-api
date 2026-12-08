import type { Account } from '@/types'

export const VIDEO_ACCOUNT_PROVIDERS = [
  { id: 'seedance', label: 'Seedance', baseURL: 'https://api.newtoken.club' },
  { id: 'muse', label: 'Muse', baseURL: 'https://token.secure-skill.com' },
  { id: 'magi', label: 'Magi 2', baseURL: 'https://token.secure-skill.com' },
  { id: 'happywan', label: 'HappyWan', baseURL: 'https://api.newtoken.club' }
] as const
export type VideoAccountProvider = typeof VIDEO_ACCOUNT_PROVIDERS[number]['id']

export const HAPPYWAN_UPSTREAM_ADAPTERS = [
  { id: 'newtoken', label: 'NewToken', baseURL: 'https://api.newtoken.club' },
  { id: 'xingapi', label: 'XingAPI', baseURL: 'https://xingapi.top' }
] as const
export type HappyWanUpstreamAdapter = typeof HAPPYWAN_UPSTREAM_ADAPTERS[number]['id']

export const MAGI_UPSTREAM_MODELS = ['magi-2', 'magi-2-times'] as const
export const HAPPYWAN_SPEC_MODELS = ['happywan', 'happywan-prime'] as const

export const SEEDANCE_RESOLUTIONS = ['480p', '720p', '1080p', '4k'] as const
export const SEEDANCE_25_FLASH = 'doubao-seedance-2-5-flash-261115'
export const SEEDANCE_MODELS = [
  { id: 'doubao-seedance-2-0-260128', label: 'Seedance 2.0', resolutions: '480p / 720p / 1080p / 4K' },
  { id: 'doubao-seedance-2-0-fast-260128', label: 'Seedance 2.0 Fast', resolutions: '480p / 720p' },
  { id: 'doubao-seedance-2-0-mini-260615', label: 'Seedance 2.0 Mini', resolutions: '480p / 720p' },
  { id: 'doubao-seedance-2-5-260628', label: 'Seedance 2.5', resolutions: '480p / 720p / 1080p' },
  { id: SEEDANCE_25_FLASH, label: 'Seedance 2.5 Flash (NewToken)', resolutions: '480p / 720p' }
] as const

export interface VideoModelMapping {
  enabled: boolean
  downstream: string
  upstream: string
  spec: string
}

function stringRecord(value: unknown): Record<string, string> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {}
}

export function createSeedanceModelMappings(credentials: Record<string, unknown> = {}): VideoModelMapping[] {
  const mapping = stringRecord(credentials.model_mapping)
  const specs = stringRecord(credentials.seedance_model_specs)
  const official = new Set<string>(SEEDANCE_MODELS.map(model => model.id))
  if (!Object.keys(mapping).length) return SEEDANCE_MODELS.map(model => ({ enabled: true, downstream: model.id, upstream: model.id, spec: model.id }))
  return Object.entries(mapping).map(([downstream, upstream]) => ({
    enabled: true, downstream, upstream,
    spec: specs[downstream] !== undefined ? official.has(specs[downstream]) ? specs[downstream] : '' : official.has(upstream) ? upstream : official.has(downstream) ? downstream : ''
  }))
}

export function createMuseModelMappings(credentials: Record<string, unknown> = {}): VideoModelMapping[] {
  const mapping = stringRecord(credentials.model_mapping)
  if (!Object.keys(mapping).length) return [{ enabled: true, downstream: 'muse-video', upstream: 'muse-video', spec: '' }]
  return Object.entries(mapping).map(([downstream, upstream]) => ({ enabled: true, downstream, upstream, spec: '' }))
}

export function createMagiModelMappings(credentials: Record<string, unknown> = {}): VideoModelMapping[] {
  const mapping = stringRecord(credentials.model_mapping)
  if (!Object.keys(mapping).length) return [{ enabled: true, downstream: 'magi-2', upstream: 'magi-2', spec: '' }]
  return Object.entries(mapping).map(([downstream, upstream]) => ({ enabled: true, downstream, upstream, spec: '' }))
}

export function createHappyWanModelMappings(credentials: Record<string, unknown> = {}): VideoModelMapping[] {
  const mapping = stringRecord(credentials.model_mapping)
  if (!Object.keys(mapping).length) return [{ enabled: true, downstream: 'happywan', upstream: 'happywan', spec: '' }]
  return Object.entries(mapping).map(([downstream, upstream]) => ({ enabled: true, downstream, upstream, spec: '' }))
}

export function resolveHappyWanUpstreamAdapter(credentials: Record<string, unknown> = {}): HappyWanUpstreamAdapter {
  const configured = typeof credentials.upstream_adapter === 'string' ? credentials.upstream_adapter.trim().toLowerCase() : ''
  if (configured === 'xingapi' || configured === 'newtoken') return configured
  const capabilities = credentials.openai_capabilities
  if (Array.isArray(capabilities) && capabilities.includes('xingapi') && !capabilities.includes('happywan')) return 'xingapi'
  const baseURL = typeof credentials.base_url === 'string' ? credentials.base_url.trim() : ''
  if (baseURL) {
    try {
      if (new URL(baseURL).hostname.toLowerCase().includes('xingapi')) return 'xingapi'
    } catch {
      // Ignore malformed stored base URL and fall back to default adapter.
    }
  }
  return 'newtoken'
}

export function isHappyWanModelName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  return HAPPYWAN_SPEC_MODELS.includes(normalized as typeof HAPPYWAN_SPEC_MODELS[number])
}

export function getVideoAccountProvider(account: Pick<Account, 'platform' | 'type' | 'credentials'>): VideoAccountProvider | null {
  const capabilities = account.credentials?.openai_capabilities
  if (account.platform !== 'openai' || account.type !== 'apikey' || !Array.isArray(capabilities) || capabilities.length !== 1) return null
  if (capabilities[0] === 'happywan' || capabilities[0] === 'xingapi') return 'happywan'
  return capabilities[0] === 'seedance' || capabilities[0] === 'muse' || capabilities[0] === 'magi' ? capabilities[0] : null
}

export function isVideoAccount(account: Pick<Account, 'platform' | 'type' | 'credentials'>): boolean {
  return getVideoAccountProvider(account) !== null
}
