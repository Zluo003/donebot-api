package service

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
)

const (
	OpenAIEndpointCapabilityMagi OpenAIEndpointCapability = "magi"
	MagiEndpointCreate           GrokMediaEndpoint        = "magi_create"
	MagiEndpointStatus           GrokMediaEndpoint        = "magi_status"
	MagiEndpointContent          GrokMediaEndpoint        = "magi_content"
	magiMinDurationSeconds                                = 5
	magiMaxDurationSeconds                                = 30
	magiMaxReferenceImages                                = 10
	magiMaxReferenceVideos                                = 5
	magiMaxReferenceAudios                                = 5
	magiMaxReferenceTotal                                 = 20
)

var magiAllowedRatios = []string{"16:9", "9:16", "4:3", "3:4", "1:1", "21:9"}

func (e GrokMediaEndpoint) IsMagi() bool {
	return e == MagiEndpointCreate || e == MagiEndpointStatus || e == MagiEndpointContent
}

func MagiTaskKey(id string) string { return "magi:" + strings.TrimSpace(id) }

func IsMagiUpstreamModel(model string) bool {
	trimmed := strings.TrimSpace(model)
	return strings.EqualFold(trimmed, "magi-2") || strings.EqualFold(trimmed, "magi-2-times")
}

// Resolve aliases to a native Magi 2 upstream model so a multi-capability
// account cannot route Seedance, Muse or text models through the Magi protocol.
func (a *Account) SupportsMagiModel(model string) bool {
	if a == nil || !a.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityMagi) || !a.IsModelSupported(model) {
		return false
	}
	return IsMagiUpstreamModel(a.GetMappedModel(model))
}

func (s *OpenAIGatewayService) IsMagiVideoRequest(ctx context.Context, key *APIKey, model string) (bool, error) {
	if s == nil || key == nil || key.Group == nil || (key.Group.Platform != PlatformOpenAI && key.Group.Platform != PlatformComposite) || strings.TrimSpace(model) == "" {
		return false, nil
	}
	mapping, _ := s.ResolveChannelMappingAndRestrict(ctx, key.GroupID, model)
	if platform, resolved := ResolvedTargetPlatformFromContext(ctx); resolved && platform != PlatformOpenAI {
		return false, nil
	}
	accounts, err := s.listSchedulableAccounts(ctx, key.GroupID, PlatformOpenAI)
	if err != nil {
		return false, err
	}
	for i := range accounts {
		if accounts[i].SupportsMagiModel(mapping.MappedModel) {
			return true, nil
		}
	}
	return false, nil
}

