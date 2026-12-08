package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
)

const (
	OpenAIEndpointCapabilityHappyWan     OpenAIEndpointCapability = "happywan"
	OpenAIEndpointCapabilityXingAPI      OpenAIEndpointCapability = "xingapi"
	HappyWanUpstreamAdapterCredentialKey                          = "upstream_adapter"
	HappyWanAdapterNewToken                                       = "newtoken"
	HappyWanAdapterXingAPI                                        = "xingapi"
	XingAPIEndpointCreate                GrokMediaEndpoint        = "xingapi_create"
	XingAPIEndpointStatus                GrokMediaEndpoint        = "xingapi_status"
	XingAPIEndpointContent               GrokMediaEndpoint        = "xingapi_content"
	happyWanMinDurationSeconds                                    = 2
	happyWanMaxDurationSeconds                                    = 45
	happyWanMaxPromptRunes                                        = 25000
	happyWanMaxReferenceImages                                    = 50
	happyWanMaxReferenceVideos                                    = 10
	happyWanMaxReferenceAudios                                    = 10
	happyWanMaxReferenceTotal                                     = 70
	xingAPIMaxRedirects                                           = 5
)

var (
	happyWanAllowedResolutions = []string{"480p", "720p", "1080p"}
	happyWanAllowedRatios      = []string{"16:9", "9:16", "4:3", "3:4", "1:1", "21:9"}
)

func (e GrokMediaEndpoint) IsXingAPI() bool {
	return e == XingAPIEndpointCreate || e == XingAPIEndpointStatus || e == XingAPIEndpointContent
}

func XingAPITaskKey(id string) string { return "xingapi:" + strings.TrimSpace(id) }

func IsHappyWanModel(model string) bool {
	trimmed := strings.TrimSpace(model)
	return strings.EqualFold(trimmed, "happywan") || strings.EqualFold(trimmed, "happywan-prime")
}

// HappyWanUpstreamAdapter resolves which upstream protocol an account uses for
// HappyWan tasks. Legacy accounts stored only openai_capabilities=["xingapi"]
// without upstream_adapter and keep routing through XingAPI.
func (a *Account) HappyWanUpstreamAdapter() string {
	if a == nil {
		return HappyWanAdapterNewToken
	}
	switch strings.ToLower(strings.TrimSpace(a.GetCredential(HappyWanUpstreamAdapterCredentialKey))) {
	case HappyWanAdapterXingAPI:
		return HappyWanAdapterXingAPI
	case HappyWanAdapterNewToken:
		return HappyWanAdapterNewToken
	}
	configured, _ := a.openAIEndpointCapabilitySet()
	if configured[string(OpenAIEndpointCapabilityXingAPI)] && !configured[string(OpenAIEndpointCapabilityHappyWan)] {
		return HappyWanAdapterXingAPI
	}
	if parsed, err := url.Parse(strings.TrimSpace(a.GetCredential("base_url"))); err == nil && strings.Contains(strings.ToLower(parsed.Hostname()), "xingapi") {
		return HappyWanAdapterXingAPI
	}
	return HappyWanAdapterNewToken
}

// HappyWanSpecModelForAccount binds HappyWan accounts to recognized HappyWan
// models so unrelated text or Seedance models never route through this adapter.
func HappyWanSpecModelForAccount(a *Account, model string) string {
	if a == nil || !a.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityHappyWan) || !a.IsModelSupported(model) {
		return ""
	}
	upstream := a.GetMappedModel(model)
	if a.HappyWanUpstreamAdapter() == HappyWanAdapterNewToken {
		if IsHappyWanModel(upstream) {
			return "happywan"
		}
		return ""
	}
	if IsHappyWanModel(upstream) || IsHappyWanModel(model) {
		return "happywan"
	}
	return ""
}

func (a *Account) SupportsHappyWanModel(model string) bool {
	return HappyWanSpecModelForAccount(a, model) != ""
}

func XingAPISpecModelForAccount(a *Account, model string) string {
	return HappyWanSpecModelForAccount(a, model)
}

func (a *Account) SupportsXingAPIModel(model string) bool {
	return a.SupportsHappyWanModel(model)
}

func (s *OpenAIGatewayService) IsXingAPIVideoRequest(ctx context.Context, key *APIKey, model string) (bool, error) {
	if s == nil || key == nil || key.Group == nil || (key.Group.Platform != PlatformOpenAI && key.Group.Platform != PlatformComposite) || strings.TrimSpace(model) == "" {
		return false, nil
	}
	if s.accountRepo == nil && s.schedulerSnapshot == nil {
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
		if accounts[i].SupportsHappyWanModel(mapping.MappedModel) {
			return true, nil
		}
	}
	return false, nil
}

type xingAPIParsedRequest struct {
	info          GrokMediaRequestInfo
	ratio         string
	firstFrame    string
	lastFrame     string
	images        []string
	videos        []string
	audios        []string
	hasGenAudio   bool
	generateAudio bool
	hasSeed       bool
	seed          int64
}

// ParseXingAPIRequest validates explicit HappyWan video fields for routing and metering.
func ParseXingAPIRequest(body []byte) (GrokMediaRequestInfo, error) {
	parsed, err := parseXingAPIRequestFull(body)
	return parsed.info, err
}

