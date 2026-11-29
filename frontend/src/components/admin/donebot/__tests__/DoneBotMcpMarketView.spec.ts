import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n, loadLocaleMessages } from '@/i18n'
import DoneBotMcpMarketView from '@/views/admin/DoneBotMcpMarketView.vue'
import mcpMarketAdmin, {
  type McpMarketAdminItemDetail,
  type McpMarketCategory,
  type McpMarketItemSummary,
  type McpMarketSummary
} from '@/api/admin/donebot-mcp-market'
import {
  bumpPatchVersion,
  formatBytes,
  formatProbeRate,
  shortSha,
  validateModesConfig,
  validateToolsConfig
} from '../mcpMarketHelpers'

vi.mock('@/api/admin/donebot-mcp-market', () => ({
  default: {
    summary: vi.fn(),
    categories: vi.fn(),
    saveCategory: vi.fn(),
    deleteCategory: vi.fn(),
    items: vi.fn(),
    getItem: vi.fn(),
    createItem: vi.fn(),
    updateItem: vi.fn(),
    updateStatus: vi.fn(),
    publishBundle: vi.fn(),
    deleteItem: vi.fn()
  }
}))

const SAMPLE_SUMMARY: McpMarketSummary = {
  total_items: 3,
  published_items: 2,
  draft_items: 1,
  disabled_items: 0,
  total_categories: 2,
  total_installs: 42,
  total_probe_ok: 38,
  total_probe_fail: 2,
  probe_success_rate: 95
}

const SAMPLE_CATEGORIES: McpMarketCategory[] = [
  {
    id: 1,
    slug: 'travel',
    name: '出行与地图',
    description: '地图路线与天气',
    icon_key: 'map',
    sort_order: 10,
    enabled: true,
    item_count: 1
  },
  {
    id: 2,
    slug: 'ecommerce',
    name: '电商与ERP',
    description: '电商店铺订单与采购',
    icon_key: 'shop',
    sort_order: 20,
    enabled: true,
    item_count: 1
  }
]

const SAMPLE_ITEMS: McpMarketItemSummary[] = [
  {
    id: 'item-amap',
    slug: 'amap-maps',
    category_id: 1,
    category_slug: 'travel',
    category_name: '出行与地图',
    name: '高德地图',
    tagline: '国内出行路线规划与实时天气',
    description: '官方远程 MCP',
    icon_key: 'amap',
    icon_url: '',
    source_type: 'official',
    threshold_level: 'L1_FREE',
    threshold_label: '个人免费 · 3 分钟拿 Key',
    runtime_type: 'remote_http',
    version: '1.0.0',
    min_client_version: '0.2.0',
    supports_multi_instance: false,
    requires_ip_whitelist: false,
    ip_whitelist_hint: '',
    console_url: 'https://console.amap.com/dev/key/app',
    docs_url: '',
    tags: ['地图', '出行'],
    recommended_bot_slugs: [],
    has_bundle: false,
    bundle_sha256: '',
    bundle_size: 0,
    mode_count: 1,
    tool_count: 6,
    has_high_risk_tools: false,
    high_risk_tool_count: 0,
    max_risk_level: 'L0_READ',
    sort_order: 10,
    status: 'published',
    install_count: 30,
    probe_ok_count: 29,
    probe_fail_count: 1,
    probe_success_rate: 96.7,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z'
  },
  {
    id: 'item-miaoshou',
    slug: 'miaoshou-erp',
    category_id: 2,
    category_slug: 'ecommerce',
    category_name: '电商与ERP',
    name: '妙手 ERP',
    tagline: '电商多店铺订单、商品与采购管理',
    description: '托管脚本包',
    icon_key: 'erp',
    icon_url: '',
    source_type: 'donebot',
    threshold_level: 'L3_BUSINESS',
    threshold_label: '企业商家 · 需开放平台凭证',
    runtime_type: 'managed_bundle',
    version: '1.0.0',
    min_client_version: '0.2.0',
    supports_multi_instance: true,
    requires_ip_whitelist: true,
    ip_whitelist_hint: '添加出口 IP 到白名单',
    console_url: '',
    docs_url: '',
    tags: ['ERP', '电商'],
    recommended_bot_slugs: [],
    has_bundle: true,
    bundle_sha256: 'abcdef1234567890abcdef1234567890',
    bundle_size: 16384,
    mode_count: 1,
    tool_count: 8,
    has_high_risk_tools: true,
    high_risk_tool_count: 2,
    max_risk_level: 'L2_FUNDS',
    sort_order: 30,
    status: 'draft',
    install_count: 12,
    probe_ok_count: 9,
    probe_fail_count: 1,
    probe_success_rate: 90,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z'
  }
]