// ParseMagiRequest validates explicit native Magi 2 fields for routing and metering.
func ParseMagiRequest(body []byte) (GrokMediaRequestInfo, error) {
	info := GrokMediaRequestInfo{N: 1}
	if err := validateDoneBotNativeJSON(body, true); err != nil {
		return info, fmt.Errorf("magi-2 requires a JSON object")
	}
	root := gjson.ParseBytes(body)
	model, prompt := root.Get("model"), root.Get("prompt")
	if model.Type != gjson.String || strings.TrimSpace(model.String()) == "" {
		return info, fmt.Errorf("model is required")
	}
	if prompt.Type != gjson.String || strings.TrimSpace(prompt.String()) == "" {
		return info, fmt.Errorf("prompt_required")
	}
	info.Model, info.Prompt = strings.TrimSpace(model.String()), prompt.String()

	resField := root.Get("resolution")
	if !resField.Exists() || resField.Type != gjson.String {
		return info, fmt.Errorf("magi-2 requires resolution 1080p")
	}
	info.Resolution = strings.ToLower(strings.TrimSpace(resField.String()))
	if info.Resolution != "1080p" {
		return info, fmt.Errorf("magi-2 requires resolution 1080p")
	}

	duration, err := parseMagiDuration(root)
	if err != nil {
		return info, err
	}
	info.DurationSeconds = duration

	if _, err := parseMagiRatio(root); err != nil {
		return info, err
	}

	if v := root.Get("stream"); v.Exists() && v.Type != gjson.False {
		return info, fmt.Errorf("magi-2 does not support streaming")
	}

	firstFrame, err := parseMagiFrameURL(root, []string{"first_frame_url", "first_frame", "first_image_url"})
	if err != nil {
		return info, err
	}
	lastFrame, err := parseMagiFrameURL(root, []string{"last_frame_url", "last_frame", "end_frame_url", "last_image_url"})
	if err != nil {
		return info, err
	}

	mediaCount, imgURLs, videoCount, audioCount, mediaFirst, mediaLast, err := parseMagiMediaField(root)
	if err != nil {
		return info, err
	}
	if mediaFirst != "" {
		if firstFrame != "" {
			return info, fmt.Errorf("duplicate first_frame_url")
		}
		firstFrame = mediaFirst
	}
	if mediaLast != "" {
		if lastFrame != "" {
			return info, fmt.Errorf("duplicate last_frame_url")
		}
		lastFrame = mediaLast
	}

	shortImgs, err := parseMagiShorthandURLs(root, []string{"image_urls", "images", "image_url", "reference_images"})
	if err != nil {
		return info, err
	}
	shortVideos, err := parseMagiShorthandURLs(root, []string{"video_urls", "videos", "video_url", "reference_videos"})
	if err != nil {
		return info, err
	}
	shortAudios, err := parseMagiShorthandURLs(root, []string{"audio_urls", "audios", "audio_url", "reference_audios"})
	if err != nil {
		return info, err
	}
	if mediaCount > 0 && (len(shortImgs) > 0 || len(shortVideos) > 0 || len(shortAudios) > 0) {
		return info, fmt.Errorf("media cannot be combined with shorthand reference fields")
	}

	imgURLs = append(imgURLs, shortImgs...)
	videoCount += len(shortVideos)
	audioCount += len(shortAudios)
	imageCount := len(imgURLs)
	refTotal := imageCount + videoCount + audioCount

	if lastFrame != "" && firstFrame == "" {
		return info, fmt.Errorf("last_frame_url requires first_frame_url")
	}
	if (firstFrame != "" || lastFrame != "") && refTotal > 0 {
		return info, fmt.Errorf("first_frame_url and last_frame_url cannot be combined with reference media")
	}
	if imageCount > magiMaxReferenceImages {
		return info, fmt.Errorf("reference images support at most %d items", magiMaxReferenceImages)
	}
	if videoCount > magiMaxReferenceVideos {
		return info, fmt.Errorf("reference videos support at most %d items", magiMaxReferenceVideos)
	}
	if audioCount > magiMaxReferenceAudios {
		return info, fmt.Errorf("reference audios support at most %d items", magiMaxReferenceAudios)
	}
	if refTotal > magiMaxReferenceTotal {
		return info, fmt.Errorf("reference media supports at most %d items in total", magiMaxReferenceTotal)
	}

	if firstFrame != "" {
		info.InputImageURLs = append(info.InputImageURLs, firstFrame)
	}
	if lastFrame != "" {
		info.InputImageURLs = append(info.InputImageURLs, lastFrame)
	}
	info.InputImageURLs = append(info.InputImageURLs, imgURLs...)
	info.HasReferenceVideo = videoCount > 0
	return info, nil
}

func parseMagiDuration(root gjson.Result) (int, error) {
	found := false
	seconds := 0
	for _, field := range []string{"duration", "seconds"} {
		v := root.Get(field)
		if !v.Exists() {
			continue
		}
		n, err := magiStrictPositiveInteger(v)
		if err != nil {
			return 0, fmt.Errorf("invalid_duration")
		}
		if found && n != seconds {
			return 0, fmt.Errorf("invalid_duration")
		}
		seconds = n
		found = true
	}
	if !found || seconds < magiMinDurationSeconds || seconds > magiMaxDurationSeconds {
		return 0, fmt.Errorf("invalid_duration")
	}
	return seconds, nil
}

