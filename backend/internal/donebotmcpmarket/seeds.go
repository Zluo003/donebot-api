package donebotmcpmarket

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
)

//go:embed bundles/*.mjs
var embeddedBundles embed.FS

type seedCategory struct {
	Slug        string
	Name        string
	Description string
	IconKey     string
	SortOrder   int
}

var builtinCategories = []seedCategory{
	{Slug: "travel", Name: "出行与地图", Description: "地图导航、路线规划、天气查询与周边位置检索", IconKey: "map-pin", SortOrder: 10},
	{Slug: "office", Name: "办公协同", Description: "飞书文档、群聊消息、多维表格与日程协作", IconKey: "briefcase", SortOrder: 20},
	{Slug: "ecommerce", Name: "电商与ERP", Description: "店铺订单、商品管理、采购履约与物流发货", IconKey: "shopping-bag", SortOrder: 30},
	{Slug: "life", Name: "生活服务", Description: "出行票务、快递查询、本地生活与日常工具", IconKey: "sparkles", SortOrder: 40},
	{Slug: "learning", Name: "学习与笔记", Description: "知识库、笔记整理、文献检索与效率管理", IconKey: "book-open", SortOrder: 50},
	{Slug: "media", Name: "自媒体与内容", Description: "内容发布、热点追踪、图文素材与社媒运营", IconKey: "megaphone", SortOrder: 60},
	{Slug: "finance", Name: "金融与查企", Description: "工商查企、财务记账、汇率行情与合规查询", IconKey: "landmark", SortOrder: 70},
	{Slug: "devops", Name: "开发与运维", Description: "代码托管、云资源监控、接口调试与研发工具", IconKey: "terminal", SortOrder: 80},
}

type seedItemSpec struct {
	ID                  string
	Slug                string
	CategorySlug        string
	Name                string
	Tagline             string
	Description         string
	IconKey             string
	SourceType          string
	ThresholdLevel      string
	ThresholdLabel      string
	RuntimeType         string
	Version             string
	MinClientVersion    string
	SupportsMulti       bool
	RequiresIPWhitelist bool
	IPWhitelistHint     string
	ConsoleURL          string
	DocsURL             string
	SetupSteps          []SetupStep
	Modes               []Mode
	Tools               []Tool
	Tags                []string
	RecommendedBotSlugs []string
	BundleFile          string
	SortOrder           int
	Status              string
}

func readEmbeddedBundle(filename string) (string, error) {
	if filename == "" {
		return "", nil
	}
	raw, err := embeddedBundles.ReadFile("bundles/" + filename)
	if err != nil {
		return "", fmt.Errorf("read embedded mcp bundle %s: %w", filename, err)
	}
	return string(raw), nil
}