func parseXingAPIRequestFull(body []byte) (xingAPIParsedRequest, error) {
	var parsed xingAPIParsedRequest
	parsed.info = GrokMediaRequestInfo{N: 1}
	if err := validateDoneBotNativeJSON(body, true); err != nil {
		return parsed, fmt.Errorf("happywan video requires a JSON object")
	}
	root := gjson.ParseBytes(body)
	model := root.Get("model")
	if model.Type != gjson.String || strings.TrimSpace(model.String()) == "" {
		return parsed, fmt.Errorf("model is required")
	}
	parsed.info.Model = strings.TrimSpace(model.String())

	resField := root.Get("resolution")
	if !resField.Exists() || resField.Type != gjson.String {
		return parsed, fmt.Errorf("happywan requires resolution in %s", strings.Join(happyWanAllowedResolutions, ", "))
	}
	resolution := strings.ToLower(strings.TrimSpace(resField.String()))
	if !slices.Contains(happyWanAllowedResolutions, resolution) {
		return parsed, fmt.Errorf("happywan requires resolution in %s", strings.Join(happyWanAllowedResolutions, ", "))
	}
	parsed.info.Resolution = resolution

	duration, err := parseXingAPIDuration(root)
	if err != nil {
		return parsed, err
	}
	parsed.info.DurationSeconds = duration

	ratio, err := parseXingAPIRatio(root)
	if err != nil {
		return parsed, err
	}
	parsed.ratio = ratio

	if v := root.Get("stream"); v.Exists() && v.Type != gjson.False {
		return parsed, fmt.Errorf("happywan video does not support streaming")
	}

	if v := root.Get("output_format"); v.Exists() && v.Type != gjson.Null {
		if v.Type != gjson.String || !strings.EqualFold(strings.TrimSpace(v.String()), "mp4") {
			return parsed, fmt.Errorf("only MP4 output is supported by HappyWan")
		}
	}

	genAudioField := root.Get("generate_audio")
	audioField := root.Get("audio")
	if genAudioField.Exists() && genAudioField.Type != gjson.Null {
		if genAudioField.Type != gjson.True && genAudioField.Type != gjson.False {
			return parsed, fmt.Errorf("generate_audio must be a boolean")
		}
		parsed.hasGenAudio = true
		parsed.generateAudio = genAudioField.Bool()
	}
	if audioField.Exists() && audioField.Type != gjson.Null {
		if audioField.Type != gjson.True && audioField.Type != gjson.False {
			return parsed, fmt.Errorf("audio must be a boolean")
		}
		if parsed.hasGenAudio && parsed.generateAudio != audioField.Bool() {
			return parsed, fmt.Errorf("conflicting audio and generate_audio values")
		}
		parsed.hasGenAudio = true
		parsed.generateAudio = audioField.Bool()
	}

	if seedField := root.Get("seed"); seedField.Exists() && seedField.Type != gjson.Null {
		seed, err := xingAPINonNegativeInt64(seedField)
		if err != nil {
			return parsed, fmt.Errorf("seed must be a non-negative integer")
		}
		parsed.hasSeed = true
		parsed.seed = seed
	}

	var promptText string
	var firstFrame, lastFrame string
	var images, videos, audios []string

	contentField := root.Get("content")
	if contentField.Exists() && contentField.Type != gjson.Null {
		if promptField := root.Get("prompt"); promptField.Exists() && promptField.Type != gjson.Null {
			return parsed, fmt.Errorf("content cannot be combined with prompt")
		}
		for _, conflict := range []string{
			"media",
			"first_frame_url", "first_frame", "first_image_url",
			"last_frame_url", "last_frame", "end_frame_url", "last_image_url",
			"images", "image_urls", "image_url", "reference_images",
			"videos", "video_urls", "video_url", "reference_videos",
			"audios", "audio_urls", "audio_url", "reference_audios",
		} {
			if f := root.Get(conflict); f.Exists() && f.Type != gjson.Null {
				return parsed, fmt.Errorf("content cannot be combined with %s", conflict)
			}
		}
		promptText, images, videos, audios, firstFrame, lastFrame, err = parseHappyWanContentField(contentField)
		if err != nil {
			return parsed, err
		}
	} else {
		prompt := root.Get("prompt")
		if prompt.Type != gjson.String || strings.TrimSpace(prompt.String()) == "" {
			return parsed, fmt.Errorf("prompt_required")
		}
		promptText = prompt.String()

		firstFrame, err = parseMagiFrameURL(root, []string{"first_frame_url", "first_frame", "first_image_url"})
		if err != nil {
			return parsed, err
		}
		lastFrame, err = parseMagiFrameURL(root, []string{"last_frame_url", "last_frame", "end_frame_url", "last_image_url"})
		if err != nil {
			return parsed, err
		}

		mediaCount, mediaImages, mediaVideos, mediaAudios, mediaFirst, mediaLast, err := parseXingAPIMediaField(root)
		if err != nil {
			return parsed, err
		}
		if mediaFirst != "" {
			if firstFrame != "" {
				return parsed, fmt.Errorf("duplicate first_frame_url")
			}
			firstFrame = mediaFirst
		}
		if mediaLast != "" {
			if lastFrame != "" {
				return parsed, fmt.Errorf("duplicate last_frame_url")
			}
			lastFrame = mediaLast
		}

		shortImgs, err := parseMagiShorthandURLs(root, []string{"images", "image_urls", "image_url", "reference_images"})
		if err != nil {
			return parsed, err
		}
		shortVideos, err := parseMagiShorthandURLs(root, []string{"videos", "video_urls", "video_url", "reference_videos"})
		if err != nil {
			return parsed, err
		}
		shortAudios, err := parseMagiShorthandURLs(root, []string{"audios", "audio_urls", "audio_url", "reference_audios"})
		if err != nil {
			return parsed, err
		}
		if mediaCount > 0 && (len(shortImgs) > 0 || len(shortVideos) > 0 || len(shortAudios) > 0) {
			return parsed, fmt.Errorf("media cannot be combined with shorthand reference fields")
		}

		images = append(mediaImages, shortImgs...)
		videos = append(mediaVideos, shortVideos...)
		audios = append(mediaAudios, shortAudios...)
	}

	if strings.TrimSpace(promptText) == "" {
		return parsed, fmt.Errorf("prompt_required")
	}
	if utf8.RuneCountInString(promptText) > happyWanMaxPromptRunes {
		return parsed, fmt.Errorf("prompt exceeds %d characters", happyWanMaxPromptRunes)
	}
	parsed.info.Prompt = promptText

	if lastFrame != "" && firstFrame == "" {
		return parsed, fmt.Errorf("last_frame_url requires first_frame_url")
	}
	if (firstFrame != "" || lastFrame != "") && (len(images) > 0 || len(videos) > 0 || len(audios) > 0) {
		return parsed, fmt.Errorf("first_frame_url and last_frame_url cannot be combined with reference media")
	}

	imageCount := len(images)
	if firstFrame != "" {
		imageCount++
	}
	if lastFrame != "" {
		imageCount++
	}
	refTotal := imageCount + len(videos) + len(audios)
	if imageCount > happyWanMaxReferenceImages {
		return parsed, fmt.Errorf("reference images support at most %d items", happyWanMaxReferenceImages)
	}
	if len(videos) > happyWanMaxReferenceVideos {
		return parsed, fmt.Errorf("reference videos support at most %d items", happyWanMaxReferenceVideos)
	}
	if len(audios) > happyWanMaxReferenceAudios {
		return parsed, fmt.Errorf("reference audios support at most %d items", happyWanMaxReferenceAudios)
	}
	if refTotal > happyWanMaxReferenceTotal {
		return parsed, fmt.Errorf("reference media supports at most %d items in total", happyWanMaxReferenceTotal)
	}

	parsed.firstFrame = firstFrame
	parsed.lastFrame = lastFrame
	parsed.images = images
	parsed.videos = videos
	parsed.audios = audios
	if firstFrame != "" {
		parsed.info.InputImageURLs = append(parsed.info.InputImageURLs, firstFrame)
		if lastFrame != "" {
			parsed.info.InputImageURLs = append(parsed.info.InputImageURLs, lastFrame)
		}
	} else {
		parsed.info.InputImageURLs = append([]string(nil), images...)
	}
	parsed.info.HasReferenceVideo = len(videos) > 0
	return parsed, nil
}

