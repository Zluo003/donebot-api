package donebotmcpmarket

import (
	"crypto/sha256"
	"encoding/hex"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	infraerrors "github.com/Wei-Shaw/sub2api/internal/pkg/errors"
	"github.com/google/uuid"
)

const (
	MaxBundleBytes = 2 << 20 // 2 MiB

	SourceOfficial = "official"
	SourceDoneBot  = "donebot"

	ThresholdL1Free     = "L1_FREE"
	ThresholdL2OAuth    = "L2_OAUTH"
	ThresholdL3Business = "L3_BUSINESS"

	RuntimeRemoteHTTP    = "remote_http"
	RuntimeManagedBundle = "managed_bundle"
	RuntimeDual          = "dual"

	StatusPublished = "published"
	StatusDraft     = "draft"
	StatusDisabled  = "disabled"

	RiskL0Read  = "L0_READ"
	RiskL1Write = "L1_WRITE"
	RiskL2Funds = "L2_FUNDS"

	EventInstall   = "install"
	EventUpdate    = "update"
	EventUninstall = "uninstall"
	EventProbeOK   = "probe_ok"
	EventProbeFail = "probe_fail"
)

var (
	slugPattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	versionPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`)
	fieldKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
)

type Category struct {
	ID          int64     `json:"id"`
	Slug        string    `json:"slug"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	IconKey     string    `json:"icon_key"`
	SortOrder   int       `json:"sort_order"`
	Enabled     bool      `json:"enabled"`
	ItemCount   int       `json:"item_count"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

type SaveCategoryInput struct {
	ID          int64  `json:"id,omitempty"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	IconKey     string `json:"icon_key"`
	SortOrder   int    `json:"sort_order"`
	Enabled     *bool  `json:"enabled,omitempty"`
}

type SetupStep struct {
	Step        int    `json:"step"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Tip         string `json:"tip,omitempty"`
	LinkURL     string `json:"link_url,omitempty"`
	LinkLabel   string `json:"link_label,omitempty"`
}

type RemoteConfig struct {
	Transport       string            `json:"transport"`
	URLTemplate     string            `json:"url_template"`
	HeadersTemplate map[string]string `json:"headers_template,omitempty"`
}

type Field struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Placeholder string `json:"placeholder,omitempty"`
	HelpText    string `json:"help_text,omitempty"`
	InputType   string `json:"input_type,omitempty"`
	Required    bool   `json:"required"`
	Secret      bool   `json:"secret"`
	Default     string `json:"default,omitempty"`
}

type Mode struct {
	ID           string        `json:"id"`
	Label        string        `json:"label"`
	Description  string        `json:"description,omitempty"`
	Recommended  bool          `json:"recommended,omitempty"`
	RuntimeType  string        `json:"runtime_type"`
	RemoteConfig *RemoteConfig `json:"remote_config,omitempty"`
	Fields       []Field       `json:"fields"`
}

type Tool struct {
	Name        string `json:"name"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description"`
	RiskLevel   string `json:"risk_level"`
	RiskNote    string `json:"risk_note,omitempty"`
}

type ItemSummary struct {
	ID                  string    `json:"id"`
	Slug                string    `json:"slug"`
	CategoryID          int64     `json:"category_id"`
	CategorySlug        string    `json:"category_slug"`
	CategoryName        string    `json:"category_name"`
	Name                string    `json:"name"`
	Tagline             string    `json:"tagline"`
	Description         string    `json:"description"`
	IconKey             string    `json:"icon_key"`
	IconURL             string    `json:"icon_url"`
	SourceType          string    `json:"source_type"`
	ThresholdLevel      string    `json:"threshold_level"`
	ThresholdLabel      string    `json:"threshold_label"`
	RuntimeType         string    `json:"runtime_type"`
	Version             string    `json:"version"`
	MinClientVersion    string    `json:"min_client_version"`
	SupportsMulti       bool      `json:"supports_multi_instance"`
	RequiresIPWhitelist bool      `json:"requires_ip_whitelist"`
	IPWhitelistHint     string    `json:"ip_whitelist_hint"`
	ConsoleURL          string    `json:"console_url"`
	DocsURL             string    `json:"docs_url"`
	Tags                []string  `json:"tags"`
	RecommendedBotSlugs []string  `json:"recommended_bot_slugs"`
	HasBundle           bool      `json:"has_bundle"`
	BundleSHA256        string    `json:"bundle_sha256"`
	BundleSize          int64     `json:"bundle_size"`
	ModeCount           int       `json:"mode_count"`
	ToolCount           int       `json:"tool_count"`
	HasHighRiskTools    bool      `json:"has_high_risk_tools"`
	HighRiskToolCount   int       `json:"high_risk_tool_count"`
	MaxRiskLevel        string    `json:"max_risk_level"`
	SortOrder           int       `json:"sort_order"`
	Status              string    `json:"status"`
	InstallCount        int64     `json:"install_count"`
	ProbeOKCount        int64     `json:"probe_ok_count"`
	ProbeFailCount      int64     `json:"probe_fail_count"`
	ProbeSuccessRate    float64   `json:"probe_success_rate"`
	CreatedAt           time.Time `json:"created_at"`
	UpdatedAt           time.Time `json:"updated_at"`
}

