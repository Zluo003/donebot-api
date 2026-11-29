import { apiClient } from '../client'

export type McpSourceType = 'official' | 'donebot'
export type McpThresholdLevel = 'L1_FREE' | 'L2_OAUTH' | 'L3_BUSINESS'
export type McpRuntimeType = 'remote_http' | 'managed_bundle' | 'dual'
export type McpModeRuntimeType = 'remote_http' | 'managed_bundle'
export type McpItemStatus = 'published' | 'draft' | 'disabled'
export type McpRiskLevel = 'L0_READ' | 'L1_WRITE' | 'L2_FUNDS'
export type McpFieldInputType = 'text' | 'password' | 'url'

export interface McpMarketSummary {
  total_items: number
  published_items: number
  draft_items: number
  disabled_items: number
  total_categories: number
  total_installs: number
  total_probe_ok: number
  total_probe_fail: number
  probe_success_rate: number
}

export interface McpMarketCategory {
  id: number
  slug: string
  name: string
  description: string
  icon_key: string
  sort_order: number
  enabled: boolean
  item_count: number
  created_at?: string
  updated_at?: string
}

export interface SaveMcpCategoryInput {
  id?: number
  slug: string
  name: string
  description?: string
  icon_key?: string
  sort_order?: number
  enabled?: boolean
}

export interface McpSetupStep {
  step: number
  title: string
  description: string
  tip?: string
  link_url?: string
  link_label?: string
}

export interface McpModeField {
  key: string
  label: string
  placeholder?: string
  help_text?: string
  input_type?: McpFieldInputType
  required: boolean
  secret: boolean
  default?: string
}

export interface McpRemoteConfig {
  transport: 'http' | 'sse'
  url_template: string
  headers_template?: Record<string, string>
}

export interface McpModeConfig {
  id: string
  label: string
  description?: string
  recommended?: boolean
  runtime_type: McpModeRuntimeType
  remote_config?: McpRemoteConfig
  fields: McpModeField[]
}

export interface McpToolSpec {
  name: string
  title?: string
  description: string
  risk_level: McpRiskLevel
  risk_note?: string
}

export interface McpMarketItemSummary {
  id: string
  slug: string
  category_id: number
  category_slug: string
  category_name: string
  name: string
  tagline: string
  description: string
  icon_key: string
  icon_url: string
  source_type: McpSourceType
  threshold_level: McpThresholdLevel
  threshold_label: string
  runtime_type: McpRuntimeType
  version: string
  min_client_version: string
  supports_multi_instance: boolean
  requires_ip_whitelist: boolean
  ip_whitelist_hint: string
  console_url: string
  docs_url: string
  tags: string[]
  recommended_bot_slugs: string[]
  has_bundle: boolean
  bundle_sha256: string
  bundle_size: number
  mode_count: number
  tool_count: number
  has_high_risk_tools: boolean
  high_risk_tool_count: number
  max_risk_level: McpRiskLevel
  sort_order: number
  status: McpItemStatus
  install_count: number
  probe_ok_count: number
  probe_fail_count: number
  probe_success_rate: number
  created_at: string
  updated_at: string
}

export interface McpMarketItemDetail extends McpMarketItemSummary {
  setup_steps: McpSetupStep[]
  modes: McpModeConfig[]
  tools: McpToolSpec[]
}

export interface McpMarketAdminItemDetail extends McpMarketItemDetail {
  bundle_code: string
}

export interface McpMarketItemListParams {
  q?: string
  category?: string
  source?: string
  threshold?: string
  status?: string
  page?: number
  page_size?: number
}

export interface McpMarketItemListResponse {
  items: McpMarketItemSummary[]
  total: number
  page: number
  page_size: number
}

export interface SaveMcpMarketItemInput {
  slug: string
  category_id: number
  name: string
  tagline: string
  description: string
  icon_key: string
  icon_url: string
  source_type: McpSourceType
  threshold_level: McpThresholdLevel
  threshold_label: string
  runtime_type: McpRuntimeType
  version: string
  min_client_version: string
  supports_multi_instance: boolean
  requires_ip_whitelist: boolean
  ip_whitelist_hint: string
  console_url: string
  docs_url: string
  setup_steps: McpSetupStep[]
  modes: McpModeConfig[]
  tools: McpToolSpec[]
  tags: string[]
  recommended_bot_slugs: string[]
  sort_order: number
  status: McpItemStatus
}