func parseHappyWanContentField(content gjson.Result) (string, []string, []string, []string, string, string, error) {
	if !content.IsArray() || len(content.Array()) == 0 {
		return "", nil, nil, nil, "", "", fmt.Errorf("content must be a non-empty array")
	}
	var texts, images, videos, audios []string
	firstFrame, lastFrame := "", ""
	for _, item := range content.Array() {
		if !item.IsObject() {
			return "", nil, nil, nil, "", "", fmt.Errorf("content entries must be objects")
		}
		itemType := item.Get("type")
		if itemType.Type != gjson.String {
			return "", nil, nil, nil, "", "", fmt.Errorf("unsupported content type")
		}
		switch itemType.String() {
		case "text":
			textField := item.Get("text")
			if textField.Type != gjson.String {
				return "", nil, nil, nil, "", "", fmt.Errorf("content text must be a string")
			}
			if strings.TrimSpace(textField.String()) != "" {
				texts = append(texts, textField.String())
			}
		case "image_url":
			uField := item.Get("image_url.url")
			if uField.Type != gjson.String {
				return "", nil, nil, nil, "", "", fmt.Errorf("media url must be http or https")
			}
			u, err := magiMediaURL(uField.String())
			if err != nil {
				return "", nil, nil, nil, "", "", err
			}
			role := ""
			if roleField := item.Get("role"); roleField.Exists() && roleField.Type != gjson.Null {
				if roleField.Type != gjson.String {
					return "", nil, nil, nil, "", "", fmt.Errorf("invalid image role")
				}
				role = strings.ToLower(strings.TrimSpace(roleField.String()))
			}
			switch role {
			case "", "reference_image":
				images = append(images, u)
			case "first_frame":
				if firstFrame != "" {
					return "", nil, nil, nil, "", "", fmt.Errorf("duplicate first_frame")
				}
				firstFrame = u
			case "last_frame":
				if lastFrame != "" {
					return "", nil, nil, nil, "", "", fmt.Errorf("duplicate last_frame")
				}
				lastFrame = u
			default:
				return "", nil, nil, nil, "", "", fmt.Errorf("invalid image role")
			}
		case "video_url":
			uField := item.Get("video_url.url")
			if uField.Type != gjson.String {
				return "", nil, nil, nil, "", "", fmt.Errorf("media url must be http or https")
			}
			u, err := magiMediaURL(uField.String())
			if err != nil {
				return "", nil, nil, nil, "", "", err
			}
			if roleField := item.Get("role"); roleField.Exists() && roleField.Type != gjson.Null {
				if roleField.Type != gjson.String || strings.ToLower(strings.TrimSpace(roleField.String())) != "reference_video" {
					return "", nil, nil, nil, "", "", fmt.Errorf("video role must be reference_video")
				}
			}
			videos = append(videos, u)
		case "audio_url":
			uField := item.Get("audio_url.url")
			if uField.Type != gjson.String {
				return "", nil, nil, nil, "", "", fmt.Errorf("media url must be http or https")
			}
			u, err := magiMediaURL(uField.String())
			if err != nil {
				return "", nil, nil, nil, "", "", err
			}
			if roleField := item.Get("role"); roleField.Exists() && roleField.Type != gjson.Null {
				if roleField.Type != gjson.String || strings.ToLower(strings.TrimSpace(roleField.String())) != "reference_audio" {
					return "", nil, nil, nil, "", "", fmt.Errorf("audio role must be reference_audio")
				}
			}
			audios = append(audios, u)
		default:
			return "", nil, nil, nil, "", "", fmt.Errorf("unsupported content type")
		}
	}
	return strings.Join(texts, "\n"), images, videos, audios, firstFrame, lastFrame, nil
}

func normalizeXingAPICreateBody(body []byte, upstreamModel string) ([]byte, GrokMediaRequestInfo, error) {
	parsed, err := parseXingAPIRequestFull(body)
	if err != nil {
		return nil, parsed.info, err
	}
	payload := map[string]any{
		"model":      upstreamModel,
		"prompt":     parsed.info.Prompt,
		"duration":   parsed.info.DurationSeconds,
		"ratio":      parsed.ratio,
		"resolution": parsed.info.Resolution,
	}
	var images []string
	if parsed.firstFrame != "" {
		images = append(images, parsed.firstFrame)
		if parsed.lastFrame != "" {
			images = append(images, parsed.lastFrame)
		}
	} else if len(parsed.images) > 0 {
		images = parsed.images
	}
	if len(images) > 0 {
		payload["images"] = images
	}
	if len(parsed.videos) > 0 {
		payload["videos"] = parsed.videos
	}
	if len(parsed.audios) > 0 {
		payload["audios"] = parsed.audios
	}
	if parsed.hasGenAudio {
		payload["generate_audio"] = parsed.generateAudio
	}
	if parsed.hasSeed {
		payload["seed"] = parsed.seed
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, parsed.info, err
	}
	return encoded, parsed.info, nil
}