func magiStrictPositiveInteger(v gjson.Result) (int, error) {
	switch v.Type {
	case gjson.Number:
		raw := strings.TrimSpace(v.Raw)
		if raw == "" || strings.ContainsAny(raw, ".eE+-") {
			return 0, fmt.Errorf("invalid integer")
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			return 0, fmt.Errorf("invalid integer")
		}
		return n, nil
	case gjson.String:
		raw := strings.TrimSpace(v.String())
		if raw == "" || strings.ContainsAny(raw, ".eE+-") {
			return 0, fmt.Errorf("invalid integer")
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			return 0, fmt.Errorf("invalid integer")
		}
		return n, nil
	default:
		return 0, fmt.Errorf("invalid integer")
	}
}

func parseMagiRatio(root gjson.Result) (string, error) {
	ratio := ""
	for _, field := range []string{"ratio", "aspect_ratio"} {
		v := root.Get(field)
		if !v.Exists() {
			continue
		}
		if v.Type != gjson.String {
			return "", fmt.Errorf("ratio must be one of %s", strings.Join(magiAllowedRatios, ", "))
		}
		val := strings.TrimSpace(v.String())
		if ratio != "" && val != ratio {
			return "", fmt.Errorf("conflicting ratio and aspect_ratio")
		}
		ratio = val
	}
	if !slices.Contains(magiAllowedRatios, ratio) {
		return "", fmt.Errorf("ratio must be one of %s", strings.Join(magiAllowedRatios, ", "))
	}
	return ratio, nil
}

func magiMediaURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("media url must be http or https")
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.Fragment != "" {
		return "", fmt.Errorf("media url must be http or https")
	}
	return trimmed, nil
}

func parseMagiFrameURL(root gjson.Result, fields []string) (string, error) {
	resolved := ""
	for _, field := range fields {
		v := root.Get(field)
		if !v.Exists() || v.Type == gjson.Null {
			continue
		}
		if v.Type != gjson.String {
			return "", fmt.Errorf("media url must be http or https")
		}
		if strings.TrimSpace(v.String()) == "" {
			continue
		}
		u, err := magiMediaURL(v.String())
		if err != nil {
			return "", err
		}
		if resolved != "" && resolved != u {
			return "", fmt.Errorf("conflicting frame URLs")
		}
		resolved = u
	}
	return resolved, nil
}

func parseMagiMediaField(root gjson.Result) (int, []string, int, int, string, string, error) {
	v := root.Get("media")
	if !v.Exists() || v.Type == gjson.Null {
		return 0, nil, 0, 0, "", "", nil
	}
	if !v.IsArray() {
		return 0, nil, 0, 0, "", "", fmt.Errorf("media must be an array")
	}
	items := v.Array()
	var images []string
	videos, audios := 0, 0
	firstFrame, lastFrame := "", ""
	for _, item := range items {
		if !item.IsObject() {
			return 0, nil, 0, 0, "", "", fmt.Errorf("media entries must be objects")
		}
		uField := item.Get("url")
		if uField.Type != gjson.String {
			return 0, nil, 0, 0, "", "", fmt.Errorf("media url must be http or https")
		}
		u, err := magiMediaURL(uField.String())
		if err != nil {
			return 0, nil, 0, 0, "", "", err
		}
		tField := item.Get("type")
		mediaType := ""
		if tField.Exists() && tField.Type != gjson.Null {
			if tField.Type != gjson.String {
				return 0, nil, 0, 0, "", "", fmt.Errorf("unsupported media type")
			}
			mediaType = strings.ToLower(strings.TrimSpace(tField.String()))
		}
		switch mediaType {
		case "", "image", "reference_image":
			images = append(images, u)
		case "reference_video":
			videos++
		case "reference_audio":
			audios++
		case "first_frame":
			if firstFrame != "" {
				return 0, nil, 0, 0, "", "", fmt.Errorf("duplicate first_frame")
			}
			firstFrame = u
		case "last_frame":
			if lastFrame != "" {
				return 0, nil, 0, 0, "", "", fmt.Errorf("duplicate last_frame")
			}
			lastFrame = u
		default:
			return 0, nil, 0, 0, "", "", fmt.Errorf("unsupported media type")
		}
	}
	return len(items), images, videos, audios, firstFrame, lastFrame, nil
}