export interface PublishMcpBundleInput {
  version: string
  bundle_code: string
}

export interface PublishMcpBundleResult {
  id: string
  slug: string
  version: string
  bundle_sha256: string
  bundle_size: number
  updated_at: string
}

function cleanParams(params: McpMarketItemListParams): Record<string, string | number> {
  const out: Record<string, string | number> = {}
  if (params.q && params.q.trim()) out.q = params.q.trim()
  if (params.category && params.category !== 'all') out.category = params.category
  if (params.source && params.source !== 'all') out.source = params.source
  if (params.threshold && params.threshold !== 'all') out.threshold = params.threshold
  if (params.status && params.status !== 'all') out.status = params.status
  if (params.page && params.page > 0) out.page = params.page
  if (params.page_size && params.page_size > 0) out.page_size = params.page_size
  return out
}

const mcpMarketAdmin = {
  async summary(): Promise<McpMarketSummary> {
    return (await apiClient.get<McpMarketSummary>('/admin/donebot/mcp-market/summary')).data
  },

  async categories(): Promise<McpMarketCategory[]> {
    const data = (
      await apiClient.get<{ categories: McpMarketCategory[] }>(
        '/admin/donebot/mcp-market/categories'
      )
    ).data
    return data?.categories || []
  },

  async saveCategory(input: SaveMcpCategoryInput): Promise<McpMarketCategory> {
    const data = (
      await apiClient.post<{ category: McpMarketCategory }>(
        '/admin/donebot/mcp-market/categories',
        input
      )
    ).data
    return data.category
  },

  async deleteCategory(id: number): Promise<void> {
    await apiClient.delete(`/admin/donebot/mcp-market/categories/${id}`)
  },

  async items(params: McpMarketItemListParams = {}): Promise<McpMarketItemListResponse> {
    const data = (
      await apiClient.get<McpMarketItemListResponse>('/admin/donebot/mcp-market/items', {
        params: cleanParams(params)
      })
    ).data
    return {
      items: data?.items || [],
      total: data?.total ?? 0,
      page: data?.page ?? params.page ?? 1,
      page_size: data?.page_size ?? params.page_size ?? 20
    }
  },

  async getItem(id: string): Promise<McpMarketAdminItemDetail> {
    const data = (
      await apiClient.get<{ item: McpMarketAdminItemDetail }>(
        `/admin/donebot/mcp-market/items/${encodeURIComponent(id)}`
      )
    ).data
    return data.item
  },

  async createItem(input: SaveMcpMarketItemInput): Promise<McpMarketAdminItemDetail> {
    const data = (
      await apiClient.post<{ item: McpMarketAdminItemDetail }>(
        '/admin/donebot/mcp-market/items',
        input
      )
    ).data
    return data.item
  },

  async updateItem(id: string, input: SaveMcpMarketItemInput): Promise<McpMarketAdminItemDetail> {
    const data = (
      await apiClient.put<{ item: McpMarketAdminItemDetail }>(
        `/admin/donebot/mcp-market/items/${encodeURIComponent(id)}`,
        input
      )
    ).data
    return data.item
  },

  async updateStatus(id: string, status: McpItemStatus): Promise<McpMarketItemSummary> {
    const data = (
      await apiClient.put<{ item: McpMarketItemSummary }>(
        `/admin/donebot/mcp-market/items/${encodeURIComponent(id)}/status`,
        { status }
      )
    ).data
    return data.item
  },

  async publishBundle(id: string, input: PublishMcpBundleInput): Promise<PublishMcpBundleResult> {
    return (
      await apiClient.post<PublishMcpBundleResult>(
        `/admin/donebot/mcp-market/items/${encodeURIComponent(id)}/bundle`,
        input
      )
    ).data
  },

  async deleteItem(id: string): Promise<void> {
    await apiClient.delete(`/admin/donebot/mcp-market/items/${encodeURIComponent(id)}`)
  }
}

export default mcpMarketAdmin