func normalizeHappyWanNewTokenCreateBody(body []byte, upstreamModel string) ([]byte, GrokMediaRequestInfo, error) {
	parsed, err := parseXingAPIRequestFull(body)
	if err != nil {
		return nil, parsed.info, err
	}
	content := make([]map[string]any, 0, 1+len(parsed.images)+len(parsed.videos)+len(parsed.audios)+2)
	content = append(content, map[string]any{
		"type": "text",
		"text": parsed.info.Prompt,
	})
	if parsed.firstFrame != "" {
		content = append(content, map[string]any{
			"type":      "image_url",
			"image_url": map[string]string{"url": parsed.firstFrame},
			"role":      "first_frame",
		})
		if parsed.lastFrame != "" {
			content = append(content, map[string]any{
				"type":      "image_url",
				"image_url": map[string]string{"url": parsed.lastFrame},
				"role":      "last_frame",
			})
		}
	} else {
		for _, img := range parsed.images {
			content = append(content, map[string]any{
				"type":      "image_url",
				"image_url": map[string]string{"url": img},
				"role":      "reference_image",
			})
		}
		for _, vid := range parsed.videos {
			content = append(content, map[string]any{
				"type":      "video_url",
				"video_url": map[string]string{"url": vid},
				"role":      "reference_video",
			})
		}
		for _, aud := range parsed.audios {
			content = append(content, map[string]any{
				"type":      "audio_url",
				"audio_url": map[string]string{"url": aud},
				"role":      "reference_audio",
			})
		}
	}
	payload := map[string]any{
		"model":      upstreamModel,
		"content":    content,
		"duration":   parsed.info.DurationSeconds,
		"resolution": parsed.info.Resolution,
		"ratio":      parsed.ratio,
	}
	if parsed.hasGenAudio {
		payload["generate_audio"] = parsed.generateAudio
	}
	if parsed.hasSeed {
		payload["seed"] = parsed.seed
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, parsed.info, err
	}
	return encoded, parsed.info, nil
}

func parseXingAPIDuration(root gjson.Result) (int, error) {
	found := false
	seconds := 0
	for _, field := range []string{"duration", "seconds"} {
		v := root.Get(field)
		if !v.Exists() || v.Type == gjson.Null {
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
	if !found || seconds < happyWanMinDurationSeconds || seconds > happyWanMaxDurationSeconds {
		return 0, fmt.Errorf("invalid_duration")
	}
	return seconds, nil
}

func parseXingAPIRatio(root gjson.Result) (string, error) {
	ratio := ""
	for _, field := range []string{"ratio", "aspect_ratio"} {
		v := root.Get(field)
		if !v.Exists() || v.Type == gjson.Null {
			continue
		}
		if v.Type != gjson.String {
			return "", fmt.Errorf("ratio must be one of %s", strings.Join(happyWanAllowedRatios, ", "))
		}
		val := strings.TrimSpace(v.String())
		if ratio != "" && val != ratio {
			return "", fmt.Errorf("conflicting ratio and aspect_ratio")
		}
		ratio = val
	}
	if !slices.Contains(happyWanAllowedRatios, ratio) {
		return "", fmt.Errorf("ratio must be one of %s", strings.Join(happyWanAllowedRatios, ", "))
	}
	return ratio, nil
}

func xingAPINonNegativeInt64(v gjson.Result) (int64, error) {
	switch v.Type {
	case gjson.Number:
		raw := strings.TrimSpace(v.Raw)
		if raw == "" || strings.ContainsAny(raw, ".eE+-") {
			return 0, fmt.Errorf("invalid integer")
		}
		return strconv.ParseInt(raw, 10, 64)
	case gjson.String:
		raw := strings.TrimSpace(v.String())
		if raw == "" || strings.ContainsAny(raw, ".eE+-") {
			return 0, fmt.Errorf("invalid integer")
		}
		return strconv.ParseInt(raw, 10, 64)
	default:
		return 0, fmt.Errorf("invalid integer")
	}
}

func parseXingAPIMediaField(root gjson.Result) (int, []string, []string, []string, string, string, error) {
	v := root.Get("media")
	if !v.Exists() || v.Type == gjson.Null {
		return 0, nil, nil, nil, "", "", nil
	}
	if !v.IsArray() {
		return 0, nil, nil, nil, "", "", fmt.Errorf("media must be an array")
	}
	items := v.Array()
	var images, videos, audios []string
	firstFrame, lastFrame := "", ""
	for _, item := range items {
		if !item.IsObject() {
			return 0, nil, nil, nil, "", "", fmt.Errorf("media entries must be objects")
		}
		uField := item.Get("url")
		if uField.Type != gjson.String {
			return 0, nil, nil, nil, "", "", fmt.Errorf("media url must be http or https")
		}
		u, err := magiMediaURL(uField.String())
		if err != nil {
			return 0, nil, nil, nil, "", "", err
		}
		tField := item.Get("type")
		mediaType := ""
		if tField.Exists() && tField.Type != gjson.Null {
			if tField.Type != gjson.String {
				return 0, nil, nil, nil, "", "", fmt.Errorf("unsupported media type")
			}
			mediaType = strings.ToLower(strings.TrimSpace(tField.String()))
		}
		switch mediaType {
		case "", "image", "reference_image":
			images = append(images, u)
		case "video", "reference_video":
			videos = append(videos, u)
		case "audio", "reference_audio":
			audios = append(audios, u)
		case "first_frame":
			if firstFrame != "" {
				return 0, nil, nil, nil, "", "", fmt.Errorf("duplicate first_frame")
			}
			firstFrame = u
		case "last_frame":
			if lastFrame != "" {
				return 0, nil, nil, nil, "", "", fmt.Errorf("duplicate last_frame")
			}
			lastFrame = u
		default:
			return 0, nil, nil, nil, "", "", fmt.Errorf("unsupported media type")
		}
	}
	return len(items), images, videos, audios, firstFrame, lastFrame, nil
}

func buildXingAPIURL(base string, endpoint GrokMediaEndpoint, id string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || !endpoint.IsXingAPI() {
		return "", fmt.Errorf("invalid XingAPI endpoint")
	}
	path := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(path, "/v1") {
		path += "/v1"
	}
	switch endpoint {
	case XingAPIEndpointCreate:
		u.Path = path + "/videos/generations"
	case XingAPIEndpointStatus:
		trimmed := strings.TrimSpace(id)
		if err := validateUpstreamPathSegment("XingAPI task ID", trimmed); err != nil || trimmed == "" {
			return "", fmt.Errorf("invalid XingAPI task ID")
		}
		u.Path = path + "/videos/" + trimmed
	case XingAPIEndpointContent:
		trimmed := strings.TrimSpace(id)
		if err := validateUpstreamPathSegment("XingAPI task ID", trimmed); err != nil || trimmed == "" {
			return "", fmt.Errorf("invalid XingAPI task ID")
		}
		u.Path = path + "/videos/" + trimmed + "/content"
	default:
		return "", fmt.Errorf("invalid XingAPI endpoint")
	}
	u.RawQuery, u.Fragment, u.RawPath = "", "", ""
	return u.String(), nil
}

func buildHappyWanNewTokenURL(base string, endpoint GrokMediaEndpoint, id string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || !endpoint.IsXingAPI() {
		return "", fmt.Errorf("invalid HappyWan endpoint")
	}
	path := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(path, "/api/v3") && !strings.HasSuffix(path, "/v3") {
		path += "/api/v3"
	}
	path += "/contents/generations/tasks"
	switch endpoint {
	case XingAPIEndpointCreate:
		u.Path = path
	case XingAPIEndpointStatus, XingAPIEndpointContent:
		trimmed := strings.TrimSpace(id)
		if err := validateUpstreamPathSegment("HappyWan task ID", trimmed); err != nil || trimmed == "" {
			return "", fmt.Errorf("invalid HappyWan task ID")
		}
		u.Path = path + "/" + trimmed
	default:
		return "", fmt.Errorf("invalid HappyWan endpoint")
	}
	u.RawQuery, u.Fragment, u.RawPath = "", "", ""
	return u.String(), nil
}

// FormatHappyWanArkStatus restores Doubao Ark's terminal "succeeded" status on
// /api/v3/contents/generations/tasks/{task_id} while internal settlement and
// /v1/videos/{id} continue using the normalized "completed" status.
func FormatHappyWanArkStatus(result *OpenAIForwardResult) {
	if result == nil || len(result.SeedanceResponseBody) == 0 {
		return
	}
	if gjson.GetBytes(result.SeedanceResponseBody, "status").String() == "completed" {
		if updated, err := sjson.SetBytes(result.SeedanceResponseBody, "status", "succeeded"); err == nil {
			result.SeedanceResponseBody = updated
		}
	}
}

func normalizeXingAPIStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "completed", "succeeded", "success", "done", "finished":
		return "completed"
	case "failed", "failure", "error":
		return "failed"
	case "cancelled", "canceled":
		return "cancelled"
	case "expired":
		return "expired"
	case "preparing", "queued", "pending", "submitted":
		return "queued"
	default:
		return "in_progress"
	}
}