func parseMagiShorthandURLs(root gjson.Result, fields []string) ([]string, error) {
	var collected []string
	usedField := ""
	for _, field := range fields {
		v := root.Get(field)
		if !v.Exists() || v.Type == gjson.Null {
			continue
		}
		var rawItems []gjson.Result
		if v.IsArray() {
			rawItems = v.Array()
			if len(rawItems) == 0 {
				continue
			}
		} else if v.Type == gjson.String {
			if strings.TrimSpace(v.String()) == "" {
				continue
			}
			rawItems = []gjson.Result{v}
		} else {
			return nil, fmt.Errorf("media url must be http or https")
		}
		if usedField != "" {
			return nil, fmt.Errorf("conflicting shorthand reference fields %s and %s", usedField, field)
		}
		usedField = field
		for _, item := range rawItems {
			rawURL := ""
			if item.Type == gjson.String {
				rawURL = item.String()
			} else if item.IsObject() {
				if candidate := item.Get("url"); candidate.Type == gjson.String {
					rawURL = candidate.String()
				}
			}
			u, err := magiMediaURL(rawURL)
			if err != nil {
				return nil, err
			}
			collected = append(collected, u)
		}
	}
	return collected, nil
}

func buildMagiURL(base string, endpoint GrokMediaEndpoint, id string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || !endpoint.IsMagi() {
		return "", fmt.Errorf("invalid Magi endpoint")
	}
	path := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(path, "/v1") {
		path += "/v1"
	}
	u.Path = path + "/videos"
	if endpoint != MagiEndpointCreate {
		if err := validateUpstreamPathSegment("Magi task ID", id); err != nil || strings.TrimSpace(id) == "" {
			return "", fmt.Errorf("invalid Magi task ID")
		}
		u.Path += "/" + id
	}
	u.RawQuery, u.Fragment, u.RawPath = "", "", ""
	return u.String(), nil
}

