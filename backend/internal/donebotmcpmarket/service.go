package donebotmcpmarket

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	infraerrors "github.com/Wei-Shaw/sub2api/internal/pkg/errors"
	"github.com/google/uuid"
)

type Service struct {
	db       *sql.DB
	enabled  bool
	autoSeed bool
	seeded   atomic.Bool
	seedMu   sync.Mutex
}

var (
	sharedMu  sync.Mutex
	sharedMap = map[*sql.DB]*Service{}
)

// New creates a Service instance without automatically running startup seeding.
// Call EnsureSeedData(ctx) explicitly in tests or use Shared(db, enabled) for production wiring.
func New(db *sql.DB, enabled bool) *Service {
	return &Service{
		db:      db,
		enabled: enabled,
	}
}

// Shared returns a process-wide Service per *sql.DB and performs idempotent seed synchronization.
func Shared(db *sql.DB, enabled bool) *Service {
	if db == nil {
		return New(nil, false)
	}
	sharedMu.Lock()
	defer sharedMu.Unlock()
	if existing, ok := sharedMap[db]; ok {
		if enabled && !existing.enabled {
			existing.enabled = true
			existing.autoSeed = true
			existing.trySeedOnStartup()
		}
		return existing
	}
	svc := &Service{
		db:       db,
		enabled:  enabled,
		autoSeed: enabled,
	}
	if enabled {
		svc.trySeedOnStartup()
	}
	sharedMap[db] = svc
	return svc
}

func (s *Service) trySeedOnStartup() {
	if !s.Enabled() || s.seeded.Load() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.EnsureSeedData(ctx); err != nil {
		log.Printf("[WARN] donebotmcpmarket initial seed deferred: %v", err)
	}
}

func (s *Service) ensureSeeded(ctx context.Context) {
	if !s.autoSeed || s.seeded.Load() || !s.Enabled() {
		return
	}
	s.seedMu.Lock()
	defer s.seedMu.Unlock()
	if s.seeded.Load() {
		return
	}
	if err := s.EnsureSeedData(ctx); err != nil {
		log.Printf("[WARN] donebotmcpmarket lazy seed failed: %v", err)
	}
}

func (s *Service) Enabled() bool {
	return s != nil && s.enabled && s.db != nil
}

func (s *Service) available() error {
	if !s.Enabled() {
		return infraerrors.ServiceUnavailable("MCP_MARKET_UNAVAILABLE", "MCP 市场服务暂不可用。")
	}
	return nil
}

func (s *Service) jsonCast() string {
	if s == nil || s.db == nil {
		return "::jsonb"
	}
	if strings.Contains(strings.ToLower(fmt.Sprintf("%T", s.db.Driver())), "sqlite") {
		return ""
	}
	return "::jsonb"
}

func isDuplicateErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "duplicate") || strings.Contains(msg, "unique")
}

// --- Categories ---