func xingAPIUnwrapNode(body []byte) gjson.Result {
	root := gjson.ParseBytes(body)
	if data := root.Get("data"); data.IsObject() {
		return data
	}
	return root
}

func xingAPIExtractTaskID(body []byte) string {
	node := xingAPIUnwrapNode(body)
	id := firstNonEmpty(
		strings.TrimSpace(node.Get("id").String()),
		strings.TrimSpace(node.Get("task_id").String()),
		strings.TrimSpace(node.Get("request_id").String()),
	)
	if id != "" {
		return id
	}
	root := gjson.ParseBytes(body)
	return firstNonEmpty(
		strings.TrimSpace(root.Get("id").String()),
		strings.TrimSpace(root.Get("task_id").String()),
		strings.TrimSpace(root.Get("request_id").String()),
	)
}

func xingAPIExtractErrorMessage(body []byte) string {
	for _, node := range []gjson.Result{xingAPIUnwrapNode(body), gjson.ParseBytes(body)} {
		if errField := node.Get("error"); errField.Exists() {
			if errField.Type == gjson.String && strings.TrimSpace(errField.String()) != "" {
				return strings.TrimSpace(errField.String())
			}
			if msg := strings.TrimSpace(errField.Get("message").String()); msg != "" {
				return msg
			}
		}
		for _, field := range []string{"error_message", "message", "output.message"} {
			if v := node.Get(field); v.Type == gjson.String && strings.TrimSpace(v.String()) != "" {
				return strings.TrimSpace(v.String())
			}
		}
	}
	return ""
}

// XingAPIVideoURL extracts either a rewritten gateway asset URL (/assets/ast_...)
// or an external direct HTTP(S) media URL. Authenticated /videos/{id}/content
// endpoints are ignored here because WriteXingAPIVideoContent fetches them with
// the upstream account credentials.
func XingAPIVideoURL(body []byte) string {
	candidates := []string{
		"video_url", "download_url", "content_url", "url", "content.video_url", "output.video_url", "output.0.url",
		"data.video_url", "data.download_url", "data.content_url", "data.url", "data.content.video_url", "data.output.video_url", "data.output.0.url",
	}
	for _, path := range candidates {
		v := gjson.GetBytes(body, path)
		if v.Type != gjson.String {
			continue
		}
		raw := strings.TrimSpace(v.String())
		if raw == "" {
			continue
		}
		if strings.HasPrefix(raw, "/assets/ast_") {
			return raw
		}
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.Fragment != "" {
			continue
		}
		trimmedPath := strings.TrimRight(u.Path, "/")
		if strings.HasSuffix(trimmedPath, "/content") && strings.Contains(trimmedPath, "/videos/") {
			continue
		}
		return raw
	}
	return ""
}