func (s *OpenAIGatewayService) ForwardMagi(ctx context.Context, c *gin.Context, account *Account, endpoint GrokMediaEndpoint, taskID string, body []byte) (*OpenAIForwardResult, error) {
	if account == nil || account.Platform != PlatformOpenAI || account.Type != AccountTypeAPIKey || (endpoint == MagiEndpointCreate && !account.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityMagi)) {
		return nil, fmt.Errorf("magi requires an explicitly enabled OpenAI API key account")
	}
	base, err := s.validateUpstreamBaseURL(account.GetCredential("base_url"))
	if err != nil {
		return nil, err
	}
	target, err := buildMagiURL(base, endpoint, strings.TrimPrefix(taskID, "magi:"))
	if err != nil {
		return nil, err
	}
	method, model, upstream := http.MethodGet, "", ""
	var info GrokMediaRequestInfo
	if endpoint == MagiEndpointCreate {
		info, err = ParseMagiRequest(body)
		if err != nil {
			return nil, err
		}
		if !account.SupportsMagiModel(info.Model) {
			return nil, fmt.Errorf("magi model must be explicitly enabled on the account")
		}
		model, upstream, method = info.Model, account.GetMappedModel(info.Model), http.MethodPost
		body, err = sjson.SetBytes(body, "model", upstream)
		if err != nil {
			return nil, err
		}
	}
	token := strings.TrimSpace(account.GetCredential("api_key"))
	if token == "" {
		return nil, fmt.Errorf("magi account missing api_key")
	}
	started := time.Now()
	requestCtx, release := mediaUpstreamContext(ctx)
	defer release()
	req, err := http.NewRequestWithContext(requestCtx, method, target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	account.ApplyHeaderOverrides(req.Header)
	proxy := ""
	if account.ProxyID != nil && account.Proxy != nil {
		proxy = account.Proxy.URL()
	}
	resp, err := s.httpUpstream.Do(req, proxy, account.ID, account.Concurrency)
	SetOpsLatencyMs(c, OpsUpstreamLatencyMsKey, time.Since(started).Milliseconds())
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	response, err := ReadUpstreamResponseBody(resp.Body, s.cfg, c, openAITooLargeError)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		writeGrokMediaResponse(c, resp, response, s.responseHeaderFilter)
		return nil, fmt.Errorf("magi upstream status %d", resp.StatusCode)
	}
	if !gjson.ValidBytes(response) || !gjson.ParseBytes(response).IsObject() {
		return nil, fmt.Errorf("invalid Magi response")
	}
	if endpoint != MagiEndpointCreate && gjson.GetBytes(response, "status").String() == "completed" && MagiVideoURL(response) == "" {
		response, _ = sjson.SetBytes(response, "status", "in_progress")
		response, _ = sjson.SetBytes(response, "progress", 99)
	}
	result := &OpenAIForwardResult{Model: model, BillingModel: model, UpstreamModel: upstream, Duration: time.Since(started), ResponseHeaders: resp.Header.Clone(), SeedanceResponseBody: response, SeedanceResponseStatus: resp.StatusCode}
	if endpoint == MagiEndpointCreate {
		id := firstNonEmpty(gjson.GetBytes(response, "task_id").String(), gjson.GetBytes(response, "id").String())
		if err := validateUpstreamPathSegment("Magi task ID", id); err != nil || strings.TrimSpace(id) == "" {
			return nil, fmt.Errorf("magi create response missing valid task ID")
		}
		result.ResponseID, result.VideoDurationSeconds, result.VideoResolution = MagiTaskKey(id), info.DurationSeconds, info.Resolution
	} else {
		result.ResponseID = taskID
		if MagiVideoURL(response) != "" && gjson.GetBytes(response, "status").String() == "completed" {
			result.VideoCount = 1
		}
	}
	return result, nil
}

func MagiVideoURL(body []byte) string {
	return firstNonEmpty(gjson.GetBytes(body, "video_url").String(), gjson.GetBytes(body, "url").String(), gjson.GetBytes(body, "output.0.url").String())
}

func MergeMagiCompletion(result *OpenAIForwardResult, pending *GrokVideoPendingBilling, taskKey string) *OpenAIForwardResult {
	if result == nil || pending == nil || result.VideoCount != 1 || pending.VideoDurationSeconds <= 0 {
		return nil
	}
	cp := *result
	cp.VideoResolution = firstNonEmpty(strings.ToLower(strings.TrimSpace(pending.VideoResolution)), "1080p")
	cp.VideoDurationSeconds = pending.VideoDurationSeconds
	cp.VideoActualDurationSeconds = float64(pending.VideoDurationSeconds)
	cp.Model, cp.BillingModel = pending.Model, firstNonEmpty(pending.BillingModel, pending.Model)
	cp.UpstreamModel = firstNonEmpty(pending.UpstreamModel, result.UpstreamModel)
	cp.RequestID, cp.ResponseID = StableGrokVideoBillingRequestID(taskKey), taskKey
	cp.Duration = GrokVideoE2EDuration(pending.CreatedAt, time.Now())
	return &cp
}

func (s *OpenAIGatewayService) WriteMagiVideoContent(ctx context.Context, c *gin.Context, result *OpenAIForwardResult, owner int64) error {
	if result == nil || gjson.GetBytes(result.SeedanceResponseBody, "status").String() != "completed" || MagiVideoURL(result.SeedanceResponseBody) == "" {
		return ErrSeedanceVideoNotReady
	}
	body, _ := sjson.SetBytes([]byte(`{"status":"succeeded","content":{}}`), "content.video_url", MagiVideoURL(result.SeedanceResponseBody))
	return s.WriteSeedanceVideoContent(ctx, c, &OpenAIForwardResult{SeedanceResponseBody: body}, owner)
}