func (s *Service) ListCategories(ctx context.Context, includeDisabled bool) ([]Category, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	countJoin := `LEFT JOIN donebot_mcp_market_items i ON i.category_id = c.id AND i.status = 'published'`
	if includeDisabled {
		countJoin = `LEFT JOIN donebot_mcp_market_items i ON i.category_id = c.id`
	}
	query := `
		SELECT c.id, c.slug, c.name, c.description, c.icon_key, c.sort_order, c.enabled,
		       COUNT(i.id), c.created_at, c.updated_at
		FROM donebot_mcp_market_categories c
		` + countJoin
	if !includeDisabled {
		query += ` WHERE c.enabled = TRUE`
	}
	query += ` GROUP BY c.id ORDER BY c.sort_order ASC, c.id ASC`

	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]Category, 0)
	for rows.Next() {
		var item Category
		if err := rows.Scan(
			&item.ID, &item.Slug, &item.Name, &item.Description, &item.IconKey,
			&item.SortOrder, &item.Enabled, &item.ItemCount, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Service) SaveCategory(ctx context.Context, in SaveCategoryInput) (*Category, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !validSlug(slug) {
		return nil, infraerrors.BadRequest("MCP_CATEGORY_INVALID", "分类标识仅支持小写字母、数字、短横线或下划线。")
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || utf8.RuneCountInString(name) > 80 {
		return nil, infraerrors.BadRequest("MCP_CATEGORY_INVALID", "请填写有效的分类名称（不超过 80 字）。")
	}
	desc := strings.TrimSpace(in.Description)
	if utf8.RuneCountInString(desc) > 240 {
		return nil, infraerrors.BadRequest("MCP_CATEGORY_INVALID", "分类简介不能超过 240 字。")
	}
	iconKey := strings.TrimSpace(in.IconKey)
	if utf8.RuneCountInString(iconKey) > 64 {
		return nil, infraerrors.BadRequest("MCP_CATEGORY_INVALID", "分类图标标识不能超过 64 字符。")
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	now := time.Now().UTC()

	var item Category
	var err error
	if in.ID > 0 {
		err = s.db.QueryRowContext(ctx, `
			UPDATE donebot_mcp_market_categories
			SET slug = $1, name = $2, description = $3, icon_key = $4, sort_order = $5, enabled = $6, updated_at = $7
			WHERE id = $8
			RETURNING id, slug, name, description, icon_key, sort_order, enabled, created_at, updated_at`,
			slug, name, desc, iconKey, in.SortOrder, enabled, now, in.ID,
		).Scan(
			&item.ID, &item.Slug, &item.Name, &item.Description, &item.IconKey,
			&item.SortOrder, &item.Enabled, &item.CreatedAt, &item.UpdatedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, infraerrors.NotFound("MCP_CATEGORY_NOT_FOUND", "分类不存在。")
		}
	} else {
		err = s.db.QueryRowContext(ctx, `
			INSERT INTO donebot_mcp_market_categories (slug, name, description, icon_key, sort_order, enabled, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
			RETURNING id, slug, name, description, icon_key, sort_order, enabled, created_at, updated_at`,
			slug, name, desc, iconKey, in.SortOrder, enabled, now,
		).Scan(
			&item.ID, &item.Slug, &item.Name, &item.Description, &item.IconKey,
			&item.SortOrder, &item.Enabled, &item.CreatedAt, &item.UpdatedAt,
		)
	}
	if err != nil {
		if isDuplicateErr(err) {
			return nil, infraerrors.Conflict("MCP_CATEGORY_EXISTS", "分类标识已存在，请更换。")
		}
		return nil, err
	}
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM donebot_mcp_market_items WHERE category_id = $1`, item.ID).Scan(&item.ItemCount)
	return &item, nil
}

func (s *Service) DeleteCategory(ctx context.Context, id int64) error {
	if err := s.available(); err != nil {
		return err
	}
	s.ensureSeeded(ctx)

	var used int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM donebot_mcp_market_items WHERE category_id = $1`, id).Scan(&used); err != nil {
		return err
	}
	if used > 0 {
		return infraerrors.Conflict("MCP_CATEGORY_IN_USE", "该分类下仍有 MCP 条目，无法删除；可以先设为停用。")
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM donebot_mcp_market_categories WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return infraerrors.NotFound("MCP_CATEGORY_NOT_FOUND", "分类不存在。")
	}
	return nil
}

// --- Items (User & Admin Read) ---

type rawItemRow struct {
	id                  string
	slug                string
	categoryID          int64
	categorySlug        string
	categoryName        string
	name                string
	tagline             string
	description         string
	iconKey             string
	iconURL             string
	sourceType          string
	thresholdLevel      string
	thresholdLabel      string
	runtimeType         string
	version             string
	minClientVersion    string
	supportsMulti       bool
	requiresIPWhitelist bool
	ipWhitelistHint     string
	consoleURL          string
	docsURL             string
	setupStepsRaw       []byte
	modesRaw            []byte
	toolsRaw            []byte
	tagsRaw             []byte
	recommendedBotsRaw  []byte
	bundleCode          string
	bundleSHA256        string
	bundleSize          int64
	sortOrder           int
	status              string
	installCount        int64
	probeOKCount        int64
	probeFailCount      int64
	createdAt           time.Time
	updatedAt           time.Time
}

func (r *rawItemRow) toAdminDetail() AdminItemDetail {
	var steps []SetupStep
	_ = json.Unmarshal(r.setupStepsRaw, &steps)
	if steps == nil {
		steps = []SetupStep{}
	}
	var modes []Mode
	_ = json.Unmarshal(r.modesRaw, &modes)
	if modes == nil {
		modes = []Mode{}
	}
	for i := range modes {
		if modes[i].Fields == nil {
			modes[i].Fields = []Field{}
		}
	}
	var tools []Tool
	_ = json.Unmarshal(r.toolsRaw, &tools)
	if tools == nil {
		tools = []Tool{}
	}
	var tags []string
	_ = json.Unmarshal(r.tagsRaw, &tags)
	if tags == nil {
		tags = []string{}
	}
	var recBots []string
	_ = json.Unmarshal(r.recommendedBotsRaw, &recBots)
	if recBots == nil {
		recBots = []string{}
	}

	toolCount, highRiskCount, maxRisk := computeToolStats(tools)
	summary := ItemSummary{
		ID:                  r.id,
		Slug:                r.slug,
		CategoryID:          r.categoryID,
		CategorySlug:        r.categorySlug,
		CategoryName:        r.categoryName,
		Name:                r.name,
		Tagline:             r.tagline,
		Description:         r.description,
		IconKey:             r.iconKey,
		IconURL:             r.iconURL,
		SourceType:          r.sourceType,
		ThresholdLevel:      r.thresholdLevel,
		ThresholdLabel:      r.thresholdLabel,
		RuntimeType:         r.runtimeType,
		Version:             r.version,
		MinClientVersion:    r.minClientVersion,
		SupportsMulti:       r.supportsMulti,
		RequiresIPWhitelist: r.requiresIPWhitelist,
		IPWhitelistHint:     r.ipWhitelistHint,
		ConsoleURL:          r.consoleURL,
		DocsURL:             r.docsURL,
		Tags:                tags,
		RecommendedBotSlugs: recBots,
		HasBundle:           r.bundleSize > 0 && r.bundleSHA256 != "",
		BundleSHA256:        r.bundleSHA256,
		BundleSize:          r.bundleSize,
		ModeCount:           len(modes),
		ToolCount:           toolCount,
		HasHighRiskTools:    highRiskCount > 0,
		HighRiskToolCount:   highRiskCount,
		MaxRiskLevel:        maxRisk,
		SortOrder:           r.sortOrder,
		Status:              r.status,
		InstallCount:        r.installCount,
		ProbeOKCount:        r.probeOKCount,
		ProbeFailCount:      r.probeFailCount,
		ProbeSuccessRate:    calcProbeSuccessRate(r.probeOKCount, r.probeFailCount),
		CreatedAt:           r.createdAt,
		UpdatedAt:           r.updatedAt,
	}
	return AdminItemDetail{
		ItemDetail: ItemDetail{
			ItemSummary: summary,
			SetupSteps:  steps,
			Modes:       modes,
			Tools:       tools,
		},
		BundleCode: r.bundleCode,
	}
}

func (s *Service) ListItems(ctx context.Context, filter ItemFilter, adminView bool) ([]ItemSummary, int64, error) {
	if err := s.available(); err != nil {
		return nil, 0, err
	}
	s.ensureSeeded(ctx)

	page := filter.Page
	if page <= 0 {
		page = 1
	}
	pageSize := filter.PageSize
	if pageSize <= 0 {
		pageSize = 20
	}
	if pageSize > 100 {
		pageSize = 100
	}

	where := make([]string, 0, 6)
	args := make([]any, 0, 8)
	argIdx := 1

	if !adminView {
		where = append(where, "i.status = 'published'")
		where = append(where, "c.enabled = TRUE")
	} else if st := strings.TrimSpace(filter.Status); st != "" && validStatus(st) {
		where = append(where, fmt.Sprintf("i.status = $%d", argIdx))
		args = append(args, st)
		argIdx++
	}

	if cat := strings.TrimSpace(filter.Category); cat != "" && cat != "all" {
		if id, err := strconv.ParseInt(cat, 10, 64); err == nil && id > 0 {
			where = append(where, fmt.Sprintf("i.category_id = $%d", argIdx))
			args = append(args, id)
			argIdx++
		} else {
			where = append(where, fmt.Sprintf("c.slug = $%d", argIdx))
			args = append(args, strings.ToLower(cat))
			argIdx++
		}
	}

	if th := strings.TrimSpace(filter.Threshold); th != "" && th != "all" {
		where = append(where, fmt.Sprintf("i.threshold_level = $%d", argIdx))
		args = append(args, th)
		argIdx++
	}

	if src := strings.TrimSpace(filter.Source); src != "" && src != "all" {
		where = append(where, fmt.Sprintf("i.source_type = $%d", argIdx))
		args = append(args, src)
		argIdx++
	}

	if q := strings.ToLower(strings.TrimSpace(filter.Query)); q != "" {
		like := "%" + q + "%"
		where = append(where, fmt.Sprintf(
			"(LOWER(i.name) LIKE $%d OR LOWER(i.slug) LIKE $%d OR LOWER(i.tagline) LIKE $%d OR LOWER(i.description) LIKE $%d OR LOWER(CAST(i.tags_json AS TEXT)) LIKE $%d)",
			argIdx, argIdx, argIdx, argIdx, argIdx,
		))
		args = append(args, like)
		argIdx++
	}

	whereSQL := ""
	if len(where) > 0 {
		whereSQL = " WHERE " + strings.Join(where, " AND ")
	}

	var total int64
	countSQL := `
		SELECT COUNT(*)
		FROM donebot_mcp_market_items i
		JOIN donebot_mcp_market_categories c ON c.id = i.category_id` + whereSQL
	if err := s.db.QueryRowContext(ctx, countSQL, args...).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (page - 1) * pageSize
	querySQL := fmt.Sprintf(`
		SELECT i.id, i.slug, i.category_id, c.slug, c.name, i.name, i.tagline, i.description,
		       i.icon_key, i.icon_url, i.source_type, i.threshold_level, i.threshold_label,
		       i.runtime_type, i.version, i.min_client_version, i.supports_multi_instance,
		       i.requires_ip_whitelist, i.ip_whitelist_hint, i.console_url, i.docs_url,
		       i.modes_json, i.tools_json, i.tags_json, i.recommended_bot_slugs_json,
		       i.bundle_sha256, i.bundle_size, i.sort_order, i.status,
		       i.install_count, i.probe_ok_count, i.probe_fail_count, i.created_at, i.updated_at
		FROM donebot_mcp_market_items i
		JOIN donebot_mcp_market_categories c ON c.id = i.category_id
		%s
		ORDER BY i.sort_order ASC, i.install_count DESC, i.updated_at DESC
		LIMIT $%d OFFSET $%d`, whereSQL, argIdx, argIdx+1)
	queryArgs := append(append([]any{}, args...), pageSize, offset)

	rows, err := s.db.QueryContext(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = rows.Close() }()

	items := make([]ItemSummary, 0)
	for rows.Next() {
		var r rawItemRow
		if err := rows.Scan(
			&r.id, &r.slug, &r.categoryID, &r.categorySlug, &r.categoryName,
			&r.name, &r.tagline, &r.description, &r.iconKey, &r.iconURL,
			&r.sourceType, &r.thresholdLevel, &r.thresholdLabel,
			&r.runtimeType, &r.version, &r.minClientVersion, &r.supportsMulti,
			&r.requiresIPWhitelist, &r.ipWhitelistHint, &r.consoleURL, &r.docsURL,
			&r.modesRaw, &r.toolsRaw, &r.tagsRaw, &r.recommendedBotsRaw,
			&r.bundleSHA256, &r.bundleSize, &r.sortOrder, &r.status,
			&r.installCount, &r.probeOKCount, &r.probeFailCount, &r.createdAt, &r.updatedAt,
		); err != nil {
			return nil, 0, err
		}
		items = append(items, r.toAdminDetail().ItemSummary)
	}
	return items, total, rows.Err()
}

func (s *Service) getRawItem(ctx context.Context, idOrSlug string, publishedOnly bool) (*rawItemRow, error) {
	key := strings.TrimSpace(idOrSlug)
	if key == "" {
		return nil, infraerrors.NotFound("MCP_ITEM_NOT_FOUND", "MCP 条目不存在。")
	}

	cond := "i.slug = $1"
	arg := strings.ToLower(key)
	if validUUID(key) {
		cond = "i.id = $1"
		arg = key
	}
	if publishedOnly {
		cond += " AND i.status = 'published' AND c.enabled = TRUE"
	}

	query := `
		SELECT i.id, i.slug, i.category_id, c.slug, c.name, i.name, i.tagline, i.description,
		       i.icon_key, i.icon_url, i.source_type, i.threshold_level, i.threshold_label,
		       i.runtime_type, i.version, i.min_client_version, i.supports_multi_instance,
		       i.requires_ip_whitelist, i.ip_whitelist_hint, i.console_url, i.docs_url,
		       i.setup_steps_json, i.modes_json, i.tools_json, i.tags_json, i.recommended_bot_slugs_json,
		       i.bundle_code, i.bundle_sha256, i.bundle_size, i.sort_order, i.status,
		       i.install_count, i.probe_ok_count, i.probe_fail_count, i.created_at, i.updated_at
		FROM donebot_mcp_market_items i
		JOIN donebot_mcp_market_categories c ON c.id = i.category_id
		WHERE ` + cond

	var r rawItemRow
	err := s.db.QueryRowContext(ctx, query, arg).Scan(
		&r.id, &r.slug, &r.categoryID, &r.categorySlug, &r.categoryName,
		&r.name, &r.tagline, &r.description, &r.iconKey, &r.iconURL,
		&r.sourceType, &r.thresholdLevel, &r.thresholdLabel,
		&r.runtimeType, &r.version, &r.minClientVersion, &r.supportsMulti,
		&r.requiresIPWhitelist, &r.ipWhitelistHint, &r.consoleURL, &r.docsURL,
		&r.setupStepsRaw, &r.modesRaw, &r.toolsRaw, &r.tagsRaw, &r.recommendedBotsRaw,
		&r.bundleCode, &r.bundleSHA256, &r.bundleSize, &r.sortOrder, &r.status,
		&r.installCount, &r.probeOKCount, &r.probeFailCount, &r.createdAt, &r.updatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, infraerrors.NotFound("MCP_ITEM_NOT_FOUND", "MCP 条目不存在或未上架。")
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func (s *Service) GetPublishedItemBySlug(ctx context.Context, slug string) (*ItemDetail, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	r, err := s.getRawItem(ctx, slug, true)
	if err != nil {
		return nil, err
	}
	detail := r.toAdminDetail().ItemDetail
	return &detail, nil
}

func (s *Service) GetAdminItem(ctx context.Context, idOrSlug string) (*AdminItemDetail, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	r, err := s.getRawItem(ctx, idOrSlug, false)
	if err != nil {
		return nil, err
	}
	detail := r.toAdminDetail()
	return &detail, nil
}

func (s *Service) GetPublishedBundle(ctx context.Context, slug, requestedVersion string) (*BundlePayload, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	r, err := s.getRawItem(ctx, slug, true)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(r.bundleCode) == "" {
		return nil, infraerrors.NotFound("MCP_BUNDLE_NOT_FOUND", "该 MCP 条目未配置托管脚本包。")
	}
	if v := strings.TrimSpace(requestedVersion); v != "" && v != r.version {
		return nil, infraerrors.NotFound("MCP_BUNDLE_VERSION_NOT_FOUND", "未找到指定版本的托管脚本包。")
	}
	shaHex := r.bundleSHA256
	size := r.bundleSize
	if shaHex == "" || size <= 0 {
		shaHex, size = ComputeBundleMeta(r.bundleCode)
	}
	return &BundlePayload{
		Slug:    r.slug,
		Version: r.version,
		SHA256:  shaHex,
		Size:    size,
		Code:    r.bundleCode,
	}, nil
}

// --- Events ---

func (s *Service) RecordEvent(ctx context.Context, slug string, userID int64, in EventInput) error {
	if err := s.available(); err != nil {
		return err
	}
	s.ensureSeeded(ctx)

	eventType := strings.TrimSpace(in.EventType)
	if !validEventType(eventType) {
		return infraerrors.BadRequest("MCP_EVENT_INVALID", "不支持的事件类型，仅支持 install/update/uninstall/probe_ok/probe_fail。")
	}
	version := strings.TrimSpace(in.Version)
	if len(version) > 32 {
		version = version[:32]
	}
	errorCode := strings.TrimSpace(in.ErrorCode)
	if len(errorCode) > 80 {
		errorCode = errorCode[:80]
	}

	r, err := s.getRawItem(ctx, slug, true)
	if err != nil {
		return err
	}
	if version == "" {
		version = r.version
	}

	now := time.Now().UTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO donebot_mcp_market_events (item_id, user_id, event_type, version, error_code, created_at)
		VALUES ($1, $2, $3, $4, $5, $6)`,
		r.id, userID, eventType, version, errorCode, now,
	); err != nil {
		return err
	}

	switch eventType {
	case EventInstall:
		if _, err := tx.ExecContext(ctx, `UPDATE donebot_mcp_market_items SET install_count = install_count + 1, updated_at = $1 WHERE id = $2`, now, r.id); err != nil {
			return err
		}
	case EventProbeOK:
		if _, err := tx.ExecContext(ctx, `UPDATE donebot_mcp_market_items SET probe_ok_count = probe_ok_count + 1, updated_at = $1 WHERE id = $2`, now, r.id); err != nil {
			return err
		}
	case EventProbeFail:
		if _, err := tx.ExecContext(ctx, `UPDATE donebot_mcp_market_items SET probe_fail_count = probe_fail_count + 1, updated_at = $1 WHERE id = $2`, now, r.id); err != nil {
			return err
		}
	}

	return tx.Commit()
}

// --- Admin Summary & Item Mutations ---

func (s *Service) AdminSummary(ctx context.Context) (*Summary, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	var out Summary
	err := s.db.QueryRowContext(ctx, `
		SELECT
			COUNT(*),
			COALESCE(SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(install_count), 0),
			COALESCE(SUM(probe_ok_count), 0),
			COALESCE(SUM(probe_fail_count), 0)
		FROM donebot_mcp_market_items`,
	).Scan(
		&out.TotalItems, &out.PublishedItems, &out.DraftItems, &out.DisabledItems,
		&out.TotalInstalls, &out.TotalProbeOK, &out.TotalProbeFail,
	)
	if err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM donebot_mcp_market_categories`).Scan(&out.TotalCategories); err != nil {
		return nil, err
	}
	out.ProbeSuccessRate = calcProbeSuccessRate(out.TotalProbeOK, out.TotalProbeFail)
	return &out, nil
}

type validatedItemFields struct {
	slug                string
	categoryID          int64
	name                string
	tagline             string
	description         string
	iconKey             string
	iconURL             string
	sourceType          string
	thresholdLevel      string
	thresholdLabel      string
	runtimeType         string
	version             string
	minClientVersion    string
	supportsMulti       bool
	requiresIPWhitelist bool
	ipWhitelistHint     string
	consoleURL          string
	docsURL             string
	setupStepsJSON      string
	modesJSON           string
	toolsJSON           string
	tagsJSON            string
	recommendedBotsJSON string
	modes               []Mode
	sortOrder           int
	status              string
}

func (s *Service) validateSaveItemInput(ctx context.Context, in SaveItemInput, existingBundle string) (*validatedItemFields, error) {
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !validSlug(slug) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "条目标识 slug 仅支持小写字母、数字、短横线或下划线。")
	}
	if in.CategoryID <= 0 {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "请选择所属分类。")
	}
	var catExists int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM donebot_mcp_market_categories WHERE id = $1`, in.CategoryID).Scan(&catExists); err != nil {
		return nil, err
	}
	if catExists == 0 {
		return nil, infraerrors.BadRequest("MCP_CATEGORY_NOT_FOUND", "所选分类不存在。")
	}
	name := strings.TrimSpace(in.Name)
	if name == "" || utf8.RuneCountInString(name) > 120 {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "请填写有效的 MCP 服务名称（不超过 120 字）。")
	}
	tagline := strings.TrimSpace(in.Tagline)
	if utf8.RuneCountInString(tagline) > 200 {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "一句话简介不能超过 200 字。")
	}
	sourceType := strings.TrimSpace(in.SourceType)
	if sourceType == "" {
		sourceType = SourceDoneBot
	}
	if !validSourceType(sourceType) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "source_type 仅支持 official 或 donebot。")
	}
	thresholdLevel := strings.TrimSpace(in.ThresholdLevel)
	if thresholdLevel == "" {
		thresholdLevel = ThresholdL1Free
	}
	if !validThresholdLevel(thresholdLevel) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "threshold_level 仅支持 L1_FREE、L2_OAUTH 或 L3_BUSINESS。")
	}
	thresholdLabel := strings.TrimSpace(in.ThresholdLabel)
	if thresholdLabel == "" {
		thresholdLabel = defaultThresholdLabel(thresholdLevel)
	}
	runtimeType := strings.TrimSpace(in.RuntimeType)
	if runtimeType == "" {
		runtimeType = RuntimeRemoteHTTP
	}
	if !validRuntimeType(runtimeType) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "runtime_type 仅支持 remote_http、managed_bundle 或 dual。")
	}
	version := strings.TrimSpace(in.Version)
	if version == "" {
		version = "1.0.0"
	}
	if !validVersion(version) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "版本号格式无效（例如 1.0.0）。")
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = StatusDraft
	}
	if !validStatus(status) {
		return nil, infraerrors.BadRequest("MCP_ITEM_INVALID", "status 仅支持 published、draft 或 disabled。")
	}

	steps := normalizeAndValidateSetupSteps(in.SetupSteps)
	modes, err := normalizeAndValidateModes(runtimeType, in.Modes)
	if err != nil {
		return nil, err
	}
	tools, err := normalizeAndValidateTools(in.Tools)
	if err != nil {
		return nil, err
	}
	tags := normalizeStringSlice(in.Tags, 12, 32)
	recBots := normalizeStringSlice(in.RecommendedBotSlugs, 12, 64)

	bundleCandidate := existingBundle
	if in.BundleCode != nil {
		bundleCandidate = *in.BundleCode
		if len([]byte(bundleCandidate)) > MaxBundleBytes {
			return nil, infraerrors.BadRequest("MCP_BUNDLE_TOO_LARGE", "托管脚本包大小不能超过 2MB。")
		}
	}
	if status == StatusPublished && needsBundleForRuntime(runtimeType, modes) && strings.TrimSpace(bundleCandidate) == "" {
		return nil, infraerrors.BadRequest("MCP_BUNDLE_REQUIRED", "包含托管脚本模式（managed_bundle）的条目在上架前必须先上传脚本包。")
	}

	stepsJSON, _ := json.Marshal(steps)
	modesJSON, _ := json.Marshal(modes)
	toolsJSON, _ := json.Marshal(tools)
	tagsJSON, _ := json.Marshal(tags)
	recBotsJSON, _ := json.Marshal(recBots)

	return &validatedItemFields{
		slug:                slug,
		categoryID:          in.CategoryID,
		name:                name,
		tagline:             tagline,
		description:         strings.TrimSpace(in.Description),
		iconKey:             strings.TrimSpace(in.IconKey),
		iconURL:             strings.TrimSpace(in.IconURL),
		sourceType:          sourceType,
		thresholdLevel:      thresholdLevel,
		thresholdLabel:      thresholdLabel,
		runtimeType:         runtimeType,
		version:             version,
		minClientVersion:    strings.TrimSpace(in.MinClientVersion),
		supportsMulti:       in.SupportsMulti,
		requiresIPWhitelist: in.RequiresIPWhitelist,
		ipWhitelistHint:     strings.TrimSpace(in.IPWhitelistHint),
		consoleURL:          strings.TrimSpace(in.ConsoleURL),
		docsURL:             strings.TrimSpace(in.DocsURL),
		setupStepsJSON:      string(stepsJSON),
		modesJSON:           string(modesJSON),
		toolsJSON:           string(toolsJSON),
		tagsJSON:            string(tagsJSON),
		recommendedBotsJSON: string(recBotsJSON),
		modes:               modes,
		sortOrder:           in.SortOrder,
		status:              status,
	}, nil
}

func (s *Service) CreateItem(ctx context.Context, in SaveItemInput) (*AdminItemDetail, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	v, err := s.validateSaveItemInput(ctx, in, "")
	if err != nil {
		return nil, err
	}
	bundleCode := ""
	if in.BundleCode != nil {
		bundleCode = *in.BundleCode
	}
	bundleSHA, bundleSize := ComputeBundleMeta(bundleCode)

	id := uuid.NewString()
	now := time.Now().UTC()
	jc := s.jsonCast()
	query := fmt.Sprintf(`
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
		)`, jc, jc, jc, jc, jc)

	if _, err := s.db.ExecContext(ctx, query,
		id, v.slug, v.categoryID, v.name, v.tagline, v.description, v.iconKey, v.iconURL,
		v.sourceType, v.thresholdLevel, v.thresholdLabel, v.runtimeType, v.version, v.minClientVersion,
		v.supportsMulti, v.requiresIPWhitelist, v.ipWhitelistHint, v.consoleURL, v.docsURL,
		v.setupStepsJSON, v.modesJSON, v.toolsJSON, v.tagsJSON, v.recommendedBotsJSON,
		bundleCode, bundleSHA, bundleSize, v.sortOrder, v.status, now,
	); err != nil {
		if isDuplicateErr(err) {
			return nil, infraerrors.Conflict("MCP_ITEM_EXISTS", "条目标识 slug 已存在，请更换。")
		}
		return nil, err
	}
	return s.GetAdminItem(ctx, id)
}

func (s *Service) UpdateItem(ctx context.Context, idOrSlug string, in SaveItemInput) (*AdminItemDetail, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	existing, err := s.getRawItem(ctx, idOrSlug, false)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Slug) == "" {
		in.Slug = existing.slug
	}
	if in.CategoryID <= 0 {
		in.CategoryID = existing.categoryID
	}
	if strings.TrimSpace(in.Status) == "" {
		in.Status = existing.status
	}

	v, err := s.validateSaveItemInput(ctx, in, existing.bundleCode)
	if err != nil {
		return nil, err
	}

	bundleCode := existing.bundleCode
	bundleSHA := existing.bundleSHA256
	bundleSize := existing.bundleSize
	if in.BundleCode != nil {
		bundleCode = *in.BundleCode
		bundleSHA, bundleSize = ComputeBundleMeta(bundleCode)
	}

	now := time.Now().UTC()
	jc := s.jsonCast()
	query := fmt.Sprintf(`
		UPDATE donebot_mcp_market_items
		SET slug = $1, category_id = $2, name = $3, tagline = $4, description = $5,
		    icon_key = $6, icon_url = $7, source_type = $8, threshold_level = $9, threshold_label = $10,
		    runtime_type = $11, version = $12, min_client_version = $13, supports_multi_instance = $14,
		    requires_ip_whitelist = $15, ip_whitelist_hint = $16, console_url = $17, docs_url = $18,
		    setup_steps_json = $19%s, modes_json = $20%s, tools_json = $21%s, tags_json = $22%s,
		    recommended_bot_slugs_json = $23%s, bundle_code = $24, bundle_sha256 = $25, bundle_size = $26,
		    sort_order = $27, status = $28, updated_at = $29
		WHERE id = $30`, jc, jc, jc, jc, jc)

	if _, err := s.db.ExecContext(ctx, query,
		v.slug, v.categoryID, v.name, v.tagline, v.description,
		v.iconKey, v.iconURL, v.sourceType, v.thresholdLevel, v.thresholdLabel,
		v.runtimeType, v.version, v.minClientVersion, v.supportsMulti,
		v.requiresIPWhitelist, v.ipWhitelistHint, v.consoleURL, v.docsURL,
		v.setupStepsJSON, v.modesJSON, v.toolsJSON, v.tagsJSON,
		v.recommendedBotsJSON, bundleCode, bundleSHA, bundleSize,
		v.sortOrder, v.status, now, existing.id,
	); err != nil {
		if isDuplicateErr(err) {
			return nil, infraerrors.Conflict("MCP_ITEM_EXISTS", "条目标识 slug 已被其他 MCP 占用。")
		}
		return nil, err
	}
	return s.GetAdminItem(ctx, existing.id)
}

func (s *Service) UpdateItemStatus(ctx context.Context, idOrSlug, status string) (*ItemSummary, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	status = strings.TrimSpace(status)
	if !validStatus(status) {
		return nil, infraerrors.BadRequest("MCP_STATUS_INVALID", "状态仅支持 published、draft 或 disabled。")
	}

	existing, err := s.getRawItem(ctx, idOrSlug, false)
	if err != nil {
		return nil, err
	}
	detail := existing.toAdminDetail()
	if status == StatusPublished && needsBundleForRuntime(existing.runtimeType, detail.Modes) && strings.TrimSpace(existing.bundleCode) == "" {
		return nil, infraerrors.BadRequest("MCP_BUNDLE_REQUIRED", "包含托管脚本模式的条目在上架前必须先上传脚本包。")
	}

	now := time.Now().UTC()
	if _, err := s.db.ExecContext(ctx, `UPDATE donebot_mcp_market_items SET status = $1, updated_at = $2 WHERE id = $3`, status, now, existing.id); err != nil {
		return nil, err
	}
	updated, err := s.GetAdminItem(ctx, existing.id)
	if err != nil {
		return nil, err
	}
	summary := updated.ItemSummary
	return &summary, nil
}

func (s *Service) PublishBundle(ctx context.Context, idOrSlug string, in BundlePublishInput) (*BundlePublishResult, error) {
	if err := s.available(); err != nil {
		return nil, err
	}
	s.ensureSeeded(ctx)

	version := strings.TrimSpace(in.Version)
	if !validVersion(version) {
		return nil, infraerrors.BadRequest("MCP_BUNDLE_INVALID", "请填写有效的版本号（如 1.0.1）。")
	}
	if strings.TrimSpace(in.BundleCode) == "" {
		return nil, infraerrors.BadRequest("MCP_BUNDLE_INVALID", "脚本包内容不能为空。")
	}
	if len([]byte(in.BundleCode)) > MaxBundleBytes {
		return nil, infraerrors.BadRequest("MCP_BUNDLE_TOO_LARGE", "托管脚本包大小不能超过 2MB。")
	}

	existing, err := s.getRawItem(ctx, idOrSlug, false)
	if err != nil {
		return nil, err
	}
	shaHex, size := ComputeBundleMeta(in.BundleCode)
	now := time.Now().UTC()

	if _, err := s.db.ExecContext(ctx, `
		UPDATE donebot_mcp_market_items
		SET version = $1, bundle_code = $2, bundle_sha256 = $3, bundle_size = $4, updated_at = $5
		WHERE id = $6`,
		version, in.BundleCode, shaHex, size, now, existing.id,
	); err != nil {
		return nil, err
	}

	return &BundlePublishResult{
		ID:           existing.id,
		Slug:         existing.slug,
		Version:      version,
		BundleSHA256: shaHex,
		BundleSize:   size,
		UpdatedAt:    now,
	}, nil
}

func (s *Service) DeleteItem(ctx context.Context, idOrSlug string) error {
	if err := s.available(); err != nil {
		return err
	}
	s.ensureSeeded(ctx)

	existing, err := s.getRawItem(ctx, idOrSlug, false)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM donebot_mcp_market_items WHERE id = $1`, existing.id)
	return err
}