type ItemDetail struct {
	ItemSummary
	SetupSteps []SetupStep `json:"setup_steps"`
	Modes      []Mode      `json:"modes"`
	Tools      []Tool      `json:"tools"`
}

type AdminItemDetail struct {
	ItemDetail
	BundleCode string `json:"bundle_code"`
}

type SaveItemInput struct {
	Slug                string      `json:"slug"`
	CategoryID          int64       `json:"category_id"`
	Name                string      `json:"name"`
	Tagline             string      `json:"tagline"`
	Description         string      `json:"description"`
	IconKey             string      `json:"icon_key"`
	IconURL             string      `json:"icon_url"`
	SourceType          string      `json:"source_type"`
	ThresholdLevel      string      `json:"threshold_level"`
	ThresholdLabel      string      `json:"threshold_label"`
	RuntimeType         string      `json:"runtime_type"`
	Version             string      `json:"version"`
	MinClientVersion    string      `json:"min_client_version"`
	SupportsMulti       bool        `json:"supports_multi_instance"`
	RequiresIPWhitelist bool        `json:"requires_ip_whitelist"`
	IPWhitelistHint     string      `json:"ip_whitelist_hint"`
	ConsoleURL          string      `json:"console_url"`
	DocsURL             string      `json:"docs_url"`
	SetupSteps          []SetupStep `json:"setup_steps"`
	Modes               []Mode      `json:"modes"`
	Tools               []Tool      `json:"tools"`
	Tags                []string    `json:"tags"`
	RecommendedBotSlugs []string    `json:"recommended_bot_slugs"`
	BundleCode          *string     `json:"bundle_code,omitempty"`
	SortOrder           int         `json:"sort_order"`
	Status              string      `json:"status"`
}

type ItemFilter struct {
	Category  string
	Threshold string
	Source    string
	Status    string
	Query     string
	Page      int
	PageSize  int
}

type EventInput struct {
	EventType string `json:"event_type"`
	Version   string `json:"version"`
	ErrorCode string `json:"error_code"`
}

type BundlePublishInput struct {
	Version    string `json:"version"`
	BundleCode string `json:"bundle_code"`
}

type BundlePublishResult struct {
	ID           string    `json:"id"`
	Slug         string    `json:"slug"`
	Version      string    `json:"version"`
	BundleSHA256 string    `json:"bundle_sha256"`
	BundleSize   int64     `json:"bundle_size"`
	UpdatedAt    time.Time `json:"updated_at"`
}

type BundlePayload struct {
	Slug    string
	Version string
	SHA256  string
	Size    int64
	Code    string
}

type Summary struct {
	TotalItems       int64   `json:"total_items"`
	PublishedItems   int64   `json:"published_items"`
	DraftItems       int64   `json:"draft_items"`
	DisabledItems    int64   `json:"disabled_items"`
	TotalCategories  int64   `json:"total_categories"`
	TotalInstalls    int64   `json:"total_installs"`
	TotalProbeOK     int64   `json:"total_probe_ok"`
	TotalProbeFail   int64   `json:"total_probe_fail"`
	ProbeSuccessRate float64 `json:"probe_success_rate"`
}

func ComputeBundleMeta(code string) (sha256Hex string, size int64) {
	if code == "" {
		return "", 0
	}
	raw := []byte(code)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), int64(len(raw))
}

func calcProbeSuccessRate(okCount, failCount int64) float64 {
	total := okCount + failCount
	if total <= 0 {
		return 0
	}
	return math.Round((float64(okCount)/float64(total))*10000) / 100
}

func validUUID(raw string) bool {
	_, err := uuid.Parse(strings.TrimSpace(raw))
	return err == nil
}