// BuiltinSeedSpecs returns the initial curated Chinese MCP market items with
// embedded bundle code, freshly calculated SHA256, and byte size.
func BuiltinSeedSpecs() ([]seedItemSpec, error) {
	return []seedItemSpec{
		{
			ID:                  uuid.NewSHA1(uuid.NameSpaceURL, []byte("donebot:mcp-market:amap-maps")).String(),
			Slug:                "amap-maps",
			CategorySlug:        "travel",
			Name:                "高德地图",
			Tagline:             "路线规划、周边搜索、天气与地理编码，个人免费拿 Key 3 分钟直连",
			Description:         "接入高德开放平台官方 MCP 服务，让你的 Bot 直接查询实时天气、规划驾车/步行/骑行/公交路线、检索附近餐厅酒店景点，并支持地址与经纬度互转及 IP 定位。所有工具均为只读查询，个人开发者实名后即可免费领取高额度 Web 服务 Key。",
			IconKey:             "amap",
			SourceType:          SourceOfficial,
			ThresholdLevel:      ThresholdL1Free,
			ThresholdLabel:      "个人免费 · 3 分钟拿 Key",
			RuntimeType:         RuntimeRemoteHTTP,
			Version:             "1.0.0",
			SupportsMulti:       false,
			RequiresIPWhitelist: false,
			ConsoleURL:          "https://console.amap.com/dev/key/app",
			DocsURL:             "https://lbs.amap.com/api/mcp-server/gettingstarted",
			SetupSteps: []SetupStep{
				{
					Step:        1,
					Title:       "登录高德开放平台并创建应用",
					Description: "前往高德开放平台控制台，使用手机号或支付宝登录并完成个人实名认证，在「应用管理 → 我的应用」点击「创建新应用」（应用名称可填写 DoneBot）。",
					Tip:         "个人开发者每日享有免费调用额度，无需企业资质。",
					LinkURL:     "https://console.amap.com/dev/key/app",
					LinkLabel:   "前往高德控制台",
				},
				{
					Step:        2,
					Title:       "添加 Key 并务必选择「Web 服务」",
					Description: "在新建应用右侧点击「添加 Key」，Key 名称可填写 DoneBot，服务平台务必勾选「Web 服务」后提交。",
					Tip:         "切勿误选「Web 端（JS API）」或小程序平台，否则高德会返回 USERKEY_PLAT_NOMATCH 报错。",
				},
				{
					Step:        3,
					Title:       "复制 Key 粘贴到下方完成连通",
					Description: "提交后在应用列表复制生成的 32 位 Key，回到 DoneBot 粘贴至「高德 Web 服务 Key」输入框，点击下一步即可自动完成连通测试。",
				},
			},
			Modes: []Mode{
				{
					ID:          "official-http",
					Label:       "高德官方远程 MCP",
					Description: "直连高德官方 Streamable HTTP 服务，Key 加密存储在本地/专属云保险箱中，运行瞬间注入请求。",
					Recommended: true,
					RuntimeType: RuntimeRemoteHTTP,
					RemoteConfig: &RemoteConfig{
						Transport:       "http",
						URLTemplate:     "https://mcp.amap.com/mcp?key={{AMAP_KEY}}",
						HeadersTemplate: map[string]string{},
					},
					Fields: []Field{
						{
							Key:         "AMAP_KEY",
							Label:       "高德 Web 服务 Key",
							Placeholder: "粘贴 32 位高德 Web 服务 Key",
							HelpText:    "申请 Key 时服务平台务必选择「Web 服务」，不要选择 JS API。",
							InputType:   "password",
							Required:    true,
							Secret:      true,
						},
					},
				},
			},
			Tools: []Tool{
				{Name: "maps_geo", Title: "地理编码", Description: "将结构化中文地址转换为经纬度坐标。", RiskLevel: RiskL0Read},
				{Name: "maps_regeocode", Title: "逆地理编码", Description: "将经纬度坐标转换为省市区与详细街道地址。", RiskLevel: RiskL0Read},
				{Name: "maps_direction_driving", Title: "驾车路线规划", Description: "根据起终点规划驾车导航方案、距离与预计耗时。", RiskLevel: RiskL0Read},
				{Name: "maps_direction_walking", Title: "步行路线规划", Description: "规划两地步行导航路线与距离。", RiskLevel: RiskL0Read},
				{Name: "maps_direction_bicycling", Title: "骑行路线规划", Description: "规划两地骑行导航路线与预计用时。", RiskLevel: RiskL0Read},
				{Name: "maps_direction_transit_integrated", Title: "公交地铁路线规划", Description: "规划同城或跨城公交、地铁及综合换乘方案。", RiskLevel: RiskL0Read},
				{Name: "maps_around_search", Title: "周边位置搜索", Description: "搜索指定坐标周边的餐厅、酒店、医院、停车场等地点。", RiskLevel: RiskL0Read},
				{Name: "maps_text_search", Title: "关键字地点搜索", Description: "按城市与关键字检索地点、商圈及联系方式。", RiskLevel: RiskL0Read},
				{Name: "maps_weather", Title: "实时天气查询", Description: "查询指定城市的实时天气与未来多日预报。", RiskLevel: RiskL0Read},
				{Name: "maps_ip_location", Title: "IP 位置查询", Description: "根据公网 IP 地址查询所在省市区域。", RiskLevel: RiskL0Read},
			},
			Tags:                []string{"地图", "出行", "路线规划", "天气", "官方直连"},
			RecommendedBotSlugs: []string{"travel-planner", "life-assistant"},
			SortOrder:           10,
			Status:              StatusPublished,
		},
		{
			ID:                  uuid.NewSHA1(uuid.NameSpaceURL, []byte("donebot:mcp-market:feishu")).String(),
			Slug:                "feishu",
			CategorySlug:        "office",
			Name:                "飞书",
			Tagline:             "读写云文档、多维表格、发群消息与查日程，支持企业自建长效与官方远程双模式",
			Description:         "连接飞书开放平台，让你的 Bot 自动读取与创建飞书云文档、维护多维表格台账、查询团队日程并向群聊发送汇报。支持「企业自建应用（托管脚本自动续期 Token，推荐）」与「飞书官方远程链接（免建应用）」双模式。",
			IconKey:             "feishu",
			SourceType:          SourceDoneBot,
			ThresholdLevel:      ThresholdL2OAuth,
			ThresholdLabel:      "飞书应用 / 扫码授权",
			RuntimeType:         RuntimeDual,
			Version:             "1.0.0",
			SupportsMulti:       false,
			RequiresIPWhitelist: false,
			ConsoleURL:          "https://open.feishu.cn/app",
			DocsURL:             "https://open.feishu.cn/document/home/index",
			SetupSteps: []SetupStep{
				{
					Step:        1,
					Title:       "在飞书开放平台创建企业自建应用",
					Description: "打开飞书开发者后台，点击「创建企业自建应用」，填写应用名称（如 DoneBot 助手）并进入应用管理页。",
					Tip:         "若团队管理员已提供飞书官方远程 MCP 链接，可直接跳过前两步并切换为「官方远程链接」模式。",
					LinkURL:     "https://open.feishu.cn/app",
					LinkLabel:   "前往飞书开放平台",
				},
				{
					Step:        2,
					Title:       "开启机器人能力、勾选权限并发布版本",
					Description: "在「添加应用能力」启用机器人；在「权限管理」按需开通群消息、云文档（docx）、多维表格（bitable）和日历权限；最后在「版本管理与发布」创建版本并发布生效。",
					Tip:         "飞书新增权限必须发布新版本（或由管理员审批通过）后才会生效。",
				},
				{
					Step:        3,
					Title:       "复制 App ID 与 App Secret 填入下方",
					Description: "在「凭证与基础信息」复制 App ID 与 App Secret 粘贴到下方表单。如需以个人身份访问私有文档，可选填 User Access Token。",
				},
			},
			Modes: []Mode{
				{
					ID:          "self-built",
					Label:       "企业自建应用（推荐 · 自动刷新 Token）",
					Description: "使用 DoneBot 托管脚本自动换取并缓存 tenant_access_token，长期稳定不过期。",
					Recommended: true,
					RuntimeType: RuntimeManagedBundle,
					Fields: []Field{
						{
							Key:         "FEISHU_APP_ID",
							Label:       "App ID",
							Placeholder: "例如 cli_a1b2c3d4e5f60001",
							HelpText:    "在飞书开发者后台「凭证与基础信息」页面复制。",
							InputType:   "text",
							Required:    true,
							Secret:      false,
						},
						{
							Key:         "FEISHU_APP_SECRET",
							Label:       "App Secret",
							Placeholder: "粘贴应用 App Secret",
							HelpText:    "加密保存在你的本地/专属云保险箱中，仅用于向飞书换取访问令牌。",
							InputType:   "password",
							Required:    true,
							Secret:      true,
						},
						{
							Key:         "FEISHU_USER_ACCESS_TOKEN",
							Label:       "User Access Token（可选）",
							Placeholder: "选填，留空默认使用应用机器人身份",
							HelpText:    "可选：填入则以个人身份读写私有文档与个人日历。",
							InputType:   "password",
							Required:    false,
							Secret:      true,
						},
						{
							Key:         "FEISHU_BASE_URL",
							Label:       "飞书 OpenAPI 地址",
							Placeholder: "https://open.feishu.cn",
							HelpText:    "国内版飞书保持默认即可；海外版 Lark 可填写 https://open.larksuite.com。",
							InputType:   "url",
							Required:    false,
							Secret:      false,
							Default:     "https://open.feishu.cn",
						},
					},
				},
				{
					ID:          "official-remote",
					Label:       "官方远程链接（免建应用）",
					Description: "直接连接飞书官方或企业提供的远程 MCP 端点链接，无需自行配置自建应用。",
					Recommended: false,
					RuntimeType: RuntimeRemoteHTTP,
					RemoteConfig: &RemoteConfig{
						Transport:       "http",
						URLTemplate:     "{{FEISHU_MCP_URL}}",
						HeadersTemplate: map[string]string{},
					},
					Fields: []Field{
						{
							Key:         "FEISHU_MCP_URL",
							Label:       "飞书远程 MCP 链接",
							Placeholder: "粘贴完整的 https:// 远程 MCP 地址",
							HelpText:    "含鉴权参数的专属链接将加密存入保险箱，绝不以明文落盘。",
							InputType:   "url",
							Required:    true,
							Secret:      true,
						},
					},
				},
			},
			Tools: []Tool{
				{Name: "feishu_list_chats", Title: "获取群聊列表", Description: "获取机器人已加入的飞书群聊列表与 chat_id。", RiskLevel: RiskL0Read},
				{Name: "feishu_send_message", Title: "发送飞书消息", Description: "向指定飞书群聊或用户发送文本或富文本消息。", RiskLevel: RiskL1Write, RiskNote: "会向真实飞书群或联系人发送消息，建议明确指定目标群。"},
				{Name: "feishu_get_doc_content", Title: "读取云文档内容", Description: "读取飞书新版云文档（docx）的纯文本内容。", RiskLevel: RiskL0Read},
				{Name: "feishu_create_doc", Title: "创建云文档", Description: "创建飞书云文档并可写入初始文本段落。", RiskLevel: RiskL1Write},
				{Name: "feishu_bitable_list_records", Title: "查询多维表格", Description: "按视图或筛选公式分页查询飞书多维表格记录。", RiskLevel: RiskL0Read},
				{Name: "feishu_bitable_create_record", Title: "新增多维表格记录", Description: "向飞书多维表格数据表插入新记录。", RiskLevel: RiskL1Write},
				{Name: "feishu_bitable_update_record", Title: "更新多维表格记录", Description: "按 record_id 更新飞书多维表格已有字段。", RiskLevel: RiskL1Write},
				{Name: "feishu_list_calendar_events", Title: "查询日历日程", Description: "查询指定时间范围内的飞书日历日程。", RiskLevel: RiskL0Read},
				{Name: "feishu_call_openapi", Title: "通用飞书 OpenAPI", Description: "调用其他任意 /open-apis/* 飞书开放接口并自动携带 Bearer Token。", RiskLevel: RiskL1Write, RiskNote: "可调用应用权限范围内的各类飞书读写接口。"},
			},
			Tags:                []string{"飞书", "云文档", "多维表格", "群消息", "办公协同"},
			RecommendedBotSlugs: []string{"office-assistant", "meeting-secretary"},
			BundleFile:          "feishu-mcp.mjs",
			SortOrder:           20,
			Status:              StatusPublished,
		},
		{
			ID:                  uuid.NewSHA1(uuid.NameSpaceURL, []byte("donebot:mcp-market:miaoshou-erp")).String(),
			Slug:                "miaoshou-erp",
			CategorySlug:        "ecommerce",
			Name:                "妙手 ERP",
			Tagline:             "采集货源、认领发布、拉取订单包裹、1688 采购与包裹发货，支持多店铺隔离与自动 HMAC 签名",
			Description:         "专为跨境及国内电商团队打造的妙手 ERP 开放平台连接器。严格按妙手官方 OpenAPI 规范实现 HMAC-SHA256 签名，覆盖选品采集、1688 货源查价、公共采集箱认领、订单包裹履约与采购下单全链路；支持多店铺实例按 Bot 分别授权，避免跨店串单。",
			IconKey:             "miaoshou",
			SourceType:          SourceDoneBot,
			ThresholdLevel:      ThresholdL3Business,
			ThresholdLabel:      "商家开放平台 · 需 App ID / Secret",
			RuntimeType:         RuntimeManagedBundle,
			Version:             "1.1.0",
			SupportsMulti:       true,
			RequiresIPWhitelist: false,
			IPWhitelistHint:     "IP 白名单为可选配置（默认不限制任意 IP）。仅当你在妙手后台「系统管理 → 开放平台」手动开启了账户级白名单时，才需要将本机或 DoneBot Cloud 出口 IP 加入白名单。",
			ConsoleURL:          "https://erp.91miaoshou.com",
			DocsURL:             "https://openapi-erp.91miaoshou.com",
			SetupSteps: []SetupStep{
				{
					Step:        1,
					Title:       "在妙手后台创建开放平台应用并等待审核通过",
					Description: "使用主账号登录妙手 ERP，进入「更多 → 系统管理 → 开放平台」，点击「创建应用」勾选需要的商品/订单/采购/仓储权限并提交审核。",
					Tip:         "应用状态显示为「可用」后才可调用接口；审核中调用会返回 appNotFound。",
					LinkURL:     "https://erp.91miaoshou.com",
					LinkLabel:   "前往妙手 ERP 后台",
				},
				{
					Step:        2,
					Title:       "复制 App ID 与 App Secret 填入下方",
					Description: "应用审核通过后点击「查看」，复制系统分配的 App ID（接口头对应 x-app-key，形如 ak_xxxx）与 App Secret（形如 as_xxxx）。",
					Tip:         "IP 白名单为可选项：不配置默认不限制任何 IP；若你开启了账户级白名单，请把当前出口 IP 加入白名单。",
				},
				{
					Step:        3,
					Title:       "设置店铺别名并绑定对应运营 Bot",
					Description: "填写凭据并为该实例设置店铺别名（如「女装总店」）。多店铺场景强烈建议在第 3 步按店铺分别授权指定 Bot，防止串店及误下采购单。",
				},
			},
			Modes: []Mode{
				{
					ID:          "managed",
					Label:       "妙手开放平台（HMAC-SHA256 自动签名）",
					Description: "托管脚本自动按妙手官方规范生成 x-timestamp 与 x-sign（全 POST JSON），App Secret 全程加密保存于你的保险箱。",
					Recommended: true,
					RuntimeType: RuntimeManagedBundle,
					Fields: []Field{
						{
							Key:         "MIAOSHOU_APP_KEY",
							Label:       "App ID / App Key",
							Placeholder: "粘贴妙手开放平台 App ID（形如 ak_...）",
							HelpText:    "在妙手 ERP「系统管理 → 开放平台」审核通过后查看，后台显示为 App ID，接口头为 x-app-key。",
							InputType:   "text",
							Required:    true,
							Secret:      false,
						},
						{
							Key:         "MIAOSHOU_APP_SECRET",
							Label:       "App Secret",
							Placeholder: "粘贴妙手开放平台 App Secret（形如 as_...）",
							HelpText:    "仅用于本地生成 HMAC-SHA256 签名，加密保存在保险箱中绝不泄露。",
							InputType:   "password",
							Required:    true,
							Secret:      true,
						},
						{
							Key:         "MIAOSHOU_BASE_URL",
							Label:       "妙手开放平台地址",
							Placeholder: "https://openapi-erp.91miaoshou.com",
							HelpText:    "默认指向妙手 ERP 官方正式域名，通常无需改动。",
							InputType:   "url",
							Required:    false,
							Secret:      false,
							Default:     "https://openapi-erp.91miaoshou.com",
						},
					},
				},
			},
			Tools: []Tool{
				{Name: "miaoshou_list_shops", Title: "查询已授权店铺", Description: "按平台与站点查询妙手 ERP 已授权店铺列表。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_packages", Title: "分页拉取订单包裹", Description: "按平台、店铺、状态与时间分页查询订单包裹、金额与物流单号。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_get_package_detail", Title: "查询订单包裹详情", Description: "按包裹 ID 查询完整收件人、商品明细、费用与履约状态。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_get_package_tracking", Title: "查询包裹物流轨迹", Description: "查询指定订单包裹的最新物流跟踪轨迹。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_after_sales", Title: "查询退货退款售后", Description: "分页查询店铺退货退款售后单及退款金额。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_collect_box", Title: "查询公共采集箱", Description: "分页查看公共采集箱中的待认领与已认领商品。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_warehouses", Title: "查询自营仓列表", Description: "查询妙手自营仓库名称、ID 与地址。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_goods_stock", Title: "查询自营仓库存", Description: "查询商品 SKU 的现有库存、可用库存、锁定与在途数量。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_list_purchases", Title: "查询采购单列表", Description: "查询妙手 ERP 采购单状态、供应商与到货进度。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_get_1688_skus", Title: "解析 1688 货源 SKU", Description: "按 1688 货源链接获取商品规格、SKU 编码与批发价。", RiskLevel: RiskL0Read},
				{Name: "miaoshou_collect_from_links", Title: "链接采集到公共采集箱", Description: "将货源链接批量采集至妙手公共采集箱。", RiskLevel: RiskL1Write},
				{Name: "miaoshou_claim_to_platform", Title: "认领至平台采集箱", Description: "将公共采集箱商品认领到 TK/TEMU/Shopee/OZON/SHEIN 等平台采集箱。", RiskLevel: RiskL1Write},
				{Name: "miaoshou_apply_tracking_no", Title: "包裹申请运单号", Description: "为指定订单包裹向物流商申请运单号。", RiskLevel: RiskL1Write, RiskNote: "会向物流渠道发起真实运单申请。"},
				{Name: "miaoshou_ship_packages", Title: "包裹执行发货", Description: "执行包裹发货并同步状态至电商平台。", RiskLevel: RiskL1Write, RiskNote: "会直接变更订单履约与平台发货状态。"},
				{Name: "miaoshou_create_1688_purchase", Title: "创建 1688 采购单", Description: "创建 1688 采购/代发单据。", RiskLevel: RiskL2Funds, RiskNote: "涉及采购货款资金支出，执行前务必核对货源账号、收件人、SKU 与金额。"},
				{Name: "miaoshou_order_1688", Title: "向 1688 正式下单", Description: "按采购单 ID 向 1688 发起真实下单。", RiskLevel: RiskL2Funds, RiskNote: "将直接触发 1688 真实采购下单，执行前必须人工确认。"},
				{Name: "miaoshou_call_api", Title: "通用妙手开放接口", Description: "自动签名 POST 调用妙手文档其余 100+ /open/v1/* 接口（含 AI 白底图、翻译、各平台发布等）。", RiskLevel: RiskL2Funds, RiskNote: "通用接口可能触发写入、发货或资金采购操作，请谨慎授权。"},
			},
			Tags:                []string{"电商", "ERP", "订单", "采集", "1688采购", "发货", "多店铺"},
			RecommendedBotSlugs: []string{"ecommerce-ops", "order-clerk"},
			BundleFile:          "miaoshou-erp-mcp.mjs",
			SortOrder:           30,
			Status:              StatusPublished,
		},
	}, nil
}