func normalizeXingAPIStatusResponse(raw []byte) ([]byte, string) {
	node := xingAPIUnwrapNode(raw)
	status := normalizeXingAPIStatus(firstNonEmpty(node.Get("status").String(), gjson.GetBytes(raw, "status").String()))
	out := bytes.Clone(raw)
	out, _ = sjson.SetBytes(out, "status", status)
	if id := xingAPIExtractTaskID(raw); id != "" {
		if gjson.GetBytes(out, "id").String() == "" {
			out, _ = sjson.SetBytes(out, "id", id)
		}
		if gjson.GetBytes(out, "task_id").String() == "" {
			out, _ = sjson.SetBytes(out, "task_id", id)
		}
	}
	if videoURL := XingAPIVideoURL(raw); videoURL != "" && gjson.GetBytes(out, "video_url").String() == "" {
		out, _ = sjson.SetBytes(out, "video_url", videoURL)
	}
	if status == "failed" || status == "cancelled" || status == "expired" {
		if !gjson.GetBytes(out, "error").Exists() || gjson.GetBytes(out, "error").Type == gjson.Null {
			if msg := xingAPIExtractErrorMessage(raw); msg != "" {
				out, _ = sjson.SetBytes(out, "error", map[string]string{"message": msg})
			}
		}
	}
	return out, status
}

func (s *OpenAIGatewayService) ForwardXingAPI(ctx context.Context, c *gin.Context, account *Account, endpoint GrokMediaEndpoint, taskID string, body []byte) (*OpenAIForwardResult, error) {
	if account == nil || account.Platform != PlatformOpenAI || account.Type != AccountTypeAPIKey || (endpoint == XingAPIEndpointCreate && !account.SupportsOpenAIEndpointCapability(OpenAIEndpointCapabilityHappyWan)) {
		return nil, fmt.Errorf("happywan requires an explicitly enabled OpenAI API key account")
	}
	base, err := s.validateUpstreamBaseURL(account.GetCredential("base_url"))
	if err != nil {
		return nil, err
	}
	adapter := account.HappyWanUpstreamAdapter()
	forwardEndpoint := endpoint
	if endpoint == XingAPIEndpointContent {
		forwardEndpoint = XingAPIEndpointStatus
	}
	rawTaskID := strings.TrimPrefix(strings.TrimSpace(taskID), "xingapi:")
	var target string
	if adapter == HappyWanAdapterNewToken {
		target, err = buildHappyWanNewTokenURL(base, forwardEndpoint, rawTaskID)
	} else {
		target, err = buildXingAPIURL(base, forwardEndpoint, rawTaskID)
	}
	if err != nil {
		return nil, err
	}
	method, model, upstream := http.MethodGet, "", ""
	var info GrokMediaRequestInfo
	if endpoint == XingAPIEndpointCreate {
		info, err = ParseXingAPIRequest(body)
		if err != nil {
			return nil, err
		}
		if !account.SupportsHappyWanModel(info.Model) {
			return nil, fmt.Errorf("happywan model must be explicitly enabled on the account")
		}
		model, upstream, method = info.Model, account.GetMappedModel(info.Model), http.MethodPost
		if adapter == HappyWanAdapterNewToken {
			body, info, err = normalizeHappyWanNewTokenCreateBody(body, upstream)
		} else {
			body, info, err = normalizeXingAPICreateBody(body, upstream)
		}
		if err != nil {
			return nil, err
		}
	}
	token := strings.TrimSpace(account.GetCredential("api_key"))
	if token == "" {
		return nil, fmt.Errorf("happywan account missing api_key")
	}
	started := time.Now()
	requestCtx, release := mediaUpstreamContext(ctx)
	defer release()
	req, err := http.NewRequestWithContext(requestCtx, method, target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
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
		return nil, fmt.Errorf("happywan upstream status %d", resp.StatusCode)
	}
	if !gjson.ValidBytes(response) || !gjson.ParseBytes(response).IsObject() {
		return nil, fmt.Errorf("invalid HappyWan response")
	}

	if endpoint == XingAPIEndpointCreate {
		id := xingAPIExtractTaskID(response)
		if err := validateUpstreamPathSegment("HappyWan task ID", id); err != nil || id == "" {
			return nil, fmt.Errorf("happywan create response missing valid task ID")
		}
		status := normalizeXingAPIStatus(firstNonEmpty(xingAPIUnwrapNode(response).Get("status").String(), gjson.GetBytes(response, "status").String()))
		if status == "in_progress" {
			status = "queued"
		}
		normalized, _ := json.Marshal(map[string]any{"id": id, "task_id": id, "status": status})
		return &OpenAIForwardResult{
			Model:                  model,
			BillingModel:           model,
			UpstreamModel:          upstream,
			Duration:               time.Since(started),
			ResponseHeaders:        resp.Header.Clone(),
			SeedanceResponseBody:   normalized,
			SeedanceResponseStatus: resp.StatusCode,
			ResponseID:             XingAPITaskKey(id),
			VideoDurationSeconds:   info.DurationSeconds,
			VideoResolution:        info.Resolution,
		}, nil
	}

	normalized, status := normalizeXingAPIStatusResponse(response)
	if adapter == HappyWanAdapterNewToken && status == "completed" && XingAPIVideoURL(normalized) == "" {
		// NewToken exposes no /videos/{id}/content endpoint; wait until content.video_url
		// is populated before settling or exposing completion.
		normalized, _ = sjson.SetBytes(normalized, "status", "in_progress")
		status = "in_progress"
	}
	result := &OpenAIForwardResult{
		Model:                  model,
		BillingModel:           model,
		UpstreamModel:          upstream,
		Duration:               time.Since(started),
		ResponseHeaders:        resp.Header.Clone(),
		SeedanceResponseBody:   normalized,
		SeedanceResponseStatus: resp.StatusCode,
		ResponseID:             taskID,
	}
	if adapter == HappyWanAdapterNewToken {
		result.Usage.OutputTokens = seedanceCompletionTokens(response)
	}
	if status == "completed" {
		result.VideoCount = 1
	}
	return result, nil
}

func isXingAPIRedirectStatus(status int) bool {
	switch status {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	default:
		return false
	}
}

func validateXingAPIDownloadURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || parsed.Fragment != "" {
		return nil, fmt.Errorf("video content requires a public HTTP(S) URL")
	}
	return parsed, nil
}

func (s *OpenAIGatewayService) openXingAPIVideoStream(ctx context.Context, account *Account, providerTaskID, fallbackURL, rangeHeader string) (*http.Response, error) {
	var currentURL *url.URL
	useAccountAuth := false
	token := ""
	proxy := ""
	var initialScheme, initialHost string

	if account != nil && account.HappyWanUpstreamAdapter() == HappyWanAdapterXingAPI && strings.TrimSpace(providerTaskID) != "" {
		base, err := s.validateUpstreamBaseURL(account.GetCredential("base_url"))
		if err != nil {
			return nil, err
		}
		target, err := buildXingAPIURL(base, XingAPIEndpointContent, strings.TrimPrefix(strings.TrimSpace(providerTaskID), "xingapi:"))
		if err != nil {
			return nil, err
		}
		currentURL, err = validateXingAPIDownloadURL(target)
		if err != nil {
			return nil, err
		}
		token = strings.TrimSpace(account.GetCredential("api_key"))
		if token == "" {
			return nil, fmt.Errorf("xingapi account missing api_key")
		}
		if account.ProxyID != nil && account.Proxy != nil {
			proxy = account.Proxy.URL()
		}
		useAccountAuth = true
		initialScheme, initialHost = currentURL.Scheme, currentURL.Host
	} else if fallbackURL != "" {
		var err error
		currentURL, err = validateXingAPIDownloadURL(fallbackURL)
		if err != nil {
			return nil, err
		}
	} else {
		return nil, fmt.Errorf("video content source is unavailable")
	}

	publicClient := defaultImageDownloadHTTPClient()
	if s.generatedMedia != nil && s.generatedMedia.client != nil {
		publicClient = s.generatedMedia.client
	}
	noRedirectClient := *publicClient
	noRedirectClient.Jar = nil
	noRedirectClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	for hop := 0; hop <= xingAPIMaxRedirects; hop++ {
		reqCtx := WithHTTPUpstreamRedirectsDisabled(ctx)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, currentURL.String(), nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "video/*, application/octet-stream")
		if rangeHeader != "" {
			req.Header.Set("Range", rangeHeader)
		}
		var resp *http.Response
		if useAccountAuth && s.httpUpstream != nil {
			req.Header.Set("Authorization", "Bearer "+token)
			account.ApplyHeaderOverrides(req.Header)
			resp, err = s.httpUpstream.Do(req, proxy, account.ID, account.Concurrency)
		} else {
			if useAccountAuth {
				req.Header.Set("Authorization", "Bearer "+token)
			}
			resp, err = noRedirectClient.Do(req)
		}
		if err != nil {
			return nil, fmt.Errorf("video content download failed")
		}
		if isXingAPIRedirectStatus(resp.StatusCode) {
			loc := strings.TrimSpace(resp.Header.Get("Location"))
			_ = resp.Body.Close()
			if loc == "" || hop == xingAPIMaxRedirects {
				return nil, fmt.Errorf("video content redirect failed")
			}
			rel, err := url.Parse(loc)
			if err != nil {
				return nil, fmt.Errorf("video content redirect URL is invalid")
			}
			nextURL, err := validateXingAPIDownloadURL(currentURL.ResolveReference(rel).String())
			if err != nil {
				return nil, err
			}
			if useAccountAuth && (!strings.EqualFold(nextURL.Scheme, initialScheme) || !strings.EqualFold(nextURL.Host, initialHost)) {
				// Strip credentials before following any cross-origin redirect to object storage.
				useAccountAuth = false
			}
			currentURL = nextURL
			continue
		}
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent && resp.StatusCode != http.StatusRequestedRangeNotSatisfiable {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content download returned status %d", resp.StatusCode)
		}
		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			return resp, nil
		}
		contentType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		if contentType != "" && contentType != "application/octet-stream" && !strings.HasPrefix(contentType, "video/") {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content response is not video")
		}
		sniff := make([]byte, 512)
		n, readErr := io.ReadFull(resp.Body, sniff)
		if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content read failed")
		}
		sniff = sniff[:n]
		if len(sniff) == 0 {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content is empty")
		}
		detected, _, _ := mime.ParseMediaType(http.DetectContentType(sniff))
		if !strings.HasPrefix(contentType, "video/") && (strings.HasPrefix(detected, "text/") || detected == "application/json" || detected == "application/xml") {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content response is not video")
		}
		if detected == "text/html" {
			_ = resp.Body.Close()
			return nil, fmt.Errorf("video content response is not video")
		}
		origBody := resp.Body
		resp.Body = struct {
			io.Reader
			io.Closer
		}{Reader: io.MultiReader(bytes.NewReader(sniff), origBody), Closer: origBody}
		return resp, nil
	}
	return nil, fmt.Errorf("video content redirect limit exceeded")
}