func validSlug(raw string) bool {
	return slugPattern.MatchString(strings.ToLower(strings.TrimSpace(raw)))
}

func validVersion(raw string) bool {
	return versionPattern.MatchString(strings.TrimSpace(raw))
}

func validSourceType(v string) bool {
	return v == SourceOfficial || v == SourceDoneBot
}

func validThresholdLevel(v string) bool {
	return v == ThresholdL1Free || v == ThresholdL2OAuth || v == ThresholdL3Business
}

func validRuntimeType(v string) bool {
	return v == RuntimeRemoteHTTP || v == RuntimeManagedBundle || v == RuntimeDual
}

func validStatus(v string) bool {
	return v == StatusPublished || v == StatusDraft || v == StatusDisabled
}

func validRiskLevel(v string) bool {
	return v == RiskL0Read || v == RiskL1Write || v == RiskL2Funds
}

func validEventType(v string) bool {
	switch v {
	case EventInstall, EventUpdate, EventUninstall, EventProbeOK, EventProbeFail:
		return true
	default:
		return false
	}
}

func defaultThresholdLabel(level string) string {
	switch level {
	case ThresholdL1Free:
		return "个人免费"
	case ThresholdL2OAuth:
		return "扫码 / 应用授权"
	case ThresholdL3Business:
		return "企业 / 商家凭据"
	default:
		return ""
	}
}

func computeToolStats(tools []Tool) (toolCount, highRiskCount int, maxRisk string) {
	toolCount = len(tools)
	maxRisk = RiskL0Read
	for _, t := range tools {
		switch t.RiskLevel {
		case RiskL2Funds:
			highRiskCount++
			maxRisk = RiskL2Funds
		case RiskL1Write:
			if maxRisk != RiskL2Funds {
				maxRisk = RiskL1Write
			}
		}
	}
	return toolCount, highRiskCount, maxRisk
}

func normalizeStringSlice(in []string, maxItems, maxRunes int) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if s == "" || utf8.RuneCountInString(s) > maxRunes {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
		if len(out) >= maxItems {
			break
		}
	}
	return out
}

func normalizeAndValidateModes(runtimeType string, modes []Mode) ([]Mode, error) {
	if len(modes) == 0 {
		return []Mode{}, nil
	}
	seenIDs := make(map[string]struct{}, len(modes))
	out := make([]Mode, 0, len(modes))
	for i, m := range modes {
		id := strings.ToLower(strings.TrimSpace(m.ID))
		if !validSlug(id) {
			return nil, infraerrors.BadRequest("MCP_MODE_INVALID", "连接模式 ID 仅支持小写字母、数字、短横线或下划线。")
		}
		if _, dup := seenIDs[id]; dup {
			return nil, infraerrors.BadRequest("MCP_MODE_DUPLICATE", "连接模式 ID 不能重复："+id)
		}
		seenIDs[id] = struct{}{}
		label := strings.TrimSpace(m.Label)
		if label == "" {
			return nil, infraerrors.BadRequest("MCP_MODE_INVALID", "连接模式缺少名称。")
		}
		modeRuntime := strings.TrimSpace(m.RuntimeType)
		if modeRuntime == "" {
			if runtimeType == RuntimeManagedBundle {
				modeRuntime = RuntimeManagedBundle
			} else {
				modeRuntime = RuntimeRemoteHTTP
			}
		}
		if modeRuntime != RuntimeRemoteHTTP && modeRuntime != RuntimeManagedBundle {
			return nil, infraerrors.BadRequest("MCP_MODE_INVALID", "连接模式运行类型仅支持 remote_http 或 managed_bundle。")
		}
		var remoteCfg *RemoteConfig
		if modeRuntime == RuntimeRemoteHTTP {
			if m.RemoteConfig == nil || strings.TrimSpace(m.RemoteConfig.URLTemplate) == "" {
				return nil, infraerrors.BadRequest("MCP_MODE_INVALID", "remote_http 模式必须填写 remote_config.url_template。")
			}
			transport := strings.ToLower(strings.TrimSpace(m.RemoteConfig.Transport))
			if transport == "" {
				transport = "http"
			}
			if transport != "http" && transport != "sse" {
				return nil, infraerrors.BadRequest("MCP_MODE_INVALID", "remote_config.transport 仅支持 http 或 sse。")
			}
			hdrs := map[string]string{}
			for k, v := range m.RemoteConfig.HeadersTemplate {
				tk := strings.TrimSpace(k)
				if tk != "" {
					hdrs[tk] = strings.TrimSpace(v)
				}
			}
			remoteCfg = &RemoteConfig{
				Transport:       transport,
				URLTemplate:     strings.TrimSpace(m.RemoteConfig.URLTemplate),
				HeadersTemplate: hdrs,
			}
		}
		fields := make([]Field, 0, len(m.Fields))
		seenFields := make(map[string]struct{}, len(m.Fields))
		for _, f := range m.Fields {
			key := strings.TrimSpace(f.Key)
			if !fieldKeyPattern.MatchString(key) {
				return nil, infraerrors.BadRequest("MCP_FIELD_INVALID", "字段 key 须为合法环境变量名（字母/下划线开头）："+key)
			}
			if _, dup := seenFields[key]; dup {
				return nil, infraerrors.BadRequest("MCP_FIELD_DUPLICATE", "同一模式下字段 key 重复："+key)
			}
			seenFields[key] = struct{}{}
			fLabel := strings.TrimSpace(f.Label)
			if fLabel == "" {
				fLabel = key
			}
			inputType := strings.ToLower(strings.TrimSpace(f.InputType))
			if inputType == "" {
				if f.Secret {
					inputType = "password"
				} else {
					inputType = "text"
				}
			}
			if inputType != "text" && inputType != "password" && inputType != "url" {
				return nil, infraerrors.BadRequest("MCP_FIELD_INVALID", "字段 input_type 仅支持 text、password 或 url。")
			}
			fields = append(fields, Field{
				Key:         key,
				Label:       fLabel,
				Placeholder: strings.TrimSpace(f.Placeholder),
				HelpText:    strings.TrimSpace(f.HelpText),
				InputType:   inputType,
				Required:    f.Required,
				Secret:      f.Secret,
				Default:     strings.TrimSpace(f.Default),
			})
		}
		out = append(out, Mode{
			ID:           id,
			Label:        label,
			Description:  strings.TrimSpace(m.Description),
			Recommended:  m.Recommended || (len(modes) == 1 && i == 0),
			RuntimeType:  modeRuntime,
			RemoteConfig: remoteCfg,
			Fields:       fields,
		})
	}
	return out, nil
}