// legacyBuiltinBundleSHA256 lists previous untouched builtin seed bundle hashes that may be
// upgraded in place on startup without overwriting admin-customized items.
var legacyBuiltinBundleSHA256 = map[string]map[string]string{
	"miaoshou-erp": {
		"1.0.0": "d93a354139e1345989343a415d64cdc236694fb1293f4d3caea720d6f477d2d3",
	},
}

// EnsureSeedData idempotently seeds default categories and the initial 3 flagship MCP items
// (Amap, Feishu, Miaoshou ERP) with live-computed SHA256 hashes and sizes.
// Admin-edited rows are preserved; untouched legacy builtin versions are upgraded in place.
func (s *Service) EnsureSeedData(ctx context.Context) error {
	if err := s.available(); err != nil {
		return err
	}
	now := time.Now().UTC()

	for _, cat := range builtinCategories {
		_, err := s.db.ExecContext(ctx, `
			INSERT INTO donebot_mcp_market_categories (slug, name, description, icon_key, sort_order, enabled, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, TRUE, $6, $6)
			ON CONFLICT (slug) DO NOTHING`,
			cat.Slug, cat.Name, cat.Description, cat.IconKey, cat.SortOrder, now,
		)
		if err != nil {
			return fmt.Errorf("seed mcp category %s: %w", cat.Slug, err)
		}
	}

	catIDs := make(map[string]int64, len(builtinCategories))
	rows, err := s.db.QueryContext(ctx, `SELECT id, slug FROM donebot_mcp_market_categories`)
	if err != nil {
		return fmt.Errorf("query mcp categories for seeding: %w", err)
	}
	for rows.Next() {
		var id int64
		var slug string
		if err := rows.Scan(&id, &slug); err != nil {
			_ = rows.Close()
			return err
		}
		catIDs[slug] = id
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	specs, err := BuiltinSeedSpecs()
	if err != nil {
		return err
	}

	jc := s.jsonCast()
	insertSQL := fmt.Sprintf(`
		INSERT INTO donebot_mcp_market_items (
			id, slug, category_id, name, tagline, description, icon_key, icon_url,
			source_type, threshold_level, threshold_label, runtime_type, version, min_client_version,
			supports_multi_instance, requires_ip_whitelist, ip_whitelist_hint, console_url, docs_url,
			setup_steps_json, modes_json, tools_json, tags_json, recommended_bot_slugs_json,
			bundle_code, bundle_sha256, bundle_size, sort_order, status, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, $5, $6, $7, $8,
			$9, $10, $11, $12, $13, $14,
			$15, $16, $17, $18, $19,
			$20%s, $21%s, $22%s, $23%s, $24%s,
			$25, $26, $27, $28, $29, $30, $30
		) ON CONFLICT (slug) DO NOTHING`, jc, jc, jc, jc, jc)

	for _, item := range specs {
		catID, ok := catIDs[item.CategorySlug]
		if !ok {
			continue
		}
		bundleCode, err := readEmbeddedBundle(item.BundleFile)
		if err != nil {
			return err
		}
		bundleSHA, bundleSize := ComputeBundleMeta(bundleCode)

		stepsJSON, err := json.Marshal(item.SetupSteps)
		if err != nil {
			return err
		}
		modesJSON, err := json.Marshal(item.Modes)
		if err != nil {
			return err
		}
		toolsJSON, err := json.Marshal(item.Tools)
		if err != nil {
			return err
		}
		tagsJSON, err := json.Marshal(item.Tags)
		if err != nil {
			return err
		}
		recBotsJSON, err := json.Marshal(item.RecommendedBotSlugs)
		if err != nil {
			return err
		}

		if _, err := s.db.ExecContext(ctx, insertSQL,
			item.ID, item.Slug, catID, item.Name, item.Tagline, item.Description, item.IconKey, "",
			item.SourceType, item.ThresholdLevel, item.ThresholdLabel, item.RuntimeType, item.Version, item.MinClientVersion,
			item.SupportsMulti, item.RequiresIPWhitelist, item.IPWhitelistHint, item.ConsoleURL, item.DocsURL,
			string(stepsJSON), string(modesJSON), string(toolsJSON), string(tagsJSON), string(recBotsJSON),
			bundleCode, bundleSHA, bundleSize, item.SortOrder, item.Status, now,
		); err != nil {
			return fmt.Errorf("seed mcp item %s: %w", item.Slug, err)
		}

		if legacyVersions, ok := legacyBuiltinBundleSHA256[item.Slug]; ok && bundleSHA != "" {
			updateSQL := fmt.Sprintf(`
				UPDATE donebot_mcp_market_items
				SET tagline = $1, description = $2, threshold_label = $3, version = $4,
				    requires_ip_whitelist = $5, ip_whitelist_hint = $6,
				    setup_steps_json = $7%s, modes_json = $8%s, tools_json = $9%s, tags_json = $10%s,
				    bundle_code = $11, bundle_sha256 = $12, bundle_size = $13, updated_at = $14
				WHERE slug = $15 AND version = $16 AND bundle_sha256 = $17`, jc, jc, jc, jc)
			for oldVersion, oldSHA := range legacyVersions {
				if oldVersion == item.Version || oldSHA == bundleSHA {
					continue
				}
				if _, err := s.db.ExecContext(ctx, updateSQL,
					item.Tagline, item.Description, item.ThresholdLabel, item.Version,
					item.RequiresIPWhitelist, item.IPWhitelistHint,
					string(stepsJSON), string(modesJSON), string(toolsJSON), string(tagsJSON),
					bundleCode, bundleSHA, bundleSize, now,
					item.Slug, oldVersion, oldSHA,
				); err != nil {
					return fmt.Errorf("upgrade legacy seed mcp item %s: %w", item.Slug, err)
				}
			}
		}
	}

	s.seeded.Store(true)
	return nil
}
