package donebotmcpmarket

import "github.com/google/uuid"

func douyinSeedSpecs() []seedItemSpec {
	return []seedItemSpec{
		{
			ID:                  uuid.NewSHA1(uuid.NameSpaceURL, []byte("donebot:mcp-market:douyin-open")).String(),
			Slug:                "douyin-open",
			CategorySlug:        "media",
			Name:                "抖音官方 CLI",
			Tagline:             "官方 douyin-open-cli 薄外壳接入：扫码授权个人号，覆盖作品投稿、文稿拆解、V3 搜索、评论互动与 AI 分身",
			Description:         "直接封装抖音开放平台官方命令行工具 douyin-open-cli 与随包原生 SKILL.md 指南（零逆向、支持多账号隔离与 SHA-256 校验自动安装）。仅暴露 4 个高内聚原子工具，按需渐进式读取官方文档避免浪费上下文 Token；覆盖个人作品列表/详情/完整口播文稿提取、视频上传与投稿、V3 全域搜索与视觉以图搜内容、评论查询与回复、粉丝/喜欢/收藏与近 30 天观看历史，以及抖音 AI 分身（官方零代码托管 + Node.js 高代码自建 Agent）。",
			IconKey:             "douyin",
			SourceType:          SourceOfficial,
			ThresholdLevel:      ThresholdL2OAuth,
			ThresholdLabel:      "抖音官方 CLI · 扫码授权",
			RuntimeType:         RuntimeManagedBundle,
			Version:             "1.0.0",
			SupportsMulti:       true,
			RequiresIPWhitelist: false,
			ConsoleURL:          "https://developer.open-douyin.com/",
			DocsURL:             "https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html",
			SetupSteps: []SetupStep{
				{
					Step:        1,
					Title:       "一键安装或自动检测官方 douyin-open-cli",
					Description: "DoneBot 会自动从抖音官方 CDN 查询最新版本、校验 SHA-256 完整性并解压至专属目录（同时自带官方 SKILL.md 参考手册）；如本机已安装也可自动识别。",
					Tip:         "支持 macOS（arm64/x64）、Windows 与 Linux（amd64）；Linux arm64 受官方 PC 设备 SDK 限制暂不支持发起扫码。",
				},
				{
					Step:        2,
					Title:       "手机抖音「扫一扫」完成个人号授权",
					Description: "点击下方「生成抖音登录二维码」，使用手机抖音 App 扫一扫确认登录即可。当前仅支持抖音个人账号（暂不支持企业号），单次授权有效期约 1 天，过期后可一键重扫续期。",
					Tip:         "如需绑定多个抖音矩阵号，可新建多个实例并填写不同的 DOUYIN_PROFILE 名称；随时可在抖音「设置 → 授权管理」撤回授权。",
					LinkURL:     "https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html",
					LinkLabel:   "阅读官方 CLI 使用说明",
				},
				{
					Step:        3,
					Title:       "完成连通测试并授权给指定 Bot",
					Description: "连通测试通过后勾选允许使用该抖音账号的 Bot。底层已内置写保护护栏：投稿、发评、修改 AI 分身等写入操作均需先展示方案并经你确认才会执行。",
				},
			},
			Modes: []Mode{
				{
					ID:          "official-cli",
					Label:       "抖音官方 CLI（推荐 · 薄壳 + 原生 Skill）",
					Description: "自动校验并调用官方 douyin-open-cli 二进制，支持按 Profile 目录多账号隔离与 DoneBot Cloud 持久化。",
					Recommended: true,
					RuntimeType: RuntimeManagedBundle,
					Fields: []Field{
						{
							Key:         "DOUYIN_PROFILE",
							Label:       "账号隔离 Profile 名称",
							Placeholder: "default",
							HelpText:    "单账号保持 default 即可；绑定多个抖音矩阵号时为每个实例填写不同名称（如 main、shop2）。填 system 可复用本机终端默认登录态。",
							InputType:   "text",
							Required:    false,
							Secret:      false,
							Default:     "default",
						},
						{
							Key:         "DOUYIN_CLI_PATH",
							Label:       "CLI 可执行文件路径（可选）",
							Placeholder: "留空自动使用 DoneBot 托管安装或系统 PATH",
							HelpText:    "通常留空即可；仅当你需要指定自定义位置的 douyin-open-cli 可执行文件时填写。",
							InputType:   "text",
							Required:    false,
							Secret:      false,
						},
					},
				},
			},
			Tools: []Tool{
				{
					Name:        "douyin_guide",
					Title:       "按需查阅官方 CLI 指南",
					Description: "渐进式读取官方随包 SKILL.md 与各模块 references/*.md（支持按 section 章节关键词精准提取，避免长文档截断）。",
					RiskLevel:   RiskL0Read,
				},
				{
					Name:        "douyin_status",
					Title:       "查看安装与授权状态",
					Description: "检查 douyin-open-cli 版本、当前绑定的抖音账号昵称、授权有效期及权限范围，支持可选检查官方新版。",
					RiskLevel:   RiskL0Read,
				},
				{
					Name:        "douyin_auth",
					Title:       "非阻塞扫码授权管理",
					Description: "支持在对话中发起非阻塞扫码（begin 生成二维码 PNG）、核验授权（complete）、查看状态（status）与退出登录（logout）。",
					RiskLevel:   RiskL0Read,
				},
				{
					Name:        "douyin_cli",
					Title:       "受控执行抖音官方命令",
					Description: "覆盖作品查询/文稿提取/上传投稿、V3 全域搜索/图搜、评论读写、用户资料/收藏喜欢、观看历史及 AI 分身托管与高代码定制；内置写操作确认与禁用参数硬护栏。",
					RiskLevel:   RiskL1Write,
					RiskNote:    "发作品、发评论、创建/修改 AI 分身、上传部署代码等写入命令必须先展示具体方案并获用户明确确认（confirm_write: true）才会执行。",
				},
			},
			Tags:                []string{"抖音", "Douyin", "官方CLI", "短视频", "爆款拆解", "投稿", "AI分身", "评论运营"},
			RecommendedBotSlugs: []string{"video-director", "content-creator", "social-ops"},
			BundleFile:          "douyin-open-mcp.mjs",
			SortOrder:           520,
			Status:              StatusPublished,
		},
	}
}