func normalizeAndValidateSetupSteps(steps []SetupStep) []SetupStep {
	if len(steps) == 0 {
		return []SetupStep{}
	}
	out := make([]SetupStep, 0, len(steps))
	for _, s := range steps {
		title := strings.TrimSpace(s.Title)
		desc := strings.TrimSpace(s.Description)
		if title == "" && desc == "" {
			continue
		}
		out = append(out, SetupStep{
			Step:        len(out) + 1,
			Title:       title,
			Description: desc,
			Tip:         strings.TrimSpace(s.Tip),
			LinkURL:     strings.TrimSpace(s.LinkURL),
			LinkLabel:   strings.TrimSpace(s.LinkLabel),
		})
	}
	return out
}

func normalizeAndValidateTools(tools []Tool) ([]Tool, error) {
	if len(tools) == 0 {
		return []Tool{}, nil
	}
	seen := make(map[string]struct{}, len(tools))
	out := make([]Tool, 0, len(tools))
	for _, t := range tools {
		name := strings.TrimSpace(t.Name)
		if name == "" {
			return nil, infraerrors.BadRequest("MCP_TOOL_INVALID", "工具名称不能为空。")
		}
		if _, dup := seen[name]; dup {
			return nil, infraerrors.BadRequest("MCP_TOOL_DUPLICATE", "工具名称重复："+name)
		}
		seen[name] = struct{}{}
		risk := strings.TrimSpace(t.RiskLevel)
		if risk == "" {
			risk = RiskL0Read
		}
		if !validRiskLevel(risk) {
			return nil, infraerrors.BadRequest("MCP_TOOL_INVALID", "工具风险等级仅支持 L0_READ、L1_WRITE 或 L2_FUNDS。")
		}
		out = append(out, Tool{
			Name:        name,
			Title:       strings.TrimSpace(t.Title),
			Description: strings.TrimSpace(t.Description),
			RiskLevel:   risk,
			RiskNote:    strings.TrimSpace(t.RiskNote),
		})
	}
	return out, nil
}

func needsBundleForRuntime(runtimeType string, modes []Mode) bool {
	if runtimeType == RuntimeManagedBundle || runtimeType == RuntimeDual {
		return true
	}
	for _, m := range modes {
		if m.RuntimeType == RuntimeManagedBundle {
			return true
		}
	}
	return false
}