const SAMPLE_DETAIL: McpMarketAdminItemDetail = {
  ...SAMPLE_ITEMS[1],
  setup_steps: [
    { step: 1, title: '开通开放平台', description: '在妙手后台获取 AppKey 与 AppSecret' }
  ],
  modes: [
    {
      id: 'managed-bundle',
      label: '托管脚本包',
      runtime_type: 'managed_bundle',
      recommended: true,
      fields: [
        { key: 'MIAOSHOU_APP_KEY', label: 'App Key', required: true, secret: false, input_type: 'text' },
        { key: 'MIAOSHOU_APP_SECRET', label: 'App Secret', required: true, secret: true, input_type: 'password' }
      ]
    }
  ],
  tools: [
    { name: 'miaoshou_list_orders', title: '查询订单', description: '分页查询订单', risk_level: 'L0_READ' },
    { name: 'miaoshou_create_purchase', title: '创建采购单', description: '涉及资金', risk_level: 'L2_FUNDS' }
  ],
  bundle_code: '// initial bundle\nconsole.log("ok")\n'
}

const stubs = {
  AppLayout: { template: '<div><slot /></div>' },
  BaseDialog: {
    props: ['show', 'title'],
    template: '<div v-if="show" data-testid="dialog"><h3>{{ title }}</h3><slot /><slot name="footer" /></div>'
  },
  Icon: { template: '<span />' },
  TotpStepUpDialog: { template: '<div />' }
}

const mountOptions = () => ({ global: { plugins: [i18n], stubs } })

describe('mcpMarketHelpers', () => {
  it('formats bytes, sha, versions, and probe rates accurately', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(16384)).toBe('16.0 KB')
    expect(shortSha('abcdef1234567890')).toBe('abcdef12')
    expect(shortSha('')).toBe('—')
    expect(bumpPatchVersion('1.0.0')).toBe('1.0.1')
    expect(bumpPatchVersion('2.3')).toBe('2.3.1')
    expect(formatProbeRate(38, 2)).toBe('95.0%')
    expect(formatProbeRate(0, 0, 0)).toBe('—')
  })

  it('validates modes and tools JSON structures', () => {
    const validModes = validateModesConfig([
      {
        id: 'official-http',
        label: '官方远程',
        runtime_type: 'remote_http',
        remote_config: { transport: 'http', url_template: 'https://mcp.amap.com/mcp?key={{AMAP_KEY}}' },
        fields: [{ key: 'AMAP_KEY', label: '高德 Key', required: true, secret: true, input_type: 'password' }]
      }
    ])
    expect(validModes.ok).toBe(true)

    const missingRemote = validateModesConfig([
      { id: 'broken', label: '缺少配置', runtime_type: 'remote_http', fields: [] }
    ])
    expect(missingRemote.ok).toBe(false)

    const badTools = validateToolsConfig([
      { name: 't1', description: 'desc', risk_level: 'INVALID' }
    ])
    expect(badTools.ok).toBe(false)

    const okTools = validateToolsConfig([
      { name: 't1', description: 'desc', risk_level: 'L2_FUNDS' }
    ])
    expect(okTools.ok).toBe(true)
  })
})