func (s *OpenAIGatewayService) WriteXingAPIVideoContent(ctx context.Context, c *gin.Context, account *Account, providerTaskID string, result *OpenAIForwardResult, owner int64) error {
	if result == nil || gjson.GetBytes(result.SeedanceResponseBody, "status").String() != "completed" {
		return ErrSeedanceVideoNotReady
	}
	vURL := XingAPIVideoURL(result.SeedanceResponseBody)
	if strings.HasPrefix(vURL, "/assets/ast_") {
		body, _ := sjson.SetBytes([]byte(`{"status":"succeeded","content":{}}`), "content.video_url", vURL)
		return s.WriteSeedanceVideoContent(ctx, c, &OpenAIForwardResult{SeedanceResponseBody: body}, owner)
	}
	if owner <= 0 {
		return fmt.Errorf("invalid video content owner")
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	resp, err := s.openXingAPIVideoStream(ctx, account, providerTaskID, vURL, c.GetHeader("Range"))
	if err != nil && account != nil && account.HappyWanUpstreamAdapter() == HappyWanAdapterXingAPI && vURL != "" {
		resp, err = s.openXingAPIVideoStream(ctx, nil, "", vURL, c.GetHeader("Range"))
	}
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	return writeGrokMediaContentResponse(c, resp)
}

func (s *OpenAIGatewayService) WriteDoneBotDispatchXingAPIVideoContent(ctx context.Context, c *gin.Context, task *DoneBotDispatch, result *OpenAIForwardResult, owner int64) error {
	var account *Account
	if task != nil && task.AccountID > 0 && s != nil && s.accountRepo != nil {
		loaded, err := s.accountRepo.GetByID(ctx, task.AccountID)
		if err == nil {
			account = loaded
		}
	}
	providerTaskID := ""
	if task != nil {
		providerTaskID = task.ProviderTaskID
	}
	return s.WriteXingAPIVideoContent(ctx, c, account, providerTaskID, result, owner)
}

func (s *OpenAIGatewayService) RewriteXingAPIGeneratedMedia(ctx context.Context, account *Account, owner int64, taskKey, providerTaskID string, body []byte) ([]byte, error) {
	if s == nil || s.generatedMedia == nil {
		return body, nil
	}
	p, err := s.generatedMedia.assets.GeneratedStoragePolicy(ctx)
	if err != nil {
		return nil, err
	}
	if !p.Enabled {
		return body, nil
	}
	if owner <= 0 {
		return nil, ErrAssetNotFound
	}
	existing := XingAPIVideoURL(body)
	if strings.HasPrefix(existing, "/assets/ast_") {
		return body, nil
	}
	digest := sha256.Sum256([]byte("xingapi:" + taskKey + ":" + strconv.FormatInt(owner, 10)))
	cacheKey := "generated-media:" + hex.EncodeToString(digest[:])
	value, err, _ := s.generatedMedia.flight.Do(cacheKey, func() (any, error) {
		links := map[string]string{}
		if s.generatedMedia.cache != nil {
			raw, e := s.generatedMedia.cache.GetGrokVideoPendingBilling(ctx, cacheKey)
			if e != nil {
				return nil, e
			}
			if len(raw) > 0 {
				if e = json.Unmarshal(raw, &links); e != nil {
					return nil, e
				}
			}
		}
		if links["video_url"] == "" {
			limit := p.MaxFileBytes
			if limit <= 0 {
				limit = 256 << 20
			}
			var data []byte
			var contentType string
			var downloadErr error
			if existing != "" {
				data, contentType, downloadErr = s.generatedMedia.download(ctx, existing, limit)
			}
			if existing == "" || downloadErr != nil {
				if account == nil || account.HappyWanUpstreamAdapter() != HappyWanAdapterXingAPI || strings.TrimSpace(providerTaskID) == "" {
					if downloadErr != nil {
						return nil, downloadErr
					}
					return nil, fmt.Errorf("happywan completed response has no downloadable video source")
				}
				resp, streamErr := s.openXingAPIVideoStream(ctx, account, providerTaskID, "", "")
				if streamErr != nil {
					return nil, streamErr
				}
				defer func() { _ = resp.Body.Close() }()
				if resp.ContentLength > limit {
					return nil, ErrAssetTooLarge
				}
				data, downloadErr = io.ReadAll(io.LimitReader(resp.Body, limit+1))
				if downloadErr != nil {
					return nil, downloadErr
				}
				if int64(len(data)) > limit {
					return nil, ErrAssetTooLarge
				}
				if len(data) == 0 {
					return nil, fmt.Errorf("generated media is empty")
				}
				contentType, _, _ = mime.ParseMediaType(resp.Header.Get("Content-Type"))
				detected, _, _ := mime.ParseMediaType(http.DetectContentType(data))
				if strings.HasPrefix(detected, "video/") {
					contentType = detected
				} else if !strings.HasPrefix(contentType, "video/") {
					contentType = "video/mp4"
				}
			}
			asset, e := s.generatedMedia.assets.UploadGenerated(ctx, owner, taskKey+"-video_url", contentType, data, "")
			if e != nil {
				return nil, e
			}
			links["video_url"] = asset.URL
			if s.generatedMedia.cache != nil {
				raw, e := json.Marshal(links)
				if e != nil {
					return nil, e
				}
				ttl := time.Duration(p.TTLHours) * time.Hour
				if ttl <= 0 {
					ttl = 7 * 24 * time.Hour
				}
				if e = s.generatedMedia.cache.SetGrokVideoPendingBilling(ctx, cacheKey, raw, ttl); e != nil {
					return nil, e
				}
			}
		}
		return links, nil
	})
	if err != nil {
		return nil, err
	}
	links, ok := value.(map[string]string)
	if !ok || links["video_url"] == "" {
		return nil, fmt.Errorf("invalid generated media replacements")
	}
	rewritten, err := sjson.SetBytes(body, "video_url", links["video_url"])
	if err != nil {
		return nil, err
	}
	if gjson.GetBytes(rewritten, "content").IsObject() {
		rewritten, err = sjson.SetBytes(rewritten, "content.video_url", links["video_url"])
		if err != nil {
			return nil, err
		}
	}
	return rewritten, nil
}

func MergeXingAPICompletion(result *OpenAIForwardResult, pending *GrokVideoPendingBilling, taskKey string) *OpenAIForwardResult {
	if result == nil || pending == nil || result.VideoCount != 1 || pending.VideoDurationSeconds <= 0 {
		return nil
	}
	cp := *result
	cp.VideoResolution = firstNonEmpty(strings.ToLower(strings.TrimSpace(pending.VideoResolution)), "720p")
	cp.VideoDurationSeconds = pending.VideoDurationSeconds
	cp.VideoActualDurationSeconds = float64(pending.VideoDurationSeconds)
	cp.Model, cp.BillingModel = pending.Model, firstNonEmpty(pending.BillingModel, pending.Model)
	cp.UpstreamModel = firstNonEmpty(pending.UpstreamModel, result.UpstreamModel)
	cp.RequestID, cp.ResponseID = StableGrokVideoBillingRequestID(taskKey), taskKey
	cp.Duration = GrokVideoE2EDuration(pending.CreatedAt, time.Now())
	return &cp
}