describe('DoneBotMcpMarketView', () => {
  beforeAll(async () => {
    await loadLocaleMessages('en')
    await loadLocaleMessages('zh')
    i18n.global.locale.value = 'zh'
  })

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.mocked(mcpMarketAdmin.summary).mockResolvedValue(SAMPLE_SUMMARY)
    vi.mocked(mcpMarketAdmin.categories).mockResolvedValue(SAMPLE_CATEGORIES)
    vi.mocked(mcpMarketAdmin.items).mockResolvedValue({
      items: SAMPLE_ITEMS,
      total: SAMPLE_ITEMS.length,
      page: 1,
      page_size: 20
    })
    vi.mocked(mcpMarketAdmin.getItem).mockResolvedValue(SAMPLE_DETAIL)
    vi.mocked(mcpMarketAdmin.updateStatus).mockResolvedValue({ ...SAMPLE_ITEMS[1], status: 'published' })
    vi.mocked(mcpMarketAdmin.publishBundle).mockResolvedValue({
      id: 'item-miaoshou',
      slug: 'miaoshou-erp',
      version: '1.0.1',
      bundle_sha256: 'deadbeef0123456789abcdef',
      bundle_size: 2048,
      updated_at: '2026-11-29T12:00:00Z'
    })
    vi.mocked(mcpMarketAdmin.saveCategory).mockResolvedValue({
      id: 3,
      slug: 'office',
      name: '办公协同',
      description: '飞书钉钉',
      icon_key: 'briefcase',
      sort_order: 15,
      enabled: true,
      item_count: 0
    })
  })

  it('renders KPI cards and MCP catalog table rows with version, sha256 prefix, and badges', async () => {
    const wrapper = mount(DoneBotMcpMarketView, mountOptions())
    await flushPromises()

    const text = wrapper.text()
    expect(text).toContain('总条目数')
    expect(text).toContain('已发布数')
    expect(text).toContain('累计安装数')
    expect(text).toContain('95.0%')
    expect(text).toContain('高德地图')
    expect(text).toContain('amap-maps')
    expect(text).toContain('妙手 ERP')
    expect(text).toContain('abcdef12')
    expect(text).toContain('托管脚本包')
    expect(text).toContain('远程 HTTP')
    expect(text).toContain('含资金工具 (2)')

    const actionGroups = wrapper.findAll('tbody tr td:last-child > div')
    expect(actionGroups).toHaveLength(2)
    for (const group of actionGroups) {
      expect(group.classes()).toContain('flex-nowrap')
      expect(group.classes()).not.toContain('flex-wrap')
    }
  })

  it('toggles item status via status switch', async () => {
    const wrapper = mount(DoneBotMcpMarketView, mountOptions())
    await flushPromises()

    const switches = wrapper.findAll('[role="switch"]')
    expect(switches).toHaveLength(2)
    await switches[1].trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.updateStatus).toHaveBeenCalledWith('item-miaoshou', 'published')
  })

  it('hot-publishes a bundle and displays returned SHA256 and byte size', async () => {
    const wrapper = mount(DoneBotMcpMarketView, mountOptions())
    await flushPromises()

    const hotPublishBtns = wrapper.findAll('button').filter((b) => b.text().trim() === '热发布脚本')
    await hotPublishBtns[1].trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.getItem).toHaveBeenCalledWith('item-miaoshou')

    const confirmBtn = wrapper.findAll('button').find((b) => b.text().includes('确认热发布脚本包'))
    expect(confirmBtn).toBeTruthy()
    await confirmBtn!.trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.publishBundle).toHaveBeenCalledWith('item-miaoshou', {
      version: '1.0.1',
      bundle_code: SAMPLE_DETAIL.bundle_code
    })
    expect(wrapper.text()).toContain('deadbeef0123456789abcdef')
    expect(wrapper.text()).toContain('2,048 B')
  })

  it('manages categories in Tab 2', async () => {
    const wrapper = mount(DoneBotMcpMarketView, mountOptions())
    await flushPromises()

    const catTabBtn = wrapper.findAll('button').find((b) => b.text().trim() === '分类管理')
    await catTabBtn!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('出行与地图')
    expect(wrapper.text()).toContain('电商与ERP')

    const inputs = wrapper.findAll('input')
    await inputs[0].setValue('办公协同')
    await inputs[1].setValue('office')
    const addBtn = wrapper.findAll('button').find((b) => b.text().trim() === '添加分类')
    await addBtn!.trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.saveCategory).toHaveBeenCalledWith(
      expect.objectContaining({ name: '办公协同', slug: 'office', enabled: true })
    )
  })

  it('opens edit modal with full detail and saves updates', async () => {
    vi.mocked(mcpMarketAdmin.updateItem).mockResolvedValue(SAMPLE_DETAIL)
    const wrapper = mount(DoneBotMcpMarketView, mountOptions())
    await flushPromises()

    const editBtns = wrapper.findAll('button').filter((b) => b.text().trim() === '编辑')
    await editBtns[1].trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.getItem).toHaveBeenCalledWith('item-miaoshou')
    expect(wrapper.text()).toContain('编辑 MCP 条目：妙手 ERP')

    const saveBtn = wrapper.findAll('button').find((b) => b.text().trim() === '保存修改')
    expect(saveBtn).toBeTruthy()
    await saveBtn!.trigger('click')
    await flushPromises()

    expect(mcpMarketAdmin.updateItem).toHaveBeenCalledWith(
      'item-miaoshou',
      expect.objectContaining({
        slug: 'miaoshou-erp',
        name: '妙手 ERP',
        supports_multi_instance: true,
        requires_ip_whitelist: true
      })
    )
  })
})
